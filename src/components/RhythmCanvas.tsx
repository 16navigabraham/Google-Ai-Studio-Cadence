import { useEffect, useRef } from 'react';
import { audioEngine } from '../lib/audioEngine';
import { getScrollSpeedPxPerSec, getTempoSpeedFactor } from '../lib/beatmap';
import type { BeatNote, Difficulty, HudSnapshot, Judgment } from '../types/game';

interface RhythmCanvasProps {
  notes: BeatNote[];
  bpm: number;
  difficulty: Difficulty;
  speedScale?: number;
  hitFxEnabled?: boolean;
  tapTiles?: boolean;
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

export function RhythmCanvas({
  notes,
  bpm,
  difficulty,
  speedScale = 1,
  hitFxEnabled = false,
  tapTiles = false,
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
  const getTimeRef = useRef(getPlaybackTimeMs);
  const onHudRef = useRef(onHudUpdate);
  const onFinishRef = useRef(onFinish);

  pausedRef.current = paused;
  offsetRef.current = offsetMs;
  speedScaleRef.current = speedScale;
  hitFxRef.current = hitFxEnabled;
  tapTilesRef.current = tapTiles;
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
    const particles: Particle[] = Array.from({ length: 160 }, () => ({
      active: false,
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      life: 0,
      maxLife: 0.4,
      size: 4,
      color: '#1DB954',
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
    const stars = Array.from({ length: 46 }, (_, i) => ({
      x: ((i * 97) % 100) / 100,
      y: ((i * 53) % 100) / 100,
      size: 0.8 + ((i * 31) % 10) / 8,
      speed: 8 + ((i * 17) % 14),
    }));
    const ripples = Array.from({ length: 10 }, () => ({ active: false, x: 0, y: 0, age: 0, color: '#FFFFFF' }));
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

    const spawnBurst = (x: number, y: number, color: string, count: number) => {
      let spawned = 0;
      for (let i = 0; i < particles.length && spawned < count; i++) {
        const p = particles[i];
        if (!p.active) {
          const angle = -Math.PI * (0.15 + Math.random() * 0.7);
          const speed = 110 + Math.random() * 240;
          p.active = true;
          p.x = x + (Math.random() - 0.5) * 26;
          p.y = y;
          p.vx = Math.cos(angle) * speed;
          p.vy = Math.sin(angle) * speed;
          p.life = 0;
          p.maxLife = 0.28 + Math.random() * 0.18;
          p.size = 3 + Math.random() * 4;
          p.color = color;
          spawned++;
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

      if (judgment === 'PERFECT') {
        perfect += 1;
        score += 300 * multiplier;
        groove = Math.min(100, groove + 2.5);
        feedback = { text: 'PERFECT', color: '#1DB954', age: 0, duration: 0.42 };
        spawnBurst(receptorX, hitY, LANE_COLORS[lane], 14);
      } else if (judgment === 'GREAT') {
        great += 1;
        score += 200 * multiplier;
        groove = Math.min(100, groove + 1.5);
        feedback = { text: 'GREAT', color: '#F59E0B', age: 0, duration: 0.42 };
        spawnBurst(receptorX, hitY, '#F59E0B', 9);
      } else {
        good += 1;
        score += 100 * multiplier;
        groove = Math.min(100, groove + 0.5);
        feedback = { text: 'GOOD', color: '#94A3B8', age: 0, duration: 0.42 };
        spawnBurst(receptorX, hitY, '#94A3B8', 6);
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
        spawnBurst(receptorX, hitY, '#F59E0B', 10);
        spawnBurst(receptorX, hitY, '#A78BFA', 10);
        spawnBurst(receptorX, hitY, '#38BDF8', 10);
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
      // Tap-tiles mode (touch): tall tiles that fill the lane; a tap on the tile itself hits it.
      const tapMode = tapTilesRef.current;
      const scrollSpeedNow = getScrollSpeedPxPerSec(difficulty, speedScaleRef.current * getTempoSpeedFactor(bpm));
      const tapTileH = Math.min(176, Math.max(104, height * 0.22));
      const W = tapMode
        ? {
            PERFECT: 90,
            GREAT: 150,
            // a tap anywhere on the tile counts, so the window is half the tile's height in time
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
          // A touch in tap-tiles mode hits the tile it lands on, wherever that tile is on screen.
          // Key presses (and the classic mode) still use the timing window around the strike line.
          const touchTap = tapMode && press.y !== null;
          for (let i = 0; i < simNotes.length; i++) {
            const n = simNotes[i];
            if (n.lane !== lane || n.hit || n.missed) continue;
            const diff = Math.abs(n.timeMs - songTimeMs);
            if (touchTap) {
              const tileCenterY = hitY - ((n.timeMs - songTimeMs) / 1000) * scrollSpeedNow;
              // a hold tile is one long tile: its whole body, from the tail down to the head, can be touched
              const bodyTopY = tileCenterY - (n.durationMs / 1000) * scrollSpeedNow;
              const py = press.y as number;
              if (py >= bodyTopY - tapTileH / 2 - 22 && py <= tileCenterY + tapTileH / 2 + 22) {
                // the lowest (earliest) tile under the finger wins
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
            // Touch taps are judged by how close the tile is to the strike line when it is tapped:
            // overlapping the line = Perfect, within about a tile-height before it = Great, higher up = Good.
            const perfectMs = touchTap ? Math.max(W.PERFECT, (tapTileH * 0.5 / scrollSpeedNow) * 1000) : W.PERFECT;
            const greatMs = touchTap ? Math.max(W.GREAT, (tapTileH * 1.6 / scrollSpeedNow) * 1000) : W.GREAT;
            const judgment: Judgment =
              bestAbsDiff <= perfectMs
                ? 'PERFECT'
                : bestAbsDiff <= greatMs
                  ? 'GREAT'
                  : 'GOOD';
            registerJudgment(
              lane,
              judgment,
              highwayLeft + lane * laneWidth + laneWidth / 2,
              tapMode ? hitY - ((bestNote.timeMs - songTimeMs) / 1000) * scrollSpeedNow : hitY,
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
              spawnBurst(highwayLeft + n.lane * laneWidth + laneWidth / 2, hitY, LANE_COLORS[n.lane], 8);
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
            p.vy += 420 * dt;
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

      const scrollSpeed = getScrollSpeedPxPerSec(difficulty, speedScaleRef.current * getTempoSpeedFactor(bpm));
      const songTimeMs = getTimeRef.current() + offsetRef.current;
      const shakeX = shakePower > 0.2 ? (Math.random() - 0.5) * shakePower : 0;
      const shakeY = shakePower > 0.2 ? (Math.random() - 0.5) * shakePower : 0;

      ctx.save();
      ctx.translate(shakeX, shakeY);

      // Highway chassis with subtle depth gradient
      const deckGrad = ctx.createLinearGradient(0, 0, 0, height);
      deckGrad.addColorStop(0, '#0B0E15');
      deckGrad.addColorStop(0.75, '#101522');
      deckGrad.addColorStop(1, '#090D14');
      ctx.fillStyle = deckGrad;
      ctx.fillRect(highwayLeft, 0, highwayWidth, height);

      // The highway breathes with the song's tempo, and glows more as the combo grows
      const beatPhase = (((songTimeMs % beatIntervalMs) + beatIntervalMs) % beatIntervalMs) / beatIntervalMs;
      const pulse = Math.pow(1 - beatPhase, 3);
      const comboGlow = Math.min(1, combo / 40);
      ctx.fillStyle = `rgba(29, 185, 84, ${(0.03 + comboGlow * 0.05) * pulse + milestoneFlash * 0.12})`;
      ctx.fillRect(highwayLeft, 0, highwayWidth, height);
      // slow drifting stars
      for (const star of stars) {
        const sy = (star.y * height + (songTimeMs / 1000) * star.speed) % height;
        ctx.fillStyle = `rgba(255, 255, 255, ${0.1 + star.size * 0.07})`;
        ctx.fillRect(highwayLeft + star.x * highwayWidth, sy, star.size, star.size);
      }

      // Lane columns + hover aim + active hold beam glow
      for (let l = 0; l < 4; l++) {
        const lx = highwayLeft + l * laneWidth;
        if (hoveredLaneRef.current === l) {
          ctx.fillStyle = `${LANE_COLORS[l]}12`;
          ctx.fillRect(lx, 0, laneWidth, height);
        } else if (l % 2 === 1) {
          ctx.fillStyle = 'rgba(255, 255, 255, 0.018)';
          ctx.fillRect(lx, 0, laneWidth, height);
        }

        const beamAlpha = Math.max(
          heldLanesRef.current[l] ? 0.18 : 0,
          laneFlash[l] * 0.28,
        );
        if (beamAlpha > 0.005) {
          const grad = ctx.createLinearGradient(0, hitY - 280, 0, hitY + 46);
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

      // Outer highway rails with crisp inner edge
      ctx.fillStyle = `rgba(29, 185, 84, ${0.28 + pulse * 0.35 + comboGlow * 0.2})`;
      ctx.fillRect(highwayLeft - 2, 0, 2, height);
      ctx.fillRect(highwayLeft + highwayWidth, 0, 2, height);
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
        ctx.fillStyle = isMeasure ? 'rgba(255,255,255,0.13)' : 'rgba(255,255,255,0.045)';
        ctx.fillRect(highwayLeft + 2, Math.round(y), highwayWidth - 4, isMeasure ? 2 : 1);
      }

      // Receptor Strike Line & Sculpted Targets
      ctx.fillStyle = tapMode ? 'rgba(255, 255, 255, 0.08)' : 'rgba(255, 255, 255, 0.22)';
      ctx.fillRect(highwayLeft, hitY - 1, highwayWidth, 2);

      for (let l = 0; l < 4 && !tapMode; l++) {
        const lx = highwayLeft + l * laneWidth;
        const kickScale = 1 - receptorKick[l] * 0.08;
        const boxW = (laneWidth - 14) * kickScale;
        const boxH = 40 * kickScale;
        const bx = lx + (laneWidth - boxW) / 2;
        const by = hitY - boxH / 2;
        const isHeld = heldLanesRef.current[l];
        const isHovered = hoveredLaneRef.current === l;
        const flash = laneFlash[l];

        // Hit shockwave ring
        if (hitRingProgress[l] < 1) {
          const prog = hitRingProgress[l];
          const expand = prog * 18;
          ctx.save();
          ctx.globalAlpha = (1 - prog) * 0.75;
          ctx.strokeStyle = LANE_LIGHT_COLORS[l];
          ctx.lineWidth = 2.5 * (1 - prog * 0.6);
          ctx.beginPath();
          ctx.roundRect(
            bx - expand * 0.5,
            by - expand * 0.35,
            boxW + expand,
            boxH + expand * 0.7,
            10,
          );
          ctx.stroke();
          ctx.restore();
        }

        // Recessed target pad
        const padGrad = ctx.createLinearGradient(0, by, 0, by + boxH);
        if (isHeld || flash > 0.2) {
          padGrad.addColorStop(0, `${LANE_COLORS[l]}44`);
          padGrad.addColorStop(1, `${LANE_DARK_COLORS[l]}CC`);
        } else if (isHovered) {
          padGrad.addColorStop(0, 'rgba(255,255,255,0.12)');
          padGrad.addColorStop(1, 'rgba(18,24,36,0.92)');
        } else {
          padGrad.addColorStop(0, 'rgba(255,255,255,0.05)');
          padGrad.addColorStop(1, 'rgba(12,16,24,0.94)');
        }

        ctx.fillStyle = padGrad;
        ctx.strokeStyle = isHeld
          ? LANE_LIGHT_COLORS[l]
          : flash > 0.2
            ? LANE_COLORS[l]
            : isHovered
              ? 'rgba(255,255,255,0.48)'
              : 'rgba(255,255,255,0.22)';
        ctx.lineWidth = isHeld || flash > 0.2 ? 2 : 1.5;

        ctx.beginPath();
        ctx.roundRect(bx, by, boxW, boxH, 9);
        ctx.fill();
        ctx.stroke();

        // Colored top accent indicator on each receptor
        ctx.fillStyle = isHeld ? LANE_LIGHT_COLORS[l] : `${LANE_COLORS[l]}88`;
        ctx.beginPath();
        ctx.roundRect(bx + 10, by + 4, Math.max(12, boxW - 20), 3, 2);
        ctx.fill();

        ctx.fillStyle = isHeld ? '#FFFFFF' : 'rgba(244,242,237,0.68)';
        ctx.font = '700 13px "JetBrains Mono", monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(LANE_KEYS[l], lx + laneWidth / 2, hitY + 3);
      }

      // Falling Notes & Sustain Trails
      const tileH = tapMode ? tapTileH : 34;
      for (let i = 0; i < simNotes.length; i++) {
        const n = simNotes[i];
        if (n.hit && !n.holding) continue;
        if (n.missed && songTimeMs - n.timeMs > 280) continue;

        const headY = hitY - ((n.timeMs - songTimeMs) / 1000) * scrollSpeed;
        const tailLenPx = (n.durationMs / 1000) * scrollSpeed;
        const tailTopY = headY - tailLenPx;

        if (tailTopY > height + 40 || headY < -40) continue;

        const lx = highwayLeft + n.lane * laneWidth;
        const color = n.missed ? '#475569' : LANE_COLORS[n.lane];
        const darkColor = n.missed ? '#1E293B' : LANE_DARK_COLORS[n.lane];
        const lightColor = n.missed ? '#64748B' : LANE_LIGHT_COLORS[n.lane];

        // Pairs: a glowing bar joins the two tiles so they read as "two fingers"
        const partner = tapMode ? pairOf.get(n.id) : undefined;
        if (partner && !n.hit && !partner.hit && !n.missed && partner.lane > n.lane) {
          const x1 = lx + laneWidth / 2;
          const x2 = highwayLeft + partner.lane * laneWidth + laneWidth / 2;
          ctx.save();
          ctx.lineCap = 'round';
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
          ctx.lineWidth = 14;
          ctx.beginPath();
          ctx.moveTo(x1, headY);
          ctx.lineTo(x2, headY);
          ctx.stroke();
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.92)';
          ctx.lineWidth = 5;
          ctx.stroke();
          ctx.restore();
        }

        // Sustain Ribbon with luminous inner spine
        if (n.durationMs > 0) {
          const ribbonW = tapMode ? laneWidth - 6 : Math.max(18, laneWidth * 0.34);
          const rx = lx + (laneWidth - ribbonW) / 2;
          const clampedHeadY = n.holding ? Math.min(headY, hitY) : headY;
          const ribbonH = Math.max(0, clampedHeadY - tailTopY);
          if (ribbonH > 0) {
            ctx.fillStyle = n.holding ? `${color}CC` : tapMode ? `${color}99` : `${color}55`;
            ctx.strokeStyle = n.holding ? lightColor : `${color}AA`;
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.roundRect(rx, tailTopY, ribbonW, ribbonH, 7);
            ctx.fill();
            ctx.stroke();

            // Inner energy core spine
            const coreW = Math.max(4, ribbonW * 0.24);
            ctx.fillStyle = n.holding ? '#FFFFFF' : `${lightColor}CC`;
            ctx.fillRect(lx + (laneWidth - coreW) / 2, tailTopY + 3, coreW, Math.max(0, ribbonH - 6));

            // Arrows flowing down the body say "press and keep your finger here"
            if (tapMode && ribbonH > 44) {
              ctx.save();
              ctx.strokeStyle = n.holding ? 'rgba(255,255,255,0.95)' : 'rgba(255,255,255,0.6)';
              ctx.lineWidth = 3;
              ctx.lineCap = 'round';
              ctx.lineJoin = 'round';
              const gap = 54;
              const phase = ((songTimeMs / 1000) * 70) % gap;
              const cx = lx + laneWidth / 2;
              for (let cy = tailTopY + 18 + phase - gap; cy < clampedHeadY - tileH / 2 - 8; cy += gap) {
                if (cy < tailTopY + 12) continue;
                ctx.beginPath();
                ctx.moveTo(cx - 10, cy - 6);
                ctx.lineTo(cx, cy + 5);
                ctx.lineTo(cx + 10, cy - 6);
                ctx.stroke();
              }
              ctx.restore();
            }
          }
        }

        // Tactile Beveled Tile Head
        if (!n.holding) {
          const tileW = tapMode ? laneWidth - 6 : laneWidth - 14;
          const tx = lx + (laneWidth - tileW) / 2;
          const ty = headY - tileH / 2;
          const distMs = Math.abs(n.timeMs - songTimeMs);
          const inWindow = !n.missed && distMs <= W.GREAT;

          // Subtle soft halo when approaching the strike window
          if (inWindow) {
            ctx.strokeStyle = `${lightColor}99`;
            ctx.lineWidth = 4;
            ctx.beginPath();
            ctx.roundRect(tx - 1, ty - 1, tileW + 2, tileH + 2, 10);
            ctx.stroke();
          }

          // Vertical 3-stop keycap gradient
          const tileGrad = ctx.createLinearGradient(0, ty, 0, ty + tileH);
          tileGrad.addColorStop(0, lightColor);
          tileGrad.addColorStop(0.42, color);
          tileGrad.addColorStop(1, darkColor);

          ctx.fillStyle = tileGrad;
          ctx.beginPath();
          ctx.roundRect(tx, ty, tileW, tileH, 9);
          ctx.fill();

          // Crisp metallic rim border
          ctx.strokeStyle = inWindow ? '#FFFFFF' : 'rgba(255,255,255,0.42)';
          ctx.lineWidth = inWindow ? 2 : 1.25;
          ctx.beginPath();
          ctx.roundRect(tx + 0.5, ty + 0.5, tileW - 1, tileH - 1, 8.5);
          ctx.stroke();

          // A band of light that sweeps across the tile
          if (tapMode && !n.missed) {
            const sweep = (songTimeMs / 1400 + n.id * 0.31) % 1;
            const bandX = tx - tileW * 0.6 + sweep * tileW * 2.2;
            ctx.save();
            ctx.beginPath();
            ctx.roundRect(tx, ty, tileW, tileH, 9);
            ctx.clip();
            const shine = ctx.createLinearGradient(bandX, ty, bandX + tileW * 0.4, ty + tileH);
            shine.addColorStop(0, 'rgba(255,255,255,0)');
            shine.addColorStop(0.5, 'rgba(255,255,255,0.24)');
            shine.addColorStop(1, 'rgba(255,255,255,0)');
            ctx.fillStyle = shine;
            ctx.fillRect(tx, ty, tileW, tileH);
            ctx.restore();
          }

          // Top specular sheen
          ctx.fillStyle = 'rgba(255,255,255,0.45)';
          ctx.beginPath();
          ctx.roundRect(tx + 5, ty + 3, tileW - 10, 4, 2);
          ctx.fill();

          // Centered tactile groove bar
          ctx.fillStyle = n.missed ? 'rgba(255,255,255,0.28)' : 'rgba(255,255,255,0.88)';
          ctx.beginPath();
          ctx.roundRect(tx + tileW * 0.24, headY - 2, tapMode ? 0 : tileW * 0.52, 4, 2);
          ctx.fill();

          if (tapMode && !n.missed) {
            const markR = Math.min(18, tileW * 0.2);
            const mx = tx + tileW / 2;
            // a ring that breathes outward says "tap me"
            const breathe = 1 + 0.12 * Math.sin(songTimeMs / 180 + n.id);
            if (n.durationMs > 0) {
              // hold tile: a solid dot, because you press and stay
              ctx.fillStyle = 'rgba(255,255,255,0.92)';
              ctx.beginPath();
              ctx.arc(mx, headY, markR * 0.55 * breathe, 0, Math.PI * 2);
              ctx.fill();
              ctx.strokeStyle = 'rgba(255,255,255,0.8)';
              ctx.lineWidth = 3;
              ctx.beginPath();
              ctx.arc(mx, headY, markR * breathe, 0, Math.PI * 2);
              ctx.stroke();
            } else {
              ctx.strokeStyle = 'rgba(255,255,255,0.82)';
              ctx.lineWidth = 3;
              ctx.beginPath();
              ctx.arc(mx, headY, markR * breathe, 0, Math.PI * 2);
              ctx.stroke();
              if (pairOf.has(n.id)) {
                // pair tile: a second ring, "two fingers"
                ctx.strokeStyle = 'rgba(255,255,255,0.5)';
                ctx.lineWidth = 2;
                ctx.beginPath();
                ctx.arc(mx, headY, markR * breathe + 8, 0, Math.PI * 2);
                ctx.stroke();
              }
            }
          }

          // Bottom depth bevel
          ctx.fillStyle = 'rgba(0,0,0,0.32)';
          ctx.beginPath();
          ctx.roundRect(tx + 4, ty + tileH - 6, tileW - 8, 3, 1.5);
          ctx.fill();
        }
      }

      // Ripple rings from recent hits
      for (const r of ripples) {
        if (!r.active) continue;
        const t = r.age / 0.45;
        ctx.globalAlpha = (1 - t) * 0.85;
        ctx.strokeStyle = r.color;
        ctx.lineWidth = 3 * (1 - t) + 1;
        ctx.beginPath();
        ctx.arc(r.x, r.y, 14 + t * 52, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;

      // Pooled Particle Bursts
      for (let i = 0; i < particles.length; i++) {
        const p = particles[i];
        if (!p.active) continue;
        const alpha = 1 - p.life / p.maxLife;
        ctx.globalAlpha = alpha;
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size * alpha, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;

      // Floating Judgment + Combo Callout
      if (feedback) {
        const progress = feedback.age / feedback.duration;
        const alpha = progress < 0.7 ? 1 : 1 - (progress - 0.7) / 0.3;
        const rise = progress * 18;
        ctx.globalAlpha = Math.max(0, alpha);
        ctx.font = '800 24px "Outfit", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.lineWidth = 4;
        ctx.strokeStyle = 'rgba(9, 11, 16, 0.88)';
        ctx.strokeText(feedback.text, width / 2, hitY - 78 - rise);
        ctx.fillStyle = feedback.color;
        ctx.fillText(feedback.text, width / 2, hitY - 78 - rise);

        if (combo >= 2) {
          ctx.font = '700 15px "JetBrains Mono", monospace';
          ctx.strokeText(`${combo}x`, width / 2, hitY - 52 - rise);
          ctx.fillStyle = '#F4F2ED';
          ctx.fillText(`${combo}x`, width / 2, hitY - 52 - rise);
        }
        ctx.globalAlpha = 1;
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
