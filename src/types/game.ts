export type Difficulty = 'easy' | 'normal' | 'hard';

export type TileStyle = 'arcade' | 'crystal' | 'comic';

export type GameState = 'TITLE' | 'PLAYING' | 'PAUSED' | 'RESULTS';

export type Judgment = 'PERFECT' | 'GREAT' | 'GOOD' | 'MISS';

export type TrackSource = 'spotify';

export type PlaybackMode = 'spotify_sdk' | 'preview_audio' | 'live_spotify_sync' | 'silent_timer';

export interface CurrentlyPlayingState {
  active: boolean;
  isPlaying: boolean;
  progressMs: number;
  deviceId?: string | null;
  deviceName: string | null;
  track: TrackItem | null;
}

export interface TrackItem {
  id: string;
  uri: string;
  name: string;
  artist: string;
  album: string;
  albumArt: string;
  durationMs: number;
  previewUrl: string | null;
  popularity: number;
  explicit: boolean;
  bpm: number | null;
  energy: number | null;
  danceability: number | null;
  source: TrackSource;
}

export interface PlaylistSummary {
  id: string;
  name: string;
  trackCount: number;
  imageUrl: string;
  owner: string;
  isRecent?: boolean;
  fallbackTracks?: TrackItem[];
}

export interface SpotifyUser {
  id: string;
  displayName: string;
  email: string | null;
  product: string;
  country: string;
  avatarUrl: string | null;
}

export interface SpotifyDevice {
  id: string;
  name: string;
  type: string;
  isActive: boolean;
  isRestricted: boolean;
  volumePercent: number | null;
}

export interface BeatNote {
  id: number;
  lane: 0 | 1 | 2 | 3;
  timeMs: number;
  durationMs: number;
  hit: boolean;
  missed: boolean;
  holding: boolean;
  holdCompleted: boolean;
  holdTicksAwarded: number;
}

export interface HudSnapshot {
  score: number;
  combo: number;
  maxCombo: number;
  accuracy: number;
  groove: number;
  elapsedMs: number;
  totalMs: number;
  perfect: number;
  great: number;
  good: number;
  miss: number;
  lastJudgment: Judgment | null;
}

export interface RunStats {
  trackId: string;
  trackName: string;
  artist: string;
  albumArt: string;
  difficulty: Difficulty;
  score: number;
  maxCombo: number;
  accuracy: number;
  groove: number;
  perfect: number;
  great: number;
  good: number;
  miss: number;
  totalNotes: number;
  rank: 'S' | 'A' | 'B' | 'C' | 'D';
  isVictory: boolean;
  isNewBest: boolean;
}

export interface BestScoreRecord {
  score: number;
  accuracy: number;
  rank: 'S' | 'A' | 'B' | 'C' | 'D';
}
