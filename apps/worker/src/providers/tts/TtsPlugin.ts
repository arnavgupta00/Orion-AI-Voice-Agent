/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 * STAGE 3 — TEXT TO SPEECH  ·  PLUGIN API
 * Rich, queue-backed wrapper around any TTSProvider.
 *
 * The "voice function" the agent calls. The agent decides what to speak —
 * not every LLM token has to become audio. Examples:
 *
 *   await tts.speak("Got it.");                 // quick acknowledgement
 *   tts.enqueue("Looking that up for you…");    // append to active speech
 *   tts.stop();                                 // hard interrupt
 *   tts.setVoice("aura-2-luna-en");             // hot-swap voice mid-call
 *
 * See providers/tts/README.md for the full API reference.
 * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */
import type { TTSEvent, TTSProvider } from "./TTSProvider.js";

export type TtsEventMap = {
  /** A new `speak()` / `speakStream()` call became active. */
  speakStart: { id: number; text: string | null /* null = streamed */ };
  /** First audio chunk for the current speech is about to be delivered. */
  audioStart: { id: number; mimeType: string; sampleRate?: number };
  /** Each audio chunk emitted by the provider. */
  audioChunk: { id: number; audio: ArrayBuffer; mimeType: string; rms: number; timestampMs: number };
  /** A sentence finished synthesising. Useful for syncing UI / mouth shapes. */
  sentenceEnd: { id: number; text: string };
  /** Browser-side TTS path: client should speak this text via Web Speech. */
  textForBrowser: { id: number; text: string };
  /** The current speech (one speak/stream call) finished naturally. */
  speakEnd: { id: number; durationMs: number; chunks: number };
  /** The active speech was cancelled by `stop()` / barge-in. */
  speakCancelled: { id: number };
  /** The internal queue drained — nothing left to say. */
  queueDrained: Record<string, never>;
  /** Lifecycle. */
  paused: Record<string, never>;
  resumed: Record<string, never>;
  destroyed: Record<string, never>;
  error: { id: number | null; error: string };
};

export type TtsEventName = keyof TtsEventMap;
export type TtsListener<E extends TtsEventName> = (payload: TtsEventMap[E]) => void;

/** Where audio chunks should go (e.g. publish to WebRTC track). */
export type AudioSink = (chunk: ArrayBuffer, mimeType: string) => Promise<void> | void;

export interface VoiceConfig {
  /** Vendor voice id, e.g. `aura-2-asteria-en` for Deepgram, voiceId for ElevenLabs. */
  voice?: string;
  /** Approximate playback rate (0.5–2.0). Vendor-dependent; some providers ignore. */
  rate?: number;
  /** Pitch hint (vendor-dependent). */
  pitch?: number;
  /** Volume hint 0–1 (vendor-dependent). */
  volume?: number;
  /** Language tag, e.g. `en-US`. */
  language?: string;
}

export interface SpeakOptions extends VoiceConfig {
  /** Sentinel to attach to the resulting events. Default: auto-incrementing. */
  id?: number;
  /** If true, this `speak()` jumps the queue (after stopping current). Default: false. */
  interrupt?: boolean;
}

export interface TtsPluginOptions {
  provider: TTSProvider;
  /** Initial voice/prosody config. */
  voice?: VoiceConfig;
  /** Where audio bytes should be written (e.g. WebRTC publish). */
  audioSink?: AudioSink;
}

export interface TtsStats {
  speeches: number;
  cancelled: number;
  errors: number;
  totalChunks: number;
  totalAudioBytes: number;
  lastSpeakStartedAt: number | null;
  lastSpeakEndedAt: number | null;
}

interface QueueItem {
  id: number;
  /** Either a fixed string or a stream (e.g. LLM tokens) split by `ResponsePlanner`. */
  text: string | AsyncIterable<string>;
  opts: SpeakOptions;
  resolve: () => void;
  reject: (e: Error) => void;
}

/**
 * Queue-backed TTS plugin. Methods you'll actually use:
 *
 *  - `speak(text)`        — say something now (await for completion)
 *  - `speakStream(iter)`  — stream sentence chunks (LLM → planner → here)
 *  - `enqueue(text)`      — append without awaiting
 *  - `stop()`             — hard cancel everything
 *  - `pause()`/`resume()` — soft hold (audio sink stops draining)
 *  - `setVoice(id)`       — hot-swap voice between speeches
 */
export class TtsPlugin {
  private listeners: { [E in TtsEventName]?: Set<TtsListener<E>> } = {};
  private queue: QueueItem[] = [];
  private current: { item: QueueItem; abort: AbortController; chunks: number; startedAt: number } | null = null;
  private nextId = 1;
  private state: "idle" | "speaking" | "paused" | "destroyed" = "idle";
  private voice: VoiceConfig;
  private audioSink: AudioSink | null;
  private stats: TtsStats = {
    speeches: 0,
    cancelled: 0,
    errors: 0,
    totalChunks: 0,
    totalAudioBytes: 0,
    lastSpeakStartedAt: null,
    lastSpeakEndedAt: null,
  };

  private readonly provider: TTSProvider;

  constructor(options: TtsPluginOptions) {
    this.provider = options.provider;
    this.voice = { ...options.voice };
    this.audioSink = options.audioSink ?? null;
  }

  // ── the "voice function" the agent calls ─────────────────────────────────────

  /**
   * Speak the given text. Resolves when synthesis + delivery completes, or
   * rejects if cancelled. Use `interrupt: true` to stop current speech first.
   */
  speak(text: string, opts: SpeakOptions = {}): Promise<void> {
    if (this.state === "destroyed") return Promise.reject(new Error("TtsPlugin destroyed"));
    return new Promise<void>((resolve, reject) => {
      const id = opts.id ?? this.nextId++;
      const item: QueueItem = { id, text, opts: { ...opts, id }, resolve, reject };
      if (opts.interrupt) {
        this.cancelCurrent();
        this.queue.unshift(item);
      } else {
        this.queue.push(item);
      }
      void this.drain();
    });
  }

  /**
   * Stream a sequence of text chunks (e.g. sentences from `ResponsePlanner`)
   * as a single contiguous speech. Equivalent in effect to multiple `speak()`
   * calls but produces one `speakStart`/`speakEnd` pair.
   */
  speakStream(iter: AsyncIterable<string>, opts: SpeakOptions = {}): Promise<void> {
    if (this.state === "destroyed") return Promise.reject(new Error("TtsPlugin destroyed"));
    return new Promise<void>((resolve, reject) => {
      const id = opts.id ?? this.nextId++;
      const item: QueueItem = { id, text: iter, opts: { ...opts, id }, resolve, reject };
      if (opts.interrupt) {
        this.cancelCurrent();
        this.queue.unshift(item);
      } else {
        this.queue.push(item);
      }
      void this.drain();
    });
  }

  /** Fire-and-forget enqueue. Returned id can be used in event payloads. */
  enqueue(text: string, opts: SpeakOptions = {}): number {
    const id = opts.id ?? this.nextId++;
    void this.speak(text, { ...opts, id }).catch(() => {});
    return id;
  }

  // ── control ─────────────────────────────────────────────────────────────────

  /** Cancel current + clear queue. Future `speak()` still works. */
  stop(): void {
    this.cancelCurrent();
    const dropped = this.queue.splice(0);
    for (const it of dropped) it.reject(new Error("TTS stopped"));
    this.fire("queueDrained", {});
  }

  /** Cancel just the active speech; queued items still run. */
  cancelCurrent(): void {
    if (!this.current) return;
    this.current.abort.abort();
    this.fire("speakCancelled", { id: this.current.item.id });
    this.stats.cancelled += 1;
  }

  /** Drop queued items but let the current speech finish. */
  clearQueue(): void {
    const dropped = this.queue.splice(0);
    for (const it of dropped) it.reject(new Error("TTS queue cleared"));
  }

  /** Stop draining audio chunks (sink calls suspended). New `speak()` calls queue. */
  pause(): void {
    if (this.state === "destroyed") return;
    this.state = "paused";
    this.fire("paused", {});
  }

  resume(): void {
    if (this.state !== "paused") return;
    this.state = this.current ? "speaking" : "idle";
    this.fire("resumed", {});
    void this.drain();
  }

  async destroy(): Promise<void> {
    this.stop();
    this.state = "destroyed";
    this.audioSink = null;
    (Object.keys(this.listeners) as TtsEventName[]).forEach((k) => delete this.listeners[k]);
    this.fire("destroyed", {});
  }

  // ── voice config ────────────────────────────────────────────────────────────

  setVoice(voice: string): void { this.voice.voice = voice; }
  setRate(rate: number): void { this.voice.rate = rate; }
  setPitch(pitch: number): void { this.voice.pitch = pitch; }
  setVolume(v: number): void { this.voice.volume = Math.max(0, Math.min(1, v)); }
  setLanguage(lang: string): void { this.voice.language = lang; }
  getVoice(): Readonly<VoiceConfig> { return { ...this.voice }; }

  /** Where audio bytes go. Replace at any time (e.g. swap WebRTC track). */
  setAudioSink(sink: AudioSink | null): void { this.audioSink = sink; }

  // ── subscriptions ───────────────────────────────────────────────────────────

  on<E extends TtsEventName>(event: E, listener: TtsListener<E>): () => void {
    let set = this.listeners[event] as Set<TtsListener<E>> | undefined;
    if (!set) {
      set = new Set<TtsListener<E>>();
      (this.listeners as Record<string, Set<TtsListener<E>>>)[event] = set;
    }
    set.add(listener);
    return () => set!.delete(listener);
  }
  off<E extends TtsEventName>(event: E, listener: TtsListener<E>): void {
    (this.listeners[event] as Set<TtsListener<E>> | undefined)?.delete(listener);
  }
  onSpeakStart(cb: TtsListener<"speakStart">) { return this.on("speakStart", cb); }
  onSpeakEnd(cb: TtsListener<"speakEnd">) { return this.on("speakEnd", cb); }
  onSpeakCancelled(cb: TtsListener<"speakCancelled">) { return this.on("speakCancelled", cb); }
  onAudioStart(cb: TtsListener<"audioStart">) { return this.on("audioStart", cb); }
  onAudioChunk(cb: TtsListener<"audioChunk">) { return this.on("audioChunk", cb); }
  onSentenceEnd(cb: TtsListener<"sentenceEnd">) { return this.on("sentenceEnd", cb); }
  onTextForBrowser(cb: TtsListener<"textForBrowser">) { return this.on("textForBrowser", cb); }
  onError(cb: TtsListener<"error">) { return this.on("error", cb); }
  onQueueDrained(cb: TtsListener<"queueDrained">) { return this.on("queueDrained", cb); }

  // ── inspection ──────────────────────────────────────────────────────────────

  isSpeaking(): boolean { return this.state === "speaking"; }
  isPaused(): boolean { return this.state === "paused"; }
  isClientSide(): boolean { return this.provider.clientSideOnly; }
  getQueueLength(): number { return this.queue.length; }
  getCurrentId(): number | null { return this.current?.item.id ?? null; }
  getStats(): Readonly<TtsStats> { return { ...this.stats }; }
  get providerName(): string { return this.provider.name; }

  // ── internals ─────────────────────────────────────────────────────────────────────────────

  private async drain(): Promise<void> {
    if (this.current || this.state === "paused" || this.state === "destroyed") return;
    const next = this.queue.shift();
    if (!next) {
      if (this.state === "speaking") this.state = "idle";
      this.fire("queueDrained", {});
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
    this.stats.speeches += 1;
    this.stats.lastSpeakStartedAt = startedAt;

    const announceText = typeof item.text === "string" ? item.text : null;
    this.fire("speakStart", { id: item.id, text: announceText });

    let audioStartFired = false;
    try {
      // Wrap a string into an async iterable so the provider always sees one shape.
      const textIter: AsyncIterable<string> | string = item.text;

      for await (const ev of this.provider.synthesizeStream({ text: textIter, signal: abort.signal })) {
        if (abort.signal.aborted) break;
        await this.handleProviderEvent(item.id, ev, audioStartFired, (was) => (audioStartFired = was));
        if (ev.type === "audio") this.current!.chunks += 1;
      }
      if (!abort.signal.aborted) {
        this.fire("speakEnd", {
          id: item.id,
          durationMs: Date.now() - startedAt,
          chunks: this.current.chunks,
        });
        this.stats.lastSpeakEndedAt = Date.now();
        item.resolve();
      } else {
        item.reject(new Error("TTS cancelled"));
      }
    } catch (err) {
      this.stats.errors += 1;
      this.fire("error", { id: item.id, error: String(err) });
      item.reject(err as Error);
    } finally {
      this.current = null;
      if (this.queue.length === 0) this.state = "idle";
    }
  }

  private async handleProviderEvent(
    id: number,
    ev: TTSEvent,
    audioStartFired: boolean,
    setStartFired: (v: boolean) => void,
  ): Promise<void> {
    if (this.state === "paused") {
      // While paused we still consume from provider so its internal stream keeps
      // moving; we just don't forward to the sink. (Cleaner than buffering.)
    }

    if (ev.type === "audio") {
      this.stats.totalChunks += 1;
      this.stats.totalAudioBytes += ev.audio.byteLength;
      if (!audioStartFired) {
        const m = /rate=(\d+)/.exec(ev.mimeType);
        this.fire("audioStart", {
          id,
          mimeType: ev.mimeType,
          sampleRate: m ? Number(m[1]) : undefined,
        });
        setStartFired(true);
      }
      const rms = rmsLinear16(ev.audio);
      this.fire("audioChunk", {
        id,
        audio: ev.audio,
        mimeType: ev.mimeType,
        rms,
        timestampMs: ev.timestampMs,
      });
      if (this.state !== "paused" && this.audioSink) {
        try { await this.audioSink(ev.audio, ev.mimeType); } catch (err) {
          this.fire("error", { id, error: `audioSink: ${(err as Error).message}` });
        }
      }
    } else if (ev.type === "text_for_browser_speech") {
      this.fire("textForBrowser", { id, text: ev.text });
    } else if (ev.type === "error") {
      this.stats.errors += 1;
      this.fire("error", { id, error: ev.error });
    }
    // `start` / `done` from the provider are subsumed by speakStart/speakEnd.
  }

  private fire<E extends TtsEventName>(event: E, payload: TtsEventMap[E]): void {
    const set = this.listeners[event] as Set<TtsListener<E>> | undefined;
    if (!set) return;
    for (const cb of set) {
      try { cb(payload); } catch (err) { console.error(`[TtsPlugin] listener for ${event} threw:`, err); }
    }
  }
}

/** Quick RMS over Int16 PCM. */
function rmsLinear16(buf: ArrayBuffer): number {
  const view = new Int16Array(buf);
  if (!view.length) return 0;
  let sum = 0;
  for (let i = 0; i < view.length; i++) sum += view[i]! * view[i]!;
  return Math.sqrt(sum / view.length) / 32768;
}
