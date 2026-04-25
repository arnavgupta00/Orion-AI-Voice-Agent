/**
 * PCMPlayer — schedules raw 16-bit signed little-endian PCM chunks back to
 * back through the Web Audio API so streaming Deepgram/ElevenLabs audio
 * sounds continuous. Provides an AnalyserNode for AI-side amplitude.
 *
 * Format defaults: linear16, mono, 24kHz (Deepgram + ElevenLabs default).
 */
export class PCMPlayer {
  private ctx: AudioContext | null = null;
  private gain: GainNode | null = null;
  analyser: AnalyserNode | null = null;
  private nextStartTime = 0;
  private sampleRate = 24000;
  private active = false;

  /** Must be called inside a user gesture for autoplay policies. */
  init(sampleRate = 24000): void {
    if (this.ctx) return;
    const Ctor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    this.ctx = new Ctor({ sampleRate });
    this.sampleRate = sampleRate;
    this.gain = this.ctx.createGain();
    this.gain.gain.value = 1.0;
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 512;
    this.analyser.smoothingTimeConstant = 0.6;
    this.gain.connect(this.analyser);
    this.analyser.connect(this.ctx.destination);
  }

  setSampleRate(rate: number): void {
    if (rate && rate !== this.sampleRate) this.sampleRate = rate;
  }

  start(): void {
    this.active = true;
    if (this.ctx?.state === "suspended") void this.ctx.resume();
    this.nextStartTime = this.ctx?.currentTime ?? 0;
  }

  stop(): void {
    this.active = false;
    this.nextStartTime = 0;
  }

  /** Push one chunk of PCM16 (signed little-endian) bytes for playback. */
  push(pcm16: ArrayBuffer): void {
    if (!this.ctx || !this.gain || !this.active) return;
    const view = new DataView(pcm16);
    const sampleCount = Math.floor(view.byteLength / 2);
    if (sampleCount === 0) return;

    const buf = this.ctx.createBuffer(1, sampleCount, this.sampleRate);
    const channel = buf.getChannelData(0);
    for (let i = 0; i < sampleCount; i++) {
      // Little-endian int16 → -1..1 float
      channel[i] = view.getInt16(i * 2, true) / 32768;
    }

    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.gain);
    const now = this.ctx.currentTime;
    const startAt = Math.max(now + 0.02, this.nextStartTime);
    src.start(startAt);
    this.nextStartTime = startAt + buf.duration;
  }

  /** RMS amplitude (0..1) from the analyser, for the visualizer. */
  amplitude(): number {
    if (!this.analyser) return 0;
    const buf = new Uint8Array(this.analyser.fftSize);
    this.analyser.getByteTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) {
      const v = (buf[i]! - 128) / 128;
      sum += v * v;
    }
    return Math.min(1, Math.sqrt(sum / buf.length) * 1.6);
  }

  async dispose(): Promise<void> {
    this.active = false;
    try {
      await this.ctx?.close();
    } catch {
      /* ignore */
    }
    this.ctx = null;
    this.gain = null;
    this.analyser = null;
  }
}
