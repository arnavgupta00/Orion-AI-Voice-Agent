/* STAGE 3 — TEXT TO SPEECH ✏️ EDITABLE. See providers/tts/README.md. */
import type { TTSEvent, TTSProvider } from "./TTSProvider.js";

/**
 * Deepgram TTS over HTTP streaming. Emits 24kHz linear16 audio chunks.
 * Used when the active transport publishes audio server-side
 * (i.e. Cloudflare Realtime / RealtimeKit AI bridge).
 *
 * Streaming model:
 *   - The runtime feeds us text in **sentence-sized chunks** (one per
 *     `AsyncIterable` yield) via `ResponsePlanner`.
 *   - We fire a Deepgram /v1/speak request **per chunk** so the first
 *     sentence's audio starts playing while the LLM is still generating
 *     the rest. Otherwise long replies feel laggy / never play.
 *   - We stream the HTTP response body via `getReader()` and emit fixed
 *     ~20 ms frames so the SFU pacing stays smooth.
 *   - Sentence requests are awaited sequentially inside this generator
 *     so audio frames are emitted in correct playback order.
 */
export class DeepgramTTSProvider implements TTSProvider {
  readonly name = "deepgram";
  readonly clientSideOnly = false;

  constructor(
    private apiKey: string,
    private opts: { model?: string; voice?: string } = {},
  ) {}

  async *synthesizeStream(params: {
    text: AsyncIterable<string> | string;
    signal: AbortSignal;
  }): AsyncIterable<TTSEvent> {
    yield { type: "start" };

    if (typeof params.text === "string") {
      yield* this.speakOne(params.text, params.signal);
    } else {
      for await (const chunk of params.text) {
        if (params.signal.aborted) return;
        const trimmed = chunk.trim();
        if (!trimmed) continue;
        yield* this.speakOne(trimmed, params.signal);
      }
    }

    yield { type: "done" };
  }

  private async *speakOne(text: string, signal: AbortSignal): AsyncIterable<TTSEvent> {
    const params_ = new URLSearchParams({
      model: this.opts.model ?? "aura-2-asteria-en",
      encoding: "linear16",
      sample_rate: "24000",
      container: "none",
    });
    let res: Response;
    try {
      res = await fetch(`https://api.deepgram.com/v1/speak?${params_.toString()}`, {
        method: "POST",
        signal,
        headers: {
          "content-type": "application/json",
          authorization: `Token ${this.apiKey}`,
        },
        body: JSON.stringify({ text }),
      });
    } catch (err) {
      if (signal.aborted) return;
      yield { type: "error", error: `Deepgram TTS fetch failed: ${(err as Error).message}` };
      return;
    }
    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      console.error("[deepgram-tts] HTTP", res.status, errBody.slice(0, 200));
      yield { type: "error", error: `Deepgram TTS HTTP ${res.status}: ${errBody.slice(0, 200)}` };
      return;
    }
    if (!res.body) {
      yield { type: "error", error: "Deepgram TTS returned no body" };
      return;
    }

    // ~20ms frames at 24kHz int16 mono = 24000 * 2 * 0.02 = 960 bytes.
    const CHUNK = 960;
    const reader = res.body.getReader();
    let leftover = new Uint8Array(0);

    try {
      while (true) {
        if (signal.aborted) {
          try { await reader.cancel(); } catch { /* ignore */ }
          return;
        }
        const { value, done } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        const combined = new Uint8Array(leftover.byteLength + value.byteLength);
        combined.set(leftover, 0);
        combined.set(value, leftover.byteLength);

        let offset = 0;
        while (offset + CHUNK <= combined.byteLength) {
          const slice = combined.slice(offset, offset + CHUNK);
          yield {
            type: "audio",
            audio: slice.buffer,
            mimeType: "audio/l16;rate=24000",
            timestampMs: Date.now(),
          };
          offset += CHUNK;
        }
        leftover = combined.slice(offset);
      }
    } catch (err) {
      if (signal.aborted) return;
      console.warn("[deepgram-tts] stream read error:", err);
    }

    // Flush final partial frame.
    if (leftover.byteLength > 0 && !signal.aborted) {
      yield {
        type: "audio",
        audio: leftover.buffer.slice(leftover.byteOffset, leftover.byteOffset + leftover.byteLength),
        mimeType: "audio/l16;rate=24000",
        timestampMs: Date.now(),
      };
    }
  }
}
