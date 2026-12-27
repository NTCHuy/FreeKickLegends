import { FootSurfaceId } from '../physics/constants';
import { clamp } from '../physics/vec3';

/**
 * Procedural Web Audio API sound effects synthesizer.
 * Zero external audio assets; all impacts scaled dynamically by physical impulse/speed.
 */
export class SoundEngine {
  private ctx: AudioContext | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  private muted = false;
  private lastNetTime = 0;
  private lastBounceTime = 0;
  private lastPostTime = 0;
  private lastBodyTime = 0;

  setMuted(muted: boolean): void {
    this.muted = muted;
  }

  isMuted(): boolean {
    return this.muted;
  }

  private ensureContext(): AudioContext | null {
    if (this.muted) return null;
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return null;
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    if (!this.noiseBuffer) {
      const sampleRate = this.ctx.sampleRate;
      const length = Math.floor(sampleRate * 1.0);
      const buffer = this.ctx.createBuffer(1, length, sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < length; i++) {
        data[i] = Math.random() * 2 - 1;
      }
      this.noiseBuffer = buffer;
    }
    return this.ctx;
  }

  /**
   * Kick thump scaled by launch speed (~16–36 m/s) and shaped by foot contact surface.
   */
  playKick(launchSpeed: number, surface: FootSurfaceId): void {
    const ctx = this.ensureContext();
    if (!ctx || !this.noiseBuffer) return;

    const now = ctx.currentTime;
    const intensity = clamp((launchSpeed - 12) / 24, 0.2, 1.0);

    // 1. Low leather thump (pitch-swept oscillator)
    const osc = ctx.createOscillator();
    const oscGain = ctx.createGain();
    osc.type = 'sine';
    const startFreq = surface === 'laces' ? 148 : surface === 'outside' ? 134 : 122;
    osc.frequency.setValueAtTime(startFreq + intensity * 30, now);
    osc.frequency.exponentialRampToValueAtTime(42, now + 0.11);

    oscGain.gain.setValueAtTime(0.001, now);
    oscGain.gain.linearRampToValueAtTime(0.55 * intensity, now + 0.006);
    oscGain.gain.exponentialRampToValueAtTime(0.001, now + 0.14);

    osc.connect(oscGain);
    oscGain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.15);

    // 2. Contact slap / brush transient
    const noise = ctx.createBufferSource();
    noise.buffer = this.noiseBuffer;
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(surface === 'laces' ? 1400 : 1050, now);
    filter.Q.setValueAtTime(1.2, now);

    const nGain = ctx.createGain();
    nGain.gain.setValueAtTime(0.001, now);
    nGain.gain.linearRampToValueAtTime(0.28 * intensity, now + 0.004);
    nGain.gain.exponentialRampToValueAtTime(0.001, now + (surface === 'laces' ? 0.045 : 0.065));

    noise.connect(filter);
    filter.connect(nGain);
    nGain.connect(ctx.destination);
    noise.start(now);
    noise.stop(now + 0.08);
  }

  /**
   * Metallic goalpost / crossbar clang with inharmonic partials.
   */
  playPostClang(impactSpeed: number): void {
    const ctx = this.ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    if (now - this.lastPostTime < 0.08) return;
    this.lastPostTime = now;

    const intensity = clamp(impactSpeed / 28, 0.18, 1.0);
    const freqs = [418, 692, 1145, 1780, 2640];
    const gains = [0.22, 0.18, 0.14, 0.09, 0.05];
    const decays = [0.46, 0.38, 0.30, 0.22, 0.14];

    for (let i = 0; i < freqs.length; i++) {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = i % 2 === 0 ? 'triangle' : 'sine';
      osc.frequency.setValueAtTime(freqs[i], now);
      g.gain.setValueAtTime(0.001, now);
      g.gain.linearRampToValueAtTime(gains[i] * intensity, now + 0.003);
      g.gain.exponentialRampToValueAtTime(0.0008, now + decays[i]);
      osc.connect(g);
      g.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + decays[i] + 0.02);
    }
  }

  /**
   * Nylon goal net swish on ball pocket impact.
   */
  playNetSwish(impactSpeed: number): void {
    const ctx = this.ensureContext();
    if (!ctx || !this.noiseBuffer) return;

    const now = ctx.currentTime;
    if (now - this.lastNetTime < 0.16) return;
    this.lastNetTime = now;

    const intensity = clamp(impactSpeed / 25, 0.15, 1.0);
    const noise = ctx.createBufferSource();
    noise.buffer = this.noiseBuffer;

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(2500, now);
    filter.frequency.exponentialRampToValueAtTime(820, now + 0.24);
    filter.Q.setValueAtTime(1.1, now);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(0.28 * intensity, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.26);

    noise.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);
    noise.start(now);
    noise.stop(now + 0.28);
  }

  /**
   * Soft turf bounce thud.
   */
  playBounce(impactSpeed: number): void {
    const ctx = this.ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    if (now - this.lastBounceTime < 0.06 || impactSpeed < 0.8) return;
    this.lastBounceTime = now;

    const intensity = clamp(impactSpeed / 16, 0.08, 0.75);
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(98 + intensity * 20, now);
    osc.frequency.exponentialRampToValueAtTime(36, now + 0.075);

    g.gain.setValueAtTime(0.001, now);
    g.gain.linearRampToValueAtTime(0.28 * intensity, now + 0.004);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.085);

    osc.connect(g);
    g.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.09);
  }

  /**
   * Damped body/glove impact for defensive wall or goalkeeper save.
   */
  playBodyHit(impactSpeed: number, isKeeper: boolean): void {
    const ctx = this.ensureContext();
    if (!ctx || !this.noiseBuffer) return;

    const now = ctx.currentTime;
    if (now - this.lastBodyTime < 0.08) return;
    this.lastBodyTime = now;

    const intensity = clamp(impactSpeed / 26, 0.2, 1.0);

    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(isKeeper ? 165 : 108, now);
    osc.frequency.exponentialRampToValueAtTime(46, now + 0.09);

    g.gain.setValueAtTime(0.001, now);
    g.gain.linearRampToValueAtTime(0.32 * intensity, now + 0.005);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.11);

    osc.connect(g);
    g.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.12);

    if (isKeeper) {
      const noise = ctx.createBufferSource();
      noise.buffer = this.noiseBuffer;
      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.setValueAtTime(1600, now);
      filter.Q.setValueAtTime(1.4, now);
      const ng = ctx.createGain();
      ng.gain.setValueAtTime(0.001, now);
      ng.gain.linearRampToValueAtTime(0.22 * intensity, now + 0.004);
      ng.gain.exponentialRampToValueAtTime(0.001, now + 0.055);
      noise.connect(filter);
      filter.connect(ng);
      ng.connect(ctx.destination);
      noise.start(now);
      noise.stop(now + 0.06);
    }
  }

  /**
   * Crisp dual-tone pea-whistle (goal celebration / referee signal).
   */
  playWhistle(): void {
    const ctx = this.ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const dur = 0.34;

    const osc1 = ctx.createOscillator();
    const osc2 = ctx.createOscillator();
    const lfo = ctx.createOscillator();
    const lfoGain = ctx.createGain();
    const master = ctx.createGain();

    osc1.type = 'sine';
    osc2.type = 'sine';
    osc1.frequency.setValueAtTime(2840, now);
    osc2.frequency.setValueAtTime(3070, now);

    // Classic pea-whistle trill at ~34 Hz
    lfo.type = 'sine';
    lfo.frequency.setValueAtTime(34, now);
    lfoGain.gain.setValueAtTime(65, now);
    lfo.connect(lfoGain);
    lfoGain.connect(osc1.frequency);
    lfoGain.connect(osc2.frequency);

    master.gain.setValueAtTime(0.001, now);
    master.gain.linearRampToValueAtTime(0.11, now + 0.025);
    master.gain.setValueAtTime(0.10, now + dur - 0.06);
    master.gain.exponentialRampToValueAtTime(0.0008, now + dur);

    osc1.connect(master);
    osc2.connect(master);
    master.connect(ctx.destination);

    osc1.start(now);
    osc2.start(now);
    lfo.start(now);
    osc1.stop(now + dur + 0.02);
    osc2.stop(now + dur + 0.02);
    lfo.stop(now + dur + 0.02);
  }

  /**
   * Stadium crowd roar swell on GOAL, optionally layered with a crisp golden star chime.
   */
  playGoalCelebration(stars: 1 | 2 | 3): void {
    const ctx = this.ensureContext();
    if (!ctx || !this.noiseBuffer) return;

    const now = ctx.currentTime;

    // 1. Stadium crowd roar (bandpass-filtered noise swell)
    const crowd = ctx.createBufferSource();
    crowd.buffer = this.noiseBuffer;
    crowd.loop = true;

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(520, now);
    filter.frequency.exponentialRampToValueAtTime(1180, now + 0.45);
    filter.frequency.exponentialRampToValueAtTime(680, now + 1.85);
    filter.Q.setValueAtTime(0.65, now);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(0.16, now + 0.14);
    gain.gain.setValueAtTime(0.15, now + 0.85);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 1.9);

    crowd.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);
    crowd.start(now);
    crowd.stop(now + 1.95);

    // 2. Celebratory chord / golden star arpeggio
    const notes = stars === 3 ? [523.25, 659.25, 783.99, 1046.5] : stars === 2 ? [523.25, 659.25, 783.99] : [440, 554.37, 659.25];
    notes.forEach((freq, idx) => {
      const start = now + 0.06 + idx * 0.065;
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, start);
      g.gain.setValueAtTime(0.001, start);
      g.gain.linearRampToValueAtTime(0.11, start + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0008, start + 0.42);
      osc.connect(g);
      g.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.45);
    });
  }

  /**
   * Subtle stadium "ooooh!" crowd gasp on near-miss / post / fingertip save.
   */
  playCrowdGasp(): void {
    const ctx = this.ensureContext();
    if (!ctx || !this.noiseBuffer) return;

    const now = ctx.currentTime;
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer;

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(920, now);
    filter.frequency.exponentialRampToValueAtTime(340, now + 0.65);
    filter.Q.setValueAtTime(1.6, now);

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.001, now);
    g.gain.linearRampToValueAtTime(0.10, now + 0.08);
    g.gain.exponentialRampToValueAtTime(0.001, now + 0.7);

    src.connect(filter);
    filter.connect(g);
    g.connect(ctx.destination);
    src.start(now);
    src.stop(now + 0.72);
  }
}
