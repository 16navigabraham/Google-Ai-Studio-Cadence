import type { Judgment } from '../types/game';

const LANE_FREQS = [523.25, 587.33, 659.25, 783.99];

class RhythmAudioEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private muted = false;

  // Silent fallback clock when no Spotify device or preview audio is active
  private clockStartPerf = 0;
  private clockElapsedOffsetMs = 0;
  private clockRunning = false;

  // Preview URL HTMLAudio element state
  private previewAudio: HTMLAudioElement | null = null;

  constructor() {
    if (typeof navigator !== 'undefined' && navigator.mediaDevices?.addEventListener) {
      navigator.mediaDevices.addEventListener('devicechange', () => {
        this.refreshOutput();
      });
    }
  }

  public refreshOutput(): void {
    if (this.ctx && !this.clockRunning && (!this.previewAudio || this.previewAudio.paused)) {
      const oldCtx = this.ctx;
      this.ctx = null;
      this.masterGain = null;
      void oldCtx.close().catch(() => {});
    }
  }

  private ensureContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return null;
      this.ctx = new AudioCtx();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.muted ? 0 : 0.72;
      this.masterGain.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  public unlock(): void {
    this.ensureContext();
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(muted ? 0 : 0.72, this.ctx.currentTime, 0.02);
    }
    if (this.previewAudio) {
      this.previewAudio.muted = muted;
    }
  }

  public isMuted(): boolean {
    return this.muted;
  }

  public playHitFx(lane: number, judgment: Judgment): void {
    if (this.muted) return;
    const ctx = this.ensureContext();
    if (!ctx || !this.masterGain) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    if (judgment === 'MISS') {
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(110, now);
      osc.frequency.exponentialRampToValueAtTime(62, now + 0.09);
      gain.gain.setValueAtTime(0.14, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.1);
      osc.connect(gain);
      gain.connect(this.masterGain);
      osc.start(now);
      osc.stop(now + 0.11);
      return;
    }

    const baseFreq = LANE_FREQS[lane] || 523.25;
    osc.type = judgment === 'PERFECT' ? 'sine' : 'triangle';
    osc.frequency.setValueAtTime(baseFreq, now);
    if (judgment === 'PERFECT') {
      osc.frequency.exponentialRampToValueAtTime(baseFreq * 1.015, now + 0.06);
    }

    const peak = judgment === 'PERFECT' ? 0.14 : judgment === 'GREAT' ? 0.1 : 0.07;
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(peak, now + 0.006);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.095);

    osc.connect(gain);
    gain.connect(this.masterGain);
    osc.start(now);
    osc.stop(now + 0.1);
  }

  public playUiTick(): void {
    if (this.muted) return;
    const ctx = this.ensureContext();
    if (!ctx || !this.masterGain) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(660, now);
    gain.gain.setValueAtTime(0.05, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.045);
    osc.connect(gain);
    gain.connect(this.masterGain);
    osc.start(now);
    osc.stop(now + 0.05);
  }

  // Silent fallback clock (zero synthetic music)
  public startSilentClock(startOffsetMs = 0): void {
    this.clockElapsedOffsetMs = startOffsetMs;
    this.clockStartPerf = performance.now();
    this.clockRunning = true;
  }

  public pauseSilentClock(): void {
    if (!this.clockRunning) return;
    this.clockElapsedOffsetMs = this.getSilentClockMs();
    this.clockRunning = false;
  }

  public resumeSilentClock(): void {
    if (this.clockRunning) return;
    this.clockStartPerf = performance.now();
    this.clockRunning = true;
  }

  public stopSilentClock(): void {
    this.clockRunning = false;
    this.clockElapsedOffsetMs = 0;
  }

  public getSilentClockMs(): number {
    if (!this.clockRunning) return this.clockElapsedOffsetMs;
    return this.clockElapsedOffsetMs + (performance.now() - this.clockStartPerf);
  }

  // Spotify 30s Preview URL HTMLAudio controls
  public async startPreviewAudio(previewUrl: string): Promise<boolean> {
    this.stopPreviewAudio();
    try {
      const audio = new Audio(previewUrl);
      audio.crossOrigin = 'anonymous';
      audio.volume = 0.8;
      audio.muted = this.muted;
      this.previewAudio = audio;
      await audio.play();
      return true;
    } catch {
      this.stopPreviewAudio();
      return false;
    }
  }

  public pausePreviewAudio(): void {
    if (this.previewAudio && !this.previewAudio.paused) {
      this.previewAudio.pause();
    }
  }

  public async resumePreviewAudio(): Promise<void> {
    if (this.previewAudio && this.previewAudio.paused) {
      try {
        await this.previewAudio.play();
      } catch {
        // Ignore resume failure
      }
    }
  }

  public stopPreviewAudio(): void {
    if (this.previewAudio) {
      this.previewAudio.pause();
      this.previewAudio.src = '';
      this.previewAudio = null;
    }
  }

  public getPreviewPositionMs(): number {
    if (!this.previewAudio) return 0;
    if (this.previewAudio.ended) {
      return (Number.isFinite(this.previewAudio.duration) ? this.previewAudio.duration : 30) * 1000 + 2000;
    }
    return this.previewAudio.currentTime * 1000;
  }

  public isPreviewEnded(): boolean {
    return Boolean(this.previewAudio && this.previewAudio.ended);
  }
}

export const audioEngine = new RhythmAudioEngine();
