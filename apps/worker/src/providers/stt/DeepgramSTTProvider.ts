/* STAGE 1 — SPEECH TO TEXT 🔒 LOCKED. See providers/stt/README.md. */
import type { STTEvent, STTProvider } from "./STTProvider.js";

/**
 * Deepgram live streaming STT.
 *
 * Endpoint: wss://api.deepgram.com/v1/listen
 * Auth:     `Sec-WebSocket-Protocol: token, <API_KEY>`
 *
 * NOTE: When the Cloudflare `@cloudflare/realtime-agents` SDK is the active
 * transport, it ships its own `DeepgramSTT` component used inside the
 * RealtimeAgent pipeline — see `runtime/buildRealtimePipeline.ts`. This class
 * is the standalone implementation used by the dev/WebSocket fallback path
 * and by tests, so the interface is consistent across transports.
 */
export class DeepgramSTTProvider implements STTProvider {
  readonly name = "deepgram";
  private ws: WebSocket | null = null;
  private listeners = new Set<(event: STTEvent) => void>();
  private opts: { model: string; language: string; sampleRate: number };

  constructor(
    private apiKey: string,
    opts: Partial<{ model: string; language: string; sampleRate: number }> = {},
  ) {
    this.opts = {
      model: opts.model ?? "nova-3",
      language: opts.language ?? "en",
      sampleRate: opts.sampleRate ?? 16000,
    };
  }

  async connect(): Promise<void> {
    const params = new URLSearchParams({
      model: this.opts.model,
      language: this.opts.language,
      encoding: "linear16",
      sample_rate: String(this.opts.sampleRate),
      interim_results: "true",
      smart_format: "true",
      punctuate: "true",
      vad_events: "true",
      // Require ~300ms of trailing silence before declaring end-of-turn.
      // Higher = less aggressive VAD = fewer spurious interruptions.
      endpointing: "300",
      utterance_end_ms: "1200",
      // Filler-word filtering — drop "um", "uh" etc so they never bubble
      // up as a barge-in-worthy partial.
      filler_words: "false",
    });
    const url = `wss://api.deepgram.com/v1/listen?${params.toString()}`;

    // Workers-compatible WebSocket sub-protocol auth (Deepgram supports it).
    const ws = new WebSocket(url, ["token", this.apiKey]);
    this.ws = ws;

    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("Deepgram WS error")), { once: true });
    });

    ws.addEventListener("message", (ev) => {
      try {
        const data = typeof ev.data === "string" ? JSON.parse(ev.data) : null;
        if (!data) return;

        if (data.type === "Results") {
          const alt = data.channel?.alternatives?.[0];
          if (!alt) return;
          const text: string = alt.transcript ?? "";
          if (!text) return;
          if (data.is_final) {
            this.emit({
              type: "final",
              text,
              confidence: alt.confidence,
              startMs: Math.round((data.start ?? 0) * 1000),
              endMs: Math.round(((data.start ?? 0) + (data.duration ?? 0)) * 1000),
            });
          } else {
            this.emit({ type: "partial", text, confidence: alt.confidence, timestampMs: Date.now() });
          }
        } else if (data.type === "SpeechStarted") {
          this.emit({ type: "speech_started", timestampMs: Date.now() });
        } else if (data.type === "UtteranceEnd") {
          this.emit({ type: "utterance_end", timestampMs: Date.now() });
        }
      } catch (err) {
        this.emit({ type: "error", error: String(err) });
      }
    });

    ws.addEventListener("close", () => {
      this.ws = null;
    });
  }

  async sendAudio(chunk: ArrayBuffer): Promise<void> {
    if (!this.ws || this.ws.readyState !== 1) return;
    this.ws.send(chunk);
  }

  onEvent(callback: (event: STTEvent) => void): void {
    this.listeners.add(callback);
  }

  async flush(): Promise<void> {
    this.ws?.send(JSON.stringify({ type: "Finalize" }));
  }

  async close(): Promise<void> {
    try {
      this.ws?.send(JSON.stringify({ type: "CloseStream" }));
    } catch {
      /* ignore */
    }
    this.ws?.close();
    this.ws = null;
    this.listeners.clear();
  }

  private emit(event: STTEvent) {
    for (const listener of this.listeners) listener(event);
  }
}
