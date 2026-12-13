import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Check,
  ChevronLeft,
  Copy,
  Disc3,
  ExternalLink,
  HelpCircle,
  LogOut,
  Pause,
  Play,
  Radio,
  RefreshCw,
  RotateCcw,
  Search,
  SkipForward,
  SlidersHorizontal,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { CadenceLogo } from './components/CadenceLogo';
import { HomeStageArt } from './components/HomeStageArt';
import { RhythmCanvas } from './components/RhythmCanvas';
import { SpotifyConnectButton } from './components/SpotifyConnectButton';
import { audioEngine } from './lib/audioEngine';
import {
  calculateRank,
  generateBeatmap,
  loadBestScores,
  resolveEffectiveBpm,
  saveBestScore,
} from './lib/beatmap';
import { spotifySdk } from './lib/spotifyPlayer';
import type {
  BeatNote,
  BestScoreRecord,
  CurrentlyPlayingState,
  Difficulty,
  GameState,
  HudSnapshot,
  PlaybackMode,
  PlaylistSummary,
  RunStats,
  SpotifyDevice,
  SpotifyUser,
  TileStyle,
  TrackItem,
} from './types/game';

const STAGE_BACKDROP = '/src/assets/images/stage_backdrop_1796907112769.jpg';
const VINYL_FALLBACK = '/src/assets/images/vinyl_emblem_1796907113721.jpg';

type DeckTab = 'top' | 'recent' | 'saved' | 'playlists' | 'search';
type PlaylistFlowMode = 'auto_countdown' | 'auto_instant' | 'pause_manual';

// Settings are remembered on each device, so a refresh does not reset them.
function readSaved<T>(key: string, fallback: T, isValid: (value: unknown) => value is T): T {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return fallback;
    const value: unknown = JSON.parse(raw);
    return isValid(value) ? value : fallback;
  } catch {
    return fallback;
  }
}

function writeSaved(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // storage unavailable (private mode): the setting just will not be remembered
  }
}

const SPEED_CHOICES = [0.75, 1, 1.25, 1.5, 2] as const;
type SpeedChoice = (typeof SPEED_CHOICES)[number];
const FLOW_CHOICES: PlaylistFlowMode[] = ['auto_countdown', 'auto_instant', 'pause_manual'];
const TILE_STYLE_CHOICES: TileStyle[] = ['arcade', 'crystal', 'comic'];

function AnimatedScore({ value }: { value: number }) {
  const [display, setDisplay] = useState(0);
  useEffect(() => {
    let rafId = 0;
    const start = performance.now();
    const duration = 680;
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      setDisplay(Math.round(value * eased));
      if (t < 1) rafId = window.requestAnimationFrame(step);
    };
    rafId = window.requestAnimationFrame(step);
    return () => window.cancelAnimationFrame(rafId);
  }, [value]);
  return <>{display.toLocaleString()}</>;
}

function LiveEqBars({ active = true }: { active?: boolean }) {
  return (
    <span className="inline-flex h-3.5 items-end gap-[2px]" aria-hidden="true">
      {[0, 140, 280].map((delay, idx) => (
        <span
          key={idx}
          className={`w-[2.5px] rounded-sm bg-[#1DB954] ${active ? 'cadence-eq-bar' : ''}`}
          style={{
            height: idx === 1 ? '100%' : idx === 0 ? '70%' : '82%',
            transformOrigin: 'bottom',
            animationDelay: `${delay}ms`,
            opacity: active ? 1 : 0.45,
          }}
        />
      ))}
    </span>
  );
}

// What Spotify answered when it refused to play, in one short line.
function explainPlayFailure(data: { code?: string; error?: string; devicesSeen?: string[] }): string {
  let said = '';
  try {
    const parsed = JSON.parse(data.error || '{}') as { error?: { message?: string; reason?: string } };
    said = parsed.error?.message || parsed.error?.reason || '';
  } catch {
    said = typeof data.error === 'string' ? data.error.slice(0, 120) : '';
  }
  const seen = data.devicesSeen && data.devicesSeen.length > 0 ? data.devicesSeen.join(', ') : 'no devices';
  return `Spotify said: ${said || data.code || 'it could not start playback'}. Devices it can see: ${seen}.`;
}

// The Spotify device the game last played on successfully: tried first when no device is listed.
const LAST_DEVICE_KEY = 'cadence.lastDevice';

function formatMs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

// Phones and tablets cannot play sound through Spotify's browser player, so there the game only uses the Spotify app.
const IS_TOUCH_DEVICE =
  typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches === true;

function getGrooveLabel(groove: number): string {
  if (groove >= 80) return 'LOCKED IN';
  if (groove >= 45) return 'STEADY';
  if (groove >= 20) return 'SHAKY';
  return 'RECOVERY';
}

export default function App() {
  const [gameState, setGameState] = useState<GameState>('TITLE');
  const [difficulty, setDifficulty] = useState<Difficulty>(() =>
    readSaved<Difficulty>('cadence.difficulty', 'easy', (v): v is Difficulty => v === 'easy' || v === 'normal' || v === 'hard'),
  );
  const [speedScale, setSpeedScale] = useState<SpeedChoice>(() =>
    readSaved<SpeedChoice>('cadence.speed', 1, (v): v is SpeedChoice => (SPEED_CHOICES as readonly unknown[]).includes(v)),
  );
  const [hitFxForSpotify, setHitFxForSpotify] = useState(false);
  // Tap-the-tile controls: on by default for touch screens, off for a keyboard PC. Remembered per device.
  const [tapTiles, setTapTiles] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem('cadence.tapTiles');
      if (saved === '1') return true;
      if (saved === '0') return false;
    } catch {
      // storage unavailable: fall through to the device default
    }
    return typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches === true;
  });
  // Key pads make no sense on a touch screen, so phones and tablets always use tap tiles.
  const tapTilesActive = IS_TOUCH_DEVICE ? true : tapTiles;
  const chooseTapTiles = (value: boolean) => {
    setTapTiles(value);
    try {
      window.localStorage.setItem('cadence.tapTiles', value ? '1' : '0');
    } catch {
      // ignore
    }
  };
  const [muted, setMuted] = useState(false);
  const [offsetMs, setOffsetMs] = useState<number>(() =>
    readSaved<number>('cadence.offset', 0, (v): v is number => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 150),
  );

  // Spotify Auth & Library State
  const [authChecked, setAuthChecked] = useState(false);
  const [oauthConfigured, setOauthConfigured] = useState(false);
  const [connected, setConnected] = useState(false);
  const [spotifyUser, setSpotifyUser] = useState<SpotifyUser | null>(null);
  const [sdkReady, setSdkReady] = useState(false);
  const [devices, setDevices] = useState<SpotifyDevice[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('auto');
  const [devicesLoading, setDevicesLoading] = useState(false);
  const [audioSyncing, setAudioSyncing] = useState(false);
  const [syncingLive, setSyncingLive] = useState(false);

  const [topTracks, setTopTracks] = useState<TrackItem[]>([]);
  const [recentTracks, setRecentTracks] = useState<TrackItem[]>([]);
  const [savedTracks, setSavedTracks] = useState<TrackItem[]>([]);
  const [playlists, setPlaylists] = useState<PlaylistSummary[]>([]);
  const [recentPlaylists, setRecentPlaylists] = useState<PlaylistSummary[]>([]);
  const [activePlaylist, setActivePlaylist] = useState<PlaylistSummary | null>(null);
  const [playlistTracks, setPlaylistTracks] = useState<TrackItem[]>([]);
  const [startingPlaylistId, setStartingPlaylistId] = useState<string | null>(null);
  const [playlistNote, setPlaylistNote] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<TrackItem[]>([]);
  const [libraryLoading, setLibraryLoading] = useState(false);
  const [libraryError, setLibraryError] = useState<string | null>(null);

  const [deckTab, setDeckTab] = useState<DeckTab>('top');
  const [selectedTrack, setSelectedTrack] = useState<TrackItem | null>(null);
  const [playQueue, setPlayQueue] = useState<TrackItem[]>([]);
  const [playlistFlowMode, setPlaylistFlowMode] = useState<PlaylistFlowMode>(() =>
    readSaved<PlaylistFlowMode>('cadence.flow', 'auto_countdown', (v): v is PlaylistFlowMode => FLOW_CHOICES.includes(v as PlaylistFlowMode)),
  );
  const [tileStyle, setTileStyle] = useState<TileStyle>(() =>
    readSaved<TileStyle>('cadence.tileStyle', 'arcade', (v): v is TileStyle => TILE_STYLE_CHOICES.includes(v as TileStyle)),
  );
  useEffect(() => writeSaved('cadence.difficulty', difficulty), [difficulty]);
  useEffect(() => writeSaved('cadence.speed', speedScale), [speedScale]);
  useEffect(() => writeSaved('cadence.offset', offsetMs), [offsetMs]);
  useEffect(() => writeSaved('cadence.flow', playlistFlowMode), [playlistFlowMode]);
  useEffect(() => writeSaved('cadence.tileStyle', tileStyle), [tileStyle]);
  const [autoNextCountdown, setAutoNextCountdown] = useState<number | null>(null);
  const [pendingSpotifyNextTrack, setPendingSpotifyNextTrack] = useState<TrackItem | null>(null);
  const [advancingNext, setAdvancingNext] = useState(false);
  const [bestScores, setBestScores] = useState<Record<string, BestScoreRecord>>(() => loadBestScores());

  // Setup modal & Calibration popover
  const [showSetupModal, setShowSetupModal] = useState(false);
  const [copiedCallback, setCopiedCallback] = useState(false);

  // Active gameplay state
  const [activeNotes, setActiveNotes] = useState<BeatNote[]>([]);
  const [activeBpm, setActiveBpm] = useState(120);
  const [activeTotalMs, setActiveTotalMs] = useState(72_000);
  const [playbackMode, setPlaybackMode] = useState<PlaybackMode>('spotify_sdk');
  const [playbackNotice, setPlaybackNotice] = useState<string | null>(null);
  // Phones: shown when no Spotify app is awake, instead of starting a silent game.
  const [needSpotifyApp, setNeedSpotifyApp] = useState(false);
  // What Spotify answered when it could not start the song, shown in the prompt so the cause is visible.
  const [spotifyReason, setSpotifyReason] = useState<string | null>(null);
  // Settings rows are folded away on phones so the track list is not buried; always visible on large screens.
  const [showSettings, setShowSettings] = useState(false);
  // Resume could not wake the Spotify app (it went to sleep while paused).
  const [resumeProblem, setResumeProblem] = useState(false);
  const [resumeReason, setResumeReason] = useState<string | null>(null);
  const allowSilentRef = useRef(false);
  const lastStartRef = useRef<{ track: TrackItem; diff: Difficulty; queue?: TrackItem[] } | null>(null);
  const [hud, setHud] = useState<HudSnapshot>({
    score: 0,
    combo: 0,
    maxCombo: 0,
    accuracy: 100,
    groove: 80,
    elapsedMs: 0,
    totalMs: 72_000,
    perfect: 0,
    great: 0,
    good: 0,
    miss: 0,
    lastJudgment: null,
  });
  const [runStats, setRunStats] = useState<RunStats | null>(null);

  const [currentlyPlaying, setCurrentlyPlaying] = useState<CurrentlyPlayingState | null>(null);
  const liveSyncRef = useRef({
    progressMs: 0,
    syncPerfMs: 0,
    isPlaying: false,
    trackId: '',
    deviceId: null as string | null,
    graceUntilPerfMs: 0,
  });
  const playbackModeRef = useRef<PlaybackMode>('spotify_sdk');
  playbackModeRef.current = playbackMode;
  const gameStateRef = useRef<GameState>('TITLE');
  gameStateRef.current = gameState;
  const difficultyRef = useRef<Difficulty>('easy');
  difficultyRef.current = difficulty;
  const activeTotalMsRef = useRef(activeTotalMs);
  activeTotalMsRef.current = activeTotalMs;
  const playlistFlowModeRef = useRef<PlaylistFlowMode>(playlistFlowMode);
  playlistFlowModeRef.current = playlistFlowMode;
  const selectedTrackRef = useRef<TrackItem | null>(null);
  selectedTrackRef.current = selectedTrack;
  const latestHudRef = useRef<HudSnapshot>(hud);
  latestHudRef.current = hud;
  const finishingRef = useRef(false);
  const startLiveSyncedTrackRef = useRef<
    ((cp: CurrentlyPlayingState, diff: Difficulty, opts?: { skipFetch?: boolean }) => Promise<void>) | null
  >(null);
  const handleFinishRef = useRef<
    ((finalSnap: HudSnapshot, opts?: { nextTrackOverride?: TrackItem | null }) => void) | null
  >(null);

  const callbackUrl =
    typeof window !== 'undefined' ? `${window.location.origin}/auth/callback` : '/auth/callback';

  const loadSpotifySession = useCallback(async () => {
    setLibraryLoading(true);
    setLibraryError(null);
    try {
      const [meRes, libRes] = await Promise.all([
        fetch('/api/spotify/me', { credentials: 'include' }),
        fetch('/api/spotify/library', { credentials: 'include' }),
      ]);

      if (!meRes.ok) {
        setConnected(false);
        setSpotifyUser(null);
        setLibraryLoading(false);
        return;
      }

      const user = (await meRes.json()) as SpotifyUser;
      setSpotifyUser(user);
      setConnected(true);

      if (libRes.ok) {
        const lib = (await libRes.json()) as {
          topTracks: TrackItem[];
          savedTracks: TrackItem[];
          recentTracks?: TrackItem[];
          playlists: PlaylistSummary[];
          recentPlaylists?: PlaylistSummary[];
          warning?: string | null;
        };
        const nextTop = lib.topTracks || [];
        const nextSaved = lib.savedTracks || [];
        const nextRecent = lib.recentTracks || [];
        const nextPlaylists = lib.playlists || [];
        const nextRecentPlaylists = lib.recentPlaylists || [];

        setTopTracks(nextTop);
        setSavedTracks(nextSaved);
        setRecentTracks(nextRecent);
        setPlaylists(nextPlaylists);
        setRecentPlaylists(nextRecentPlaylists);
        if (lib.warning) {
          setLibraryError(lib.warning);
        }

        if (nextTop.length > 0) {
          setDeckTab('top');
          setSelectedTrack(nextTop[0]);
        } else if (nextRecent.length > 0) {
          setDeckTab('recent');
          setSelectedTrack(nextRecent[0]);
        } else if (nextSaved.length > 0) {
          setDeckTab('saved');
          setSelectedTrack(nextSaved[0]);
        } else if (nextPlaylists.length > 0 || nextRecentPlaylists.length > 0) {
          setDeckTab('playlists');
        } else {
          setDeckTab('top');
        }
      } else {
        setLibraryError('Connected to Spotify, but your library could not be fetched.');
      }

      if (user.product !== 'free' && !IS_TOUCH_DEVICE) {
        void spotifySdk.init().then((id) => {
          setSdkReady(Boolean(id));
          void fetch('/api/spotify/devices', { credentials: 'include' })
            .then((r) => (r.ok ? r.json() : null))
            .then((d: { devices?: SpotifyDevice[] } | null) => {
              if (d?.devices) setDevices(d.devices);
            })
            .catch(() => {});
        });
      }
      void fetch('/api/spotify/devices', { credentials: 'include' })
        .then((r) => (r.ok ? r.json() : null))
        .then((d: { devices?: SpotifyDevice[] } | null) => {
          if (d?.devices) setDevices(d.devices);
        })
        .catch(() => {});
    } catch {
      setLibraryError('Unable to reach Spotify API proxy.');
    } finally {
      setLibraryLoading(false);
    }
  }, []);

  const fetchDevices = useCallback(async () => {
    setDevicesLoading(true);
    try {
      const resp = await fetch('/api/spotify/devices', { credentials: 'include' });
      if (!resp.ok) return;
      const data = (await resp.json()) as { devices?: SpotifyDevice[] };
      const list = data.devices || [];
      setDevices(list);
      setSelectedDeviceId((prev) => {
        if (prev === 'auto') return prev;
        return list.some((d) => d.id === prev) ? prev : 'auto';
      });
    } catch {
      // Ignore transient device fetch errors
    } finally {
      setDevicesLoading(false);
    }
  }, []);

  const fetchCurrentlyPlaying = useCallback(async () => {
    try {
      const reqStart = performance.now();
      const resp = await fetch('/api/spotify/currently-playing', { credentials: 'include' });
      if (!resp.ok) return;
      const data = (await resp.json()) as CurrentlyPlayingState;
      const reqEnd = performance.now();
      const rttCompMs = data.isPlaying ? Math.min(350, Math.round((reqEnd - reqStart) * 0.5)) : 0;
      const reportedMs = data.progressMs + rttCompMs;

      setCurrentlyPlaying(data);
      if (data.active && data.track) {
        setSelectedTrack((prev) => prev ?? data.track);
      }

      if (playbackModeRef.current === 'live_spotify_sync' && gameStateRef.current === 'PLAYING') {
        const inGrace = performance.now() < liveSyncRef.current.graceUntilPerfMs;
        const localPos = liveSyncRef.current.isPlaying
          ? liveSyncRef.current.progressMs + (performance.now() - liveSyncRef.current.syncPerfMs)
          : liveSyncRef.current.progressMs;
        const nearTrackEnd = localPos >= Math.max(5000, activeTotalMsRef.current - 5000);

        if (!data.active || !data.track) {
          if (!inGrace) {
            liveSyncRef.current.isPlaying = false;
            if (nearTrackEnd && handleFinishRef.current) {
              handleFinishRef.current(latestHudRef.current);
              return;
            }
            setPlaybackNotice('Spotify playback paused or inactive');
          }
          return;
        }
        if (data.deviceId) {
          liveSyncRef.current.deviceId = data.deviceId;
        }
        if (data.track.id !== liveSyncRef.current.trackId) {
          if (!inGrace) {
            if (
              data.isPlaying &&
              playlistFlowModeRef.current === 'auto_instant' &&
              startLiveSyncedTrackRef.current
            ) {
              if (selectedTrackRef.current) {
                const rank = calculateRank(latestHudRef.current.accuracy);
                saveBestScore(
                  selectedTrackRef.current.id,
                  difficultyRef.current,
                  latestHudRef.current.score,
                  latestHudRef.current.accuracy,
                  rank,
                );
                setBestScores(loadBestScores());
              }
              void startLiveSyncedTrackRef.current(data, difficultyRef.current, { skipFetch: true });
            } else if (handleFinishRef.current) {
              handleFinishRef.current(latestHudRef.current, { nextTrackOverride: data.track });
            }
          }
          return;
        }
        if (!data.isPlaying) {
          if (!inGrace) {
            if (data.progressMs <= 500 && nearTrackEnd && handleFinishRef.current) {
              handleFinishRef.current(latestHudRef.current);
              return;
            }
            liveSyncRef.current.isPlaying = false;
            liveSyncRef.current.progressMs = data.progressMs;
            liveSyncRef.current.syncPerfMs = performance.now();
            setPlaybackNotice(`Paused on ${data.deviceName || 'Spotify'}`);
          }
        } else {
          const diffMs = reportedMs - localPos;
          const absDiff = Math.abs(diffMs);
          if (!liveSyncRef.current.isPlaying || absDiff > 1400) {
            liveSyncRef.current.progressMs = reportedMs;
            liveSyncRef.current.syncPerfMs = performance.now();
          } else if (absDiff > 220) {
            // Smoothly nudge toward Spotify's clock without jarring tile jumps
            liveSyncRef.current.progressMs = localPos + diffMs * 0.45;
            liveSyncRef.current.syncPerfMs = performance.now();
          }
          liveSyncRef.current.isPlaying = true;
          setPlaybackNotice(`Synced live with ${data.deviceName || 'Spotify'}`);
        }
      }
    } catch {
      // Ignore transient polling errors
    }
  }, []);

  useEffect(() => {
    let active = true;
    fetch('/api/auth/status', { credentials: 'include' })
      .then((res) => res.json())
      .then((data: { connected?: boolean; configured?: boolean }) => {
        if (!active) return;
        setOauthConfigured(Boolean(data.configured));
        setConnected(Boolean(data.connected));
        setAuthChecked(true);
        if (data.connected) {
          void loadSpotifySession();
          void fetchCurrentlyPlaying();
        }
      })
      .catch(() => {
        if (active) setAuthChecked(true);
      });
    return () => {
      active = false;
    };
  }, [fetchCurrentlyPlaying, loadSpotifySession]);

  useEffect(() => {
    if (!connected) return;
    if (gameState !== 'TITLE' && !(gameState === 'PLAYING' && playbackMode === 'live_spotify_sync')) {
      return;
    }
    const intervalMs = gameState === 'PLAYING' ? 1500 : 3500;
    const timer = window.setInterval(() => {
      void fetchCurrentlyPlaying();
    }, intervalMs);

    const onFocus = () => {
      if (gameState === 'TITLE') {
        void fetchDevices();
        void fetchCurrentlyPlaying();
      }
    };
    window.addEventListener('focus', onFocus);

    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [connected, fetchCurrentlyPlaying, fetchDevices, gameState, playbackMode]);

  const handleDisconnect = async () => {
    try {
      await fetch('/api/auth/logout', { method: 'POST', credentials: 'include' });
    } catch {
      // Ignore logout network errors
    }
    spotifySdk.disconnect();
    setConnected(false);
    setSpotifyUser(null);
    setSdkReady(false);
    setDevices([]);
    setSelectedDeviceId('auto');
    setTopTracks([]);
    setRecentTracks([]);
    setSavedTracks([]);
    setPlaylists([]);
    setRecentPlaylists([]);
    setActivePlaylist(null);
    setPlaylistTracks([]);
    setSearchResults([]);
    setCurrentlyPlaying(null);
    setLibraryError(null);
    setDeckTab('top');
    setSelectedTrack(null);
    setPlayQueue([]);
    setAutoNextCountdown(null);
  };

  const handleSelectDevice = async (nextId: string) => {
    setSelectedDeviceId(nextId);
    if (!connected) return;

    const browserId = spotifySdk.getDeviceId();
    let targetId = nextId;
    if (nextId === 'auto') {
      const external =
        devices.find(
          (d) => d.id !== browserId && d.name !== 'Cadence Rhythm Deck' && d.isActive,
        ) ||
        devices.find((d) => d.id !== browserId && d.name !== 'Cadence Rhythm Deck');
      if (!external) return;
      targetId = external.id;
    }

    if (currentlyPlaying?.active) {
      try {
        await fetch('/api/spotify/transfer', {
          method: 'PUT',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            deviceId: targetId,
            play: Boolean(currentlyPlaying.isPlaying),
          }),
        });
        window.setTimeout(() => {
          void fetchCurrentlyPlaying();
          void fetchDevices();
        }, 650);
      } catch {
        // Ignore transfer failure; next Play will target selectedDeviceId
      }
    }
  };

  const handleResyncBrowserAudio = async () => {
    setAudioSyncing(true);
    try {
      audioEngine.refreshOutput();
      if (spotifyUser?.product !== 'free') {
        const id = await spotifySdk.reconnect();
        setSdkReady(Boolean(id));
      }
      await fetchDevices();
    } finally {
      setAudioSyncing(false);
    }
  };

  const handleOpenPlaylist = async (playlist: PlaylistSummary) => {
    setActivePlaylist(playlist);
    setPlaylistTracks([]);
    setLibraryLoading(true);
    setLibraryError(null);
    setPlaylistNote(null);
    try {
      const resp = await fetch(`/api/spotify/playlists/${encodeURIComponent(playlist.id)}/tracks`, {
        credentials: 'include',
      });
      const data = (await resp.json()) as { tracks?: TrackItem[]; error?: string };
      if (resp.ok) {
        const tracks = data.tracks || [];
        if (tracks.length > 0) {
          setPlaylistTracks(tracks);
        } else if (playlist.fallbackTracks && playlist.fallbackTracks.length > 0) {
          setPlaylistTracks(playlist.fallbackTracks);
          setPlaylistNote('Showing your recently played tracks from this playlist.');
        } else {
          setPlaylistTracks([]);
        }
      } else if (playlist.fallbackTracks && playlist.fallbackTracks.length > 0) {
        setPlaylistTracks(playlist.fallbackTracks);
        setPlaylistNote(
          'Spotify restricts reading unowned playlist tracklists in Development Mode — showing your recently played songs here. Tap Play Playlist to stream the full playlist on Spotify.',
        );
      } else {
        setPlaylistTracks([]);
        if (data.error) setLibraryError(data.error);
      }
    } catch {
      if (playlist.fallbackTracks && playlist.fallbackTracks.length > 0) {
        setPlaylistTracks(playlist.fallbackTracks);
        setPlaylistNote('Showing your recently played tracks from this playlist.');
      } else {
        setPlaylistTracks([]);
        setLibraryError('Failed to load playlist tracks.');
      }
    } finally {
      setLibraryLoading(false);
    }
  };

  const handlePlayPlaylist = async (playlist: PlaylistSummary) => {
    if (!connected || startingPlaylistId) return;
    setStartingPlaylistId(playlist.id);
    setLibraryError(null);
    try {
      let tracks: TrackItem[] =
        activePlaylist?.id === playlist.id && playlistTracks.length > 0 ? playlistTracks : [];

      if (tracks.length === 0) {
        const resp = await fetch(`/api/spotify/playlists/${encodeURIComponent(playlist.id)}/tracks`, {
          credentials: 'include',
        });
        if (resp.ok) {
          const data = (await resp.json()) as { tracks?: TrackItem[] };
          tracks = data.tracks || [];
          if (activePlaylist?.id === playlist.id && tracks.length > 0) {
            setPlaylistTracks(tracks);
          }
        }
      }

      if (tracks.length > 0) {
        await startTrack(tracks[0], difficulty, tracks);
        return;
      }

      // If Spotify restricted reading tracks (403 on editorial/unowned playlists), play playlist context directly on Spotify
      const contextUri = `spotify:playlist:${playlist.id}`;
      const browserId = spotifySdk.getDeviceId();
      let contextStarted = false;
      let startedInBrowser = false;

      if (spotifyUser?.product !== 'free') {
        if (browserId && selectedDeviceId === browserId) {
          contextStarted = await spotifySdk.playContext(contextUri);
          startedInBrowser = contextStarted;
        } else {
          const targetId = selectedDeviceId !== 'auto' ? selectedDeviceId : undefined;
          const playRes = await fetch('/api/spotify/play', {
            method: 'PUT',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contextUri,
              deviceId: targetId,
              browserDeviceId: browserId || undefined,
              preferExternal: selectedDeviceId === 'auto',
            }),
          });
          if (playRes.ok) {
            const playData = (await playRes.json().catch(() => ({}))) as {
              isBrowserDevice?: boolean;
            };
            contextStarted = true;
            startedInBrowser = Boolean(playData.isBrowserDevice);
          } else if (selectedDeviceId === 'auto' && !IS_TOUCH_DEVICE && (spotifySdk.isReady() || (await spotifySdk.init()))) {
            contextStarted = await spotifySdk.playContext(contextUri);
            startedInBrowser = contextStarted;
          }
        }
      }

      if (contextStarted) {
        await new Promise((r) => window.setTimeout(r, 850));
        const cpRes = await fetch('/api/spotify/currently-playing', { credentials: 'include' });
        if (cpRes.ok) {
          const cp = (await cpRes.json()) as CurrentlyPlayingState;
          if (cp.active && cp.track) {
            setCurrentlyPlaying(cp);
            // Clear stale local queue so Spotify's live playlist context determines the next song
            setPlayQueue([]);
            await startLiveSyncedTrack(cp, difficulty, { skipFetch: true });
            return;
          }
        }
      }

      if (playlist.fallbackTracks && playlist.fallbackTracks.length > 0) {
        await startTrack(playlist.fallbackTracks[0], difficulty, playlist.fallbackTracks);
        return;
      }

      setLibraryError(
        'Could not start this playlist automatically. Open it in Spotify on a device first, or pick a playlist you own.',
      );
    } catch {
      if (playlist.fallbackTracks && playlist.fallbackTracks.length > 0) {
        await startTrack(playlist.fallbackTracks[0], difficulty, playlist.fallbackTracks);
      } else {
        setLibraryError('Failed to start playlist playback.');
      }
    } finally {
      setStartingPlaylistId(null);
    }
  };

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = searchQuery.trim();
    if (!q || !connected) return;
    setLibraryLoading(true);
    setLibraryError(null);
    try {
      const resp = await fetch(`/api/spotify/search?q=${encodeURIComponent(q)}`, {
        credentials: 'include',
      });
      const data = (await resp.json()) as { tracks?: TrackItem[]; error?: string };
      if (resp.ok) {
        setSearchResults(data.tracks || []);
      } else {
        setSearchResults([]);
        if (data.error) setLibraryError(data.error);
      }
    } catch {
      setSearchResults([]);
      setLibraryError('Spotify search request failed.');
    } finally {
      setLibraryLoading(false);
    }
  };

  const toggleMute = useCallback(() => {
    setMuted((prev) => {
      const next = !prev;
      audioEngine.setMuted(next);
      void spotifySdk.setMuted(next);
      return next;
    });
  }, []);

  const stopAllPlayback = useCallback((forceSdkPause = false) => {
    audioEngine.stopSilentClock();
    audioEngine.stopPreviewAudio();
    void spotifySdk.pause(forceSdkPause);
    spotifySdk.resetClock();
  }, []);

  const pauseExternalSpotify = useCallback(() => {
    if (playbackModeRef.current !== 'live_spotify_sync') return;
    const browserId = spotifySdk.getDeviceId();
    const fallbackExternalId =
      liveSyncRef.current.deviceId && liveSyncRef.current.deviceId !== browserId
        ? liveSyncRef.current.deviceId
        : undefined;
    const targetExternalId =
      selectedDeviceId !== 'auto' && selectedDeviceId !== browserId
        ? selectedDeviceId
        : fallbackExternalId;
    void fetch('/api/spotify/pause', {
      method: 'PUT',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: targetExternalId }),
    }).catch(() => {});
  }, [selectedDeviceId]);

  const startTrack = useCallback(
    async (trackToPlay: TrackItem, diff: Difficulty, explicitQueue?: TrackItem[]) => {
      lastStartRef.current = { track: trackToPlay, diff, queue: explicitQueue };
      setNeedSpotifyApp(false);
      finishingRef.current = false;
      audioEngine.unlock();
      stopAllPlayback();
      setAutoNextCountdown(null);
      setPendingSpotifyNextTrack(null);
      setPlaybackNotice(null);
      setSelectedTrack(trackToPlay);
      if (explicitQueue && explicitQueue.length > 0) {
        setPlayQueue(explicitQueue);
      } else {
        setPlayQueue((prev) => {
          if (prev.some((t) => t.id === trackToPlay.id)) return prev;
          const candidateLists = [playlistTracks, topTracks, recentTracks, savedTracks, searchResults];
          const found = candidateLists.find((list) => list.some((t) => t.id === trackToPlay.id));
          return found || [trackToPlay];
        });
      }

      let mode: PlaybackMode = 'silent_timer';
      let startedAudio = false;
      let playDurationMs = Math.min(trackToPlay.durationMs, 180_000);
      let playErrorCode: string | null = null;
      let reasonText: string | null = null;

      const browserDeviceId = spotifySdk.getDeviceId();
      const isBrowserTarget = Boolean(browserDeviceId && selectedDeviceId === browserDeviceId);

      const tryConnectPlay = async (opts?: { deviceId?: string; preferExternal?: boolean }) => {
        try {
          const playRes = await fetch('/api/spotify/play', {
            method: 'PUT',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              trackUri: trackToPlay.uri,
              positionMs: 0,
              deviceId: opts?.deviceId,
              browserDeviceId: browserDeviceId || undefined,
              preferExternal: opts?.preferExternal ?? true,
            }),
          });
          const playData = (await playRes.json().catch(() => ({}))) as {
            ok?: boolean;
            deviceId?: string | null;
            deviceName?: string | null;
            isBrowserDevice?: boolean;
            code?: string;
            error?: string;
            devicesSeen?: string[];
          };
          if (playRes.ok) {
            mode = playData.isBrowserDevice ? 'spotify_sdk' : 'live_spotify_sync';
            startedAudio = true;
            if (!playData.isBrowserDevice && playData.deviceId) {
              writeSaved(LAST_DEVICE_KEY, { id: playData.deviceId, name: playData.deviceName || null });
            }
            playDurationMs = trackToPlay.durationMs || 180_000;
            if (!playData.isBrowserDevice) {
              liveSyncRef.current = {
                progressMs: 0,
                syncPerfMs: performance.now(),
                isPlaying: true,
                trackId: trackToPlay.id,
                deviceId: playData.deviceId || null,
                graceUntilPerfMs: performance.now() + 4000,
              };
              setPlaybackNotice(
                playData.deviceName
                  ? `Playing on ${playData.deviceName}`
                  : 'Playing on your Spotify device',
              );
              window.setTimeout(() => {
                void fetchCurrentlyPlaying();
                void fetchDevices();
              }, 1600);
            } else {
              spotifySdk.syncClock(0, false, trackToPlay.id, trackToPlay.durationMs || 180_000);
              setPlaybackNotice('Playing in this browser tab (Cadence)');
            }
            return true;
          }
          if (playData.code) {
            playErrorCode = playData.code;
          }
          if (!playRes.ok) {
            reasonText = explainPlayFailure(playData);
          }
        } catch {
          // Network failure handled by fallback
        }
        return false;
      };

      // Route to selected device or prefer external Spotify apps/speakers before falling back to browser SDK
      if (spotifyUser?.product !== 'free') {
        if (isBrowserTarget) {
          if (spotifySdk.isReady() || (await spotifySdk.init())) {
            const started = await spotifySdk.playTrack(
              trackToPlay.uri,
              0,
              trackToPlay.durationMs || 180_000,
            );
            if (started) {
              mode = 'spotify_sdk';
              startedAudio = true;
              setPlaybackNotice('Playing in this browser tab (Cadence)');
            }
          }
        } else if (selectedDeviceId !== 'auto') {
          await tryConnectPlay({ deviceId: selectedDeviceId, preferExternal: false });
          if (!startedAudio) {
            await tryConnectPlay({ preferExternal: true });
          }
        } else {
          await tryConnectPlay({ preferExternal: true });
          if (!startedAudio) {
            // A paused app can drop out of Spotify's device list. Try the device that played last time directly:
            // if it is only napping, this wakes it.
            const last = readSaved<{ id: string } | null>(
              LAST_DEVICE_KEY,
              null,
              (v): v is { id: string } => typeof v === 'object' && v !== null && typeof (v as { id?: unknown }).id === 'string',
            );
            if (last && last.id !== browserDeviceId) {
              await tryConnectPlay({ deviceId: last.id, preferExternal: false });
            }
          }
          if (!startedAudio && !IS_TOUCH_DEVICE && (spotifySdk.isReady() || (await spotifySdk.init()))) {
            const started = await spotifySdk.playTrack(
              trackToPlay.uri,
              0,
              trackToPlay.durationMs || 180_000,
            );
            if (started) {
              mode = 'spotify_sdk';
              startedAudio = true;
              setPlaybackNotice(
                'Playing in this browser tab · Open Spotify app on phone/PC to route to another device',
              );
            }
          }
        }
      }

      if (!startedAudio && trackToPlay.previewUrl) {
        const ok = await audioEngine.startPreviewAudio(trackToPlay.previewUrl);
        if (ok) {
          mode = 'preview_audio';
          startedAudio = true;
          playDurationMs = 29_500;
        }
      }

      if (
        !startedAudio &&
        IS_TOUCH_DEVICE &&
        !allowSilentRef.current &&
        playErrorCode !== 'PREMIUM_REQUIRED' &&
        spotifyUser?.product !== 'free'
      ) {
        setPlaybackNotice(null);
        setSpotifyReason(reasonText);
        setNeedSpotifyApp(true);
        return;
      }

      if (!startedAudio) {
        mode = 'silent_timer';
        playDurationMs = Math.min(trackToPlay.durationMs, 150_000);
        audioEngine.startSilentClock(0);
        if (playErrorCode === 'PREMIUM_REQUIRED' || spotifyUser?.product === 'free') {
          setPlaybackNotice('Spotify Premium required for remote playback · Open in Spotify to play along');
        } else {
          setPlaybackNotice('No Spotify device awake · Open Spotify, play a track or tap Open in Spotify');
        }
      }

      const { notes, bpm } = generateBeatmap(trackToPlay, diff, playDurationMs);
      setPlaybackMode(mode);
      playbackModeRef.current = mode;
      setActiveNotes(notes);
      setActiveBpm(bpm);
      setActiveTotalMs(playDurationMs);
      setRunStats(null);
      setHud({
        score: 0,
        combo: 0,
        maxCombo: 0,
        accuracy: 100,
        groove: 80,
        elapsedMs: 0,
        totalMs: playDurationMs,
        perfect: 0,
        great: 0,
        good: 0,
        miss: 0,
        lastJudgment: null,
      });
      setGameState('PLAYING');
    },
    [
      fetchCurrentlyPlaying,
      fetchDevices,
      playlistTracks,
      recentTracks,
      savedTracks,
      searchResults,
      selectedDeviceId,
      spotifyUser,
      stopAllPlayback,
      topTracks,
    ],
  );

  const startLiveSyncedTrack = useCallback(
    async (cp: CurrentlyPlayingState, diff: Difficulty, opts?: { skipFetch?: boolean }) => {
      if (!cp.track) return;
      audioEngine.unlock();
      setSyncingLive(true);

      try {
        let freshCp = cp;
        let rttCompMs = 0;

        if (!opts?.skipFetch) {
          try {
            const reqStart = performance.now();
            const res = await fetch('/api/spotify/currently-playing', { credentials: 'include' });
            if (res.ok) {
              const latest = (await res.json()) as CurrentlyPlayingState;
              const reqEnd = performance.now();
              if (latest.active && latest.track) {
                freshCp = latest;
                setCurrentlyPlaying(latest);
                rttCompMs = latest.isPlaying ? Math.min(350, Math.round((reqEnd - reqStart) * 0.5)) : 0;
              }
            }
          } catch {
            // Fall back to cached currentlyPlaying snapshot
          }
        }

        if (!freshCp.track) return;
        const track = freshCp.track;
        const playDurationMs = track.durationMs || 180_000;
        const startAtMs = Math.min(
          Math.max(0, playDurationMs - 1000),
          Math.max(0, freshCp.progressMs + rttCompMs),
        );
        const browserId = spotifySdk.getDeviceId();
        const isBrowserSdk = Boolean(
          (browserId && freshCp.deviceId && freshCp.deviceId === browserId) ||
            freshCp.deviceName === 'Cadence Rhythm Deck',
        );

        audioEngine.stopSilentClock();
        audioEngine.stopPreviewAudio();
        finishingRef.current = false;
        setAutoNextCountdown(null);
        setPendingSpotifyNextTrack(null);

        if (isBrowserSdk) {
          let sdkActive = true;
          if (!freshCp.isPlaying) {
            sdkActive = await spotifySdk.playTrack(track.uri, startAtMs, playDurationMs);
          } else {
            spotifySdk.syncClock(startAtMs, false, track.id, playDurationMs);
          }
          if (sdkActive) {
            const { notes, bpm } = generateBeatmap(track, diff, playDurationMs, startAtMs);
            setSelectedTrack(track);
            setPlaybackMode('spotify_sdk');
            playbackModeRef.current = 'spotify_sdk';
            setPlaybackNotice('Synced live in this browser tab (Cadence)');
            setActiveNotes(notes);
            setActiveBpm(bpm);
            setActiveTotalMs(playDurationMs);
            setRunStats(null);
            setHud({
              score: 0,
              combo: 0,
              maxCombo: 0,
              accuracy: 100,
              groove: 80,
              elapsedMs: startAtMs,
              totalMs: playDurationMs,
              perfect: 0,
              great: 0,
              good: 0,
              miss: 0,
              lastJudgment: null,
            });
            setGameState('PLAYING');
            return;
          }
        }

        // External Spotify device sync: never pause browser SDK unnecessarily if already paused
        void spotifySdk.pause();

        let isNowPlaying = freshCp.isPlaying;
        if (!freshCp.isPlaying && spotifyUser?.product !== 'free') {
          try {
            const playRes = await fetch('/api/spotify/play', {
              method: 'PUT',
              credentials: 'include',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                trackUri: track.uri,
                positionMs: startAtMs,
                deviceId: freshCp.deviceId || undefined,
                browserDeviceId: browserId || undefined,
                preferExternal: true,
              }),
            });
            if (playRes.ok) {
              isNowPlaying = true;
            }
          } catch {
            // Keep paused sync if Spotify Connect could not auto-resume
          }
        }

        const { notes, bpm } = generateBeatmap(track, diff, playDurationMs, startAtMs);

        liveSyncRef.current = {
          progressMs: startAtMs,
          syncPerfMs: performance.now(),
          isPlaying: isNowPlaying,
          trackId: track.id,
          deviceId: freshCp.deviceId || null,
          graceUntilPerfMs: performance.now() + 3000,
        };

        setSelectedTrack(track);
        setPlaybackMode('live_spotify_sync');
        playbackModeRef.current = 'live_spotify_sync';
        setPlaybackNotice(
          isNowPlaying
            ? `Synced live with ${freshCp.deviceName || 'Spotify'}`
            : `Paused on ${freshCp.deviceName || 'Spotify'} · Press Play on Spotify`,
        );
        setActiveNotes(notes);
        setActiveBpm(bpm);
        setActiveTotalMs(playDurationMs);
        setRunStats(null);
        setHud({
          score: 0,
          combo: 0,
          maxCombo: 0,
          accuracy: 100,
          groove: 80,
          elapsedMs: startAtMs,
          totalMs: playDurationMs,
          perfect: 0,
          great: 0,
          good: 0,
          miss: 0,
          lastJudgment: null,
        });
        setGameState('PLAYING');
      } finally {
        setSyncingLive(false);
      }
    },
    [spotifyUser],
  );
  startLiveSyncedTrackRef.current = startLiveSyncedTrack;

  const getPlaybackTimeMs = useCallback(() => {
    const mode = playbackModeRef.current;
    if (mode === 'live_spotify_sync') {
      const sync = liveSyncRef.current;
      return sync.isPlaying
        ? sync.progressMs + (performance.now() - sync.syncPerfMs)
        : sync.progressMs;
    }
    if (mode === 'spotify_sdk') return spotifySdk.getInterpolatedPositionMs();
    if (mode === 'preview_audio') return audioEngine.getPreviewPositionMs();
    return audioEngine.getSilentClockMs();
  }, []);

  const pauseGame = useCallback(() => {
    if (gameState !== 'PLAYING') return;
    if (playbackModeRef.current === 'spotify_sdk') {
      void spotifySdk.pause(true);
    } else if (playbackModeRef.current === 'live_spotify_sync') {
      const currentPos = liveSyncRef.current.isPlaying
        ? liveSyncRef.current.progressMs + (performance.now() - liveSyncRef.current.syncPerfMs)
        : liveSyncRef.current.progressMs;
      liveSyncRef.current.progressMs = currentPos;
      liveSyncRef.current.isPlaying = false;
      const browserId = spotifySdk.getDeviceId();
      const fallbackExternalId =
        liveSyncRef.current.deviceId && liveSyncRef.current.deviceId !== browserId
          ? liveSyncRef.current.deviceId
          : undefined;
      const targetExternalId =
        selectedDeviceId !== 'auto' && selectedDeviceId !== browserId
          ? selectedDeviceId
          : fallbackExternalId;
      void fetch('/api/spotify/pause', {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: targetExternalId }),
      }).catch(() => {});
    } else if (playbackModeRef.current === 'preview_audio') {
      audioEngine.pausePreviewAudio();
    } else if (playbackModeRef.current === 'silent_timer') {
      audioEngine.pauseSilentClock();
    }
    setResumeProblem(false);
    setGameState('PAUSED');
  }, [gameState, selectedDeviceId]);

  const resumeGame = useCallback(async () => {
    if (gameState !== 'PAUSED') return;
    if (playbackModeRef.current === 'spotify_sdk' && selectedTrack) {
      const pos = spotifySdk.getInterpolatedPositionMs();
      void spotifySdk.playTrack(selectedTrack.uri, pos, selectedTrack.durationMs || 180_000);
    } else if (playbackModeRef.current === 'live_spotify_sync' && selectedTrack) {
      const pos = Math.max(0, Math.floor(liveSyncRef.current.progressMs));
      const browserId = spotifySdk.getDeviceId();
      const targetExternalId =
        selectedDeviceId !== 'auto' && selectedDeviceId !== browserId ? selectedDeviceId : undefined;
      const playedOn =
        liveSyncRef.current.deviceId && liveSyncRef.current.deviceId !== browserId ? liveSyncRef.current.deviceId : undefined;
      const sendPlay = async (deviceId?: string) => {
        try {
          const res = await fetch('/api/spotify/play', {
            method: 'PUT',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              trackUri: selectedTrack.uri,
              positionMs: pos,
              deviceId,
              browserDeviceId: browserId || undefined,
              preferExternal: true,
            }),
          });
          if (res.ok) return { ok: true as const };
          const data = (await res.json().catch(() => ({}))) as { code?: string; error?: string; devicesSeen?: string[] };
          return { ok: false as const, data };
        } catch {
          return { ok: false as const, data: {} as { code?: string; error?: string; devicesSeen?: string[] } };
        }
      };
      // Ask the exact device that was playing first (it does not depend on Spotify's device list), then any device.
      const firstChoice = targetExternalId ?? playedOn;
      let result = await sendPlay(firstChoice);
      if (!result.ok && firstChoice) result = await sendPlay(undefined);
      if (!result.ok) {
        // Stay paused instead of running silent tiles, and say what Spotify actually answered.
        setResumeReason(explainPlayFailure(result.data));
        setResumeProblem(true);
        return;
      }
      liveSyncRef.current.syncPerfMs = performance.now();
      liveSyncRef.current.isPlaying = true;
      liveSyncRef.current.graceUntilPerfMs = performance.now() + 3000;
    } else if (playbackModeRef.current === 'preview_audio') {
      void audioEngine.resumePreviewAudio();
    } else if (playbackModeRef.current === 'silent_timer') {
      audioEngine.resumeSilentClock();
    }
    setResumeProblem(false);
    setResumeReason(null);
    setGameState('PLAYING');
  }, [gameState, selectedDeviceId, selectedTrack]);

  // After a failed resume the player may choose to carry on with the tiles and no music.
  const continueWithoutMusic = useCallback(() => {
    const pos = Math.max(0, Math.floor(liveSyncRef.current.progressMs));
    audioEngine.startSilentClock(pos);
    playbackModeRef.current = 'silent_timer';
    setPlaybackMode('silent_timer');
    setResumeProblem(false);
    setGameState('PLAYING');
  }, []);

  const returnToTitle = useCallback(() => {
    stopAllPlayback(true);
    pauseExternalSpotify();
    setAutoNextCountdown(null);
    setPendingSpotifyNextTrack(null);
    setGameState('TITLE');
  }, [pauseExternalSpotify, stopAllPlayback]);

  const nextTrackInQueue = useMemo(() => {
    const fallbackPool =
      playQueue.length > 1
        ? playQueue
        : playlistTracks.length > 1
          ? playlistTracks
          : topTracks.length > 1
            ? topTracks
            : recentTracks.length > 1
              ? recentTracks
              : savedTracks;
    if (!selectedTrack || fallbackPool.length === 0) return null;
    const idx = fallbackPool.findIndex((t) => t.id === selectedTrack.id);
    if (idx < 0) return fallbackPool[0] || null;
    if (fallbackPool.length === 1) return null;
    return fallbackPool[(idx + 1) % fallbackPool.length];
  }, [playQueue, playlistTracks, recentTracks, savedTracks, selectedTrack, topTracks]);

  const effectiveNextTrack = pendingSpotifyNextTrack || nextTrackInQueue;
  const canUseSpotifySkip = Boolean(
    spotifyUser?.product !== 'free' &&
      (playbackMode === 'live_spotify_sync' || playbackMode === 'spotify_sdk'),
  );
  const canAdvancePlaylist = Boolean(effectiveNextTrack || canUseSpotifySkip);

  const advanceToNextTrack = useCallback(
    async (overrideNext?: TrackItem | null) => {
      if (advancingNext) return;
      setAdvancingNext(true);
      setAutoNextCountdown(null);
      try {
        const candidate = overrideNext ?? pendingSpotifyNextTrack ?? nextTrackInQueue;
        setPendingSpotifyNextTrack(null);
        if (candidate) {
          await startTrack(
            candidate,
            difficultyRef.current,
            playQueue.length > 1 ? playQueue : undefined,
          );
          return;
        }

        if (canUseSpotifySkip) {
          const browserId = spotifySdk.getDeviceId();
          const targetDeviceId =
            selectedDeviceId !== 'auto'
              ? selectedDeviceId
              : playbackModeRef.current === 'spotify_sdk' && browserId
                ? browserId
                : undefined;
          const skipRes = await fetch('/api/spotify/next', {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ deviceId: targetDeviceId }),
          });
          if (skipRes.ok) {
            await new Promise((r) => window.setTimeout(r, 750));
            const cpRes = await fetch('/api/spotify/currently-playing', { credentials: 'include' });
            if (cpRes.ok) {
              const cp = (await cpRes.json()) as CurrentlyPlayingState;
              if (cp.active && cp.track) {
                setCurrentlyPlaying(cp);
                await startLiveSyncedTrack(cp, difficultyRef.current, { skipFetch: true });
                return;
              }
            }
          }
        }

        setGameState('TITLE');
      } finally {
        setAdvancingNext(false);
      }
    },
    [
      advancingNext,
      canUseSpotifySkip,
      nextTrackInQueue,
      pendingSpotifyNextTrack,
      playQueue,
      selectedDeviceId,
      startLiveSyncedTrack,
      startTrack,
    ],
  );

  const handleFinish = useCallback(
    (finalSnap: HudSnapshot, opts?: { nextTrackOverride?: TrackItem | null }) => {
      if (finishingRef.current) return;
      finishingRef.current = true;

      if (!selectedTrack) {
        stopAllPlayback();
        setGameState('TITLE');
        return;
      }

      const rank = calculateRank(finalSnap.accuracy);
      const isNewBest = saveBestScore(
        selectedTrack.id,
        difficulty,
        finalSnap.score,
        finalSnap.accuracy,
        rank,
      );
      setBestScores(loadBestScores());

      const resolvedNext = opts?.nextTrackOverride ?? nextTrackInQueue;
      const hasNext = Boolean(resolvedNext || canUseSpotifySkip);
      const mode = playlistFlowModeRef.current;

      // Non-Stop mode: continue immediately into the next track without stopping on Results
      if (mode === 'auto_instant' && hasNext) {
        if (opts?.nextTrackOverride) {
          const isSdkMode = playbackModeRef.current === 'spotify_sdk';
          void startLiveSyncedTrack(
            {
              active: true,
              isPlaying: true,
              progressMs: 0,
              deviceId: isSdkMode
                ? spotifySdk.getDeviceId()
                : liveSyncRef.current.deviceId || currentlyPlaying?.deviceId || null,
              deviceName: isSdkMode
                ? 'Cadence Rhythm Deck'
                : currentlyPlaying?.deviceName || null,
              track: opts.nextTrackOverride,
            },
            difficulty,
            { skipFetch: true },
          );
        } else {
          void advanceToNextTrack(resolvedNext);
        }
        return;
      }

      // Auto (4s) or Pause mode: pause both browser and external Spotify while displaying Results
      stopAllPlayback(true);
      pauseExternalSpotify();
      if (opts?.nextTrackOverride) {
        setPendingSpotifyNextTrack(opts.nextTrackOverride);
      }

      setRunStats({
        trackId: selectedTrack.id,
        trackName: selectedTrack.name,
        artist: selectedTrack.artist,
        albumArt: selectedTrack.albumArt || VINYL_FALLBACK,
        difficulty,
        score: finalSnap.score,
        maxCombo: finalSnap.maxCombo,
        accuracy: finalSnap.accuracy,
        groove: finalSnap.groove,
        perfect: finalSnap.perfect,
        great: finalSnap.great,
        good: finalSnap.good,
        miss: finalSnap.miss,
        totalNotes: finalSnap.perfect + finalSnap.great + finalSnap.good + finalSnap.miss,
        rank,
        isVictory: finalSnap.groove > 0 && finalSnap.accuracy >= 55,
        isNewBest,
      });
      setAutoNextCountdown(mode === 'auto_countdown' && hasNext ? 4 : null);
      setGameState('RESULTS');
    },
    [
      advanceToNextTrack,
      canUseSpotifySkip,
      currentlyPlaying?.deviceId,
      currentlyPlaying?.deviceName,
      difficulty,
      nextTrackInQueue,
      pauseExternalSpotify,
      selectedTrack,
      startLiveSyncedTrack,
      stopAllPlayback,
    ],
  );
  handleFinishRef.current = handleFinish;

  // Finish & pause cleanly if Spotify Web Playback SDK completes or switches tracks first
  useEffect(() => {
    spotifySdk.setTrackEndHandler(({ nextTrack }) => {
      if (gameStateRef.current !== 'PLAYING' || playbackModeRef.current !== 'spotify_sdk') return;
      handleFinishRef.current?.(latestHudRef.current, { nextTrackOverride: nextTrack });
    });
    return () => {
      spotifySdk.setTrackEndHandler(null);
    };
  }, []);

  // Auto-continue to the next song in the playlist when Results countdown reaches 0
  useEffect(() => {
    if (
      gameState !== 'RESULTS' ||
      playlistFlowMode !== 'auto_countdown' ||
      !canAdvancePlaylist ||
      autoNextCountdown === null
    ) {
      return;
    }
    if (autoNextCountdown <= 0) {
      void advanceToNextTrack();
      return;
    }
    const timer = window.setTimeout(() => {
      setAutoNextCountdown((prev) => (prev !== null ? prev - 1 : null));
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [
    advanceToNextTrack,
    autoNextCountdown,
    canAdvancePlaylist,
    gameState,
    playlistFlowMode,
  ]);

  // Global keyboard shortcuts for shell transitions
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;

      if (gameState === 'TITLE') {
        if (e.code === 'Enter' && !showSetupModal && connected && selectedTrack) {
          e.preventDefault();
          void startTrack(selectedTrack, difficulty);
        } else if (e.code === 'Escape' && showSetupModal) {
          setShowSetupModal(false);
        }
      } else if (gameState === 'PLAYING') {
        if (e.code === 'Space' || e.code === 'Escape') {
          e.preventDefault();
          pauseGame();
        }
      } else if (gameState === 'PAUSED') {
        if (e.code === 'Space' || e.code === 'Escape') {
          e.preventDefault();
          resumeGame();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [connected, difficulty, gameState, pauseGame, resumeGame, selectedTrack, showSetupModal, startTrack]);

  useEffect(() => {
    return () => {
      stopAllPlayback();
    };
  }, [stopAllPlayback]);

  const visibleTracks = useMemo(() => {
    if (deckTab === 'top') return topTracks;
    if (deckTab === 'recent') return recentTracks;
    if (deckTab === 'saved') return savedTracks;
    if (deckTab === 'playlists') return activePlaylist ? playlistTracks : [];
    return searchResults;
  }, [activePlaylist, deckTab, playlistTracks, recentTracks, savedTracks, searchResults, topTracks]);

  const selectedBest = selectedTrack ? bestScores[`${selectedTrack.id}::${difficulty}`] : undefined;
  const selectedBpm = selectedTrack ? resolveEffectiveBpm(selectedTrack) : 120;
  const progressRatio = activeTotalMs > 0 ? Math.min(1, Math.max(0, hud.elapsedMs / activeTotalMs)) : 0;

  const isPlayingView = gameState === 'PLAYING' || gameState === 'PAUSED';

  return (
    <div
      className={
        isPlayingView
          ? 'relative h-dvh w-full overflow-hidden bg-[#0b0d12] text-[#f4f2ed] select-none'
          : 'relative min-h-dvh w-full overflow-x-hidden bg-[#0b0d12] text-[#f4f2ed] select-none lg:h-dvh lg:overflow-hidden'
      }
    >
      {/* TITLE & TRACK DECK SCREEN */}
      {gameState === 'TITLE' && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.28 }}
          className="relative flex min-h-dvh w-full flex-col lg:h-full lg:flex-row"
        >
          {/* Atmospheric stage backdrop + animated floating tile silhouettes & sparkles */}
          <img
            src={STAGE_BACKDROP}
            alt="Acoustic studio stage backdrop"
            referrerPolicy="no-referrer"
            className="pointer-events-none fixed inset-0 h-full w-full object-cover opacity-50 lg:absolute"
          />
          <div
            aria-hidden="true"
            className="pointer-events-none fixed inset-0 bg-gradient-to-r from-[#0b0d12] via-[#0b0d12]/88 to-[#0b0d12]/78 lg:absolute"
          />
          <HomeStageArt bpm={selectedBpm} variant="home" />

          {/* Left Hero Lockup & Active Track Launcher */}
          <section className="cadence-scroll relative z-10 flex w-full shrink-0 flex-col justify-between gap-6 p-5 sm:p-8 lg:h-full lg:w-[46%] lg:overflow-y-auto lg:p-10 xl:p-12">
            <motion.div
              initial={{ opacity: 0, y: -10 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.35, ease: [0.16, 1, 0.3, 1] }}
              className="flex items-center justify-between gap-4"
            >
              <CadenceLogo />
              <motion.button
                type="button"
                whileHover={{ scale: 1.06 }}
                whileTap={{ scale: 0.94 }}
                onClick={toggleMute}
                aria-label={muted ? 'Unmute game sounds' : 'Mute game sounds'}
                title={muted ? 'Unmute game sounds' : 'Mute game sounds (the Spotify app volume is separate)'}
                className="inline-flex h-10 w-10 items-center justify-center rounded-lg border border-white/15 bg-[#131722]/90 text-[#f4f2ed]/80 hover:text-white hover:border-white/30 transition-colors cursor-pointer"
              >
                {muted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
              </motion.button>
            </motion.div>

            <motion.div
              initial={{ opacity: 0, y: 14 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.4, delay: 0.05, ease: [0.16, 1, 0.3, 1] }}
              className="my-auto py-6 flex flex-col gap-6 max-w-xl"
            >
              <div>
                <h1 className="font-display text-3xl sm:text-4xl font-bold tracking-tight text-[#f4f2ed] text-balance">
                  Play tiles synced to your Spotify music.
                </h1>
                <p className={`mt-2.5 text-sm sm:text-base text-[#f4f2ed]/70 leading-relaxed ${connected ? 'hidden lg:block' : ''}`}>
                  Connect your Spotify account to turn your Top Tracks, Liked Songs, Playlists, and live Now Playing tracks into 4-lane rhythm charts.
                </p>
              </div>

              {/* Selected Spotify Track Focal Card */}
              <AnimatePresence mode="wait">
                {connected && selectedTrack ? (
                  <motion.div
                    key={selectedTrack.id}
                    initial={{ opacity: 0, y: 10, scale: 0.985 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: -6, scale: 0.985 }}
                    transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
                    className="group flex items-center gap-4 rounded-xl border border-white/14 bg-[#131722]/92 p-4 shadow-[0_12px_32px_rgba(0,0,0,0.35)] transition-colors hover:border-[#1DB954]/45"
                  >
                    <motion.div
                      whileHover={{ rotate: -3, scale: 1.04 }}
                      transition={{ type: 'spring', stiffness: 360, damping: 22 }}
                      className="relative h-20 w-20 shrink-0 overflow-hidden rounded-lg bg-[#1c2231] ring-1 ring-white/10"
                    >
                      <img
                        src={selectedTrack.albumArt || VINYL_FALLBACK}
                        alt={`${selectedTrack.name} album art`}
                        referrerPolicy="no-referrer"
                        onError={(e) => {
                          e.currentTarget.src = VINYL_FALLBACK;
                        }}
                        className="h-full w-full object-cover"
                      />
                    </motion.div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-2 text-xs font-medium text-[#1DB954]">
                          <LiveEqBars active={Boolean(currentlyPlaying?.isPlaying)} />
                          <span>
                            {spotifyUser?.product === 'free'
                              ? selectedTrack.previewUrl
                                ? 'Spotify 30s Preview'
                                : 'Spotify Live Sync Track'
                              : sdkReady
                                ? 'Spotify Web Player Ready'
                                : 'Spotify Connect Ready'}
                          </span>
                        </span>
                        <a
                          href={`https://open.spotify.com/track/${encodeURIComponent(selectedTrack.id)}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="hidden lg:inline-flex items-center gap-1 text-[11px] font-medium text-[#f4f2ed]/65 hover:text-[#1DB954] transition-colors whitespace-nowrap shrink-0"
                        >
                          <span>Open in Spotify</span>
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      </div>
                      <div className="mt-0.5 truncate font-display text-lg font-bold text-[#f4f2ed]">
                        {selectedTrack.name}
                      </div>
                      <div className="truncate text-sm text-[#f4f2ed]/70">{selectedTrack.artist}</div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-2 font-mono text-xs text-[#f4f2ed]/55 tabular-nums">
                        <span>{selectedBpm} BPM</span>
                        <span aria-hidden="true">·</span>
                        <span>{formatMs(selectedTrack.durationMs)}</span>
                        {selectedBest && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="text-amber-400">
                              Best {selectedBest.score.toLocaleString()} ({selectedBest.rank})
                            </span>
                          </>
                        )}
                      </div>
                    </div>
                  </motion.div>
                ) : (
                  <motion.div
                    key="empty-deck-card"
                    initial={{ opacity: 0, y: 8 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.25 }}
                    className="flex items-center gap-4 rounded-xl border border-white/12 bg-[#131722]/90 p-4"
                  >
                    <div className="relative h-20 w-20 shrink-0 overflow-hidden rounded-full bg-[#1c2231] ring-2 ring-[#1DB954]/30 cadence-spin-slow">
                      <img
                        src={VINYL_FALLBACK}
                        alt="Spotify vinyl emblem"
                        referrerPolicy="no-referrer"
                        className="h-full w-full object-cover"
                      />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-medium text-[#1DB954]">
                        {connected ? 'Spotify Connected' : 'Spotify Session'}
                      </div>
                      <div className="mt-0.5 font-display text-lg font-bold text-[#f4f2ed]">
                        {connected ? 'Pick a Spotify song to play' : 'Connect your Spotify account'}
                      </div>
                      <p className="mt-1 text-xs text-[#f4f2ed]/65 leading-relaxed">
                        {connected
                          ? 'Choose a song from the Spotify deck on the right, search any track, or press Play in Spotify to Sync Live.'
                          : 'Sign in with Spotify to load your library, search any song, and sync tiles live with what you are listening to.'}
                      </p>
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>

              <button
                type="button"
                onClick={() => setShowSettings((v) => !v)}
                aria-expanded={showSettings}
                className="flex w-full items-center justify-between gap-3 rounded-lg border border-white/10 bg-[#131722]/90 px-4 py-3 text-left text-sm font-semibold text-[#f4f2ed]/85 cursor-pointer lg:hidden"
              >
                <span>Settings</span>
                <span className="font-mono text-xs text-[#f4f2ed]/55">
                  {{ easy: 'Chill', normal: 'Groove', hard: 'Hyper' }[difficulty]} · {speedScale}x {showSettings ? '▴' : '▾'}
                </span>
              </button>
              <div className={`${showSettings ? 'flex' : 'hidden'} flex-col gap-6 lg:flex`}>
              {/* Difficulty, Tile Speed & Latency Calibration Row */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-[#131722] p-1">
                  {(['easy', 'normal', 'hard'] as const).map((level) => {
                    const labels = { easy: 'Chill', normal: 'Groove', hard: 'Hyper' };
                    const active = difficulty === level;
                    return (
                      <button
                        key={level}
                        type="button"
                        onClick={() => {
                          audioEngine.playUiTick();
                          setDifficulty(level);
                        }}
                        className={`px-3.5 py-2 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                          active
                            ? 'bg-[#f4f2ed] text-[#0b0d12]'
                            : 'text-[#f4f2ed]/70 hover:text-[#f4f2ed]'
                        }`}
                      >
                        {labels[level]}
                      </button>
                    );
                  })}
                </div>

                <div className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-[#131722] p-1 font-mono">
                  {([0.75, 1, 1.25, 1.5, 2] as const).map((scale) => (
                    <button
                      key={scale}
                      type="button"
                      onClick={() => {
                        audioEngine.playUiTick();
                        setSpeedScale(scale);
                      }}
                      className={`px-2.5 py-2 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                        speedScale === scale
                          ? 'bg-[#1DB954] text-[#07110a]'
                          : 'text-[#f4f2ed]/70 hover:text-[#f4f2ed]'
                      }`}
                    >
                      {scale === 1 ? '1x' : `${scale}x`}
                    </button>
                  ))}
                </div>

                {!IS_TOUCH_DEVICE && (
                <div className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-[#131722] p-1">
                  {([false, true] as const).map((value) => (
                    <button
                      key={String(value)}
                      type="button"
                      onClick={() => {
                        audioEngine.playUiTick();
                        chooseTapTiles(value);
                      }}
                      className={`px-2.5 py-2 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                        tapTiles === value
                          ? 'bg-[#f4f2ed] text-[#0b0d12]'
                          : 'text-[#f4f2ed]/70 hover:text-[#f4f2ed]'
                      }`}
                    >
                      {value ? 'Tap tiles' : 'Keys'}
                    </button>
                  ))}
                </div>
                )}

                <div className="flex items-center gap-2 text-xs text-[#f4f2ed]/75">
                  <SlidersHorizontal className="h-3.5 w-3.5 text-[#f4f2ed]/50" />
                  <span>Offset</span>
                  <button
                    type="button"
                    onClick={() => setOffsetMs((v) => Math.max(-150, v - 10))}
                    className="h-8 w-8 rounded border border-white/12 bg-[#131722] font-mono hover:border-white/30 cursor-pointer"
                  >
                    -
                  </button>
                  <span className="w-14 text-center font-mono tabular-nums">
                    {offsetMs >= 0 ? `+${offsetMs}` : offsetMs}ms
                  </span>
                  <button
                    type="button"
                    onClick={() => setOffsetMs((v) => Math.min(150, v + 10))}
                    className="h-8 w-8 rounded border border-white/12 bg-[#131722] font-mono hover:border-white/30 cursor-pointer"
                  >
                    +
                  </button>
                </div>
              </div>

              {/* Tile Shape & Body Style Selector */}
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="text-[#f4f2ed]/65 font-medium">Tile shape</span>
                <div className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-[#131722] p-1">
                  {(
                    [
                      ['arcade', 'Arcade'],
                      ['crystal', 'Crystal'],
                      ['comic', 'Comic'],
                    ] as const
                  ).map(([styleId, label]) => (
                    <button
                      key={styleId}
                      type="button"
                      onClick={() => {
                        audioEngine.playUiTick();
                        setTileStyle(styleId);
                      }}
                      className={`px-2.5 py-1.5 text-xs font-semibold rounded-md transition-all whitespace-nowrap shrink-0 cursor-pointer ${
                        tileStyle === styleId
                          ? 'bg-[#f4f2ed] text-[#0b0d12] scale-[1.02]'
                          : 'text-[#f4f2ed]/70 hover:text-[#f4f2ed]'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {/* After Track / Playlist Continuation Control */}
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="text-[#f4f2ed]/65 font-medium">When song finishes</span>
                <div className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-[#131722] p-1">
                  {(
                    [
                      ['auto_countdown', 'Auto (4s)'],
                      ['auto_instant', 'Non-Stop'],
                      ['pause_manual', 'Pause'],
                    ] as const
                  ).map(([modeId, label]) => (
                    <button
                      key={modeId}
                      type="button"
                      onClick={() => {
                        audioEngine.playUiTick();
                        setPlaylistFlowMode(modeId);
                      }}
                      className={`px-2.5 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                        playlistFlowMode === modeId
                          ? 'bg-[#1DB954] text-[#07110a]'
                          : 'text-[#f4f2ed]/70 hover:text-[#f4f2ed]'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              </div>

              {/* Primary CTA */}
              <div className="flex flex-wrap items-center gap-4">
                {!connected ? (
                  <>
                    <SpotifyConnectButton
                      configured={oauthConfigured}
                      onConnected={() => {
                        void loadSpotifySession();
                        void fetchCurrentlyPlaying();
                      }}
                      onShowSetup={() => setShowSetupModal(true)}
                    />
                    <motion.button
                      type="button"
                      whileHover={{ y: -1 }}
                      whileTap={{ scale: 0.97 }}
                      onClick={() => setShowSetupModal(true)}
                      className="inline-flex items-center gap-1.5 px-4 py-2.5 text-xs font-medium rounded-lg border border-white/15 bg-[#131722] text-[#f4f2ed]/80 hover:text-white hover:border-white/30 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <HelpCircle className="h-3.5 w-3.5" />
                      <span>Callback &amp; Setup</span>
                    </motion.button>
                  </>
                ) : selectedTrack ? (
                  <>
                    <motion.button
                      type="button"
                      whileHover={{ scale: 1.03, y: -1 }}
                      whileTap={{ scale: 0.96 }}
                      transition={{ type: 'spring', stiffness: 420, damping: 24 }}
                      onClick={() => void startTrack(selectedTrack, difficulty, visibleTracks)}
                      className="cadence-cta-sheen inline-flex w-full sm:w-auto items-center justify-center gap-2.5 px-7 py-3.5 rounded-lg bg-[#1DB954] text-[#07110a] font-display text-base font-bold hover:bg-[#1ed760] shadow-[0_8px_24px_rgba(29,185,84,0.28)] whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954]"
                    >
                      <Play className="h-4 w-4 fill-current" />
                      <span>Start Track</span>
                    </motion.button>
                    <span className="hidden font-mono text-xs text-[#f4f2ed]/45 lg:inline">Enter to start</span>
                  </>
                ) : currentlyPlaying?.active && currentlyPlaying.track ? (
                  <motion.button
                    type="button"
                    whileHover={{ scale: 1.03, y: -1 }}
                    whileTap={{ scale: 0.96 }}
                    disabled={syncingLive}
                    onClick={() => void startLiveSyncedTrack(currentlyPlaying, difficulty)}
                    className="cadence-cta-sheen inline-flex w-full sm:w-auto items-center justify-center gap-2.5 px-7 py-3.5 rounded-lg bg-[#1DB954] text-[#07110a] font-display text-base font-bold hover:bg-[#1ed760] shadow-[0_8px_24px_rgba(29,185,84,0.28)] whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
                  >
                    <Radio className="h-4 w-4" />
                    <span>{syncingLive ? 'Syncing...' : 'Sync & Play Now Playing'}</span>
                  </motion.button>
                ) : (
                  <button
                    type="button"
                    disabled
                    className="inline-flex w-full sm:w-auto items-center justify-center gap-2.5 px-7 py-3.5 rounded-lg border border-white/12 bg-[#131722] text-[#f4f2ed]/45 font-display text-base font-bold cursor-not-allowed whitespace-nowrap shrink-0"
                  >
                    <Play className="h-4 w-4" />
                    <span>Select a Spotify Track</span>
                  </button>
                )}
              </div>
            </motion.div>

            {/* Single Flat Control-Hint Line */}
            <p className="hidden font-mono text-xs text-[#f4f2ed]/55 lg:block">
              {tapTilesActive
                ? 'Tap the tiles · Space Pause · Esc Menu'
                : 'D F J K or Arrow Keys · Tap Lanes · Space Pause · Esc Menu'}
            </p>
          </section>

          {/* Right Track Deck (Spotify Library) */}
          <section className="relative z-10 flex w-full flex-1 flex-col border-t border-white/10 bg-[#0d1017]/90 p-5 sm:p-8 lg:h-full lg:min-h-0 lg:border-t-0 lg:border-l">
            {/* Account row: folded into Settings on phones once connected (the Now Playing bar below stays visible) */}
            <div className={`${connected && !showSettings ? 'hidden' : 'block'} lg:block`}>
            {/* Spotify Connection Header */}
            <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-white/10">
              {connected && spotifyUser ? (
                <div className="flex items-center gap-3 min-w-0">
                  <div className="h-10 w-10 shrink-0 overflow-hidden rounded-lg bg-[#1c2231] flex items-center justify-center">
                    {spotifyUser.avatarUrl ? (
                      <img
                        src={spotifyUser.avatarUrl}
                        alt={spotifyUser.displayName}
                        referrerPolicy="no-referrer"
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <Disc3 className="h-5 w-5 text-[#1DB954]" />
                    )}
                  </div>
                  <div className="min-w-0">
                    <div className="truncate text-sm font-semibold text-[#f4f2ed]">
                      {spotifyUser.displayName}
                    </div>
                    <div className="flex items-center gap-2 text-xs text-[#f4f2ed]/60">
                      <span>
                        {spotifyUser.product === 'premium'
                          ? 'Spotify Premium'
                          : spotifyUser.product === 'free'
                            ? 'Spotify Free'
                            : 'Spotify Connected'}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>{sdkReady ? 'Web Player Ready' : 'Connect API'}</span>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="flex flex-col">
                  <span className="text-sm font-semibold text-[#f4f2ed]">Spotify Track Deck</span>
                  <span className="text-xs text-[#f4f2ed]/55">
                    {authChecked
                      ? oauthConfigured
                        ? 'Connect your account to load your music'
                        : 'Configure Spotify App credentials to connect'
                      : 'Checking Spotify session...'}
                  </span>
                </div>
              )}

              <div className="flex items-center gap-2">
                {connected ? (
                  <button
                    type="button"
                    onClick={() => void handleDisconnect()}
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-white/12 bg-[#131722] text-[#f4f2ed]/80 hover:text-white hover:border-white/25 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <LogOut className="h-3.5 w-3.5" />
                    <span>Disconnect</span>
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => setShowSetupModal(true)}
                      aria-label="Spotify setup instructions"
                      className="inline-flex h-10 items-center gap-1.5 px-3 text-xs font-medium rounded-lg border border-white/12 bg-[#131722] text-[#f4f2ed]/75 hover:text-white hover:border-white/25 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <HelpCircle className="h-3.5 w-3.5" />
                      <span>Setup</span>
                    </button>
                    <SpotifyConnectButton
                      configured={oauthConfigured}
                      onConnected={() => {
                        void loadSpotifySession();
                        void fetchCurrentlyPlaying();
                      }}
                      onShowSetup={() => setShowSetupModal(true)}
                    />
                  </>
                )}
              </div>
            </div>

            {/* Playback goes to the Spotify app or speaker first, then to this page: no picker needed.
                Re-sync only matters when the music plays in this browser tab on a computer. */}
            {connected &&
              spotifyUser?.product !== 'free' &&
              !IS_TOUCH_DEVICE &&
              sdkReady &&
              !devices.some(
                (d) => d.id !== spotifySdk.getDeviceId() && d.name !== 'Cadence Rhythm Deck',
              ) && (
                <div className="mt-3 flex items-center justify-between gap-2 rounded-lg border border-white/10 bg-[#131722] px-3.5 py-2 text-xs">
                  <span className="text-[#f4f2ed]/65">Playing in this browser tab</span>
                  <button
                    type="button"
                    onClick={() => void handleResyncBrowserAudio()}
                    disabled={audioSyncing}
                    className="inline-flex items-center gap-1 rounded border border-white/12 bg-[#0b0d12] px-2.5 py-1 text-[11px] font-medium text-[#f4f2ed]/80 hover:text-white cursor-pointer disabled:opacity-60"
                  >
                    <span>{audioSyncing ? 'Syncing...' : 'Re-sync Speaker'}</span>
                  </button>
                </div>
              )}

            </div>

            {/* Live Currently Playing Sync Bar */}
            {connected && (
              <div className="mt-3 flex items-center justify-between gap-3 rounded-lg border border-white/12 bg-[#131722] px-3.5 py-2.5">
                {currentlyPlaying?.active && currentlyPlaying.track ? (
                  <>
                    <div className="flex items-center gap-3 min-w-0">
                      <img
                        src={currentlyPlaying.track.albumArt || VINYL_FALLBACK}
                        alt={currentlyPlaying.track.name}
                        referrerPolicy="no-referrer"
                        onError={(e) => {
                          e.currentTarget.src = VINYL_FALLBACK;
                        }}
                        className="h-10 w-10 shrink-0 rounded object-cover bg-[#1c2231]"
                      />
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[#1DB954]">
                          {currentlyPlaying.isPlaying ? (
                            <LiveEqBars active />
                          ) : (
                            <Radio className="h-3.5 w-3.5 shrink-0" />
                          )}
                          <span className="truncate">
                            {currentlyPlaying.isPlaying ? 'Playing on ' : 'Paused on '}
                            {currentlyPlaying.deviceName || 'Spotify'}
                          </span>
                        </div>
                        <div className="truncate text-xs font-semibold text-[#f4f2ed]">
                          {currentlyPlaying.track.name} · {currentlyPlaying.track.artist}
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => void fetchCurrentlyPlaying()}
                        aria-label="Refresh currently playing"
                        className="inline-flex h-9 w-9 items-center justify-center rounded-md border border-white/12 text-[#f4f2ed]/70 hover:text-white hover:border-white/25 cursor-pointer"
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                      </button>
                      <motion.button
                        type="button"
                        whileHover={{ scale: 1.03 }}
                        whileTap={{ scale: 0.96 }}
                        disabled={syncingLive}
                        onClick={() => void startLiveSyncedTrack(currentlyPlaying, difficulty)}
                        className="inline-flex items-center gap-1.5 px-3.5 h-9 text-xs font-bold rounded-md bg-[#1DB954] text-[#07110a] hover:bg-[#1ed760] whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
                      >
                        <Play className="h-3.5 w-3.5 fill-current" />
                        <span>{syncingLive ? 'Syncing...' : 'Sync & Play'}</span>
                      </motion.button>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="flex items-center gap-2.5 min-w-0 text-xs text-[#f4f2ed]/65">
                      <Radio className="h-4 w-4 shrink-0 text-[#f4f2ed]/45" />
                      <span className="truncate">
                        Play any song in your Spotify app to sync live tiles with it.
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => void fetchCurrentlyPlaying()}
                      className="inline-flex items-center gap-1.5 px-3 h-8 text-xs font-medium rounded-md border border-white/12 text-[#f4f2ed]/80 hover:text-white hover:border-white/25 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <RefreshCw className="h-3 w-3" />
                      <span>Check Now Playing</span>
                    </button>
                  </>
                )}
              </div>
            )}

            {/* Deck Navigation Tabs (Spotify-only) with animated sliding active indicator */}
            {connected && (
              <div className="mt-4 flex flex-wrap items-center gap-1.5">
                {(
                  [
                    ['top', 'Top Tracks'],
                    ['recent', 'Recent'],
                    ['saved', 'Liked Songs'],
                    ['playlists', 'Playlists'],
                    ['search', 'Search'],
                  ] as const
                ).map(([id, label]) => {
                  const isActive = deckTab === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      onClick={() => {
                        audioEngine.playUiTick();
                        setDeckTab(id);
                        setLibraryError(null);
                        setPlaylistNote(null);
                        if (id !== 'playlists') setActivePlaylist(null);
                      }}
                      className={`relative px-3.5 py-2 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                        isActive
                          ? 'text-[#07110a]'
                          : 'bg-[#131722] text-[#f4f2ed]/70 hover:text-[#f4f2ed]'
                      }`}
                    >
                      {isActive && (
                        <motion.span
                          layoutId="deck-tab-active"
                          transition={{ type: 'spring', stiffness: 460, damping: 32 }}
                          className="absolute inset-0 rounded-md bg-[#1DB954]"
                        />
                      )}
                      <span className="relative z-10">{label}</span>
                    </button>
                  );
                })}
              </div>
            )}

            {/* Search Bar (only when Search tab active) */}
            {deckTab === 'search' && connected && (
              <form onSubmit={handleSearch} className="mt-3 flex gap-2">
                <div className="relative flex-1">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#f4f2ed]/45" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search any track or artist on Spotify..."
                    className="h-10 w-full rounded-lg border border-white/12 bg-[#131722] pl-9 pr-3 text-sm text-[#f4f2ed] placeholder:text-[#f4f2ed]/40 focus:border-[#1DB954] focus:outline-none"
                  />
                </div>
                <button
                  type="submit"
                  className="px-4 h-10 text-xs font-semibold rounded-lg bg-[#1DB954] text-[#07110a] hover:bg-[#1ed760] whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Find
                </button>
              </form>
            )}

            {/* Playlist Drill-down Header Card */}
            {connected && deckTab === 'playlists' && activePlaylist && (
              <div className="mt-3 rounded-lg border border-white/12 bg-[#131722] p-3">
                <button
                  type="button"
                  onClick={() => {
                    setActivePlaylist(null);
                    setLibraryError(null);
                    setPlaylistNote(null);
                  }}
                  className="inline-flex items-center gap-1 text-xs font-semibold text-[#1DB954] hover:underline cursor-pointer"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                  <span>All Playlists</span>
                </button>
                <div className="mt-2.5 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <img
                      src={activePlaylist.imageUrl || VINYL_FALLBACK}
                      alt={activePlaylist.name}
                      referrerPolicy="no-referrer"
                      onError={(e) => {
                        e.currentTarget.src = VINYL_FALLBACK;
                      }}
                      className="h-12 w-12 shrink-0 rounded-md object-cover bg-[#1c2231]"
                    />
                    <div className="min-w-0">
                      <div className="truncate font-display text-sm sm:text-base font-bold text-[#f4f2ed]">
                        {activePlaylist.name}
                      </div>
                      <div className="truncate text-xs font-mono text-[#f4f2ed]/60 tabular-nums">
                        {activePlaylist.owner} · {playlistTracks.length || activePlaylist.trackCount} tracks
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handlePlayPlaylist(activePlaylist)}
                    disabled={startingPlaylistId === activePlaylist.id}
                    className="inline-flex h-9 items-center gap-1.5 rounded-md bg-[#1DB954] px-3.5 text-xs font-bold text-[#07110a] hover:bg-[#1ed760] active:scale-95 transition-all whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
                  >
                    {startingPlaylistId === activePlaylist.id ? (
                      <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Play className="h-3.5 w-3.5 fill-current" />
                    )}
                    <span>{startingPlaylistId === activePlaylist.id ? 'Starting...' : 'Play Playlist'}</span>
                  </button>
                </div>
              </div>
            )}

            {/* Track / Playlist List or Spotify Onboarding */}
            <div className="cadence-scroll mt-3 flex-1 overflow-y-auto pr-1.5 min-h-[260px] max-h-[60dvh] lg:min-h-0 lg:max-h-none">
              {libraryError && (
                <div className="mb-3 rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-300">
                  {libraryError}
                </div>
              )}
              {playlistNote && deckTab === 'playlists' && activePlaylist && (
                <div className="mb-3 rounded-lg border border-white/12 bg-[#131722] p-3 text-xs text-[#f4f2ed]/75">
                  {playlistNote}
                </div>
              )}

              {!connected ? (
                <div className="flex h-full min-h-[280px] flex-col items-center justify-center rounded-xl border border-white/10 bg-[#131722]/75 p-6 text-center">
                  <div className="cadence-float">
                    <Disc3 className="h-11 w-11 text-[#1DB954] cadence-spin-slow" />
                  </div>
                  <h2 className="mt-3 font-display text-lg font-bold text-[#f4f2ed]">
                    Your Spotify Library Lives Here
                  </h2>
                  <p className="mt-1.5 max-w-md text-xs leading-relaxed text-[#f4f2ed]/65">
                    Connect Spotify to browse your Top Tracks, Liked Songs, Playlists, full catalog search, and live Now Playing sync—with zero synthetic filler tracks.
                  </p>
                  <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
                    <SpotifyConnectButton
                      configured={oauthConfigured}
                      onConnected={() => {
                        void loadSpotifySession();
                        void fetchCurrentlyPlaying();
                      }}
                      onShowSetup={() => setShowSetupModal(true)}
                    />
                    <button
                      type="button"
                      onClick={() => setShowSetupModal(true)}
                      className="px-3.5 py-2.5 text-xs font-semibold rounded-lg border border-white/15 bg-[#0b0d12] text-[#f4f2ed]/85 hover:border-white/30 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      View Callback URL
                    </button>
                  </div>
                </div>
              ) : libraryLoading ? (
                <div className="flex h-48 flex-col items-center justify-center gap-3 text-sm text-[#f4f2ed]/60">
                  <LiveEqBars active />
                  <span>Loading Spotify tracks...</span>
                </div>
              ) : deckTab === 'playlists' && !activePlaylist ? (
                <div className="flex flex-col gap-5">
                  {recentPlaylists.length > 0 && (
                    <div>
                      <div className="mb-2 text-xs font-semibold text-[#1DB954]">
                        Recently Played Playlists
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        {recentPlaylists.map((pl, idx) => (
                          <motion.div
                            key={`recent-${pl.id}`}
                            initial={{ opacity: 0, y: 10 }}
                            animate={{ opacity: 1, y: 0 }}
                            transition={{
                              duration: 0.22,
                              delay: Math.min(idx * 0.03, 0.24),
                              ease: [0.16, 1, 0.3, 1],
                            }}
                            whileHover={{ y: -2 }}
                            className="flex items-center gap-2 rounded-lg border border-[#1DB954]/25 bg-[#131722] p-2.5 hover:border-[#1DB954]/60 transition-colors"
                          >
                            <button
                              type="button"
                              onClick={() => void handleOpenPlaylist(pl)}
                              className="flex min-w-0 flex-1 items-center gap-3 text-left cursor-pointer"
                            >
                              <img
                                src={pl.imageUrl || VINYL_FALLBACK}
                                alt={pl.name}
                                referrerPolicy="no-referrer"
                                onError={(e) => {
                                  e.currentTarget.src = VINYL_FALLBACK;
                                }}
                                className="h-12 w-12 shrink-0 rounded object-cover bg-[#1c2231]"
                              />
                              <div className="min-w-0 flex-1">
                                <div className="truncate text-sm font-semibold text-[#f4f2ed]">
                                  {pl.name}
                                </div>
                                <div className="truncate text-xs text-[#f4f2ed]/55 font-mono tabular-nums">
                                  {pl.trackCount} tracks · {pl.owner}
                                </div>
                              </div>
                            </button>
                            <button
                              type="button"
                              onClick={() => void handlePlayPlaylist(pl)}
                              disabled={startingPlaylistId === pl.id}
                              aria-label={`Play ${pl.name}`}
                              className="inline-flex h-9 items-center gap-1.5 rounded-md bg-[#1DB954] px-3 text-xs font-bold text-[#07110a] hover:bg-[#1ed760] active:scale-95 transition-all whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
                            >
                              {startingPlaylistId === pl.id ? (
                                <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Play className="h-3.5 w-3.5 fill-current" />
                              )}
                              <span>Play</span>
                            </button>
                          </motion.div>
                        ))}
                      </div>
                    </div>
                  )}

                  <div>
                    {recentPlaylists.length > 0 && playlists.length > 0 && (
                      <div className="mb-2 text-xs font-semibold text-[#f4f2ed]/65">
                        Saved Playlists
                      </div>
                    )}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      {playlists.length === 0 && recentPlaylists.length === 0 ? (
                        <p className="col-span-full py-10 text-center text-sm text-[#f4f2ed]/55">
                          No playlists found on your Spotify account yet.
                        </p>
                      ) : (
                        playlists.map((pl, idx) => (
                          <motion.div
                            key={pl.id}
                            initial={{ opacity: 0, y: 10 }}
                            animate={{ opacity: 1, y: 0 }}
                            transition={{
                              duration: 0.22,
                              delay: Math.min(idx * 0.025, 0.26),
                              ease: [0.16, 1, 0.3, 1],
                            }}
                            whileHover={{ y: -2 }}
                            className="flex items-center gap-2 rounded-lg border border-white/10 bg-[#131722] p-2.5 hover:border-white/25 transition-colors"
                          >
                            <button
                              type="button"
                              onClick={() => void handleOpenPlaylist(pl)}
                              className="flex min-w-0 flex-1 items-center gap-3 text-left cursor-pointer"
                            >
                              <img
                                src={pl.imageUrl || VINYL_FALLBACK}
                                alt={pl.name}
                                referrerPolicy="no-referrer"
                                onError={(e) => {
                                  e.currentTarget.src = VINYL_FALLBACK;
                                }}
                                className="h-12 w-12 shrink-0 rounded object-cover bg-[#1c2231]"
                              />
                              <div className="min-w-0 flex-1">
                                <div className="truncate text-sm font-semibold text-[#f4f2ed]">
                                  {pl.name}
                                </div>
                                <div className="truncate text-xs text-[#f4f2ed]/55 font-mono tabular-nums">
                                  {pl.trackCount} tracks · {pl.owner}
                                </div>
                              </div>
                            </button>
                            <button
                              type="button"
                              onClick={() => void handlePlayPlaylist(pl)}
                              disabled={startingPlaylistId === pl.id}
                              aria-label={`Play ${pl.name}`}
                              className="inline-flex h-9 items-center gap-1.5 rounded-md bg-[#1DB954] px-3 text-xs font-bold text-[#07110a] hover:bg-[#1ed760] active:scale-95 transition-all whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
                            >
                              {startingPlaylistId === pl.id ? (
                                <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Play className="h-3.5 w-3.5 fill-current" />
                              )}
                              <span>Play</span>
                            </button>
                          </motion.div>
                        ))
                      )}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {visibleTracks.length === 0 ? (
                    <p className="py-12 text-center text-sm text-[#f4f2ed]/55">
                      {deckTab === 'search'
                        ? 'Search Spotify above to load any song into the tile deck.'
                        : 'No tracks returned here yet. Try Recent, Liked Songs, Playlists, Search, or play a song on Spotify and tap Sync & Play.'}
                    </p>
                  ) : (
                    visibleTracks.map((track, idx) => {
                      const isSelected = selectedTrack?.id === track.id;
                      const best = bestScores[`${track.id}::${difficulty}`];
                      const bpm = resolveEffectiveBpm(track);
                      const showTrackNumber = deckTab === 'playlists' && Boolean(activePlaylist);
                      return (
                        <motion.div
                          key={track.id}
                          initial={{ opacity: 0, x: 10 }}
                          animate={{ opacity: 1, x: 0 }}
                          transition={{
                            duration: 0.2,
                            delay: Math.min(idx * 0.02, 0.22),
                            ease: [0.16, 1, 0.3, 1],
                          }}
                          whileHover={{ x: 2 }}
                          className={`flex min-h-[60px] w-full items-center gap-2.5 rounded-lg border px-3 py-2 transition-colors ${
                            isSelected
                              ? 'border-[#1DB954] bg-[#1DB954]/14 shadow-[0_0_20px_rgba(29,185,84,0.12)]'
                              : 'border-white/8 bg-[#131722]/75 hover:border-white/22'
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => {
                              audioEngine.playUiTick();
                              setSelectedTrack(track);
                            }}
                            onDoubleClick={() => void startTrack(track, difficulty, visibleTracks)}
                            className="flex min-w-0 flex-1 items-center gap-3 text-left cursor-pointer"
                          >
                            {showTrackNumber && (
                              <span className="w-5 shrink-0 text-center font-mono text-xs font-medium text-[#f4f2ed]/45 tabular-nums">
                                {idx + 1}
                              </span>
                            )}
                            <img
                              src={track.albumArt || VINYL_FALLBACK}
                              alt={track.name}
                              referrerPolicy="no-referrer"
                              onError={(e) => {
                                e.currentTarget.src = VINYL_FALLBACK;
                              }}
                              className="h-11 w-11 shrink-0 rounded object-cover bg-[#1c2231]"
                            />
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-sm font-semibold text-[#f4f2ed]">
                                {track.name}
                              </div>
                              <div className="truncate text-xs text-[#f4f2ed]/60">
                                {track.artist}
                              </div>
                            </div>
                            <div className="hidden sm:block shrink-0 text-right font-mono text-xs tabular-nums">
                              <div className="text-[#f4f2ed]/75">
                                {bpm} BPM · {formatMs(track.durationMs)}
                              </div>
                              <div className="text-[#f4f2ed]/45">
                                {best ? `Best ${best.score.toLocaleString()} · ${best.rank}` : 'Unplayed'}
                              </div>
                            </div>
                          </button>
                          <motion.button
                            type="button"
                            whileHover={{ scale: 1.05 }}
                            whileTap={{ scale: 0.93 }}
                            onClick={() => void startTrack(track, difficulty, visibleTracks)}
                            aria-label={`Play ${track.name}`}
                            className="inline-flex h-9 items-center gap-1.5 rounded-md bg-[#1DB954] px-3 text-xs font-bold text-[#07110a] hover:bg-[#1ed760] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                          >
                            <Play className="h-3.5 w-3.5 fill-current" />
                            <span>Play</span>
                          </motion.button>
                        </motion.div>
                      );
                    })
                  )}
                </div>
              )}
            </div>
          </section>
        </motion.div>
      )}

      {/* ACTIVE GAMEPLAY & PAUSE STAGE */}
      {(gameState === 'PLAYING' || gameState === 'PAUSED') && selectedTrack && (
        <div className="relative h-full w-full overflow-hidden bg-[#090b10]">
          {/* Subtle perimeter album glow outside the central highway (no backdrop-filter over canvas) */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 opacity-20"
            style={{
              background:
                'radial-gradient(circle at 50% 82%, rgba(29,185,84,0.22), transparent 55%)',
            }}
          />

          {/* Isolated 60fps Canvas */}
          <RhythmCanvas
            notes={activeNotes}
            bpm={activeBpm}
            difficulty={difficulty}
            speedScale={speedScale}
            hitFxEnabled={hitFxForSpotify}
            tapTiles={tapTilesActive}
            tileStyle={tileStyle}
            totalMs={activeTotalMs}
            paused={gameState === 'PAUSED'}
            offsetMs={offsetMs}
            getPlaybackTimeMs={getPlaybackTimeMs}
            onHudUpdate={setHud}
            onFinish={handleFinish}
          />

          {/* Low-Occlusion Perimeter HUD (pointer-events-none wrapper) */}
          <div className="pointer-events-none absolute inset-0 flex flex-col justify-between p-4 sm:p-6">
            {/* Top Track Progress Hairline */}
            <div className="absolute left-0 top-0 h-1 w-full bg-white/10">
              <div
                className="h-full w-full origin-left bg-[#1DB954] transition-transform duration-100"
                style={{ transform: `scaleX(${progressRatio})` }}
              />
            </div>

            {/* Top Perimeter Clusters */}
            <div className="flex items-start justify-between gap-2 sm:gap-4 pt-1">
              {/* Top-Left: Track Identity */}
              <div className="flex items-center gap-2.5 sm:gap-3 min-w-0 max-w-[46vw] sm:max-w-[42vw]">
                <img
                  src={selectedTrack.albumArt || VINYL_FALLBACK}
                  alt={selectedTrack.name}
                  referrerPolicy="no-referrer"
                  onError={(e) => {
                    e.currentTarget.src = VINYL_FALLBACK;
                  }}
                  className="h-10 w-10 sm:h-12 sm:w-12 shrink-0 rounded-md object-cover border border-white/15 bg-[#131722]"
                />
                <div className="min-w-0">
                  <div className="truncate font-display text-xs sm:text-base font-bold text-[#f4f2ed]">
                    {selectedTrack.name}
                  </div>
                  <div className="truncate text-[11px] sm:text-xs text-[#f4f2ed]/70">{selectedTrack.artist}</div>
                  <div className="mt-0.5 hidden sm:flex flex-wrap items-center gap-1.5 sm:gap-2 font-mono text-[10px] sm:text-[11px] text-[#f4f2ed]/55 tabular-nums">
                    <span>{activeBpm} BPM</span>
                    <span aria-hidden="true">·</span>
                    <span className="capitalize hidden sm:inline">{difficulty}</span>
                    <span aria-hidden="true" className="hidden sm:inline">·</span>
                    <span>
                      {formatMs(hud.elapsedMs)} / {formatMs(hud.totalMs)}
                    </span>
                  </div>
                </div>
              </div>

              {/* Top-Right: Score, Accuracy, Groove & Action Buttons */}
              <div className="flex items-start gap-2 sm:gap-4">
                <div className="text-right font-mono tabular-nums">
                  <div className="font-display text-xl sm:text-3xl font-extrabold leading-none text-[#f4f2ed]">
                    {hud.score.toLocaleString()}
                  </div>
                  <div className="mt-1 hidden sm:flex items-center justify-end gap-1.5 sm:gap-2 text-[11px] sm:text-xs text-[#f4f2ed]/75">
                    <span>{hud.accuracy.toFixed(1)}%</span>
                    <span aria-hidden="true">·</span>
                    <motion.span
                      key={hud.combo}
                      initial={hud.combo > 0 ? { scale: 1.28 } : false}
                      animate={{ scale: 1 }}
                      transition={{ duration: 0.16 }}
                      className="inline-block text-amber-400 font-bold"
                    >
                      {hud.combo}x
                    </motion.span>
                  </div>
                  <div className="mt-1.5 hidden sm:flex items-center justify-end gap-2 text-[10px] sm:text-[11px]">
                    <span className="text-[#f4f2ed]/65">
                      GROOVE {hud.groove}% <span className="hidden sm:inline">· {getGrooveLabel(hud.groove)}</span>
                    </span>
                    <div className="hidden sm:block h-1.5 w-20 overflow-hidden rounded-sm bg-white/12">
                      <div
                        className={`h-full w-full origin-left transition-transform duration-150 ${
                          hud.groove >= 45 ? 'bg-[#1DB954]' : 'bg-rose-500'
                        }`}
                        style={{ transform: `scaleX(${hud.groove / 100})` }}
                      />
                    </div>
                  </div>
                </div>

                <div className="pointer-events-auto flex items-center gap-2">
                  <button
                    type="button"
                    onClick={toggleMute}
                    aria-label={muted ? 'Unmute audio' : 'Mute audio'}
                    className="inline-flex h-10 w-10 items-center justify-center rounded-lg border border-white/15 bg-[#131722] text-[#f4f2ed]/85 hover:text-white hover:border-white/30 cursor-pointer"
                  >
                    {muted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
                  </button>
                  <button
                    type="button"
                    onClick={pauseGame}
                    aria-label="Pause game"
                    className="inline-flex h-10 w-10 items-center justify-center rounded-lg border border-white/15 bg-[#131722] text-[#f4f2ed]/85 hover:text-white hover:border-white/30 cursor-pointer"
                  >
                    <Pause className="h-4 w-4" />
                  </button>
                </div>
              </div>
            </div>

            {playbackNotice && !(IS_TOUCH_DEVICE && /^(Playing|Synced)/.test(playbackNotice)) && (
              <div className="pointer-events-auto flex flex-wrap items-center gap-3 self-start font-mono text-[11px] text-[#f4f2ed]/65">
                <span>{playbackNotice}</span>
                {playbackMode === 'silent_timer' && (
                  <a
                    href={`https://open.spotify.com/track/${encodeURIComponent(selectedTrack.id)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 rounded border border-[#1DB954]/40 bg-[#1DB954]/15 px-2.5 py-1 text-[11px] font-semibold text-[#1DB954] hover:bg-[#1DB954]/25"
                  >
                    <span>Open in Spotify</span>
                    <ExternalLink className="h-3 w-3" />
                  </a>
                )}
              </div>
            )}
          </div>

          {/* Pause Modal */}
          <AnimatePresence>
            {gameState === 'PAUSED' && (
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.18 }}
                className="cadence-scroll absolute inset-0 z-30 flex items-center justify-center overflow-y-auto bg-black/75 p-4"
              >
                <motion.div
                  initial={{ opacity: 0, scale: 0.92, y: 14 }}
                  animate={{ opacity: 1, scale: 1, y: 0 }}
                  exit={{ opacity: 0, scale: 0.95, y: 8 }}
                  transition={{ type: 'spring', stiffness: 420, damping: 30 }}
                  className="cadence-scroll my-auto w-full max-w-sm max-h-[92dvh] overflow-y-auto rounded-xl border border-white/15 bg-[#131722] p-6 shadow-2xl"
                >
                  <div className="flex items-center gap-3">
                    <img
                      src={selectedTrack.albumArt || VINYL_FALLBACK}
                      alt={selectedTrack.name}
                      referrerPolicy="no-referrer"
                      onError={(e) => {
                        e.currentTarget.src = VINYL_FALLBACK;
                      }}
                      className="h-11 w-11 shrink-0 rounded-lg object-cover border border-white/12 bg-[#1c2231]"
                    />
                    <div className="min-w-0">
                      <h2 className="font-display text-2xl font-bold text-[#f4f2ed] leading-tight">Paused</h2>
                      <p className="text-xs text-[#f4f2ed]/65 truncate">
                        {selectedTrack.name} · {selectedTrack.artist}
                      </p>
                    </div>
                  </div>

                  <div className="mt-5 space-y-2.5">
                    <div className="flex items-center justify-between rounded-lg border border-white/10 bg-[#0b0d12] px-3.5 py-2.5 text-xs">
                      <span className="text-[#f4f2ed]/75">Tile Shape</span>
                      <div className="inline-flex items-center gap-1">
                        {(
                          [
                            ['arcade', 'Arcade'],
                            ['crystal', 'Crystal'],
                            ['comic', 'Comic'],
                          ] as const
                        ).map(([styleId, label]) => (
                          <button
                            key={styleId}
                            type="button"
                            onClick={() => setTileStyle(styleId)}
                            className={`px-2 py-1 rounded text-[11px] font-semibold cursor-pointer transition-colors ${
                              tileStyle === styleId
                                ? 'bg-[#f4f2ed] text-[#0b0d12]'
                                : 'bg-[#131722] text-[#f4f2ed]/70 hover:text-white'
                            }`}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="flex items-center justify-between rounded-lg border border-white/10 bg-[#0b0d12] px-3.5 py-2.5 text-xs">
                      <span className="text-[#f4f2ed]/75">Tile Speed</span>
                    <div className="inline-flex items-center gap-1 font-mono">
                      {([0.75, 1, 1.25, 1.5, 2] as const).map((scale) => (
                        <button
                          key={scale}
                          type="button"
                          onClick={() => setSpeedScale(scale)}
                          className={`px-2.5 py-1 rounded text-xs font-semibold cursor-pointer ${
                            speedScale === scale
                              ? 'bg-[#1DB954] text-[#07110a]'
                              : 'bg-[#131722] text-[#f4f2ed]/70 hover:text-white'
                          }`}
                        >
                          {scale === 1 ? '1x' : `${scale}x`}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center justify-between rounded-lg border border-white/10 bg-[#0b0d12] px-3.5 py-2.5 text-xs">
                    <span className="text-[#f4f2ed]/75">Tile Hit Clicks</span>
                    <button
                      type="button"
                      onClick={() => setHitFxForSpotify((v) => !v)}
                      className={`px-3 py-1 rounded text-xs font-semibold cursor-pointer ${
                        hitFxForSpotify
                          ? 'bg-[#1DB954] text-[#07110a]'
                          : 'bg-[#131722] text-[#f4f2ed]/70 hover:text-white'
                      }`}
                    >
                      {hitFxForSpotify ? 'On' : 'Off'}
                    </button>
                  </div>

                  <div className="flex items-center justify-between rounded-lg border border-white/10 bg-[#0b0d12] px-3.5 py-2.5 text-xs">
                    <span className="text-[#f4f2ed]/75">Audio Latency Offset</span>
                    <div className="flex items-center gap-2 font-mono tabular-nums">
                      <button
                        type="button"
                        onClick={() => setOffsetMs((v) => Math.max(-150, v - 10))}
                        className="h-7 w-7 rounded border border-white/15 bg-[#131722] cursor-pointer"
                      >
                        -
                      </button>
                      <span className="w-12 text-center">
                        {offsetMs >= 0 ? `+${offsetMs}` : offsetMs}ms
                      </span>
                      <button
                        type="button"
                        onClick={() => setOffsetMs((v) => Math.min(150, v + 10))}
                        className="h-7 w-7 rounded border border-white/15 bg-[#131722] cursor-pointer"
                      >
                        +
                      </button>
                    </div>
                  </div>

                  <div className="flex items-center justify-between rounded-lg border border-white/10 bg-[#0b0d12] px-3.5 py-2.5 text-xs">
                    <span className="text-[#f4f2ed]/75">When Song Finishes</span>
                    <div className="inline-flex items-center gap-1">
                      {(
                        [
                          ['auto_countdown', 'Auto'],
                          ['auto_instant', 'Non-Stop'],
                          ['pause_manual', 'Pause'],
                        ] as const
                      ).map(([modeId, label]) => (
                        <button
                          key={modeId}
                          type="button"
                          onClick={() => setPlaylistFlowMode(modeId)}
                          className={`px-2 py-1 rounded text-[11px] font-semibold cursor-pointer ${
                            playlistFlowMode === modeId
                              ? 'bg-[#1DB954] text-[#07110a]'
                              : 'bg-[#131722] text-[#f4f2ed]/70 hover:text-white'
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {resumeProblem && (
                  <div className="mt-4 rounded-lg border border-amber-400/40 bg-amber-400/10 p-3.5 text-xs text-[#f4f2ed]/85">
                    <p className="font-semibold text-amber-300">Spotify did not answer</p>
                    <p className="mt-1 leading-relaxed">
                      Open the Spotify app, play any song for a second, come back, and tap Resume again.
                    </p>
                    {resumeReason && (
                      <p className="mt-2 break-words rounded-md bg-black/30 p-2 font-mono text-[11px] leading-relaxed text-[#f4f2ed]/65">
                        {resumeReason}
                      </p>
                    )}
                    <div className="mt-2.5 flex flex-wrap gap-2">
                      <a
                        href="spotify://"
                        className="rounded-md bg-[#1DB954] px-3 py-2 text-xs font-bold text-[#07110a]"
                      >
                        Open Spotify
                      </a>
                      <button
                        type="button"
                        onClick={continueWithoutMusic}
                        className="rounded-md border border-white/20 px-3 py-2 text-xs font-semibold text-[#f4f2ed] cursor-pointer"
                      >
                        Continue without music
                      </button>
                    </div>
                  </div>
                )}

                  <div className="mt-6 flex flex-col gap-2.5">
                    <motion.button
                      type="button"
                      whileHover={{ scale: 1.02 }}
                      whileTap={{ scale: 0.97 }}
                      onClick={resumeGame}
                      className="w-full py-3 rounded-lg bg-[#1DB954] text-[#07110a] font-display text-sm font-bold hover:bg-[#1ed760] cursor-pointer"
                    >
                      Resume
                    </motion.button>
                    <button
                      type="button"
                      onClick={() => void startTrack(selectedTrack, difficulty)}
                      className="w-full py-2.5 rounded-lg border border-white/15 bg-[#0b0d12] text-sm font-semibold text-[#f4f2ed] hover:border-white/30 cursor-pointer"
                    >
                      Restart Track
                    </button>
                    <button
                      type="button"
                      onClick={returnToTitle}
                      className="w-full py-2.5 rounded-lg text-sm font-medium text-[#f4f2ed]/70 hover:text-white cursor-pointer"
                    >
                      Change Track
                    </button>
                  </div>
                </motion.div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      )}

      {/* RESULTS / SUMMARY MODAL */}
      {gameState === 'RESULTS' && runStats && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.25 }}
          className="cadence-scroll relative flex min-h-dvh w-full items-center justify-center overflow-y-auto bg-[#0b0d12] p-4 sm:p-6 lg:h-full"
        >
          <img
            src={STAGE_BACKDROP}
            alt="Stage backdrop"
            referrerPolicy="no-referrer"
            className="pointer-events-none fixed inset-0 h-full w-full object-cover opacity-30 lg:absolute"
          />
          <HomeStageArt bpm={activeBpm} variant="results" />
          <motion.div
            initial={{ opacity: 0, y: 24, scale: 0.95 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            transition={{ type: 'spring', stiffness: 320, damping: 26 }}
            className="cadence-scroll relative z-10 my-auto w-full max-w-lg max-h-[92dvh] overflow-y-auto rounded-xl border border-white/15 bg-[#131722]/96 p-5 sm:p-8 shadow-2xl"
          >
            <div className="flex items-start justify-between gap-4">
              <div className="flex items-center gap-4 min-w-0">
                <motion.img
                  initial={{ scale: 0.85, rotate: -6 }}
                  animate={{ scale: 1, rotate: 0 }}
                  transition={{ type: 'spring', stiffness: 360, damping: 22 }}
                  src={runStats.albumArt}
                  alt={runStats.trackName}
                  referrerPolicy="no-referrer"
                  onError={(e) => {
                    e.currentTarget.src = VINYL_FALLBACK;
                  }}
                  className="h-16 w-16 shrink-0 rounded-lg object-cover bg-[#1c2231]"
                />
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-[#1DB954]">
                    {runStats.isVictory ? 'TRACK CLEARED' : 'SESSION COMPLETE'}
                    {runStats.isNewBest ? ' · NEW PERSONAL BEST' : ''}
                  </div>
                  <h2 className="mt-0.5 truncate font-display text-xl font-bold text-[#f4f2ed]">
                    {runStats.trackName}
                  </h2>
                  <p className="truncate text-sm text-[#f4f2ed]/65">
                    {runStats.artist} · {runStats.difficulty}
                  </p>
                </div>
              </div>

              <motion.div
                initial={{ scale: 2.1, rotate: -18, opacity: 0 }}
                animate={{ scale: 1, rotate: 0, opacity: 1 }}
                transition={{ type: 'spring', stiffness: 420, damping: 18, delay: 0.14 }}
                className="flex h-16 w-16 shrink-0 items-center justify-center rounded-xl border border-[#1DB954]/45 bg-[#0b0d12] font-display text-4xl font-extrabold text-[#1DB954] shadow-[0_0_24px_rgba(29,185,84,0.22)]"
              >
                {runStats.rank}
              </motion.div>
            </div>

            <div className="mt-6 grid grid-cols-3 gap-3 border-y border-white/10 py-5 font-mono tabular-nums">
              <motion.div
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 0.12 }}
              >
                <div className="text-xs text-[#f4f2ed]/55">Score</div>
                <div className="mt-1 font-display text-2xl font-bold text-[#f4f2ed]">
                  <AnimatedScore value={runStats.score} />
                </div>
              </motion.div>
              <motion.div
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 0.18 }}
              >
                <div className="text-xs text-[#f4f2ed]/55">Accuracy</div>
                <div className="mt-1 font-display text-2xl font-bold text-[#f4f2ed]">
                  {runStats.accuracy.toFixed(1)}%
                </div>
              </motion.div>
              <motion.div
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 0.24 }}
              >
                <div className="text-xs text-[#f4f2ed]/55">Max Combo</div>
                <div className="mt-1 font-display text-2xl font-bold text-amber-400">
                  {runStats.maxCombo}x
                </div>
              </motion.div>
            </div>

            <div className="mt-5 grid grid-cols-4 gap-2 text-center font-mono text-xs tabular-nums">
              {[
                { label: 'PERFECT', count: runStats.perfect, color: 'text-[#1DB954]' },
                { label: 'GREAT', count: runStats.great, color: 'text-amber-400' },
                { label: 'GOOD', count: runStats.good, color: 'text-slate-400' },
                { label: 'MISS', count: runStats.miss, color: 'text-rose-400' },
              ].map((stat, idx) => (
                <motion.div
                  key={stat.label}
                  initial={{ opacity: 0, y: 10, scale: 0.94 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  transition={{ delay: 0.22 + idx * 0.05, type: 'spring', stiffness: 360, damping: 24 }}
                  className="rounded-lg bg-[#0b0d12] py-2.5 px-2"
                >
                  <div className={`${stat.color} font-semibold`}>{stat.label}</div>
                  <div className="mt-1 text-base font-bold text-[#f4f2ed]">{stat.count}</div>
                </motion.div>
              ))}
            </div>

            {canAdvancePlaylist && (
              <div className="mt-5 flex flex-col gap-2.5 rounded-lg border border-white/10 bg-[#0b0d12] px-3.5 py-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5 min-w-0">
                    {effectiveNextTrack && (
                      <img
                        src={effectiveNextTrack.albumArt || VINYL_FALLBACK}
                        alt={effectiveNextTrack.name}
                        referrerPolicy="no-referrer"
                        onError={(e) => {
                          e.currentTarget.src = VINYL_FALLBACK;
                        }}
                        className="h-9 w-9 shrink-0 rounded object-cover bg-[#1c2231]"
                      />
                    )}
                    <div className="min-w-0">
                      <div className="text-[11px] font-medium text-[#1DB954]">
                        {playlistFlowMode === 'auto_countdown' && autoNextCountdown !== null
                          ? `Paused · Next track in ${autoNextCountdown}s`
                          : playlistFlowMode === 'auto_instant'
                            ? 'Non-Stop Playlist Mode'
                            : 'Paused · Ready when you are'}
                      </div>
                      <div className="truncate text-xs font-semibold text-[#f4f2ed]">
                        {effectiveNextTrack
                          ? `${effectiveNextTrack.name} · ${effectiveNextTrack.artist}`
                          : 'Next track in your Spotify playlist'}
                      </div>
                    </div>
                  </div>
                </div>

                {playlistFlowMode === 'auto_countdown' && autoNextCountdown !== null && (
                  <div className="h-1 w-full overflow-hidden rounded-full bg-white/10">
                    <motion.div
                      className="h-full origin-left bg-[#1DB954]"
                      animate={{ scaleX: Math.max(0, Math.min(1, autoNextCountdown / 4)) }}
                      transition={{ duration: 0.9, ease: 'linear' }}
                    />
                  </div>
                )}

                <div className="flex items-center justify-between gap-2 border-t border-white/8 pt-2 text-[11px]">
                  <span className="text-[#f4f2ed]/55">Next track control</span>
                  <div className="inline-flex items-center gap-1">
                    {(
                      [
                        ['auto_countdown', 'Auto (4s)'],
                        ['auto_instant', 'Non-Stop'],
                        ['pause_manual', 'Pause'],
                      ] as const
                    ).map(([modeId, label]) => (
                      <button
                        key={modeId}
                        type="button"
                        onClick={() => {
                          setPlaylistFlowMode(modeId);
                          if (modeId === 'auto_countdown') {
                            setAutoNextCountdown(4);
                          } else if (modeId === 'pause_manual') {
                            setAutoNextCountdown(null);
                          } else if (modeId === 'auto_instant') {
                            void advanceToNextTrack();
                          }
                        }}
                        className={`px-2 py-1 rounded text-[11px] font-semibold whitespace-nowrap shrink-0 cursor-pointer ${
                          playlistFlowMode === modeId
                            ? 'bg-[#1DB954]/20 text-[#1DB954]'
                            : 'bg-[#131722] text-[#f4f2ed]/65 hover:text-white'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}

            <div className="mt-5 flex items-center gap-3">
              <motion.button
                type="button"
                whileHover={{ y: -1 }}
                whileTap={{ scale: 0.97 }}
                onClick={() => {
                  setAutoNextCountdown(null);
                  if (selectedTrack) void startTrack(selectedTrack, difficulty);
                }}
                className="flex-1 inline-flex items-center justify-center gap-2 py-3 px-4 rounded-lg border border-white/15 bg-[#0b0d12] text-sm font-semibold text-[#f4f2ed] hover:border-white/30 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <RotateCcw className="h-4 w-4" />
                <span>Play Again</span>
              </motion.button>
              {canAdvancePlaylist ? (
                <motion.button
                  type="button"
                  whileHover={{ scale: 1.02 }}
                  whileTap={{ scale: 0.96 }}
                  disabled={advancingNext}
                  onClick={() => void advanceToNextTrack()}
                  className="cadence-cta-sheen flex-1 inline-flex items-center justify-center gap-2 py-3 px-4 rounded-lg bg-[#1DB954] text-[#07110a] font-display text-sm font-bold hover:bg-[#1ed760] whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
                >
                  <SkipForward className="h-4 w-4 fill-current" />
                  <span>
                    {advancingNext
                      ? 'Loading...'
                      : playlistFlowMode === 'auto_countdown' && autoNextCountdown !== null
                        ? `Next Track (${autoNextCountdown}s)`
                        : 'Next Track'}
                  </span>
                </motion.button>
              ) : (
                <motion.button
                  type="button"
                  whileHover={{ scale: 1.02 }}
                  whileTap={{ scale: 0.96 }}
                  onClick={returnToTitle}
                  className="cadence-cta-sheen flex-1 py-3 px-4 rounded-lg bg-[#1DB954] text-[#07110a] font-display text-sm font-bold hover:bg-[#1ed760] whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Back to Deck
                </motion.button>
              )}
            </div>

            {canAdvancePlaylist && (
              <div className="mt-3 text-center">
                <button
                  type="button"
                  onClick={returnToTitle}
                  className="text-xs font-medium text-[#f4f2ed]/60 hover:text-[#f4f2ed] cursor-pointer"
                >
                  Back to Spotify Track Deck
                </button>
              </div>
            )}
          </motion.div>
        </motion.div>
      )}

      {/* SPOTIFY OAUTH SETUP MODAL */}
      <AnimatePresence>
        {showSetupModal && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            className="cadence-scroll fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-black/80 p-4"
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.94, y: 12 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.96, y: 8 }}
              transition={{ type: 'spring', stiffness: 420, damping: 30 }}
              className="cadence-scroll my-auto w-full max-w-lg max-h-[92dvh] overflow-y-auto rounded-xl border border-white/15 bg-[#131722] p-6"
            >
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="font-display text-xl font-bold text-[#f4f2ed]">
                  Connect Your Spotify API App
                </h2>
                <p className="mt-1 text-xs text-[#f4f2ed]/65">
                  Register this callback URL in your Spotify Developer Dashboard and add your Client ID and Secret to Settings &gt; Secrets.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowSetupModal(false)}
                aria-label="Close setup modal"
                className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-white/12 text-[#f4f2ed]/70 hover:text-white cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-5 space-y-4 text-xs text-[#f4f2ed]/80">
              <div>
                <div className="font-semibold text-[#f4f2ed]">1. Add Redirect URI in Spotify Dashboard</div>
                <div className="mt-1.5 flex items-center gap-2 rounded-lg border border-white/12 bg-[#0b0d12] p-2.5">
                  <code className="flex-1 truncate font-mono text-[11px] text-[#1DB954]">
                    {callbackUrl}
                  </code>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard.writeText(callbackUrl);
                      setCopiedCallback(true);
                      window.setTimeout(() => setCopiedCallback(false), 1800);
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded bg-white/10 text-[#f4f2ed] hover:bg-white/20 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {copiedCallback ? <Check className="h-3.5 w-3.5 text-[#1DB954]" /> : <Copy className="h-3.5 w-3.5" />}
                    <span>{copiedCallback ? 'Copied' : 'Copy'}</span>
                  </button>
                </div>
              </div>

              <div>
                <div className="font-semibold text-[#f4f2ed]">2. Set Secrets in AI Studio</div>
                <p className="mt-1 text-[#f4f2ed]/65 leading-relaxed">
                  Open <strong className="text-[#f4f2ed]">Settings &gt; Secrets</strong> and add{' '}
                  <code className="font-mono text-[#f4f2ed]">SPOTIFY_CLIENT_ID</code> and{' '}
                  <code className="font-mono text-[#f4f2ed]">SPOTIFY_CLIENT_SECRET</code> from your Spotify Developer Dashboard.
                </p>
              </div>

              <div>
                <div className="font-semibold text-[#f4f2ed]">3. Enable Web Playback SDK (Optional for Premium)</div>
                <p className="mt-1 text-[#f4f2ed]/65 leading-relaxed">
                  In your Spotify App settings, check <strong className="text-[#f4f2ed]">Web API</strong> and{' '}
                  <strong className="text-[#f4f2ed]">Web Playback SDK</strong>. Premium accounts play full tracks directly in-browser or on your active Spotify Connect device; Free accounts can use 30s previews or sync live with any song playing in Spotify.
                </p>
              </div>
            </div>

              <div className="mt-6 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowSetupModal(false)}
                  className="px-4 py-2 text-xs font-semibold rounded-lg bg-[#f4f2ed] text-[#0b0d12] hover:bg-white cursor-pointer"
                >
                  Done
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {needSpotifyApp && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-4 sm:items-center"
          >
            <motion.div
              initial={{ opacity: 0, y: 20, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 12, scale: 0.96 }}
              transition={{ type: 'spring', stiffness: 400, damping: 28 }}
              className="w-full max-w-sm rounded-xl border border-white/15 bg-[#131722] p-5"
            >
            <h2 className="font-display text-xl font-bold text-[#f4f2ed]">Open the Spotify app first</h2>
            <p className="mt-2 text-sm text-[#f4f2ed]/75">
              No Spotify app is awake on this phone, and the music cannot play inside this page. Open the Spotify
              app, play any song for a second, then come back and tap Try again.
            </p>
            {spotifyReason && (
              <p className="mt-2 break-words rounded-md bg-black/30 p-2.5 font-mono text-[11px] leading-relaxed text-[#f4f2ed]/65">
                {spotifyReason}
              </p>
            )}
            <div className="mt-4 flex flex-col gap-2">
              <a
                href="spotify://"
                className="inline-flex items-center justify-center rounded-lg bg-[#1DB954] px-4 py-3 text-sm font-bold text-[#07110a]"
              >
                Open Spotify
              </a>
              <button
                type="button"
                onClick={() => {
                  const last = lastStartRef.current;
                  if (last) void startTrack(last.track, last.diff, last.queue);
                }}
                className="rounded-lg border border-white/20 px-4 py-3 text-sm font-semibold text-[#f4f2ed] cursor-pointer"
              >
                Try again
              </button>
              <button
                type="button"
                onClick={async () => {
                  const last = lastStartRef.current;
                  if (!last) return;
                  allowSilentRef.current = true;
                  try {
                    await startTrack(last.track, last.diff, last.queue);
                  } finally {
                    allowSilentRef.current = false;
                  }
                }}
                className="px-4 py-2 text-xs text-[#f4f2ed]/60 underline cursor-pointer"
              >
                Play without music
              </button>
              <button
                type="button"
                onClick={() => setNeedSpotifyApp(false)}
                className="px-4 py-1 text-xs text-[#f4f2ed]/50 cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </motion.div>
        </motion.div>
      )}
      </AnimatePresence>
    </div>
  );
}
