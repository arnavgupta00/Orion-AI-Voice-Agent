/**
 * Captures mic and exposes:
 *   - PCM Int16 frames @ 16kHz mono via `onPcmChunk` (sent over the
 *     control WebSocket in ws-dev mode)
 *   - A live `AnalyserNode` for visual reactivity
 *
 * The user-side analyser drives `uUserAmplitude` / `uUserBands` in
 * `components/VoiceSphere.tsx`.
 */
export class MicCapture {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private worklet: AudioWorkletNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  analyser: AnalyserNode | null = null;
  onPcmChunk: ((chunk: ArrayBuffer) => void) | null = null;

  async start(): Promise<void> {
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
        sampleRate: 16000,
      },
    });
    this.ctx = new AudioContext({ sampleRate: 16000 });
    await this.ctx.audioWorklet.addModule(workletUrl());
    this.source = this.ctx.createMediaStreamSource(this.stream);

    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 512;
    this.source.connect(this.analyser);

    this.worklet = new AudioWorkletNode(this.ctx, "pcm16-downsampler");
    this.worklet.port.onmessage = (ev) => {
      const buf = ev.data as ArrayBuffer;
      this.onPcmChunk?.(buf);
    };
    this.source.connect(this.worklet);
    // Worklet does not need to reach destination; keep silent.
  }

  setMuted(muted: boolean): void {
    this.stream?.getAudioTracks().forEach((t) => { t.enabled = !muted; });
  }

  async stop(): Promise<void> {
    this.stream?.getTracks().forEach((t) => t.stop());
    await this.ctx?.close();
    this.ctx = null;
    this.stream = null;
    this.worklet = null;
    this.source = null;
    this.analyser = null;
  }
}

function workletUrl(): string {
  // Inline worklet so we don't need a separate file pipeline for vinext.
  const code = `
    class PCM16Downsampler extends AudioWorkletProcessor {
      constructor() {
        super();
        this._buf = [];
        this._needed = 1024; // ~64ms @ 16kHz
      }
      process(inputs) {
        const input = inputs[0];
        if (!input || !input[0]) return true;
        const ch = input[0];
        for (let i = 0; i < ch.length; i++) this._buf.push(ch[i]);
        while (this._buf.length >= this._needed) {
          const slice = this._buf.splice(0, this._needed);
          const out = new Int16Array(slice.length);
          for (let i = 0; i < slice.length; i++) {
            const s = Math.max(-1, Math.min(1, slice[i]));
            out[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
          }
          this.port.postMessage(out.buffer, [out.buffer]);
        }
        return true;
      }
    }
    registerProcessor("pcm16-downsampler", PCM16Downsampler);
  `;
  return URL.createObjectURL(new Blob([code], { type: "application/javascript" }));
}
