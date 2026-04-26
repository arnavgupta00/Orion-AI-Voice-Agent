/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 * TtsPlugin — queue-backed, interruptible TTS wrapper.
 *
 * The agent calls this to produce audio. One speakStream() per LLM turn,
 * or speak()/stop() ad-hoc from tools.
 *
 * API surface (all that's actually used):
 *   speak(text) / speakStream(iter) / stop()
 *   isSpeaking() / getQueueLength() / providerName
 *   onSpeakEnd / onSpeakCancelled / onAudioStart / onAudioChunk
 *   onTextForBrowser / onError / onQueueDrained
 * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */
import type { TTSEvent, TTSProvider } from "./TTSProvider.js";

export type AudioSink = (chunk: ArrayBuffer, mimeType: string) => Promise<void> | void;

export interface TtsOptions {
  provider: TTSProvider;
  /** Where audio bytes are written (e.g. WebRTC publish, WS binary). */
  audioSink?: AudioSink;
}

type Cb<T> = (p: T) => void;

interface QueueItem {
  id: number;
  text: string | AsyncIterable<string>;
  resolve: () => void;
  reject: (e: Error) => void;
}

export class TtsPlugin {
  private queue: QueueItem[] = [];
  private current: { item: QueueItem; abort: AbortController; chunks: number; startedAt: number } | null = null;
  private nextId = 1;
  private state: "idle" | "speaking" = "idle";

  private speakEnd = new Set<Cb<{ id: number; durationMs: number; chunks: number }>>();
  private speakCancelled = new Set<Cb<{ id: number }>>();
  private audioStart = new Set<Cb<{ id: number; mimeType: string; sampleRate?: number }>>();
  private audioChunk = new Set<Cb<{ id: number; rms: number }>>();
  private textForBrowser = new Set<Cb<{ id: number; text: string }>>();
  private errors = new Set<Cb<{ id: number | null; error: string }>>();
  private drained = new Set<Cb<Record<string, never>>>();

  private readonly provider: TTSProvider;
  private audioSink: AudioSink | null;

  constructor(opts: TtsOptions) {
    this.provider = opts.provider;
    this.audioSink = opts.audioSink ?? null;
  }

  // ── voice function ────────────────────────────────────────────────────────

  speak(text: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.queue.push({ id: this.nextId++, text, resolve, reject });
      void this.drain();
    });
  }

  speakStream(iter: AsyncIterable<string>): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.queue.push({ id: this.nextId++, text: iter, resolve, reject });
      void this.drain();
    });
  }

  stop(): void {
    if (this.current) {
      this.current.abort.abort();
      for (const cb of this.speakCancelled) cb({ id: this.current.item.id });
    }
    const dropped = this.queue.splice(0);
    for (const it of dropped) it.reject(new Error("TTS stopped"));
    for (const cb of this.drained) cb({});
  }

  isSpeaking(): boolean { return this.state === "speaking"; }
  getQueueLength(): number { return this.queue.length; }
  get providerName(): string { return this.provider.name; }

  // ── subscriptions ─────────────────────────────────────────────────────────

  onSpeakEnd(cb: Cb<{ id: number; durationMs: number; chunks: number }>) { this.speakEnd.add(cb); return () => this.speakEnd.delete(cb); }
  onSpeakCancelled(cb: Cb<{ id: number }>) { this.speakCancelled.add(cb); return () => this.speakCancelled.delete(cb); }
  onAudioStart(cb: Cb<{ id: number; mimeType: string; sampleRate?: number }>) { this.audioStart.add(cb); return () => this.audioStart.delete(cb); }
  onAudioChunk(cb: Cb<{ id: number; rms: number }>) { this.audioChunk.add(cb); return () => this.audioChunk.delete(cb); }
  onTextForBrowser(cb: Cb<{ id: number; text: string }>) { this.textForBrowser.add(cb); return () => this.textForBrowser.delete(cb); }
  onError(cb: Cb<{ id: number | null; error: string }>) { this.errors.add(cb); return () => this.errors.delete(cb); }
  onQueueDrained(cb: Cb<Record<string, never>>) { this.drained.add(cb); return () => this.drained.delete(cb); }

  // ── internals ─────────────────────────────────────────────────────────────

  private async drain(): Promise<void> {
    if (this.current) return;
    const next = this.queue.shift();
    if (!next) {
      this.state = "idle";
      for (const cb of this.drained) cb({});
      return;
    }
    await this.runOne(next);
    void this.drain();
  }

  private async runOne(item: QueueItem): Promise<void> {
    const abort = new AbortController();
    const startedAt = Date.now();
    this.current = { item, abort, chunks: 0, startedAt };
    this.state = "speaking";

    let started = false;
    try {
      for await (const ev of this.provider.synthesizeStream({ text: item.text, signal: abort.signal })) {
        if (abort.signal.aborted) break;
        if (ev.type === "audio") {
          this.current.chunks++;
          if (!started) {
            started = true;
            const m = /rate=(\d+)/.exec(ev.mimeType);
            for (const cb of this.audioStart) cb({ id: item.id, mimeType: ev.mimeType, sampleRate: m ? Number(m[1]) : undefined });
          }
          const rms = rmsLinear16(ev.audio);
          for (const cb of this.audioChunk) cb({ id: item.id, rms });
          if (this.audioSink) {
            try { await this.audioSink(ev.audio, ev.mimeType); }
            catch (err) { for (const cb of this.errors) cb({ id: item.id, error: `audioSink: ${(err as Error).message}` }); }
          }
        } else if (ev.type === "text_for_browser_speech") {
          for (const cb of this.textForBrowser) cb({ id: item.id, text: ev.text });
        } else if (ev.type === "error") {
          for (const cb of this.errors) cb({ id: item.id, error: ev.error });
        }
      }
      if (!abort.signal.aborted) {
        for (const cb of this.speakEnd) cb({ id: item.id, durationMs: Date.now() - startedAt, chunks: this.current.chunks });
        item.resolve();
      } else {
        item.reject(new Error("TTS cancelled"));
      }
    } catch (err) {
      for (const cb of this.errors) cb({ id: item.id, error: String(err) });
      item.reject(err as Error);
    } finally {
      this.current = null;
      if (this.queue.length === 0) this.state = "idle";
    }
  }
}

function rmsLinear16(buf: ArrayBuffer): number {
  const view = new Int16Array(buf);
  if (!view.length) return 0;
  let sum = 0;
  for (let i = 0; i < view.length; i++) sum += view[i]! * view[i]!;
  return Math.sqrt(sum / view.length) / 32768;
}

// silence unused-export warnings
export type { TTSEvent };
