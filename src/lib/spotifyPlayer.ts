import type { TrackItem } from '../types/game';

interface SdkTrackPayload {
  id?: string | null;
  uri?: string | null;
  name?: string | null;
  duration_ms?: number | null;
  artists?: Array<{ name?: string | null }>;
  album?: { name?: string | null; images?: Array<{ url?: string | null }> };
}

interface SpotifyWebPlayerInstance {
  connect: () => Promise<boolean>;
  disconnect: () => void;
  pause: () => Promise<void>;
  resume: () => Promise<void>;
  addListener: (event: string, cb: (payload: unknown) => void) => boolean;
  getCurrentState: () => Promise<{
    paused: boolean;
    position: number;
    duration: number;
    track_window?: {
      current_track?: SdkTrackPayload | null;
      next_tracks?: SdkTrackPayload[];
    };
  } | null>;
  setVolume: (vol: number) => Promise<void>;
}

declare global {
  interface Window {
    Spotify?: {
      Player: new (options: {
        name: string;
        getOAuthToken: (cb: (token: string) => void) => void;
        volume?: number;
      }) => SpotifyWebPlayerInstance;
    };
    onSpotifyWebPlaybackSDKReady?: () => void;
  }
}

function mapSdkTrack(t?: SdkTrackPayload | null): TrackItem | null {
  if (!t?.id || !t?.name) return null;
  return {
    id: t.id,
    uri: t.uri || `spotify:track:${t.id}`,
    name: t.name,
    artist: (t.artists || [])
      .map((a) => a.name)
      .filter(Boolean)
      .join(', ') || 'Unknown Artist',
    album: t.album?.name || '',
    albumArt: t.album?.images?.[0]?.url || '',
    durationMs: t.duration_ms || 180_000,
    previewUrl: null,
    popularity: 50,
    explicit: false,
    bpm: null,
    energy: null,
    danceability: null,
    source: 'spotify',
  };
}

class SpotifySdkManager {
  private player: SpotifyWebPlayerInstance | null = null;
  private deviceId: string | null = null;
  private ready = false;
  private initPromise: Promise<string | null> | null = null;

  // Interpolated playback clock
  private lastKnownPositionMs = 0;
  private lastSyncPerfMs = 0;
  private isPaused = true;
  private expectedTrackId: string | null = null;
  private expectedDurationMs = 0;
  private highestPositionMs = 0;
  private endedFiredForCurrentTrack = false;
  private trackEndHandler: ((info: { nextTrack: TrackItem | null }) => void) | null = null;

  public getDeviceId(): string | null {
    return this.deviceId;
  }

  public isReady(): boolean {
    return this.ready && Boolean(this.deviceId);
  }

  public setTrackEndHandler(handler: ((info: { nextTrack: TrackItem | null }) => void) | null): void {
    this.trackEndHandler = handler;
  }

  public setExpectedTrack(trackId: string | null, durationMs = 0): void {
    this.expectedTrackId = trackId;
    this.expectedDurationMs = durationMs;
    this.highestPositionMs = 0;
    this.endedFiredForCurrentTrack = false;
  }

  public async init(): Promise<string | null> {
    if (this.ready && this.deviceId) return this.deviceId;
    if (this.initPromise) return this.initPromise;

    this.initPromise = new Promise<string | null>((resolve) => {
      const bootPlayer = () => {
        if (!window.Spotify) {
          resolve(null);
          return;
        }
        if (this.player) {
          resolve(this.deviceId);
          return;
        }

        const player = new window.Spotify.Player({
          name: 'Cadence Rhythm Deck',
          volume: 0.85,
          getOAuthToken: async (cb) => {
            try {
              const resp = await fetch('/api/spotify/token', { credentials: 'include' });
              if (!resp.ok) return;
              const data = (await resp.json()) as { accessToken?: string };
              if (data.accessToken) cb(data.accessToken);
            } catch {
              // Token fetch error handled gracefully
            }
          },
        });

        let settled = false;
        const finish = (id: string | null) => {
          if (!settled) {
            settled = true;
            resolve(id);
          }
        };

        player.addListener('ready', (payload) => {
          const { device_id } = (payload as { device_id?: string }) || {};
          this.deviceId = device_id || null;
          this.ready = Boolean(this.deviceId);
          finish(this.deviceId);
        });

        player.addListener('not_ready', () => {
          this.ready = false;
        });

        player.addListener('initialization_error', () => finish(null));
        player.addListener('authentication_error', () => finish(null));
        player.addListener('account_error', () => finish(null));

        player.addListener('player_state_changed', (payload) => {
          const state = payload as {
            paused?: boolean;
            position?: number;
            duration?: number;
            track_window?: {
              current_track?: SdkTrackPayload | null;
              next_tracks?: SdkTrackPayload[];
            };
          } | null;
          if (!state) return;

          const currentTrack = state.track_window?.current_track ?? null;
          const nextTrack = state.track_window?.next_tracks?.[0] ?? null;
          const pos = state.position ?? 0;
          const paused = Boolean(state.paused);
          const duration = state.duration || currentTrack?.duration_ms || this.expectedDurationMs;

          if (!this.expectedTrackId && currentTrack?.id && !paused) {
            this.expectedTrackId = currentTrack.id;
            if (duration > 0) this.expectedDurationMs = duration;
          }

          // Case 1: Spotify SDK auto-advanced to the next track in a playlist/queue
          if (this.expectedTrackId && currentTrack?.id && currentTrack.id !== this.expectedTrackId) {
            this.lastKnownPositionMs = Math.max(this.highestPositionMs, this.expectedDurationMs || 0);
            this.lastSyncPerfMs = performance.now();
            this.isPaused = true;
            if (!this.endedFiredForCurrentTrack) {
              this.endedFiredForCurrentTrack = true;
              this.trackEndHandler?.({ nextTrack: mapSdkTrack(currentTrack) });
            }
            return;
          }

          // Case 2: Track finished and Spotify SDK rewound to 0 in paused state
          if (
            paused &&
            pos <= 250 &&
            this.highestPositionMs > 5000 &&
            (this.expectedDurationMs <= 0 || this.highestPositionMs >= this.expectedDurationMs - 5000)
          ) {
            this.lastKnownPositionMs = Math.max(this.highestPositionMs, this.expectedDurationMs || 0);
            this.lastSyncPerfMs = performance.now();
            this.isPaused = true;
            if (!this.endedFiredForCurrentTrack) {
              this.endedFiredForCurrentTrack = true;
              this.trackEndHandler?.({ nextTrack: mapSdkTrack(nextTrack) });
            }
            return;
          }

          this.isPaused = paused;
          this.lastKnownPositionMs = pos;
          this.lastSyncPerfMs = performance.now();
          if (pos > this.highestPositionMs) {
            this.highestPositionMs = pos;
          }
          if (duration > 0 && this.expectedDurationMs <= 0) {
            this.expectedDurationMs = duration;
          }
        });

        this.player = player;
        void player.connect().then((ok) => {
          if (!ok) finish(null);
        });

        window.setTimeout(() => finish(this.deviceId), 5500);
      };

      if (window.Spotify) {
        bootPlayer();
        return;
      }

      window.onSpotifyWebPlaybackSDKReady = bootPlayer;
      const existingScript = document.querySelector('script[src="https://sdk.scdn.co/spotify-player.js"]');
      if (!existingScript) {
        const script = document.createElement('script');
        script.src = 'https://sdk.scdn.co/spotify-player.js';
        script.async = true;
        script.onerror = () => resolve(null);
        document.body.appendChild(script);
      }
    });

    // If Spotify's script never loads (blocked network, offline), do not leave the caller waiting forever.
    const id = await Promise.race([
      this.initPromise,
      new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 9000)),
    ]);
    if (!id) this.initPromise = null;
    return id;
  }

  public async playTrack(trackUri: string, positionMs = 0, durationMs = 0): Promise<boolean> {
    const deviceId = await this.init();
    if (!deviceId) return false;

    const match = /^spotify:track:([A-Za-z0-9]+)$/.exec(trackUri);
    this.expectedTrackId = match ? match[1] : null;
    this.expectedDurationMs = durationMs;
    this.highestPositionMs = positionMs;
    this.endedFiredForCurrentTrack = false;

    try {
      const resp = await fetch('/api/spotify/play', {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId, trackUri, positionMs }),
      });
      if (!resp.ok) return false;
      this.lastKnownPositionMs = positionMs;
      this.lastSyncPerfMs = performance.now();
      this.isPaused = false;
      return true;
    } catch {
      return false;
    }
  }

  public async playContext(contextUri: string): Promise<boolean> {
    const deviceId = await this.init();
    if (!deviceId) return false;

    this.expectedTrackId = null;
    this.expectedDurationMs = 0;
    this.highestPositionMs = 0;
    this.endedFiredForCurrentTrack = false;

    try {
      const resp = await fetch('/api/spotify/play', {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId, contextUri }),
      });
      if (!resp.ok) return false;
      this.lastKnownPositionMs = 0;
      this.lastSyncPerfMs = performance.now();
      this.isPaused = false;
      return true;
    } catch {
      return false;
    }
  }

  public async pause(force = false): Promise<void> {
    if (!force && this.isPaused) return;
    this.lastKnownPositionMs = this.getInterpolatedPositionMs();
    this.isPaused = true;
    if (this.player) {
      void this.player.pause().catch(() => {});
    }
    if (!this.deviceId) return;
    try {
      await fetch('/api/spotify/pause', {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: this.deviceId }),
      });
    } catch {
      // Ignore pause errors
    }
  }

  public syncClock(positionMs: number, paused: boolean, trackId?: string | null, durationMs = 0): void {
    this.lastKnownPositionMs = positionMs;
    this.lastSyncPerfMs = performance.now();
    this.isPaused = paused;
    this.highestPositionMs = positionMs;
    this.endedFiredForCurrentTrack = false;
    if (trackId !== undefined) this.expectedTrackId = trackId;
    if (durationMs > 0) this.expectedDurationMs = durationMs;
  }

  public async setMuted(muted: boolean): Promise<void> {
    if (!this.player) return;
    try {
      await this.player.setVolume(muted ? 0 : 0.85);
    } catch {
      // Ignore volume error
    }
  }

  public getInterpolatedPositionMs(): number {
    if (this.isPaused) return this.lastKnownPositionMs;
    return this.lastKnownPositionMs + (performance.now() - this.lastSyncPerfMs);
  }

  public resetClock(): void {
    this.lastKnownPositionMs = 0;
    this.lastSyncPerfMs = performance.now();
    this.isPaused = true;
    this.expectedTrackId = null;
    this.expectedDurationMs = 0;
    this.highestPositionMs = 0;
    this.endedFiredForCurrentTrack = false;
  }

  public disconnect(): void {
    if (this.player) {
      this.player.disconnect();
      this.player = null;
    }
    this.deviceId = null;
    this.ready = false;
    this.initPromise = null;
  }

  public async reconnect(): Promise<string | null> {
    this.disconnect();
    return this.init();
  }
}

export const spotifySdk = new SpotifySdkManager();
