import type { BeatNote, BestScoreRecord, Difficulty, TrackItem } from '../types/game';

function hashString(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function resolveEffectiveBpm(track: TrackItem): number {
  if (track.bpm && track.bpm >= 72 && track.bpm <= 190) {
    return Math.round(track.bpm);
  }
  const h = hashString(track.id + track.name);
  return 98 + (h % 44);
}

/**
 * Tiles fall faster for fast songs and slower for slow ones, so the speed matches the song's feel.
 * 110 BPM is the neutral point; the range is kept gentle so no song becomes unplayable.
 */
export function getTempoSpeedFactor(bpm: number): number {
  if (!Number.isFinite(bpm) || bpm <= 0) return 1;
  return Math.min(1.4, Math.max(0.85, bpm / 110));
}

export function getScrollSpeedPxPerSec(difficulty: Difficulty, speedScale = 1): number {
  const base = difficulty === 'easy' ? 320 : difficulty === 'normal' ? 420 : 560;
  return base * speedScale;
}

export function generateBeatmap(
  track: TrackItem,
  difficulty: Difficulty,
  playDurationMs: number,
  startAtMs = 0,
): { notes: BeatNote[]; bpm: number; beatIntervalMs: number } {
  const bpm = resolveEffectiveBpm(track);
  const beatIntervalMs = 60_000 / bpm;
  const rng = mulberry32(hashString(`${track.id}:${difficulty}:${bpm}`));

  const notes: BeatNote[] = [];
  const laneBusyUntil = [0, 0, 0, 0];
  let lastGlobalNoteEnd = 0;
  let nextId = 1;

  const leadInMs = 2000;
  const minSpawnMs = startAtMs > 0 ? startAtMs + 1800 : leadInMs;
  const endPaddingMs = 1500;
  const usableEndMs = Math.min(
    playDurationMs - 500,
    Math.max(minSpawnMs, playDurationMs - endPaddingMs),
  );

  const stepDivisor = difficulty === 'easy' ? 1 : difficulty === 'normal' ? 2 : 4;
  const stepMs = beatIntervalMs / stepDivisor;
  const minGlobalGapMs = difficulty === 'easy' ? 460 : difficulty === 'normal' ? 320 : 150;

  let lastLane = Math.floor(rng() * 4);
  let patternDir: 1 | -1 = 1;
  let stepIndex = 0;

  for (let t = leadInMs; t < usableEndMs; t += stepMs, stepIndex++) {
    const beatPosition = stepIndex / stepDivisor;
    const measureIndex = Math.floor(beatPosition / 4);
    const beatInMeasure = beatPosition % 4;
    const isDownbeat = Math.abs(beatInMeasure) < 0.001;
    const isQuarterBeat = Math.abs(beatPosition - Math.round(beatPosition)) < 0.001;
    const isEighthBeat = Math.abs(beatPosition * 2 - Math.round(beatPosition * 2)) < 0.001;

    // Musical phrasing: brief breathing space every 8th measure
    if (measureIndex > 0 && measureIndex % 8 === 7 && beatInMeasure >= 2.5) {
      continue;
    }

    const roundedTime = Math.round(t);
    if (roundedTime - lastGlobalNoteEnd < minGlobalGapMs) {
      continue;
    }

    let spawnProb = 0;
    if (difficulty === 'easy') {
      spawnProb = isDownbeat ? 0.92 : isQuarterBeat ? 0.58 : 0;
    } else if (difficulty === 'normal') {
      spawnProb = isDownbeat ? 0.95 : isQuarterBeat ? 0.72 : isEighthBeat ? 0.25 : 0;
    } else {
      spawnProb = isDownbeat ? 0.98 : isQuarterBeat ? 0.85 : isEighthBeat ? 0.56 : 0.24;
    }

    if (rng() > spawnProb) continue;

    // Choose musical lane progression; keep lane jumps gentler on easy/normal for mouse travel
    let lane = lastLane;
    const moveRoll = rng();
    if (difficulty !== 'hard') {
      if (moveRoll < 0.65) {
        lane = lastLane + patternDir;
        if (lane < 0 || lane > 3) {
          patternDir = (patternDir * -1) as 1 | -1;
          lane = lastLane + patternDir;
        }
      } else if (moveRoll < 0.88) {
        const neighbors = [lastLane - 1, lastLane + 1].filter((l) => l >= 0 && l <= 3);
        lane = neighbors[Math.floor(rng() * neighbors.length)];
      } else {
        lane = lastLane;
      }
    } else if (moveRoll < 0.45) {
      lane = (lastLane + patternDir + 4) % 4;
      if (lane === 0 || lane === 3) patternDir = (patternDir * -1) as 1 | -1;
    } else if (moveRoll < 0.82) {
      const candidates = [0, 1, 2, 3].filter((l) => l !== lastLane);
      lane = candidates[Math.floor(rng() * candidates.length)];
    } else {
      lane = Math.floor(rng() * 4);
    }

    if (laneBusyUntil[lane] > roundedTime - 120) {
      const freeLanes = [0, 1, 2, 3].filter((l) => laneBusyUntil[l] <= roundedTime - 120);
      if (freeLanes.length === 0) continue;
      lane = freeLanes[Math.floor(rng() * freeLanes.length)];
    }

    // Sustain hold tiles on strong beats for normal & hard
    let durationMs = 0;
    const canHold =
      (difficulty === 'normal' && isDownbeat && rng() < 0.22) ||
      (difficulty === 'hard' && isQuarterBeat && rng() < 0.24);

    if (canHold && roundedTime + beatIntervalMs * 1.5 < usableEndMs) {
      const holdBeats = rng() < 0.65 ? 1 : 1.5;
      durationMs = Math.round(beatIntervalMs * holdBeats);
    }

    if (roundedTime >= minSpawnMs) {
      notes.push({
        id: nextId++,
        lane: lane as 0 | 1 | 2 | 3,
        timeMs: roundedTime,
        durationMs,
        hit: false,
        missed: false,
        holding: false,
        holdCompleted: false,
        holdTicksAwarded: 0,
      });
    }
    laneBusyUntil[lane] = roundedTime + durationMs + (difficulty === 'hard' ? 140 : 220);
    lastGlobalNoteEnd = roundedTime + (difficulty === 'hard' ? 0 : durationMs);
    lastLane = lane;

    // Chord doubles only on Hyper (hard) so Chill and Groove are 100% playable with a single PC mouse
    if (difficulty === 'hard' && isDownbeat && durationMs === 0 && rng() < 0.28) {
      const partnerCandidates = [0, 1, 2, 3].filter(
        (l) => l !== lane && laneBusyUntil[l] <= roundedTime - 140,
      );
      if (partnerCandidates.length > 0) {
        const partnerLane = partnerCandidates[Math.floor(rng() * partnerCandidates.length)];
        if (roundedTime >= minSpawnMs) {
          notes.push({
            id: nextId++,
            lane: partnerLane as 0 | 1 | 2 | 3,
            timeMs: roundedTime,
            durationMs: 0,
            hit: false,
            missed: false,
            holding: false,
            holdCompleted: false,
            holdTicksAwarded: 0,
          });
        }
        laneBusyUntil[partnerLane] = roundedTime + 190;
      }
    }
  }

  notes.sort((a, b) => a.timeMs - b.timeMs || a.lane - b.lane);
  return { notes, bpm, beatIntervalMs };
}

const BEST_SCORES_KEY = 'cadence_best_scores_v1';

export function loadBestScores(): Record<string, BestScoreRecord> {
  try {
    const raw = window.localStorage.getItem(BEST_SCORES_KEY);
    if (!raw) return {};
    return JSON.parse(raw) as Record<string, BestScoreRecord>;
  } catch {
    return {};
  }
}

export function saveBestScore(
  trackId: string,
  difficulty: Difficulty,
  score: number,
  accuracy: number,
  rank: 'S' | 'A' | 'B' | 'C' | 'D',
): boolean {
  try {
    const all = loadBestScores();
    const key = `${trackId}::${difficulty}`;
    const prev = all[key];
    const isNewBest = !prev || score > prev.score;
    if (isNewBest) {
      all[key] = { score, accuracy, rank };
      window.localStorage.setItem(BEST_SCORES_KEY, JSON.stringify(all));
    }
    return isNewBest;
  } catch {
    return false;
  }
}

export function calculateRank(accuracy: number): 'S' | 'A' | 'B' | 'C' | 'D' {
  if (accuracy >= 95) return 'S';
  if (accuracy >= 88) return 'A';
  if (accuracy >= 75) return 'B';
  if (accuracy >= 60) return 'C';
  return 'D';
}
