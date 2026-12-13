import { useEffect, useRef } from 'react';

interface HomeStageArtProps {
  bpm?: number;
  variant?: 'home' | 'results';
}

const LANE_COLORS = ['#38BDF8', '#1DB954', '#F59E0B', '#A78BFA'];

function drawFourPointStar(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  outerR: number,
  innerR: number,
  rotation: number,
) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(rotation);
  ctx.beginPath();
  for (let i = 0; i < 8; i++) {
    const r = i % 2 === 0 ? outerR : innerR;
    const angle = (i * Math.PI) / 4;
    const px = Math.cos(angle) * r;
    const py = Math.sin(angle) * r;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.restore();
}

export function HomeStageArt({ bpm = 120, variant = 'home' }: HomeStageArtProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const bpmRef = useRef(bpm);
  bpmRef.current = bpm;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const prefersReduced =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    const tiles = Array.from({ length: variant === 'results' ? 14 : 18 }, (_, i) => ({
      lane: i % 4,
      xNorm: 0.06 + ((i * 23 + (i % 4) * 11) % 88) / 100,
      yNorm: ((i * 37) % 100) / 100,
      speed: 0.032 + ((i * 19) % 10) * 0.0045,
      w: 36 + ((i * 13) % 24),
      h: 16 + ((i * 7) % 14),
      shape: i % 3, // 0: rounded pill, 1: faceted gem, 2: slanted comic tile
      phase: i * 1.17,
    }));

    const sparkles = Array.from({ length: variant === 'results' ? 26 : 18 }, (_, i) => ({
      xNorm: ((i * 61 + 13) % 94 + 3) / 100,
      yNorm: ((i * 43 + 7) % 92 + 4) / 100,
      size: 4 + (i % 4) * 2.4,
      color: i % 5 === 0 ? '#FFFFFF' : LANE_COLORS[i % 4],
      phase: i * 0.85,
      drift: 0.008 + (i % 5) * 0.003,
    }));

    let rafId = 0;
    let lastTime = performance.now();

    const resize = () => {
      const parent = canvas.parentElement;
      if (!parent) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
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

    const draw = (now: number) => {
      const dt = Math.min((now - lastTime) / 1000, 0.05);
      lastTime = now;

      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      ctx.clearRect(0, 0, w, h);

      const beatIntervalMs = 60_000 / Math.max(70, Math.min(190, bpmRef.current));
      const beatPhase = (now % beatIntervalMs) / beatIntervalMs;
      const beatPulse = prefersReduced ? 0 : Math.pow(1 - beatPhase, 3);

      // Subtle slanted graphic light ribbons
      ctx.save();
      ctx.globalAlpha = 0.045 + beatPulse * 0.025;
      for (let i = 0; i < 4; i++) {
        const rx = w * (0.12 + i * 0.24) + (prefersReduced ? 0 : Math.sin(now / 3200 + i) * 18);
        const grad = ctx.createLinearGradient(rx, 0, rx + 90, h);
        grad.addColorStop(0, 'rgba(0,0,0,0)');
        grad.addColorStop(0.5, LANE_COLORS[i]);
        grad.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.moveTo(rx, 0);
        ctx.lineTo(rx + 64, 0);
        ctx.lineTo(rx - 44, h);
        ctx.lineTo(rx - 108, h);
        ctx.closePath();
        ctx.fill();
      }
      ctx.restore();

      // Floating stylized rhythm tiles drifting downward
      for (const tile of tiles) {
        if (!prefersReduced) {
          tile.yNorm = (tile.yNorm + tile.speed * dt) % 1.18;
        }
        const tx = tile.xNorm * w;
        const ty = (tile.yNorm - 0.09) * h;
        const color = LANE_COLORS[tile.lane];
        const wobble = prefersReduced ? 0 : Math.sin(now / 900 + tile.phase) * 0.06;
        const scale = 1 + beatPulse * 0.09;

        ctx.save();
        ctx.translate(tx, ty);
        ctx.rotate(wobble);
        ctx.scale(scale, 1 / Math.sqrt(scale));
        ctx.globalAlpha = variant === 'results' ? 0.14 : 0.12;

        ctx.fillStyle = color;
        ctx.strokeStyle = 'rgba(255,255,255,0.45)';
        ctx.lineWidth = 1.25;

        const hw = tile.w / 2;
        const hh = tile.h / 2;

        if (tile.shape === 0) {
          ctx.beginPath();
          ctx.roundRect(-hw, -hh, tile.w, tile.h, 7);
          ctx.fill();
          ctx.stroke();
        } else if (tile.shape === 1) {
          // Faceted gem tile
          const cut = Math.min(9, hh * 0.8);
          ctx.beginPath();
          ctx.moveTo(-hw + cut, -hh);
          ctx.lineTo(hw - cut, -hh);
          ctx.lineTo(hw, 0);
          ctx.lineTo(hw - cut, hh);
          ctx.lineTo(-hw + cut, hh);
          ctx.lineTo(-hw, 0);
          ctx.closePath();
          ctx.fill();
          ctx.stroke();
        } else {
          // Slanted comic parallelogram tile
          const skew = 7;
          ctx.beginPath();
          ctx.moveTo(-hw + skew, -hh);
          ctx.lineTo(hw + skew, -hh);
          ctx.lineTo(hw - skew, hh);
          ctx.lineTo(-hw - skew, hh);
          ctx.closePath();
          ctx.fill();
          ctx.stroke();
        }

        // Specular highlight strip
        ctx.fillStyle = 'rgba(255,255,255,0.45)';
        ctx.fillRect(-hw + 7, -hh + 3, Math.max(8, tile.w - 14), 2.5);
        ctx.restore();
      }

      // Twinkling 4-point cartoon sparkles
      for (const s of sparkles) {
        if (!prefersReduced) {
          s.yNorm = (s.yNorm - s.drift * dt + 1.1) % 1.1;
        }
        const twinkle = prefersReduced
          ? 0.55
          : 0.35 + 0.65 * Math.abs(Math.sin(now / 650 + s.phase));
        const sx = s.xNorm * w;
        const sy = (s.yNorm - 0.05) * h;
        const outer = s.size * (0.75 + twinkle * 0.45 + beatPulse * 0.25);

        ctx.save();
        ctx.globalAlpha = (variant === 'results' ? 0.42 : 0.28) * twinkle;
        ctx.fillStyle = s.color;
        drawFourPointStar(ctx, sx, sy, outer, outer * 0.28, now / 2400 + s.phase);
        ctx.fill();
        ctx.restore();
      }

      if (!prefersReduced) {
        rafId = window.requestAnimationFrame(draw);
      }
    };

    rafId = window.requestAnimationFrame(draw);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', resize);
    };
  }, [variant]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 h-full w-full lg:absolute"
    />
  );
}
