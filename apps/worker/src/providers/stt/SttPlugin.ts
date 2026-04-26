/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 * STAGE 1 — SPEECH TO TEXT  ·  PLUGIN API
 * Rich, callback-driven wrapper around any STTProvider.
 *
 * The runtime ("agent") consumes this plugin's events and decides what to do
 * with them. The plugin is intentionally fat (lots of options + callbacks +
 * lifecycle methods) so the agent code can stay thin.
 *
 * See providers/stt/README.md for the full API reference.
 * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */
import type { STTEvent, STTProvider } from "./STTProvider.js";

/** All the events a consumer can subscribe to. */
export type SttEventMap = {
  /** Energy-based VAD onset. Advisory only — fires on noise too. */
  speechStart: { timestampMs: number };
  /** Streaming, may revise. Fires many times per utterance. */
  partial: { text: string; words: number; confidence?: number; timestampMs: number };
  /** Stable transcript chunk. Will not be revised. */
  final: { text: string; confidence?: number; startMs?: number; endMs?: number };
  /** Endpointing fired — user paused long enough to count as end-of-turn. */
  utteranceEnd: { timestampMs: number };
  /** Convenience: fires whenever any audio activity is detected. */
  activity: { kind: "voice" | "silence"; timestampMs: number };
  /** Final accepted by all filters and ready for the LLM. */
  acceptedFinal: { text: string };
  /** Final rejected by a filter (too short / dedup / custom). */
  rejectedFinal: { text: string; reason: string };
  /** Underlying transport error. Plugin remains usable; you may `restart()`. */
  error: { error: string };
  /** Lifecycle. */
  started: Record<string, never>;
  stopped: Record<string, never>;
  paused: Record<string, never>;
  resumed: Record<string, never>;
};

export type SttEventName = keyof SttEventMap;
export type SttListener<E extends SttEventName> = (payload: SttEventMap[E]) => void;

/** Optional filter — return false to drop a final transcript. */
export type FinalFilter = (text: string, ctx: { lastFinal: string | null }) => boolean | string;

export interface SttPluginOptions {
  /** The vendor adapter doing the actual streaming (Deepgram, Mock, …). */
  provider: STTProvider;
  /** Drop finals shorter than this many characters. Default: 0 (off). */
  minFinalChars?: number;
  /** Drop finals with fewer than N words. Default: 0 (off). */
  minFinalWords?: number;
  /** Drop a final if it equals the previous accepted final. Default: true. */
  dedupeConsecutiveFinals?: boolean;
  /** Words/chars threshold for partial → "barge-in worthy". Default: { words: 2, chars: 6 }. */
  bargeInThreshold?: { words: number; chars: number };
  /** Custom filters run in order. Returning a string = reject reason. */
  filters?: FinalFilter[];
}

/** Lightweight stats useful for debugging / UI. */
export interface SttStats {
  partials: number;
  finals: number;
  acceptedFinals: number;
  rejectedFinals: number;
  errors: number;
  startedAt: number | null;
  lastEventAt: number | null;
}

/**
 * High-level STT plugin. Wraps a vendor adapter and exposes a rich
 * callback-driven API the agent can consume.
 *
 * @example
 * ```ts
 * const stt = new SttPlugin({ provider: new DeepgramSTTProvider(key) });
 * stt.onFinal(({ text }) => console.log("user said:", text));
 * stt.onError(({ error }) => console.error(error));
 * await stt.start();
 * stt.feed(micChunk);
 * // ...later
 * await stt.stop();
 * ```
 */
export class SttPlugin {
  private listeners: { [E in SttEventName]?: Set<SttListener<E>> } = {};
  private opts: Required<Omit<SttPluginOptions, "provider" | "filters">> & {
    provider: STTProvider;
    filters: FinalFilter[];
  };
  private state: "idle" | "running" | "paused" | "stopped" = "idle";
  private lastFinal: string | null = null;
  private stats: SttStats = {
    partials: 0,
    finals: 0,
    acceptedFinals: 0,
    rejectedFinals: 0,
    errors: 0,
    startedAt: null,
    lastEventAt: null,
  };

  constructor(options: SttPluginOptions) {
    this.opts = {
      provider: options.provider,
      minFinalChars: options.minFinalChars ?? 0,
      minFinalWords: options.minFinalWords ?? 0,
      dedupeConsecutiveFinals: options.dedupeConsecutiveFinals ?? true,
      bargeInThreshold: options.bargeInThreshold ?? { words: 2, chars: 6 },
      filters: options.filters ?? [],
    };
    options.provider.onEvent((e) => this.handleProviderEvent(e));
  }

  // ── lifecycle ────────────────────────────────────────────────────────────────

  /** Open the underlying transport and start emitting events. */
  async start(): Promise<void> {
    if (this.state === "running") return;
    await this.opts.provider.connect();
    this.state = "running";
    this.stats.startedAt = Date.now();
    this.fire("started", {});
  }

  /** Close the transport. Plugin can be re-`start()`ed afterwards. */
  async stop(): Promise<void> {
    if (this.state === "stopped" || this.state === "idle") return;
    this.state = "stopped";
    try {
      await this.opts.provider.close();
    } finally {
      this.fire("stopped", {});
    }
  }

  /** Stop ignoring incoming audio; transport stays open. */
  pause(): void {
    if (this.state !== "running") return;
    this.state = "paused";
    this.fire("paused", {});
  }

  /** Resume accepting audio after `pause()`. */
  resume(): void {
    if (this.state !== "paused") return;
    this.state = "running";
    this.fire("resumed", {});
  }

  /** Convenience: stop + start. Useful after changing model/language. */
  async restart(): Promise<void> {
    await this.stop();
    this.state = "idle";
    await this.start();
  }

  /** Permanent shutdown — drops all listeners and closes transport. */
  async destroy(): Promise<void> {
    await this.stop();
    (Object.keys(this.listeners) as SttEventName[]).forEach((k) => delete this.listeners[k]);
  }

  // ── audio I/O ────────────────────────────────────────────────────────────────

  /** Push a PCM16 audio chunk into STT. No-op while paused/stopped. */
  async feed(chunk: ArrayBuffer): Promise<void> {
    if (this.state !== "running") return;
    await this.opts.provider.sendAudio(chunk);
  }

  /** Ask the vendor to finalize whatever's buffered right now. */
  async flush(): Promise<void> {
    await this.opts.provider.flush?.();
  }

  // ── subscription API (typed) ─────────────────────────────────────────────────

  on<E extends SttEventName>(event: E, listener: SttListener<E>): () => void {
    let set = this.listeners[event] as Set<SttListener<E>> | undefined;
    if (!set) {
      set = new Set<SttListener<E>>();
      (this.listeners as Record<string, Set<SttListener<E>>>)[event] = set;
    }
    set.add(listener);
    return () => set!.delete(listener);
  }
  off<E extends SttEventName>(event: E, listener: SttListener<E>): void {
    (this.listeners[event] as Set<SttListener<E>> | undefined)?.delete(listener);
  }

  /** Convenience setters — equivalent to `on(...)` but read nicer at call sites. */
  onPartial(cb: SttListener<"partial">) { return this.on("partial", cb); }
  onFinal(cb: SttListener<"final">) { return this.on("final", cb); }
  onAcceptedFinal(cb: SttListener<"acceptedFinal">) { return this.on("acceptedFinal", cb); }
  onRejectedFinal(cb: SttListener<"rejectedFinal">) { return this.on("rejectedFinal", cb); }
  onSpeechStart(cb: SttListener<"speechStart">) { return this.on("speechStart", cb); }
  onUtteranceEnd(cb: SttListener<"utteranceEnd">) { return this.on("utteranceEnd", cb); }
  onError(cb: SttListener<"error">) { return this.on("error", cb); }

  // ── filters / config ─────────────────────────────────────────────────────────

  setMinFinalChars(n: number): void { this.opts.minFinalChars = Math.max(0, n); }
  setMinFinalWords(n: number): void { this.opts.minFinalWords = Math.max(0, n); }
  setDedupe(on: boolean): void { this.opts.dedupeConsecutiveFinals = on; }
  setBargeInThreshold(t: { words: number; chars: number }): void { this.opts.bargeInThreshold = t; }
  addFilter(fn: FinalFilter): () => void {
    this.opts.filters.push(fn);
    return () => { this.opts.filters = this.opts.filters.filter((f) => f !== fn); };
  }
  clearFilters(): void { this.opts.filters = []; }

  // ── inspection ───────────────────────────────────────────────────────────────

  isRunning(): boolean { return this.state === "running"; }
  isPaused(): boolean { return this.state === "paused"; }
  getLastFinal(): string | null { return this.lastFinal; }
  getStats(): Readonly<SttStats> { return { ...this.stats }; }
  /** True if a partial is "real" enough to count as user speech (used for barge-in). */
  isBargeInWorthy(text: string): boolean {
    const t = text.trim();
    if (!t) return false;
    const words = t.split(/\s+/).length;
    return words >= this.opts.bargeInThreshold.words || t.length >= this.opts.bargeInThreshold.chars;
  }

  /** Underlying provider name (for logs / traces). */
  get providerName(): string { return this.opts.provider.name; }

  // ── internals ────────────────────────────────────────────────────────────────

  private handleProviderEvent(ev: STTEvent): void {
    if (this.state === "paused" || this.state === "stopped") return;
    this.stats.lastEventAt = Date.now();

    switch (ev.type) {
      case "speech_started":
        this.fire("speechStart", { timestampMs: ev.timestampMs });
        this.fire("activity", { kind: "voice", timestampMs: ev.timestampMs });
        return;
      case "partial": {
        this.stats.partials += 1;
        const words = ev.text.trim() ? ev.text.trim().split(/\s+/).length : 0;
        this.fire("partial", {
          text: ev.text,
          words,
          confidence: ev.confidence,
          timestampMs: ev.timestampMs,
        });
        return;
      }
      case "final": {
        this.stats.finals += 1;
        this.fire("final", {
          text: ev.text,
          confidence: ev.confidence,
          startMs: ev.startMs,
          endMs: ev.endMs,
        });
        const reason = this.evaluateFilters(ev.text);
        if (reason) {
          this.stats.rejectedFinals += 1;
          this.fire("rejectedFinal", { text: ev.text, reason });
        } else {
          this.stats.acceptedFinals += 1;
          this.lastFinal = ev.text;
          this.fire("acceptedFinal", { text: ev.text });
        }
        return;
      }
      case "utterance_end":
        this.fire("utteranceEnd", { timestampMs: ev.timestampMs });
        this.fire("activity", { kind: "silence", timestampMs: ev.timestampMs });
        return;
      case "error":
        this.stats.errors += 1;
        this.fire("error", { error: ev.error });
        return;
    }
  }

  private evaluateFilters(text: string): string | null {
    const trimmed = text.trim();
    if (this.opts.minFinalChars > 0 && trimmed.length < this.opts.minFinalChars) {
      return `min_chars(${this.opts.minFinalChars})`;
    }
    if (this.opts.minFinalWords > 0) {
      const words = trimmed ? trimmed.split(/\s+/).length : 0;
      if (words < this.opts.minFinalWords) return `min_words(${this.opts.minFinalWords})`;
    }
    if (this.opts.dedupeConsecutiveFinals && this.lastFinal && this.lastFinal === trimmed) {
      return "duplicate_of_last_final";
    }
    for (const f of this.opts.filters) {
      const res = f(trimmed, { lastFinal: this.lastFinal });
      if (res === false) return "custom_filter";
      if (typeof res === "string") return res;
    }
    return null;
  }

  private fire<E extends SttEventName>(event: E, payload: SttEventMap[E]): void {
    const set = this.listeners[event] as Set<SttListener<E>> | undefined;
    if (!set) return;
    for (const cb of set) {
      try { cb(payload); } catch (err) { console.error(`[SttPlugin] listener for ${event} threw:`, err); }
    }
  }
}
