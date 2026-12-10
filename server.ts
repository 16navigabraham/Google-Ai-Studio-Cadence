import 'dotenv/config';
import crypto from 'node:crypto';
import path from 'node:path';
import express from 'express';
import cookieParser from 'cookie-parser';
import { createServer as createViteServer } from 'vite';
import {
  SEALED_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  STATE_COOKIE_NAME,
  consumeOAuthState,
  createOAuthState,
  deleteSessionEntry,
  getRedirectUri,
  getSessionEntry,
  isAllowedRequestOrigin,
  renderOAuthCallbackHtml,
  restoreSessionEntry,
  saveSessionEntry,
  sealSessionEntry,
  unsealSessionEntry,
} from './server/oauthHelpers.ts';

const SPOTIFY_AUTHORIZE_URL = 'https://accounts.spotify.com/authorize';
const SPOTIFY_TOKEN_URL = 'https://accounts.spotify.com/api/token';
const SPOTIFY_API_BASE = 'https://api.spotify.com/v1';
const SPOTIFY_SCOPES = [
  'user-read-private',
  'user-read-email',
  'user-top-read',
  'user-library-read',
  'user-read-recently-played',
  'playlist-read-private',
  'playlist-read-collaborative',
  'streaming',
  'user-read-playback-state',
  'user-modify-playback-state',
].join(' ');

interface SpotifyTrackRaw {
  id: string | null;
  uri: string;
  name: string;
  duration_ms: number;
  preview_url: string | null;
  popularity?: number;
  explicit?: boolean;
  artists: Array<{ name: string }>;
  album: {
    name: string;
    images: Array<{ url: string; width?: number; height?: number }>;
  };
}

interface SpotifyAudioFeaturesRaw {
  id: string;
  tempo: number;
  energy: number;
  danceability: number;
  valence: number;
}

const app = express();
app.set('trust proxy', 1);
app.use(express.json());
app.use(cookieParser());

const BASE_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: true,
  sameSite: 'none' as const,
  path: '/',
};

const STATE_COOKIE_BASE = {
  httpOnly: true,
  secure: true,
  sameSite: 'none' as const,
  path: '/auth/callback',
};

function getSpotifyCredentials(): { clientId: string; clientSecret: string } | null {
  const clientId = (process.env['SPOTIFY_CLIENT_ID'] || '').trim();
  const clientSecret = (process.env['SPOTIFY_CLIENT_SECRET'] || '').trim();
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

async function getValidSpotifyTokenFromRequest(
  req: express.Request,
  res: express.Response,
): Promise<string | null> {
  const sessionId = req.cookies?.[SESSION_COOKIE_NAME] as string | undefined;
  let entry = getSessionEntry(sessionId);

  if (!entry) {
    const sealed = req.cookies?.[SEALED_COOKIE_NAME] as string | undefined;
    const restored = unsealSessionEntry(sealed);
    if (!restored) return null;
    const effectiveId = sessionId || crypto.randomBytes(32).toString('hex');
    restoreSessionEntry(effectiveId, restored);
    entry = restored;
  }

  if (Date.now() < entry.tokenExpiresAt - 60_000) {
    return entry.accessToken;
  }

  const creds = getSpotifyCredentials();
  if (!creds || !entry.refreshToken) {
    return entry.accessToken;
  }

  try {
    const basicAuth = Buffer.from(`${creds.clientId}:${creds.clientSecret}`).toString('base64');
    const resp = await fetch(SPOTIFY_TOKEN_URL, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basicAuth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: entry.refreshToken,
      }),
    });

    if (!resp.ok) {
      deleteSessionEntry(sessionId);
      res.clearCookie(SESSION_COOKIE_NAME, BASE_COOKIE_OPTIONS);
      res.clearCookie(SEALED_COOKIE_NAME, BASE_COOKIE_OPTIONS);
      return null;
    }

    const data = (await resp.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };

    if (!data.access_token) {
      deleteSessionEntry(sessionId);
      res.clearCookie(SESSION_COOKIE_NAME, BASE_COOKIE_OPTIONS);
      res.clearCookie(SEALED_COOKIE_NAME, BASE_COOKIE_OPTIONS);
      return null;
    }

    const sid = sessionId || crypto.randomBytes(32).toString('hex');
    const updated = saveSessionEntry(
      sid,
      data.access_token,
      data.refresh_token || entry.refreshToken,
      data.expires_in || 3600,
    );
    const sealedUpdated = sealSessionEntry(updated);
    if (sealedUpdated) {
      res.cookie(SEALED_COOKIE_NAME, sealedUpdated, {
        ...BASE_COOKIE_OPTIONS,
        maxAge: 7 * 24 * 60 * 60 * 1000,
      });
    }
    return data.access_token;
  } catch {
    return entry.accessToken;
  }
}

function normalizeTracks(
  rawTracks: SpotifyTrackRaw[],
  featuresMap: Map<string, SpotifyAudioFeaturesRaw>,
) {
  const seen = new Set<string>();
  const normalized = [];

  for (const track of rawTracks) {
    if (!track || !track.id || !track.uri || seen.has(track.id)) continue;
    seen.add(track.id);
    const feat = featuresMap.get(track.id);
    const images = track.album?.images || [];
    const albumArt = images[1]?.url || images[0]?.url || '';
    normalized.push({
      id: track.id,
      uri: track.uri,
      name: track.name,
      artist: track.artists?.map((a) => a.name).join(', ') || 'Unknown Artist',
      album: track.album?.name || 'Single',
      albumArt,
      durationMs: track.duration_ms || 180_000,
      previewUrl: track.preview_url || null,
      popularity: track.popularity ?? 50,
      explicit: Boolean(track.explicit),
      bpm: feat?.tempo ? Math.round(feat.tempo) : null,
      energy: feat?.energy ?? null,
      danceability: feat?.danceability ?? null,
      source: 'spotify' as const,
    });
  }

  return normalized;
}

const audioFeaturesCache = new Map<string, SpotifyAudioFeaturesRaw>();
let audioFeaturesBlockedUntil = 0;

async function fetchAudioFeaturesMap(
  accessToken: string,
  trackIds: string[],
): Promise<Map<string, SpotifyAudioFeaturesRaw>> {
  const map = new Map<string, SpotifyAudioFeaturesRaw>();
  const uniqueIds = Array.from(new Set(trackIds.filter(Boolean))).slice(0, 50);
  if (uniqueIds.length === 0) return map;

  const missingIds: string[] = [];
  for (const id of uniqueIds) {
    const cached = audioFeaturesCache.get(id);
    if (cached) {
      map.set(id, cached);
    } else {
      missingIds.push(id);
    }
  }

  if (missingIds.length === 0 || Date.now() < audioFeaturesBlockedUntil) {
    return map;
  }

  try {
    const resp = await fetch(
      `${SPOTIFY_API_BASE}/audio-features?ids=${encodeURIComponent(missingIds.join(','))}`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
      },
    );
    if (resp.status === 403) {
      audioFeaturesBlockedUntil = Date.now() + 30 * 60 * 1000;
      return map;
    }
    if (!resp.ok) return map;
    const data = (await resp.json()) as { audio_features?: Array<SpotifyAudioFeaturesRaw | null> };
    for (const item of data.audio_features || []) {
      if (item && item.id) {
        if (audioFeaturesCache.size > 1000) audioFeaturesCache.clear();
        audioFeaturesCache.set(item.id, item);
        map.set(item.id, item);
      }
    }
  } catch {
    // Spotify deprecated audio-features for some apps; deterministic beatmap fallback handles null BPM seamlessly.
  }

  return map;
}

// 1. OAuth Authorization URL
app.get('/api/auth/url', (_req, res) => {
  const creds = getSpotifyCredentials();
  if (!creds) {
    res.status(400).json({
      error: 'SPOTIFY_NOT_CONFIGURED',
      message: 'SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET are not configured in Settings > Secrets.',
    });
    return;
  }

  const { state, nonce } = createOAuthState();
  res.cookie(STATE_COOKIE_NAME, nonce, {
    ...STATE_COOKIE_BASE,
    maxAge: 10 * 60 * 1000,
  });

  const params = new URLSearchParams({
    client_id: creds.clientId,
    redirect_uri: getRedirectUri('/auth/callback'),
    response_type: 'code',
    scope: SPOTIFY_SCOPES,
    state,
    show_dialog: 'true',
  });

  res.json({ url: `${SPOTIFY_AUTHORIZE_URL}?${params.toString()}` });
});

// 2. OAuth Callback (both with and without trailing slash)
app.get(['/auth/callback', '/auth/callback/'], async (req, res) => {
  const error = typeof req.query['error'] === 'string' ? req.query['error'] : undefined;
  const code = typeof req.query['code'] === 'string' ? req.query['code'] : undefined;
  const state = typeof req.query['state'] === 'string' ? req.query['state'] : undefined;
  const stateNonce = req.cookies?.[STATE_COOKIE_NAME] as string | undefined;

  res.clearCookie(STATE_COOKIE_NAME, STATE_COOKIE_BASE);

  if (error || !code || !consumeOAuthState(state, stateNonce)) {
    res.status(400).type('html').send(renderOAuthCallbackHtml(false, error || 'Invalid OAuth state'));
    return;
  }

  const creds = getSpotifyCredentials();
  if (!creds) {
    res.status(500).type('html').send(renderOAuthCallbackHtml(false, 'Spotify server credentials missing'));
    return;
  }

  try {
    const basicAuth = Buffer.from(`${creds.clientId}:${creds.clientSecret}`).toString('base64');
    const tokenResp = await fetch(SPOTIFY_TOKEN_URL, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basicAuth}`,
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: getRedirectUri('/auth/callback'),
      }),
    });

    const tokenData = (await tokenResp.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };

    if (!tokenResp.ok || !tokenData.access_token) {
      throw new Error(tokenData.error_description || tokenData.error || 'Token exchange failed');
    }

    const sessionId = crypto.randomBytes(32).toString('hex');
    const entry = saveSessionEntry(
      sessionId,
      tokenData.access_token,
      tokenData.refresh_token || '',
      tokenData.expires_in || 3600,
    );

    res.cookie(SESSION_COOKIE_NAME, sessionId, {
      ...BASE_COOKIE_OPTIONS,
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });
    const sealed = sealSessionEntry(entry);
    if (sealed) {
      res.cookie(SEALED_COOKIE_NAME, sealed, {
        ...BASE_COOKIE_OPTIONS,
        maxAge: 7 * 24 * 60 * 60 * 1000,
      });
    }
    res.type('html').send(renderOAuthCallbackHtml(true));
  } catch (err) {
    console.error('Spotify OAuth callback error:', err);
    res.status(500).type('html').send(renderOAuthCallbackHtml(false, 'Spotify token exchange failed'));
  }
});

// 3. Auth status
app.get('/api/auth/status', async (req, res) => {
  const token = await getValidSpotifyTokenFromRequest(req, res);
  res.json({
    connected: Boolean(token),
    configured: Boolean(getSpotifyCredentials()),
    redirectUri: getRedirectUri('/auth/callback'),
  });
});

// 4. Logout (CSRF origin check enforced)
app.post('/api/auth/logout', (req, res) => {
  if (!isAllowedRequestOrigin(req.headers.origin)) {
    res.status(403).json({ error: 'Forbidden origin' });
    return;
  }
  const sid = req.cookies?.[SESSION_COOKIE_NAME] as string | undefined;
  deleteSessionEntry(sid);
  res.clearCookie(SESSION_COOKIE_NAME, BASE_COOKIE_OPTIONS);
  res.clearCookie(SEALED_COOKIE_NAME, BASE_COOKIE_OPTIONS);
  res.json({ ok: true });
});

// 5. Current Spotify User Profile
app.get('/api/spotify/me', async (req, res) => {
  const token = await getValidSpotifyTokenFromRequest(req, res);
  if (!token) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  try {
    const resp = await fetch(`${SPOTIFY_API_BASE}/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!resp.ok) {
      res.status(resp.status === 401 ? 401 : 400).json({ error: 'Failed to load Spotify profile' });
      return;
    }
    const me = (await resp.json()) as {
      id: string;
      display_name?: string;
      email?: string;
      product?: string;
      country?: string;
      images?: Array<{ url: string }>;
    };
    res.json({
      id: me.id,
      displayName: me.display_name || me.id,
      email: me.email || null,
      product: me.product || 'unknown',
      country: me.country || '',
      avatarUrl: me.images?.[0]?.url || null,
    });
  } catch (err) {
    console.error('Spotify /me error:', err);
    res.status(500).json({ error: 'Failed to load Spotify profile' });
  }
});

// 6. Access token for Spotify Web Playback SDK (authenticated session only)
app.get('/api/spotify/token', async (req, res) => {
  const token = await getValidSpotifyTokenFromRequest(req, res);
  if (!token) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }
  res.setHeader('Cache-Control', 'no-store');
  res.json({ accessToken: token });
});

// 7. User Library: Top Tracks, Saved Tracks, Recently Played Tracks & Playlists, and Saved Playlists
app.get('/api/spotify/library', async (req, res) => {
  const token = await getValidSpotifyTokenFromRequest(req, res);
  if (!token) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  try {
    const headers = { Authorization: `Bearer ${token}` };
    const [topResp, savedResp, playlistsResp, recentResp] = await Promise.allSettled([
      fetch(`${SPOTIFY_API_BASE}/me/top/tracks?time_range=medium_term&limit=25`, { headers }),
      fetch(`${SPOTIFY_API_BASE}/me/tracks?limit=30`, { headers }),
      fetch(`${SPOTIFY_API_BASE}/me/playlists?limit=50`, { headers }),
      fetch(`${SPOTIFY_API_BASE}/me/player/recently-played?limit=30`, { headers }),
    ]);

    const forbiddenStatuses: number[] = [];

    let topRaw: SpotifyTrackRaw[] = [];
    if (topResp.status === 'fulfilled') {
      if (topResp.value.ok) {
        const json = (await topResp.value.json()) as { items?: SpotifyTrackRaw[] };
        topRaw = json.items || [];
      } else {
        forbiddenStatuses.push(topResp.value.status);
        console.warn('Spotify /me/top/tracks status:', topResp.value.status);
      }
    }

    if (topRaw.length === 0) {
      const longTerm = await fetch(`${SPOTIFY_API_BASE}/me/top/tracks?time_range=long_term&limit=25`, { headers });
      if (longTerm.ok) {
        const json = (await longTerm.json()) as { items?: SpotifyTrackRaw[] };
        topRaw = json.items || [];
      }
    }

    interface RecentPlayItemRaw {
      track?: SpotifyTrackRaw | null;
      context?: { type?: string; uri?: string } | null;
    }

    let recentRawItems: RecentPlayItemRaw[] = [];
    if (recentResp.status === 'fulfilled' && recentResp.value.ok) {
      const json = (await recentResp.value.json()) as { items?: RecentPlayItemRaw[] };
      recentRawItems = json.items || [];
    }

    const recentTracksRaw = recentRawItems
      .map((i) => i.track)
      .filter((t): t is SpotifyTrackRaw => Boolean(t && t.id));

    if (topRaw.length === 0 && recentTracksRaw.length > 0) {
      topRaw = recentTracksRaw;
    }

    let savedRaw: SpotifyTrackRaw[] = [];
    if (savedResp.status === 'fulfilled') {
      if (savedResp.value.ok) {
        const json = (await savedResp.value.json()) as {
          items?: Array<{ track?: SpotifyTrackRaw | null }>;
        };
        savedRaw = (json.items || []).map((i) => i.track).filter((t): t is SpotifyTrackRaw => Boolean(t));
      } else {
        forbiddenStatuses.push(savedResp.value.status);
        console.warn('Spotify /me/tracks status:', savedResp.value.status);
      }
    }

    let playlists: Array<{
      id: string;
      name: string;
      trackCount: number;
      imageUrl: string;
      owner: string;
      isRecent?: boolean;
    }> = [];
    if (playlistsResp.status === 'fulfilled') {
      if (playlistsResp.value.ok) {
        const json = (await playlistsResp.value.json()) as {
          items?: Array<{
            id: string;
            name: string;
            items?: { total?: number };
            tracks?: { total?: number };
            images?: Array<{ url: string }>;
            owner?: { display_name?: string };
          } | null>;
        };
        playlists = (json.items || [])
          .filter((p): p is NonNullable<typeof p> => Boolean(p && p.id))
          .map((p) => ({
            id: p.id,
            name: p.name,
            trackCount: p.items?.total ?? p.tracks?.total ?? 0,
            imageUrl: p.images?.[0]?.url || '',
            owner: p.owner?.display_name || 'Spotify',
          }));
      } else {
        forbiddenStatuses.push(playlistsResp.value.status);
        console.warn('Spotify /me/playlists status:', playlistsResp.value.status);
      }
    }

    const allIds = [...topRaw, ...savedRaw, ...recentTracksRaw]
      .map((t) => t.id)
      .filter((id): id is string => Boolean(id));
    const featuresMap = await fetchAudioFeaturesMap(token, allIds);

    // Extract recently played playlist IDs from recently-played playback contexts
    const recentContextTracks = new Map<string, SpotifyTrackRaw[]>();
    const recentPlaylistOrder: string[] = [];
    for (const entry of recentRawItems) {
      const uri = entry.context?.uri || '';
      const match = /^spotify:playlist:([A-Za-z0-9]{10,40})$/.exec(uri);
      if (entry.context?.type === 'playlist' && match) {
        const pid = match[1];
        if (!recentContextTracks.has(pid)) {
          recentContextTracks.set(pid, []);
          recentPlaylistOrder.push(pid);
        }
        if (entry.track && entry.track.id) {
          recentContextTracks.get(pid)!.push(entry.track);
        }
      }
    }

    const savedPlaylistMap = new Map(playlists.map((p) => [p.id, p]));
    const recentPlaylists = [];
    const missingRecentIds = recentPlaylistOrder
      .filter((id) => !savedPlaylistMap.has(id))
      .slice(0, 6);

    const fetchedRecentDetails = await Promise.allSettled(
      missingRecentIds.map(async (pid) => {
        const r = await fetch(
          `${SPOTIFY_API_BASE}/playlists/${pid}?fields=id,name,images,owner(display_name),tracks(total),items(total)`,
          { headers },
        );
        if (!r.ok) return null;
        return (await r.json()) as {
          id?: string;
          name?: string;
          images?: Array<{ url: string }>;
          owner?: { display_name?: string };
          tracks?: { total?: number };
          items?: { total?: number };
        };
      }),
    );

    const fetchedDetailMap = new Map<string, {
      id: string;
      name: string;
      imageUrl: string;
      owner: string;
      trackCount: number;
    }>();
    missingRecentIds.forEach((pid, idx) => {
      const result = fetchedRecentDetails[idx];
      if (result?.status === 'fulfilled' && result.value?.id && result.value.name) {
        const d = result.value;
        fetchedDetailMap.set(pid, {
          id: d.id!,
          name: d.name!,
          imageUrl: d.images?.[0]?.url || '',
          owner: d.owner?.display_name || 'Spotify',
          trackCount: d.items?.total ?? d.tracks?.total ?? 0,
        });
      }
    });

    for (const pid of recentPlaylistOrder.slice(0, 8)) {
      const savedMatch = savedPlaylistMap.get(pid);
      const ctxTracks = normalizeTracks(recentContextTracks.get(pid) || [], featuresMap);
      if (savedMatch) {
        recentPlaylists.push({
          ...savedMatch,
          isRecent: true,
          fallbackTracks: ctxTracks,
        });
      } else {
        const detail = fetchedDetailMap.get(pid);
        recentPlaylists.push({
          id: pid,
          name: detail?.name || 'Recently Played Playlist',
          trackCount: detail?.trackCount || ctxTracks.length,
          imageUrl: detail?.imageUrl || ctxTracks[0]?.albumArt || '',
          owner: detail?.owner || 'Spotify',
          isRecent: true,
          fallbackTracks: ctxTracks,
        });
      }
    }

    let warning: string | null = null;
    if (forbiddenStatuses.includes(403)) {
      warning =
        'Spotify returned 403 Forbidden for library endpoints. In your Spotify Developer Dashboard, ensure your account email is listed under User Management (Development Mode).';
    } else if (forbiddenStatuses.includes(401)) {
      warning = 'Spotify session expired or missing permissions. Try disconnecting and clicking Connect Spotify again.';
    }

    res.json({
      topTracks: normalizeTracks(topRaw, featuresMap),
      savedTracks: normalizeTracks(savedRaw, featuresMap),
      recentTracks: normalizeTracks(recentTracksRaw, featuresMap),
      playlists,
      recentPlaylists,
      warning,
    });
  } catch (err) {
    console.error('Spotify library error:', err);
    res.status(500).json({ error: 'Failed to load Spotify library' });
  }
});

// 8. Playlist tracks (supports Feb 2026 /items endpoint + legacy /tracks fallback)
app.get('/api/spotify/playlists/:id/tracks', async (req, res) => {
  const token = await getValidSpotifyTokenFromRequest(req, res);
  if (!token) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  const playlistId = req.params['id'] || '';
  if (!/^[A-Za-z0-9]{10,40}$/.test(playlistId)) {
    res.status(400).json({ error: 'Invalid playlist ID' });
    return;
  }

  try {
    const headers = { Authorization: `Bearer ${token}` };
    let resp = await fetch(
      `${SPOTIFY_API_BASE}/playlists/${playlistId}/items?limit=50&additional_types=track`,
      { headers },
    );

    if (resp.status === 404 || resp.status === 400) {
      resp = await fetch(`${SPOTIFY_API_BASE}/playlists/${playlistId}/tracks?limit=50`, { headers });
    }

    if (!resp.ok) {
      const msg =
        resp.status === 403
          ? 'Spotify restricted access to this playlist (in Development Mode, only playlists you own can be read).'
          : 'Failed to fetch playlist tracks';
      res.status(resp.status === 401 ? 401 : resp.status === 403 ? 403 : 400).json({ error: msg });
      return;
    }

    const json = (await resp.json()) as {
      items?: Array<{
        item?: (SpotifyTrackRaw & { type?: string }) | null;
        track?: (SpotifyTrackRaw & { type?: string }) | null;
      }>;
    };

    const rawTracks = (json.items || [])
      .map((entry) => entry.item ?? entry.track)
      .filter((t): t is SpotifyTrackRaw & { type?: string } => Boolean(t && t.id && (!t.type || t.type === 'track')));

    const featuresMap = await fetchAudioFeaturesMap(
      token,
      rawTracks.map((t) => t.id as string),
    );
    res.json({ tracks: normalizeTracks(rawTracks, featuresMap) });
  } catch (err) {
    console.error('Playlist tracks error:', err);
    res.status(500).json({ error: 'Failed to fetch playlist tracks' });
  }
});

// 9. Search Spotify tracks (limit=10 per Feb 2026 Spotify Development Mode cap)
app.get('/api/spotify/search', async (req, res) => {
  const token = await getValidSpotifyTokenFromRequest(req, res);
  if (!token) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  const rawQ = typeof req.query['q'] === 'string' ? req.query['q'].trim() : '';
  if (!rawQ) {
    res.json({ tracks: [] });
    return;
  }
  const query = rawQ.slice(0, 100);

  try {
    const resp = await fetch(
      `${SPOTIFY_API_BASE}/search?type=track&limit=10&q=${encodeURIComponent(query)}`,
      {
        headers: { Authorization: `Bearer ${token}` },
      },
    );
    if (!resp.ok) {
      const msg =
        resp.status === 403
          ? 'Spotify returned 403 Forbidden on search. Check User Management allowlist in your Spotify Developer Dashboard.'
          : 'Spotify search failed';
      res.status(resp.status === 401 ? 401 : resp.status === 403 ? 403 : 400).json({ error: msg });
      return;
    }
    const json = (await resp.json()) as { tracks?: { items?: SpotifyTrackRaw[] } };
    const rawTracks = json.tracks?.items || [];
    const featuresMap = await fetchAudioFeaturesMap(
      token,
      rawTracks.map((t) => t.id).filter((id): id is string => Boolean(id)),
    );
    res.json({ tracks: normalizeTracks(rawTracks, featuresMap) });
  } catch (err) {
    console.error('Spotify search error:', err);
    res.status(500).json({ error: 'Spotify search failed' });
  }
});

// 9b. Currently Playing state on any active Spotify device
app.get('/api/spotify/currently-playing', async (req, res) => {
  const token = await getValidSpotifyTokenFromRequest(req, res);
  if (!token) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  try {
    const resp = await fetch(`${SPOTIFY_API_BASE}/me/player`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const fetchedAtMs = Date.now();

    if (resp.status === 204) {
      res.json({ active: false, isPlaying: false, progressMs: 0, deviceId: null, deviceName: null, track: null });
      return;
    }

    if (!resp.ok) {
      res.status(resp.status === 401 ? 401 : 400).json({ error: 'Failed to read Spotify playback state' });
      return;
    }

    const player = (await resp.json()) as {
      is_playing?: boolean;
      progress_ms?: number | null;
      device?: { id?: string | null; name?: string; type?: string } | null;
      item?: (SpotifyTrackRaw & { type?: string }) | null;
    };

    if (!player.item || !player.item.id || player.item.type === 'episode') {
      res.json({
        active: false,
        isPlaying: false,
        progressMs: 0,
        deviceId: player.device?.id || null,
        deviceName: player.device?.name || null,
        track: null,
      });
      return;
    }

    const featuresMap = await fetchAudioFeaturesMap(token, [player.item.id]);
    const [track] = normalizeTracks([player.item], featuresMap);
    const isPlaying = Boolean(player.is_playing);
    const rawProgress = player.progress_ms ?? 0;
    const adjustedProgress = isPlaying ? rawProgress + Math.max(0, Date.now() - fetchedAtMs) : rawProgress;

    res.setHeader('Cache-Control', 'no-store');
    res.json({
      active: true,
      isPlaying,
      progressMs: adjustedProgress,
      deviceId: player.device?.id || null,
      deviceName: player.device?.name || null,
      track: track || null,
    });
  } catch (err) {
    console.error('Spotify currently-playing error:', err);
    res.status(500).json({ error: 'Failed to read Spotify playback state' });
  }
});

// 10. List available Spotify Connect devices
app.get('/api/spotify/devices', async (req, res) => {
  const token = await getValidSpotifyTokenFromRequest(req, res);
  if (!token) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  try {
    const resp = await fetch(`${SPOTIFY_API_BASE}/me/player/devices`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!resp.ok) {
      res.status(resp.status === 401 ? 401 : 400).json({ error: 'Failed to load Spotify devices' });
      return;
    }
    const json = (await resp.json()) as {
      devices?: Array<{
        id: string | null;
        name: string;
        type: string;
        is_active: boolean;
        is_restricted: boolean;
        volume_percent?: number | null;
      }>;
    };
    const devices = (json.devices || [])
      .filter((d): d is typeof d & { id: string } => Boolean(d.id))
      .map((d) => ({
        id: d.id,
        name: d.name,
        type: d.type,
        isActive: Boolean(d.is_active),
        isRestricted: Boolean(d.is_restricted),
        volumePercent: d.volume_percent ?? null,
      }));
    res.json({ devices });
  } catch (err) {
    console.error('Spotify devices error:', err);
    res.status(500).json({ error: 'Failed to load Spotify devices' });
  }
});

// 10b. Transfer active Spotify playback to a selected device (CSRF protected)
app.put('/api/spotify/transfer', async (req, res) => {
  if (!isAllowedRequestOrigin(req.headers.origin)) {
    res.status(403).json({ error: 'Forbidden origin' });
    return;
  }
  const token = await getValidSpotifyTokenFromRequest(req, res);
  if (!token) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  const body = req.body as { deviceId?: unknown; play?: unknown };
  const deviceId = typeof body?.deviceId === 'string' ? body.deviceId.trim() : '';
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(deviceId)) {
    res.status(400).json({ error: 'Invalid device ID' });
    return;
  }

  try {
    const resp = await fetch(`${SPOTIFY_API_BASE}/me/player`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        device_ids: [deviceId],
        play: Boolean(body?.play),
      }),
    });

    if (!resp.ok && resp.status !== 204) {
      const errText = await resp.text();
      res.status(resp.status === 401 ? 401 : resp.status === 403 ? 403 : 400).json({
        error: errText || 'Failed to transfer Spotify playback',
      });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('Spotify transfer error:', err);
    res.status(500).json({ error: 'Failed to transfer Spotify playback' });
  }
});

// 11. Start/Resume Spotify track on selected or preferred external Connect device (CSRF protected)
app.put('/api/spotify/play', async (req, res) => {
  if (!isAllowedRequestOrigin(req.headers.origin)) {
    res.status(403).json({ error: 'Forbidden origin' });
    return;
  }
  const token = await getValidSpotifyTokenFromRequest(req, res);
  if (!token) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  const body = req.body as {
    deviceId?: unknown;
    browserDeviceId?: unknown;
    preferExternal?: unknown;
    trackUri?: unknown;
    contextUri?: unknown;
    positionMs?: unknown;
  };
  const requestedDeviceId = typeof body?.deviceId === 'string' ? body.deviceId.trim() : '';
  const browserDeviceId = typeof body?.browserDeviceId === 'string' ? body.browserDeviceId.trim() : '';
  const preferExternal = body?.preferExternal !== false;
  const trackUri = typeof body?.trackUri === 'string' ? body.trackUri.trim() : '';
  const contextUri = typeof body?.contextUri === 'string' ? body.contextUri.trim() : '';
  const positionMs =
    typeof body?.positionMs === 'number' && body.positionMs >= 0 ? Math.floor(body.positionMs) : 0;

  const validTrackUri = /^spotify:track:[A-Za-z0-9]{10,40}$/.test(trackUri);
  const validContextUri = /^spotify:playlist:[A-Za-z0-9]{10,40}$/.test(contextUri);

  if (
    (requestedDeviceId && !/^[A-Za-z0-9_-]{8,80}$/.test(requestedDeviceId)) ||
    (browserDeviceId && !/^[A-Za-z0-9_-]{8,80}$/.test(browserDeviceId)) ||
    (!validTrackUri && !validContextUri)
  ) {
    res.status(400).json({ error: 'Invalid device, track URI, or playlist URI' });
    return;
  }

  const startOnDevice = async (targetDeviceId?: string) => {
    const query = targetDeviceId ? `?device_id=${encodeURIComponent(targetDeviceId)}` : '';
    const payload = validContextUri
      ? { context_uri: contextUri }
      : { uris: [trackUri], position_ms: positionMs };
    return fetch(`${SPOTIFY_API_BASE}/me/player/play${query}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
  };

  try {
    let targetDeviceId = requestedDeviceId || undefined;
    let usedDeviceName: string | null = null;
    let isBrowserDevice = Boolean(targetDeviceId && browserDeviceId && targetDeviceId === browserDeviceId);

    // Fetch devices to resolve external speaker/phone/desktop devices first when in auto mode
    const devicesResp = await fetch(`${SPOTIFY_API_BASE}/me/player/devices`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const devicesJson = devicesResp.ok
      ? ((await devicesResp.json()) as {
          devices?: Array<{
            id: string | null;
            name: string;
            type: string;
            is_active: boolean;
            is_restricted: boolean;
          }>;
        })
      : { devices: [] };
    const available = (devicesJson.devices || []).filter(
      (d): d is NonNullable<typeof d> & { id: string } => Boolean(d.id && !d.is_restricted),
    );

    const devicesSeen = (devicesJson.devices || []).map(
      (d) => `${d.name} (${d.type}${d.is_active ? ', active' : ''}${d.is_restricted ? ', restricted' : ''})`,
    );

    if (targetDeviceId) {
      const matched = available.find((d) => d.id === targetDeviceId);
      usedDeviceName = matched?.name || null;
      if (matched?.name === 'Cadence Rhythm Deck') isBrowserDevice = true;
    } else {
      const external = available.filter(
        (d) => d.id !== browserDeviceId && d.name !== 'Cadence Rhythm Deck',
      );
      if (preferExternal) {
        if (external.length === 0 && devicesResp.ok) {
          console.warn(`Spotify play: no external device listed (devices seen: ${devicesSeen.join('; ') || 'none'})`);
          res.status(404).json({
            code: 'NO_ACTIVE_DEVICE',
            error: 'No external Spotify device awake',
            devicesSeen,
          });
          return;
        }
        if (external.length > 0) {
          const preferred =
            external.find((d) => d.is_active) ||
            external.find((d) => ['Speaker', 'CastAudio', 'AVR', 'STB', 'TV'].includes(d.type)) ||
            external.find((d) => d.type === 'Smartphone' || d.type === 'Computer') ||
            external[0];
          targetDeviceId = preferred.id;
          usedDeviceName = preferred.name;
          isBrowserDevice = false;
        }
      } else if (available.length > 0) {
        const preferred =
          available.find((d) => d.is_active) ||
          available.find((d) => d.id === browserDeviceId) ||
          available[0];
        targetDeviceId = preferred.id;
        usedDeviceName = preferred.name;
        isBrowserDevice = preferred.id === browserDeviceId || preferred.name === 'Cadence Rhythm Deck';
      }
    }

    let resp = await startOnDevice(targetDeviceId);

    // If explicitly targeted device failed because Spotify needed another external device, try external fallback
    if (!resp.ok && resp.status !== 204 && !requestedDeviceId && available.length > 0) {
      const pool = preferExternal ? available.filter((d) => d.id !== browserDeviceId && d.name !== 'Cadence Rhythm Deck') : available;
      const fallback = pool.find((d) => d.id !== targetDeviceId);
      if (fallback) {
        targetDeviceId = fallback.id;
        usedDeviceName = fallback.name;
        isBrowserDevice = fallback.id === browserDeviceId || fallback.name === 'Cadence Rhythm Deck';
        resp = await startOnDevice(fallback.id);
      }
    }

    if (!resp.ok && resp.status !== 204) {
      const errText = await resp.text();
      console.warn(`Spotify play failed: HTTP ${resp.status} on ${usedDeviceName || targetDeviceId || 'default device'}: ${errText.slice(0, 200)}`);
      const lower = errText.toLowerCase();
      const code = lower.includes('premium')
        ? 'PREMIUM_REQUIRED'
        : resp.status === 404 || lower.includes('no active device')
          ? 'NO_ACTIVE_DEVICE'
          : 'PLAYBACK_FAILED';
      res.status(resp.status === 401 ? 401 : resp.status === 403 ? 403 : 400).json({
        code,
        error: errText || 'Playback start failed',
        devicesSeen,
      });
      return;
    }

    res.json({
      ok: true,
      deviceId: targetDeviceId || null,
      deviceName: usedDeviceName,
      isBrowserDevice,
    });
  } catch (err) {
    console.error('Spotify play error:', err);
    res.status(500).json({ code: 'PLAYBACK_FAILED', error: 'Playback start failed' });
  }
});

// 12. Pause Spotify playback on active or specified device (CSRF protected)
app.put('/api/spotify/pause', async (req, res) => {
  if (!isAllowedRequestOrigin(req.headers.origin)) {
    res.status(403).json({ error: 'Forbidden origin' });
    return;
  }
  const token = await getValidSpotifyTokenFromRequest(req, res);
  if (!token) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  const body = req.body as { deviceId?: unknown };
  const deviceId = typeof body?.deviceId === 'string' ? body.deviceId.trim() : '';
  const query = /^[A-Za-z0-9_-]{8,80}$/.test(deviceId)
    ? `?device_id=${encodeURIComponent(deviceId)}`
    : '';

  try {
    await fetch(`${SPOTIFY_API_BASE}/me/player/pause${query}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}` },
    });
    res.json({ ok: true });
  } catch {
    res.json({ ok: true });
  }
});

// 13. Skip to next track in active Spotify queue/playlist context (CSRF protected)
app.post('/api/spotify/next', async (req, res) => {
  if (!isAllowedRequestOrigin(req.headers.origin)) {
    res.status(403).json({ error: 'Forbidden origin' });
    return;
  }
  const token = await getValidSpotifyTokenFromRequest(req, res);
  if (!token) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  const body = req.body as { deviceId?: unknown };
  const deviceId = typeof body?.deviceId === 'string' ? body.deviceId.trim() : '';
  const query = /^[A-Za-z0-9_-]{8,80}$/.test(deviceId)
    ? `?device_id=${encodeURIComponent(deviceId)}`
    : '';

  try {
    const resp = await fetch(`${SPOTIFY_API_BASE}/me/player/next${query}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!resp.ok && resp.status !== 204) {
      const errText = await resp.text();
      res.status(resp.status === 401 ? 401 : resp.status === 403 ? 403 : 400).json({
        error: errText || 'Could not skip to next Spotify track',
      });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('Spotify next track error:', err);
    res.status(500).json({ error: 'Could not skip to next Spotify track' });
  }
});

async function startServer() {
  const port = Number(process.env['PORT'] || 3000);
  if (process.env['NODE_ENV'] !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve('dist');
    app.use(express.static(distPath));
    app.get(/.*/, (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`Cadence server listening on http://0.0.0.0:${port}`);
  });
}

startServer();
