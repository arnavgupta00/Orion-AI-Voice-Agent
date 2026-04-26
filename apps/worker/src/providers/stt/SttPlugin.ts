/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 * SttPlugin — typed callback wrapper around any STTProvider.
 * Used by the Brain to consume STT events without caring about the vendor.
 *
 * API surface (all that's actually used):
 *   start() / stop() / feed(buf)
 *   onSpeechStart / onPartial / onUtteranceEnd / onAcceptedFinal / onError
 *   isBargeInWorthy(text)  · providerName
 * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */
import type { STTEvent, STTProvider } from "./STTProvider.js";

export interface SttOptions {
  provider: STTProvider;
  /** Drop a final if it equals the previous accepted one. Default true. */
  dedupeConsecutiveFinals?: boolean;
  /** Partial size that counts as real speech for barge-in. */
  bargeInThreshold?: { words: number; chars: number };
}

type Cb<T> = (p: T) => void;

export class SttPlugin {
  private state: "idle" | "running" | "stopped" = "idle";
  private lastFinal: string | null = null;
  private dedupe: boolean;
  private barge: { words: number; chars: number };

  private speechStart = new Set<Cb<{ timestampMs: number }>>();
  private partial = new Set<Cb<{ text: string; words: number }>>();
  private utteranceEnd = new Set<Cb<{ timestampMs: number }>>();
  private accepted = new Set<Cb<{ text: string }>>();
  private errors = new Set<Cb<{ error: string }>>();

  constructor(private opts: SttOptions) {
    this.dedupe = opts.dedupeConsecutiveFinals ?? true;
    // Lower threshold = faster barge-in. 1 word / 3 chars feels natural
    // (e.g. "stop", "wait", "no") without firing on stray noise.
    this.barge = opts.bargeInThreshold ?? { words: 1, chars: 3 };
    opts.provider.onEvent((e) => this.handle(e));
  }

  async start(): Promise<void> {
    if (this.state === "running") return;
    await this.opts.provider.connect();
    this.state = "running";
  }

  async stop(): Promise<void> {
    if (this.state !== "running") return;
    this.state = "stopped";
    try { await this.opts.provider.close(); } catch { /* ignore */ }
  }

  async feed(chunk: ArrayBuffer): Promise<void> {
    if (this.state !== "running") return;
    await this.opts.provider.sendAudio(chunk);
  }

  onSpeechStart(cb: Cb<{ timestampMs: number }>) { this.speechStart.add(cb); return () => this.speechStart.delete(cb); }
  onPartial(cb: Cb<{ text: string; words: number }>) { this.partial.add(cb); return () => this.partial.delete(cb); }
  onUtteranceEnd(cb: Cb<{ timestampMs: number }>) { this.utteranceEnd.add(cb); return () => this.utteranceEnd.delete(cb); }
  onAcceptedFinal(cb: Cb<{ text: string }>) { this.accepted.add(cb); return () => this.accepted.delete(cb); }
  onError(cb: Cb<{ error: string }>) { this.errors.add(cb); return () => this.errors.delete(cb); }

  isBargeInWorthy(text: string): boolean {
    const t = text.trim();
    if (!t) return false;
    const words = t.split(/\s+/).length;
    return words >= this.barge.words || t.length >= this.barge.chars;
  }

  get providerName(): string { return this.opts.provider.name; }

  private handle(ev: STTEvent): void {
    if (this.state !== "running") return;
    switch (ev.type) {
      case "speech_started":
        for (const cb of this.speechStart) cb({ timestampMs: ev.timestampMs });
        return;
      case "partial": {
        const words = ev.text.trim() ? ev.text.trim().split(/\s+/).length : 0;
        for (const cb of this.partial) cb({ text: ev.text, words });
        return;
      }
      case "final": {
        const t = ev.text.trim();
        if (!t) return;
        if (this.dedupe && this.lastFinal === t) return;
        this.lastFinal = t;
        for (const cb of this.accepted) cb({ text: ev.text });
        return;
      }
      case "utterance_end":
        for (const cb of this.utteranceEnd) cb({ timestampMs: ev.timestampMs });
        return;
      case "error":
        for (const cb of this.errors) cb({ error: ev.error });
        return;
    }
  }
}
