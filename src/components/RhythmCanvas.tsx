import { useEffect, useRef } from 'react';
import { audioEngine } from '../lib/audioEngine';
import { getScrollSpeedPxPerSec, getTempoSpeedFactor } from '../lib/beatmap';
import type { BeatNote, Difficulty, HudSnapshot, Judgment, TileStyle } from '../types/game';

interface RhythmCanvasProps {
  notes: BeatNote[];
  bpm: number;
  difficulty: Difficulty;
  speedScale?: number;
  hitFxEnabled?: boolean;
  tapTiles?: boolean;
  tileStyle?: TileStyle;
  totalMs: number;
  paused: boolean;
  offsetMs: number;
  getPlaybackTimeMs: () => number;
  onHudUpdate: (snapshot: HudSnapshot) => void;
  onFinish: (snapshot: HudSnapshot) => void;
}

interface Particle {
  active: boolean;
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  size: number;
  color: string;
  shape: 0 | 1 | 2; // 0: circle spark, 1: 4-point star, 2: diamond shard
  rot: number;
  vrot: number;
}

interface TilePopEcho {
  active: boolean;
  x: number;
  y: number;
  w: number;
  h: number;
  age: number;
  duration: number;
  color: string;
  lightColor: string;
  style: TileStyle;
}

interface FloatingFeedback {
  text: string;
  color: string;
  age: number;
  duration: number;
}

const LANE_COLORS = ['#38BDF8', '#1DB954', '#F59E0B', '#A78BFA'];
const LANE_DARK_COLORS = ['#0E4F6E', '#0B4D24', '#6E4108', '#412D70'];
const LANE_LIGHT_COLORS = ['#93E2FD', '#5CE68C', '#FCD34D', '#D2C2FD'];
const LANE_KEYS = ['D', 'F', 'J', 'K'];
const KEY_TO_LANE: Record<string, number> = {
  KeyD: 0,
  ArrowLeft: 0,
  KeyF: 1,
  ArrowDown: 1,
  KeyJ: 2,
  ArrowUp: 2,
  KeyK: 3,
  ArrowRight: 3,
};

const HIT_WINDOWS = {
  PERFECT: 65,
  GREAT: 120,
  GOOD: 175,
};

function traceFourPointStar(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  outerR: number,
  innerR: number,
  rotation = 0,
) {
  ctx.beginPath();
  for (let i = 0; i < 8; i++) {
    const r = i % 2 === 0 ? outerR : innerR;
    const angle = rotation + (i * Math.PI) / 4;
    const px = x + Math.cos(angle) * r;
    const py = y + Math.sin(angle) * r;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
}

function traceTileShape(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  style: TileStyle,
  tapMode: boolean,
) {
  const hw = w / 2;
  const hh = h / 2;
  ctx.beginPath();

  if (style === 'crystal') {
    // Faceted octagonal / diamond-cut gem silhouette
    const cutX = Math.min(14, hw * 0.28);
    const cutY = Math.min(tapMode ? 22 : 11, hh * 0.48);
    ctx.moveTo(-hw + cutX, -hh);
    ctx.lineTo(hw - cutX, -hh);
    ctx.lineTo(hw, -hh + cutY);
    ctx.lineTo(hw, hh - cutY);
    ctx.lineTo(hw - cutX, hh);
    ctx.lineTo(-hw + cutX, hh);
    ctx.lineTo(-hw, hh - cutY);
    ctx.lineTo(-hw, -hh + cutY);
    ctx.closePath();
    return;
  }

  if (style === 'comic') {
    // Bold slanted parallelogram-capsule with dynamic forward lean
    const skew = tapMode ? Math.min(7, w * 0.08) : Math.min(9, w * 0.12);
    const r = tapMode ? 11 : 7;
    const topL = -hw + skew;
    const topR = hw + skew * 0.35;
    const botR = hw - skew;
    const botL = -hw - skew * 0.35;
    ctx.moveTo(topL + r, -hh);
    ctx.lineTo(topR - r, -hh);
    ctx.quadraticCurveTo(topR, -hh, topR - skew * 0.12, -hh + r);
    ctx.lineTo(botR + skew * 0.12, hh - r);
    ctx.quadraticCurveTo(botR, hh, botR - r, hh);
    ctx.lineTo(botL + r, hh);
    ctx.quadraticCurveTo(botL, hh, botL + skew * 0.12, hh - r);
    ctx.lineTo(topL - skew * 0.12, -hh + r);
    ctx.quadraticCurveTo(topL, -hh, topL + r, -hh);
    ctx.closePath();
    return;
  }

  // 'arcade' default: sculpted pillowy cushion with subtle pinched waist curves
  const radius = tapMode ? 16 : 11;
  const pinch = tapMode ? 3.5 : 2;
  ctx.moveTo(-hw + radius, -hh);
  ctx.lineTo(hw - radius, -hh);
  ctx.quadraticCurveTo(hw, -hh, hw, -hh + radius);
  ctx.quadraticCurveTo(hw - pinch, 0, hw, hh - radius);
  ctx.quadraticCurveTo(hw, hh, hw - radius, hh);
  ctx.lineTo(-hw + radius, hh);
  ctx.quadraticCurveTo(-hw, hh, -hw, hh - radius);
  ctx.quadraticCurveTo(-hw + pinch, 0, -hw, -hh + radius);
  ctx.quadraticCurveTo(-hw, -hh, -hw + radius, -hh);
  ctx.closePath();
}

export function RhythmCanvas({
  notes,
  bpm,
  difficulty,
  speedScale = 1,
  hitFxEnabled = false,
  tapTiles = false,
  tileStyle = 'arcade',
  totalMs,
  paused,
  offsetMs,
  getPlaybackTimeMs,
  onHudUpdate,
  onFinish,
}: RhythmCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pausedRef = useRef(paused);
  const offsetRef = useRef(offsetMs);
  const speedScaleRef = useRef(speedScale);
  const hitFxRef = useRef(hitFxEnabled);
  const tapTilesRef = useRef(tapTiles);
  const tileStyleRef = useRef<TileStyle>(tileStyle);
  const getTimeRef = useRef(getPlaybackTimeMs);
  const onHudRef = useRef(onHudUpdate);
  const onFinishRef = useRef(onFinish);

  pausedRef.current = paused;
  offsetRef.current = offsetMs;
  speedScaleRef.current = speedScale;
  hitFxRef.current = hitFxEnabled;
  tapTilesRef.current = tapTiles;
  tileStyleRef.current = tileStyle;
  getTimeRef.current = getPlaybackTimeMs;
  onHudRef.current = onHudUpdate;
  onFinishRef.current = onFinish;

  // Input state kept purely in refs so 60fps loop never triggers React renders
  const heldLanesRef = useRef<boolean[]>([false, false, false, false]);
  const hoveredLaneRef = useRef<number | null>(null);
  const justPressedQueueRef = useRef<Array<{ lane: number; y: number | null }>>([]);
  const activePointersRef = useRef<Map<number, number>>(new Map());

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    // Clone notes locally for isolated simulation
    const simNotes: BeatNote[] = notes.map((n) => ({ ...n }));
    const beatIntervalMs = 60_000 / bpm;

    // Pooled particles (zero GC allocations during play)
    const particles: Particle[] = Array.from({ length: 200 }, () => ({
      active: false,
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      life: 0,
      maxLife: 0.45,
      size: 4,
      color: '#1DB954',
      shape: 0,
      rot: 0,
      vrot: 0,
    }));

    // Pooled tile pop echoes for elastic hit-burst feedback
    const popEchoes: TilePopEcho[] = Array.from({ length: 16 }, () => ({
      active: false,
      x: 0,
      y: 0,
      w: 80,
      h: 36,
      age: 0,
      duration: 0.24,
      color: '#1DB954',
      lightColor: '#5CE68C',
      style: 'arcade',
    }));

    const laneFlash = [0, 0, 0, 0];
    const receptorKick = [0, 0, 0, 0];
    const hitRingProgress = [1, 1, 1, 1];

    // Style state: which tiles are pairs, drifting stars, hit ripples, and the combo-milestone flash.
    const pairOf = new Map<number, BeatNote>();
    {
      const byTime = new Map<number, BeatNote[]>();
      for (const n of simNotes) {
        if (n.durationMs > 0) continue;
        const group = byTime.get(n.timeMs) ?? [];
        group.push(n);
        byTime.set(n.timeMs, group);
      }
      for (const group of byTime.values()) {
        if (group.length === 2) {
          pairOf.set(group[0].id, group[1]);
          pairOf.set(group[1].id, group[0]);
        }
      }
    }
    const stars = Array.from({ length: 48 }, (_, i) => ({
      x: ((i * 97) % 100) / 100,
      y: ((i * 53) % 100) / 100,
      size: 0.9 + ((i * 31) % 10) / 7,
      speed: 8 + ((i * 17) % 14),
      isSparkle: i % 5 === 0,
      phase: i * 0.73,
    }));
    const ripples = Array.from({ length: 12 }, () => ({
      active: false,
      x: 0,
      y: 0,
      age: 0,
      color: '#FFFFFF',
    }));
    let milestoneFlash = 0;
    let feedback: FloatingFeedback | null = null;

    let score = 0;
    let combo = 0;
    let maxCombo = 0;
    let perfect = 0;
    let great = 0;
    let good = 0;
    let miss = 0;
    let groove = 80;
    let lastJudgment: Judgment | null = null;
    let finished = false;

    let hitstopTimer = 0;
    let shakePower = 0;
    let lastHudPushMs = 0;
    let lastFrameTime = performance.now();
    let rafId = 0;

    const spawnBurst = (x: number, y: number, color: string, count: number, preferStars = false) => {
      let spawned = 0;
      for (let i = 0; i < particles.length && spawned < count; i++) {
        const p = particles[i];
        if (!p.active) {
          const angle = -Math.PI * (0.08 + Math.random() * 0.84);
          const speed = 120 + Math.random() * 270;
          p.active = true;
          p.x = x + (Math.random() - 0.5) * 32;
          p.y = y + (Math.random() - 0.5) * 10;
          p.vx = Math.cos(angle) * speed;
          p.vy = Math.sin(angle) * speed - 35;
          p.life = 0;
          p.maxLife = 0.3 + Math.random() * 0.24;
          p.size = 3.5 + Math.random() * 4.5;
          p.color = spawned % 4 === 0 ? '#FFFFFF' : color;
          p.shape = preferStars
            ? ((spawned % 3 === 0 ? 1 : spawned % 3 === 1 ? 2 : 0) as 0 | 1 | 2)
            : ((spawned % 3) as 0 | 1 | 2);
          p.rot = Math.random() * Math.PI * 2;
          p.vrot = (Math.random() - 0.5) * 10;
          spawned++;
        }
      }
    };

    const spawnTilePop = (
      x: number,
      y: number,
      w: number,
      h: number,
      lane: number,
      style: TileStyle,
    ) => {
      for (const echo of popEchoes) {
        if (!echo.active) {
          echo.active = true;
          echo.x = x;
          echo.y = y;
          echo.w = w;
          echo.h = h;
          echo.age = 0;
          echo.duration = 0.23;
          echo.color = LANE_COLORS[lane];
          echo.lightColor = LANE_LIGHT_COLORS[lane];
          echo.style = style;
          break;
        }
      }
    };

    const computeAccuracy = () => {
      const judged = perfect + great + good + miss;
      if (judged === 0) return 100;
      const weighted = perfect * 1 + great * 0.75 + good * 0.45;
      return Math.round((weighted / judged) * 1000) / 10;
    };

    const buildSnapshot = (elapsedMs: number): HudSnapshot => ({
      score: Math.round(score),
      combo,
      maxCombo,
      accuracy: computeAccuracy(),
      groove: Math.round(groove),
      elapsedMs: Math.min(elapsedMs, totalMs),
      totalMs,
      perfect,
      great,
      good,
      miss,
      lastJudgment,
    });

    const registerJudgment = (
      lane: number,
      judgment: Judgment,
      receptorX: number,
      hitY: number,
      popW?: number,
      popH?: number,
    ) => {
      lastJudgment = judgment;
      if (judgment === 'MISS') {
        combo = 0;
        miss += 1;
        groove = Math.max(0, groove - 7);
        shakePower = Math.max(shakePower, 6);
        feedback = { text: 'MISS', color: '#F43F5E', age: 0, duration: 0.45 };
        if (hitFxRef.current) audioEngine.playHitFx(lane, 'MISS');
        return;
      }

      combo += 1;
      if (combo > maxCombo) maxCombo = combo;
      const multiplier = 1 + Math.min(3, Math.floor(combo / 10)) * 0.5;

      if (popW && popH) {
        spawnTilePop(receptorX, hitY, popW, popH, lane, tileStyleRef.current);
      }

      if (judgment === 'PERFECT') {
        perfect += 1;
        score += 300 * multiplier;
        groove = Math.min(100, groove + 2.5);
        feedback = { text: 'PERFECT', color: '#1DB954', age: 0, duration: 0.44 };
        spawnBurst(receptorX, hitY, LANE_COLORS[lane], 16, true);
      } else if (judgment === 'GREAT') {
        great += 1;
        score += 200 * multiplier;
        groove = Math.min(100, groove + 1.5);
        feedback = { text: 'GREAT', color: '#F59E0B', age: 0, duration: 0.44 };
        spawnBurst(receptorX, hitY, '#F59E0B', 11, true);
      } else {
        good += 1;
        score += 100 * multiplier;
        groove = Math.min(100, groove + 0.5);
        feedback = { text: 'GOOD', color: '#94A3B8', age: 0, duration: 0.42 };
        spawnBurst(receptorX, hitY, '#94A3B8', 7, false);
      }

      // a ripple ring on every hit, and a burst of colour on every 10th combo
      for (const r of ripples) {
        if (!r.active) {
          r.active = true;
          r.x = receptorX;
          r.y = hitY;
          r.age = 0;
          r.color = judgment === 'PERFECT' ? '#FFFFFF' : LANE_LIGHT_COLORS[lane];
          break;
        }
      }
      if (combo > 0 && combo % 10 === 0) {
        milestoneFlash = 1;
        spawnBurst(receptorX, hitY, '#F59E0B', 10, true);
        spawnBurst(receptorX, hitY, '#A78BFA', 10, true);
        spawnBurst(receptorX, hitY, '#38BDF8', 10, true);
      }
      laneFlash[lane] = 1;
      receptorKick[lane] = 1;
      hitRingProgress[lane] = 0;
      if (combo > 0 && combo % 25 === 0) {
        hitstopTimer = 0.032;
      }
      if (hitFxRef.current) audioEngine.playHitFx(lane, judgment);
    };

    const resize = () => {
      const parent = canvas.parentElement;
      if (!parent) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = parent.clientWidth;
      const h = parent.clientHeight;
      canvas.width = Math.max(1, Math.floor(w * dpr));
      canvas.height = Math.max(1, Math.floor(h * dpr));
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    resize();
    window.addEventListener('resize', resize);

    const onKeyDown = (e: KeyboardEvent) => {
      if (pausedRef.current) return;
      const lane = KEY_TO_LANE[e.code];
      if (lane === undefined) return;
      if (!e.repeat) {
        heldLanesRef.current[lane] = true;
        justPressedQueueRef.current.push({ lane, y: null });
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      const lane = KEY_TO_LANE[e.code];
      if (lane === undefined) return;
      heldLanesRef.current[lane] = false;
    };

    const clearInputs = () => {
      heldLanesRef.current = [false, false, false, false];
      justPressedQueueRef.current.length = 0;
      activePointersRef.current.clear();
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', clearInputs);

    const tick = (now: number) => {
      const rawDt = (now - lastFrameTime) / 1000;
      lastFrameTime = now;
      const dt = Math.min(rawDt, 0.05);

      const width = canvas.clientWidth;
      const height = canvas.clientHeight;

      const highwayWidth = Math.min(460, Math.max(240, width - 24));
      const highwayLeft = (width - highwayWidth) / 2;
      const laneWidth = highwayWidth / 4;
      const hitY = height - Math.min(96, Math.max(68, height * 0.16));
      const tapMode = tapTilesRef.current;
      const activeStyle = tileStyleRef.current;
      const scrollSpeedNow = getScrollSpeedPxPerSec(
        difficulty,
        speedScaleRef.current * getTempoSpeedFactor(bpm),
      );
      const tapTileH = Math.min(176, Math.max(104, height * 0.22));
      const W = tapMode
        ? {
            PERFECT: 90,
            GREAT: 150,
            GOOD: Math.max(210, (tapTileH / 2 / scrollSpeedNow) * 1000 + 30),
          }
        : HIT_WINDOWS;

      if (!pausedRef.current && !finished) {
        if (hitstopTimer > 0) {
          hitstopTimer = Math.max(0, hitstopTimer - dt);
        }

        const songTimeMs = getTimeRef.current() + offsetRef.current;

        // Process edge-triggered lane presses
        while (justPressedQueueRef.current.length > 0) {
          const press = justPressedQueueRef.current.shift()!;
          const lane = press.lane;
          receptorKick[lane] = Math.max(receptorKick[lane], 0.65);

          let bestNote: BeatNote | null = null;
          let bestAbsDiff = Infinity;
          const touchTap = tapMode && press.y !== null;
          for (let i = 0; i < simNotes.length; i++) {
            const n = simNotes[i];
            if (n.lane !== lane || n.hit || n.missed) continue;
            const diff = Math.abs(n.timeMs - songTimeMs);
            if (touchTap) {
              const tileCenterY = hitY - ((n.timeMs - songTimeMs) / 1000) * scrollSpeedNow;
              const bodyTopY = tileCenterY - (n.durationMs / 1000) * scrollSpeedNow;
              const py = press.y as number;
              if (py >= bodyTopY - tapTileH / 2 - 22 && py <= tileCenterY + tapTileH / 2 + 22) {
                bestAbsDiff = diff;
                bestNote = n;
                break;
              }
              continue;
            }
            if (diff <= W.GOOD && diff < bestAbsDiff) {
              bestAbsDiff = diff;
              bestNote = n;
            }
            if (n.timeMs - songTimeMs > W.GOOD) break;
          }

          if (bestNote) {
            bestNote.hit = true;
            if (bestNote.durationMs > 0) {
              bestNote.holding = true;
            }
            const perfectMs = touchTap
              ? Math.max(W.PERFECT, ((tapTileH * 0.5) / scrollSpeedNow) * 1000)
              : W.PERFECT;
            const greatMs = touchTap
              ? Math.max(W.GREAT, ((tapTileH * 1.6) / scrollSpeedNow) * 1000)
              : W.GREAT;
            const judgment: Judgment =
              bestAbsDiff <= perfectMs
                ? 'PERFECT'
                : bestAbsDiff <= greatMs
                  ? 'GREAT'
                  : 'GOOD';
            const popW = tapMode ? laneWidth - 6 : laneWidth - 14;
            const popH = tapMode ? tapTileH : 36;
            registerJudgment(
              lane,
              judgment,
              highwayLeft + lane * laneWidth + laneWidth / 2,
              tapMode ? hitY - ((bestNote.timeMs - songTimeMs) / 1000) * scrollSpeedNow : hitY,
              popW,
              popH,
            );
          }
        }

        // Update sustain holds & missed notes
        for (let i = 0; i < simNotes.length; i++) {
          const n = simNotes[i];
          if (!n.hit && !n.missed && songTimeMs - n.timeMs > W.GOOD) {
            n.missed = true;
            registerJudgment(
              n.lane,
              'MISS',
              highwayLeft + n.lane * laneWidth + laneWidth / 2,
              hitY,
            );
          }

          if (n.holding && !n.holdCompleted) {
            const endMs = n.timeMs + n.durationMs;
            if (songTimeMs >= endMs) {
              n.holding = false;
              n.holdCompleted = true;
              score += 120;
              spawnBurst(
                highwayLeft + n.lane * laneWidth + laneWidth / 2,
                hitY,
                LANE_COLORS[n.lane],
                12,
                true,
              );
            } else if (!heldLanesRef.current[n.lane]) {
              n.holding = false;
              n.holdCompleted = true;
            } else {
              const elapsedHold = Math.max(0, songTimeMs - n.timeMs);
              const expectedTicks = Math.floor(elapsedHold / 100);
              if (expectedTicks > n.holdTicksAwarded) {
                score += (expectedTicks - n.holdTicksAwarded) * 25;
                n.holdTicksAwarded = expectedTicks;
                laneFlash[n.lane] = Math.max(laneFlash[n.lane], 0.55);
                if (expectedTicks % 2 === 0) {
                  spawnBurst(
                    highwayLeft + n.lane * laneWidth + laneWidth / 2,
                    hitY,
                    LANE_LIGHT_COLORS[n.lane],
                    2,
                    true,
                  );
                }
              }
            }
          }
        }

        // Decay visual timers
        milestoneFlash = Math.max(0, milestoneFlash - dt * 2.2);
        for (const r of ripples) {
          if (r.active) {
            r.age += dt;
            if (r.age > 0.45) r.active = false;
          }
        }
        for (const echo of popEchoes) {
          if (echo.active) {
            echo.age += dt;
            if (echo.age >= echo.duration) echo.active = false;
          }
        }
        for (let l = 0; l < 4; l++) {
          laneFlash[l] = Math.max(0, laneFlash[l] - dt * 4.5);
          receptorKick[l] = Math.max(0, receptorKick[l] - dt * 6);
          if (hitRingProgress[l] < 1) {
            hitRingProgress[l] = Math.min(1, hitRingProgress[l] + dt * 4.2);
          }
        }
        if (feedback) {
          feedback.age += dt;
          if (feedback.age >= feedback.duration) feedback = null;
        }
        shakePower = Math.max(0, shakePower - dt * 28);

        for (let i = 0; i < particles.length; i++) {
          const p = particles[i];
          if (!p.active) continue;
          p.life += dt;
          if (p.life >= p.maxLife) {
            p.active = false;
          } else {
            p.x += p.vx * dt;
            p.y += p.vy * dt;
            p.vy += 430 * dt;
            p.rot += p.vrot * dt;
          }
        }

        if (now - lastHudPushMs >= 65) {
          lastHudPushMs = now;
          onHudRef.current(buildSnapshot(songTimeMs));
        }

        if (songTimeMs >= totalMs) {
          finished = true;
          const finalSnap = buildSnapshot(totalMs);
          onHudRef.current(finalSnap);
          onFinishRef.current(finalSnap);
        }
      }

      // === RENDER ===
      ctx.clearRect(0, 0, width, height);

      const scrollSpeed = getScrollSpeedPxPerSec(
        difficulty,
        speedScaleRef.current * getTempoSpeedFactor(bpm),
      );
      const songTimeMs = getTimeRef.current() + offsetRef.current;
      const shakeX = shakePower > 0.2 ? (Math.random() - 0.5) * shakePower : 0;
      const shakeY = shakePower > 0.2 ? (Math.random() - 0.5) * shakePower : 0;

      ctx.save();
      ctx.translate(shakeX, shakeY);

      const beatPhase = (((songTimeMs % beatIntervalMs) + beatIntervalMs) % beatIntervalMs) / beatIntervalMs;
      const pulse = Math.pow(1 - beatPhase, 3);
      const comboGlow = Math.min(1, combo / 40);

      // Ambient side equalizer bars flanking the highway on wide viewports
      if (highwayLeft > 56) {
        const barCount = 14;
        const maxBarW = Math.min(44, highwayLeft - 18);
        const startY = Math.max(96, height * 0.22);
        const endY = height - 48;
        const stepY = (endY - startY) / barCount;
        ctx.save();
        for (let i = 0; i < barCount; i++) {
          const wave = 0.28 + 0.72 * Math.abs(Math.sin(songTimeMs / 260 + i * 0.55));
          const len = (8 + maxBarW * 0.85 * wave * (0.48 + pulse * 0.52 + comboGlow * 0.22));
          const by = startY + i * stepY;
          const barColor = LANE_COLORS[i % 4];
          ctx.fillStyle = `${barColor}${Math.round((0.14 + pulse * 0.14 + comboGlow * 0.1) * 255)
            .toString(16)
            .padStart(2, '0')}`;
          ctx.beginPath();
          ctx.roundRect(highwayLeft - 10 - len, by, len, 5, 2.5);
          ctx.roundRect(highwayLeft + highwayWidth + 10, by, len, 5, 2.5);
          ctx.fill();
        }
        ctx.restore();
      }

      // Highway chassis with subtle depth gradient
      const deckGrad = ctx.createLinearGradient(0, 0, 0, height);
      deckGrad.addColorStop(0, '#0B0E15');
      deckGrad.addColorStop(0.75, '#101522');
      deckGrad.addColorStop(1, '#090D14');
      ctx.fillStyle = deckGrad;
      ctx.fillRect(highwayLeft, 0, highwayWidth, height);

      // The highway breathes with the song's tempo, and glows more as the combo grows
      ctx.fillStyle = `rgba(29, 185, 84, ${(0.03 + comboGlow * 0.055) * pulse + milestoneFlash * 0.14})`;
      ctx.fillRect(highwayLeft, 0, highwayWidth, height);

      // Drifting stars + twinkling 4-point cartoon sparkles
      for (const star of stars) {
        const sy = (star.y * height + (songTimeMs / 1000) * star.speed) % height;
        const sx = highwayLeft + star.x * highwayWidth;
        if (star.isSparkle) {
          const tw = 0.35 + 0.65 * Math.abs(Math.sin(songTimeMs / 480 + star.phase));
          const r = (2.6 + star.size * 1.4) * (0.8 + pulse * 0.35) * tw;
          ctx.fillStyle = `rgba(255, 255, 255, ${0.14 + tw * 0.24})`;
          traceFourPointStar(ctx, sx, sy, r, r * 0.3, songTimeMs / 1800 + star.phase);
          ctx.fill();
        } else {
          ctx.fillStyle = `rgba(255, 255, 255, ${0.1 + star.size * 0.07})`;
          ctx.fillRect(sx, sy, star.size, star.size);
        }
      }

      // Lane columns + hover aim + active hold beam glow
      for (let l = 0; l < 4; l++) {
        const lx = highwayLeft + l * laneWidth;
        if (hoveredLaneRef.current === l) {
          ctx.fillStyle = `${LANE_COLORS[l]}14`;
          ctx.fillRect(lx, 0, laneWidth, height);
        } else if (l % 2 === 1) {
          ctx.fillStyle = 'rgba(255, 255, 255, 0.018)';
          ctx.fillRect(lx, 0, laneWidth, height);
        }

        const beamAlpha = Math.max(
          heldLanesRef.current[l] ? 0.2 : 0,
          laneFlash[l] * 0.32,
        );
        if (beamAlpha > 0.005) {
          const grad = ctx.createLinearGradient(0, hitY - 300, 0, hitY + 46);
          grad.addColorStop(0, 'rgba(0,0,0,0)');
          grad.addColorStop(
            1,
            `${LANE_COLORS[l]}${Math.round(beamAlpha * 255).toString(16).padStart(2, '0')}`,
          );
          ctx.fillStyle = grad;
          ctx.fillRect(lx + 1, 0, laneWidth - 2, hitY + 46);
        }

        if (l > 0) {
          ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
          ctx.fillRect(lx, 0, 1, height);
        }
      }

      // Outer highway rails with beat pulse + flowing combo light segment
      ctx.fillStyle = `rgba(29, 185, 84, ${0.28 + pulse * 0.35 + comboGlow * 0.22})`;
      ctx.fillRect(highwayLeft - 2.5, 0, 2.5, height);
      ctx.fillRect(highwayLeft + highwayWidth, 0, 2.5, height);
      if (combo >= 10) {
        const bandY = ((songTimeMs / 1000) * 260) % (height + 160) - 160;
        const railGrad = ctx.createLinearGradient(0, bandY, 0, bandY + 140);
        railGrad.addColorStop(0, 'rgba(255,255,255,0)');
        railGrad.addColorStop(0.5, combo >= 25 ? '#F59E0B' : '#5CE68C');
        railGrad.addColorStop(1, 'rgba(255,255,255,0)');
        ctx.fillStyle = railGrad;
        ctx.fillRect(highwayLeft - 3, bandY, 3, 140);
        ctx.fillRect(highwayLeft + highwayWidth, bandY, 3, 140);
      }
      ctx.fillStyle = 'rgba(255, 255, 255, 0.16)';
      ctx.fillRect(highwayLeft, 0, 1, height);
      ctx.fillRect(highwayLeft + highwayWidth - 1, 0, 1, height);

      // Scrolling beat grid lines
      const visibleAheadMs = ((hitY + 40) / scrollSpeed) * 1000;
      const firstBeat = Math.max(0, Math.floor((songTimeMs - 200) / beatIntervalMs));
      const lastBeat = Math.ceil((songTimeMs + visibleAheadMs) / beatIntervalMs);
      for (let b = firstBeat; b <= lastBeat; b++) {
        const beatTime = b * beatIntervalMs;
        const y = hitY - ((beatTime - songTimeMs) / 1000) * scrollSpeed;
        if (y < -10 || y > height) continue;
        const isMeasure = b % 4 === 0;
        ctx.fillStyle = isMeasure ? 'rgba(255,255,255,0.14)' : 'rgba(255,255,255,0.045)';
        ctx.fillRect(highwayLeft + 2, Math.round(y), highwayWidth - 4, isMeasure ? 2 : 1);
      }

      // Receptor Strike Line & Sculpted Targets
      ctx.fillStyle = tapMode ? 'rgba(255, 255, 255, 0.1)' : 'rgba(255, 255, 255, 0.24)';
      ctx.fillRect(highwayLeft, hitY - 1, highwayWidth, 2);

      for (let l = 0; l < 4 && !tapMode; l++) {
        const lx = highwayLeft + l * laneWidth;
        const cx = lx + laneWidth / 2;
        const kickScaleX = 1 + receptorKick[l] * 0.08;
        const kickScaleY = 1 - receptorKick[l] * 0.12;
        const boxW = laneWidth - 14;
        const boxH = 42;
        const isHeld = heldLanesRef.current[l];
        const isHovered = hoveredLaneRef.current === l;
        const flash = laneFlash[l];

        // Hit shockwave ring matching the active tile shape
        if (hitRingProgress[l] < 1) {
          const prog = hitRingProgress[l];
          const expandScale = 1 + prog * 0.34;
          ctx.save();
          ctx.translate(cx, hitY);
          ctx.scale(expandScale, expandScale);
          ctx.globalAlpha = (1 - prog) * 0.85;
          ctx.strokeStyle = LANE_LIGHT_COLORS[l];
          ctx.lineWidth = 2.6 * (1 - prog * 0.55);
          traceTileShape(ctx, boxW, boxH, activeStyle, false);
          ctx.stroke();
          ctx.restore();
        }

        // Recessed sculpted target pad matching active tile shape
        ctx.save();
        ctx.translate(cx, hitY);
        ctx.scale(kickScaleX, kickScaleY);

        const padGrad = ctx.createLinearGradient(0, -boxH / 2, 0, boxH / 2);
        if (isHeld || flash > 0.2) {
          padGrad.addColorStop(0, `${LANE_COLORS[l]}55`);
          padGrad.addColorStop(1, `${LANE_DARK_COLORS[l]}D8`);
        } else if (isHovered) {
          padGrad.addColorStop(0, 'rgba(255,255,255,0.14)');
          padGrad.addColorStop(1, 'rgba(18,24,36,0.92)');
        } else {
          padGrad.addColorStop(0, 'rgba(255,255,255,0.06)');
          padGrad.addColorStop(1, 'rgba(12,16,24,0.94)');
        }

        ctx.fillStyle = padGrad;
        ctx.strokeStyle = isHeld
          ? LANE_LIGHT_COLORS[l]
          : flash > 0.2
            ? LANE_COLORS[l]
            : isHovered
              ? 'rgba(255,255,255,0.5)'
              : 'rgba(255,255,255,0.22)';
        ctx.lineWidth = isHeld || flash > 0.2 ? 2.2 : 1.5;

        traceTileShape(ctx, boxW, boxH, activeStyle, false);
        ctx.fill();
        ctx.stroke();

        // Colored top accent indicator on each receptor
        ctx.fillStyle = isHeld ? LANE_LIGHT_COLORS[l] : `${LANE_COLORS[l]}99`;
        ctx.beginPath();
        ctx.roundRect(-boxW * 0.34, -boxH / 2 + 4, boxW * 0.68, 3, 1.5);
        ctx.fill();

        ctx.fillStyle = isHeld ? '#FFFFFF' : 'rgba(244,242,237,0.72)';
        ctx.font = '700 13px "JetBrains Mono", monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(LANE_KEYS[l], 0, 2);
        ctx.restore();
      }

      // Falling Notes & Sustain Trails
      const tileH = tapMode ? tapTileH : 36;
      for (let i = 0; i < simNotes.length; i++) {
        const n = simNotes[i];
        if (n.hit && !n.holding) continue;
        if (n.missed && songTimeMs - n.timeMs > 280) continue;

        const headY = hitY - ((n.timeMs - songTimeMs) / 1000) * scrollSpeed;
        const tailLenPx = (n.durationMs / 1000) * scrollSpeed;
        const tailTopY = headY - tailLenPx;

        if (tailTopY > height + 40 || headY < -40) continue;

        const lx = highwayLeft + n.lane * laneWidth;
        const cx = lx + laneWidth / 2;
        const color = n.missed ? '#475569' : LANE_COLORS[n.lane];
        const darkColor = n.missed ? '#1E293B' : LANE_DARK_COLORS[n.lane];
        const lightColor = n.missed ? '#64748B' : LANE_LIGHT_COLORS[n.lane];

        // Pairs: animated electric wave bridge + spinning center star between paired tiles
        const partner = tapMode ? pairOf.get(n.id) : undefined;
        if (partner && !n.hit && !partner.hit && !n.missed && partner.lane > n.lane) {
          const x1 = cx;
          const x2 = highwayLeft + partner.lane * laneWidth + laneWidth / 2;
          const midX = (x1 + x2) / 2;
          ctx.save();
          ctx.lineCap = 'round';
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
          ctx.lineWidth = 14;
          ctx.beginPath();
          ctx.moveTo(x1, headY);
          ctx.lineTo(x2, headY);
          ctx.stroke();

          ctx.strokeStyle = 'rgba(255, 255, 255, 0.94)';
          ctx.lineWidth = 3.5;
          ctx.beginPath();
          const steps = 10;
          for (let s = 0; s <= steps; s++) {
            const t = s / steps;
            const px = x1 + (x2 - x1) * t;
            const amp = Math.sin(t * Math.PI) * 5;
            const py = headY + Math.sin(songTimeMs / 65 + s * 1.4 + n.id) * amp;
            if (s === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
          }
          ctx.stroke();

          ctx.fillStyle = '#FFFFFF';
          traceFourPointStar(ctx, midX, headY, 9 + pulse * 3, 3.2, songTimeMs / 350);
          ctx.fill();
          ctx.restore();
        }

        // Animated Sustain Hold Body (living wave-edged capsule with pulsing energy beads)
        if (n.durationMs > 0) {
          const ribbonW = tapMode ? laneWidth - 8 : Math.max(20, laneWidth * 0.38);
          const clampedHeadY = n.holding ? Math.min(headY, hitY) : headY;
          const ribbonH = Math.max(0, clampedHeadY - tailTopY);
          if (ribbonH > 0) {
            ctx.save();
            const halfW = ribbonW / 2;
            const waveAmp = n.holding ? 3.2 : 1.8;
            const segs = Math.max(6, Math.min(28, Math.ceil(ribbonH / 22)));
            const bodyGrad = ctx.createLinearGradient(cx - halfW, 0, cx + halfW, 0);
            bodyGrad.addColorStop(0, darkColor);
            bodyGrad.addColorStop(0.5, n.holding ? lightColor : color);
            bodyGrad.addColorStop(1, darkColor);

            ctx.beginPath();
            ctx.moveTo(cx - halfW, tailTopY);
            for (let s = 1; s <= segs; s++) {
              const t = s / segs;
              const py = tailTopY + ribbonH * t;
              const wobble =
                activeStyle === 'crystal'
                  ? (s % 2 === 0 ? 2 : -2)
                  : Math.sin(py / 26 - songTimeMs / 120 + n.id) * waveAmp;
              ctx.lineTo(cx - halfW + wobble, py);
            }
            for (let s = segs; s >= 0; s--) {
              const t = s / segs;
              const py = tailTopY + ribbonH * t;
              const wobble =
                activeStyle === 'crystal'
                  ? (s % 2 === 0 ? -2 : 2)
                  : Math.sin(py / 26 - songTimeMs / 120 + n.id + Math.PI) * waveAmp;
              ctx.lineTo(cx + halfW + wobble, py);
            }
            ctx.closePath();

            ctx.globalAlpha = n.holding ? 0.92 : tapMode ? 0.78 : 0.62;
            ctx.fillStyle = bodyGrad;
            ctx.fill();
            ctx.globalAlpha = 1;
            ctx.strokeStyle = n.holding ? '#FFFFFF' : `${lightColor}CC`;
            ctx.lineWidth = n.holding ? 2.4 : 1.5;
            ctx.stroke();

            // Glowing center spine + rising/flowing energy orbs
            const coreW = Math.max(4, ribbonW * 0.2);
            ctx.fillStyle = n.holding ? '#FFFFFF' : `${lightColor}CC`;
            ctx.fillRect(cx - coreW / 2, tailTopY + 3, coreW, Math.max(0, ribbonH - 6));

            const orbGap = 42;
            const orbPhase = ((songTimeMs / 1000) * 110) % orbGap;
            ctx.fillStyle = '#FFFFFF';
            for (let oy = tailTopY + orbPhase; oy < clampedHeadY - 8; oy += orbGap) {
              if (oy < tailTopY + 8) continue;
              ctx.beginPath();
              ctx.arc(cx, oy, n.holding ? 4.2 : 2.8, 0, Math.PI * 2);
              ctx.fill();
            }

            // Flowing chevron arrows for tap-hold guidance
            if (tapMode && ribbonH > 44) {
              ctx.strokeStyle = n.holding ? 'rgba(255,255,255,0.96)' : 'rgba(255,255,255,0.68)';
              ctx.lineWidth = 3;
              ctx.lineCap = 'round';
              ctx.lineJoin = 'round';
              const gap = 54;
              const phase = ((songTimeMs / 1000) * 76) % gap;
              for (
                let cy = tailTopY + 18 + phase - gap;
                cy < clampedHeadY - tileH / 2 - 8;
                cy += gap
              ) {
                if (cy < tailTopY + 12) continue;
                ctx.beginPath();
                ctx.moveTo(cx - 11, cy - 6);
                ctx.lineTo(cx, cy + 6);
                ctx.lineTo(cx + 11, cy - 6);
                ctx.stroke();
              }
            }

            // Crown cap at top of sustain tail
            ctx.fillStyle = lightColor;
            traceFourPointStar(ctx, cx, tailTopY + 4, 7 + pulse * 2.5, 2.5, songTimeMs / 400);
            ctx.fill();
            ctx.restore();
          }
        }

        // Animated Sculpted Tile Head
        if (!n.holding) {
          const tileW = tapMode ? laneWidth - 6 : laneWidth - 14;
          const distMs = Math.abs(n.timeMs - songTimeMs);
          const inWindow = !n.missed && distMs <= W.GREAT;
          const approachFactor = Math.max(0, Math.min(1, 1 - distMs / 420));

          // Beat-synced squash & stretch + gentle playful rock (levels out right at the hit zone)
          const beatSquash = n.missed ? 0 : pulse * 0.055;
          const windowPop = inWindow ? 0.065 : 0;
          const scaleX = 1 + beatSquash + windowPop;
          const scaleY = 1 - beatSquash * 0.72 + windowPop * 0.85;
          const rock =
            n.missed
              ? 0
              : Math.sin(songTimeMs / 230 + n.id * 1.37) * 0.036 * (1 - approachFactor * 0.78);

          ctx.save();
          ctx.translate(cx, headY);
          ctx.rotate(rock);
          ctx.scale(scaleX, scaleY);

          const hw = tileW / 2;
          const hh = tileH / 2;

          // Anticipation outer aura halo when inside the strike window
          if (inWindow) {
            ctx.save();
            ctx.scale(1.06, 1.09);
            ctx.strokeStyle = `${lightColor}CC`;
            ctx.lineWidth = 4;
            traceTileShape(ctx, tileW, tileH, activeStyle, tapMode);
            ctx.stroke();
            ctx.restore();
          }

          // Extruded 3D bottom chassis depth (gives chunky tactile toy/arcade thickness)
          ctx.save();
          ctx.translate(0, tapMode ? 5 : 4);
          ctx.fillStyle = n.missed ? '#0F172A' : darkColor;
          traceTileShape(ctx, tileW, tileH, activeStyle, tapMode);
          ctx.fill();
          ctx.restore();

          // Main multi-stop gradient body
          const tileGrad = ctx.createLinearGradient(0, -hh, 0, hh);
          tileGrad.addColorStop(0, lightColor);
          tileGrad.addColorStop(0.38, color);
          tileGrad.addColorStop(1, darkColor);

          ctx.fillStyle = tileGrad;
          traceTileShape(ctx, tileW, tileH, activeStyle, tapMode);
          ctx.fill();

          // Clipped internal living body animations
          ctx.save();
          traceTileShape(ctx, tileW, tileH, activeStyle, tapMode);
          ctx.clip();

          if (!n.missed) {
            if (activeStyle === 'comic') {
              // Animated diagonal comic speed-stripes gliding across the tile body
              const stripeOffset = ((songTimeMs / 28 + n.id * 19) % 22);
              ctx.fillStyle = 'rgba(255, 255, 255, 0.14)';
              for (let sx = -hw - tileH + stripeOffset; sx < hw + tileH; sx += 22) {
                ctx.beginPath();
                ctx.moveTo(sx, -hh);
                ctx.lineTo(sx + 8, -hh);
                ctx.lineTo(sx - 10, hh);
                ctx.lineTo(sx - 18, hh);
                ctx.closePath();
                ctx.fill();
              }
            } else if (activeStyle === 'crystal') {
              // Faceted inner crystal bevel triangles catching light
              const glint = 0.14 + 0.18 * Math.abs(Math.sin(songTimeMs / 320 + n.id));
              ctx.fillStyle = `rgba(255, 255, 255, ${glint})`;
              ctx.beginPath();
              ctx.moveTo(-hw, -hh);
              ctx.lineTo(hw * 0.25, -hh);
              ctx.lineTo(0, 0);
              ctx.lineTo(-hw, hh * 0.35);
              ctx.closePath();
              ctx.fill();

              ctx.fillStyle = 'rgba(0, 0, 0, 0.18)';
              ctx.beginPath();
              ctx.moveTo(hw, hh);
              ctx.lineTo(-hw * 0.2, hh);
              ctx.lineTo(0, 0);
              ctx.lineTo(hw, -hh * 0.25);
              ctx.closePath();
              ctx.fill();
            } else {
              // 'arcade': soft internal liquid energy wave undulating at the bottom half
              ctx.fillStyle = 'rgba(255, 255, 255, 0.14)';
              ctx.beginPath();
              ctx.moveTo(-hw, hh);
              for (let wx = -hw; wx <= hw + 8; wx += 10) {
                const wy =
                  hh * 0.18 + Math.sin(wx / 14 + songTimeMs / 170 + n.id) * (tapMode ? 6 : 3);
                ctx.lineTo(wx, wy);
              }
              ctx.lineTo(hw, hh);
              ctx.closePath();
              ctx.fill();
            }

            // Diagonal glossy light sheen sweeping across ALL tile modes
            const sweep = (songTimeMs / 1250 + n.id * 0.27) % 1;
            const bandX = -hw - tileW * 0.45 + sweep * tileW * 2.1;
            const shine = ctx.createLinearGradient(bandX, -hh, bandX + tileW * 0.38, hh);
            shine.addColorStop(0, 'rgba(255,255,255,0)');
            shine.addColorStop(0.5, 'rgba(255,255,255,0.32)');
            shine.addColorStop(1, 'rgba(255,255,255,0)');
            ctx.fillStyle = shine;
            ctx.fillRect(-hw, -hh, tileW, tileH);
          }

          // Top glossy studio highlight arc
          ctx.fillStyle = 'rgba(255, 255, 255, 0.48)';
          ctx.beginPath();
          ctx.roundRect(-hw + 8, -hh + 3.5, Math.max(10, tileW - 16), tapMode ? 6 : 4, 3);
          ctx.fill();

          // Bottom inner rim shadow
          ctx.fillStyle = 'rgba(0, 0, 0, 0.26)';
          ctx.fillRect(-hw, hh - 5, tileW, 5);
          ctx.restore();

          // Outer border (bold comic ink outline in comic mode, crisp luminous rim otherwise)
          ctx.strokeStyle =
            activeStyle === 'comic'
              ? inWindow
                ? '#FFFFFF'
                : '#090B12'
              : inWindow
                ? '#FFFFFF'
                : 'rgba(255,255,255,0.52)';
          ctx.lineWidth = activeStyle === 'comic' ? 2.6 : inWindow ? 2.2 : 1.4;
          traceTileShape(ctx, tileW, tileH, activeStyle, tapMode);
          ctx.stroke();

          // Center animated core motif on the tile body
          if (!n.missed) {
            if (tapMode) {
              const markR = Math.min(20, tileW * 0.22);
              const breathe = 1 + 0.14 * Math.sin(songTimeMs / 170 + n.id) + pulse * 0.1;

              if (n.durationMs > 0) {
                // Hold tile core: glowing star inside pulsing ring
                ctx.strokeStyle = 'rgba(255,255,255,0.88)';
                ctx.lineWidth = 3;
                ctx.beginPath();
                ctx.arc(0, 0, markR * breathe, 0, Math.PI * 2);
                ctx.stroke();
                ctx.fillStyle = '#FFFFFF';
                traceFourPointStar(ctx, 0, 0, markR * 0.65 * breathe, markR * 0.24, songTimeMs / 320);
                ctx.fill();
              } else if (activeStyle === 'comic') {
                // Popping 4-point cartoon star emblem
                ctx.fillStyle = '#FFFFFF';
                ctx.strokeStyle = '#090B12';
                ctx.lineWidth = 2;
                traceFourPointStar(ctx, 0, 0, markR * 1.05 * breathe, markR * 0.38 * breathe, songTimeMs / 600 + n.id);
                ctx.fill();
                ctx.stroke();
              } else if (activeStyle === 'crystal') {
                // Rotating nested crystal diamond core
                ctx.save();
                ctx.rotate(Math.sin(songTimeMs / 380 + n.id) * 0.22);
                ctx.strokeStyle = 'rgba(255,255,255,0.92)';
                ctx.lineWidth = 2.5;
                const d = markR * 0.95 * breathe;
                ctx.beginPath();
                ctx.moveTo(0, -d);
                ctx.lineTo(d * 0.78, 0);
                ctx.lineTo(0, d);
                ctx.lineTo(-d * 0.78, 0);
                ctx.closePath();
                ctx.stroke();
                ctx.fillStyle = 'rgba(255,255,255,0.85)';
                ctx.beginPath();
                ctx.arc(0, 0, 4.5, 0, Math.PI * 2);
                ctx.fill();
                ctx.restore();
              } else {
                // Arcade: animated concentric ring + bouncing mini EQ wave bars
                ctx.strokeStyle = 'rgba(255,255,255,0.85)';
                ctx.lineWidth = 2.8;
                ctx.beginPath();
                ctx.arc(0, 0, markR * breathe, 0, Math.PI * 2);
                ctx.stroke();
                ctx.fillStyle = '#FFFFFF';
                for (let b = -1; b <= 1; b++) {
                  const bh = 8 + 9 * Math.abs(Math.sin(songTimeMs / 150 + n.id + b * 0.95));
                  ctx.beginPath();
                  ctx.roundRect(b * 7 - 2, -bh / 2, 4, bh, 2);
                  ctx.fill();
                }
              }

              if (pairOf.has(n.id)) {
                ctx.strokeStyle = 'rgba(255,255,255,0.58)';
                ctx.lineWidth = 2;
                ctx.beginPath();
                ctx.arc(0, 0, markR * breathe + 8, 0, Math.PI * 2);
                ctx.stroke();
              }

              // Floating corner sparkle orbiting tall tap tiles
              const spAngle = songTimeMs / 460 + n.id;
              const spX = Math.cos(spAngle) * (hw * 0.62);
              const spY = Math.sin(spAngle) * (hh * 0.56);
              ctx.fillStyle = 'rgba(255,255,255,0.88)';
              traceFourPointStar(ctx, spX, spY, 5.5 + pulse * 2.5, 1.8, spAngle);
              ctx.fill();
            } else {
              // Classic compact tile body center motif
              if (activeStyle === 'comic') {
                ctx.fillStyle = '#FFFFFF';
                traceFourPointStar(ctx, 0, 0, 8.5 + pulse * 2.5, 3, songTimeMs / 500 + n.id);
                ctx.fill();
                // Side speed ticks
                ctx.fillStyle = 'rgba(255,255,255,0.75)';
                ctx.fillRect(-hw + 11, -1.5, 8, 3);
                ctx.fillRect(hw - 19, -1.5, 8, 3);
              } else if (activeStyle === 'crystal') {
                const d = 7 + pulse * 2;
                ctx.fillStyle = '#FFFFFF';
                ctx.beginPath();
                ctx.moveTo(0, -d);
                ctx.lineTo(d * 1.5, 0);
                ctx.lineTo(0, d);
                ctx.lineTo(-d * 1.5, 0);
                ctx.closePath();
                ctx.fill();
              } else {
                // Arcade compact tile: animated 5-bar mini soundwave dancing to the beat
                ctx.fillStyle = 'rgba(255,255,255,0.92)';
                for (let b = -2; b <= 2; b++) {
                  const bh = 4 + 10 * Math.abs(Math.sin(songTimeMs / 130 + n.id * 0.7 + b * 0.85));
                  ctx.beginPath();
                  ctx.roundRect(b * 6.5 - 1.75, -bh / 2, 3.5, bh, 1.75);
                  ctx.fill();
                }
              }
            }
          }

          ctx.restore();
        }
      }

      // Hit Pop Echoes (elastic glowing tile silhouettes expanding when hit)
      for (const echo of popEchoes) {
        if (!echo.active) continue;
        const t = echo.age / echo.duration;
        const easeOut = 1 - Math.pow(1 - t, 3);
        const sx = 1 + easeOut * 0.42;
        const sy = 1 + easeOut * 0.32;
        ctx.save();
        ctx.translate(echo.x, echo.y);
        ctx.scale(sx, sy);
        ctx.globalAlpha = (1 - t) * 0.78;
        ctx.fillStyle = t < 0.35 ? '#FFFFFF' : echo.lightColor;
        traceTileShape(ctx, echo.w, echo.h, echo.style, tapMode);
        ctx.fill();
        ctx.strokeStyle = '#FFFFFF';
        ctx.lineWidth = 2.5 * (1 - t);
        ctx.stroke();
        ctx.restore();
      }

      // Ripple rings from recent hits
      for (const r of ripples) {
        if (!r.active) continue;
        const t = r.age / 0.45;
        ctx.globalAlpha = (1 - t) * 0.85;
        ctx.strokeStyle = r.color;
        ctx.lineWidth = 3 * (1 - t) + 1;
        ctx.beginPath();
        ctx.arc(r.x, r.y, 14 + t * 56, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;

      // Pooled Particle Bursts (4-point cartoon stars, diamond shards, and sparks)
      for (let i = 0; i < particles.length; i++) {
        const p = particles[i];
        if (!p.active) continue;
        const alpha = 1 - p.life / p.maxLife;
        const sz = p.size * (0.45 + alpha * 0.65);
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.fillStyle = p.color;
        if (p.shape === 1) {
          traceFourPointStar(ctx, p.x, p.y, sz * 1.45, sz * 0.42, p.rot);
          ctx.fill();
        } else if (p.shape === 2) {
          ctx.translate(p.x, p.y);
          ctx.rotate(p.rot);
          ctx.beginPath();
          ctx.moveTo(0, -sz * 1.2);
          ctx.lineTo(sz * 0.75, 0);
          ctx.lineTo(0, sz * 1.2);
          ctx.lineTo(-sz * 0.75, 0);
          ctx.closePath();
          ctx.fill();
        } else {
          ctx.beginPath();
          ctx.arc(p.x, p.y, sz * 0.85, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }
      ctx.globalAlpha = 1;

      // Floating Spring-Scaled Judgment + Combo Callout
      if (feedback) {
        const progress = feedback.age / feedback.duration;
        const alpha = progress < 0.68 ? 1 : 1 - (progress - 0.68) / 0.32;
        const rise = progress * 22;
        // Elastic pop-in scale: 0.65 -> 1.18 -> 1.0
        const popScale =
          progress < 0.18
            ? 0.65 + (progress / 0.18) * 0.53
            : progress < 0.35
              ? 1.18 - ((progress - 0.18) / 0.17) * 0.18
              : 1;

        ctx.save();
        ctx.translate(width / 2, hitY - 78 - rise);
        ctx.scale(popScale, popScale);
        ctx.globalAlpha = Math.max(0, alpha);
        ctx.font = '800 25px "Outfit", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.lineWidth = 4.5;
        ctx.strokeStyle = 'rgba(9, 11, 16, 0.9)';
        ctx.strokeText(feedback.text, 0, 0);
        ctx.fillStyle = feedback.color;
        ctx.fillText(feedback.text, 0, 0);

        if (combo >= 2) {
          ctx.font = '700 16px "JetBrains Mono", monospace';
          ctx.strokeText(`${combo}x`, 0, 26);
          ctx.fillStyle = combo >= 10 ? '#FCD34D' : '#F4F2ED';
          ctx.fillText(`${combo}x`, 0, 26);
        }
        ctx.restore();
      }

      ctx.restore();
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', resize);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', clearInputs);
    };
  }, [notes, bpm, difficulty, totalMs]);

  const resolveLaneFromPointer = (clientX: number): number | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const highwayWidth = Math.min(460, Math.max(240, rect.width - 24));
    const highwayLeft = rect.left + (rect.width - highwayWidth) / 2;
    const relX = clientX - highwayLeft;
    if (relX < 0 || relX > highwayWidth) return null;
    return Math.min(3, Math.max(0, Math.floor((relX / highwayWidth) * 4)));
  };

  return (
    <canvas
      ref={canvasRef}
      className="block h-full w-full touch-none select-none cursor-pointer"
      onPointerMove={(e) => {
        hoveredLaneRef.current = resolveLaneFromPointer(e.clientX);
      }}
      onPointerLeave={() => {
        hoveredLaneRef.current = null;
      }}
      onPointerDown={(e) => {
        if (pausedRef.current) return;
        const lane = resolveLaneFromPointer(e.clientX);
        if (lane === null) return;
        hoveredLaneRef.current = lane;
        activePointersRef.current.set(e.pointerId, lane);
        heldLanesRef.current[lane] = true;
        justPressedQueueRef.current.push({
          lane,
          y: e.clientY - e.currentTarget.getBoundingClientRect().top,
        });
      }}
      onPointerUp={(e) => {
        const lane = activePointersRef.current.get(e.pointerId);
        if (lane !== undefined) {
          activePointersRef.current.delete(e.pointerId);
          const stillHeldByOtherPointer = Array.from(activePointersRef.current.values()).includes(lane);
          if (!stillHeldByOtherPointer) {
            heldLanesRef.current[lane] = false;
          }
        }
      }}
      onPointerCancel={(e) => {
        const lane = activePointersRef.current.get(e.pointerId);
        if (lane !== undefined) {
          activePointersRef.current.delete(e.pointerId);
          heldLanesRef.current[lane] = false;
        }
      }}
    />
  );
}
