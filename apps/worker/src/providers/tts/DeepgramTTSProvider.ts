/* STAGE 3 — TEXT TO SPEECH ✏️ EDITABLE. See providers/tts/README.md. */
import type { TTSEvent, TTSProvider } from "./TTSProvider.js";

/**
 * Deepgram Aura TTS over a persistent WebSocket.
 *
 * Why WS instead of HTTP-per-sentence: the previous HTTP path issued one
 * fetch per planner chunk, so each sentence paid a fresh TLS+HTTP RTT. That
 * showed up as audible gaps and "missing word" jitter between chunks. With
 * the WS path we keep one connection open for the whole turn and pipeline
 * `Speak` frames into it; Deepgram returns a continuous binary audio stream.
 *
 * Endpoint: wss://api.deepgram.com/v1/speak?...
 * Auth:     Sec-WebSocket-Protocol: token, <API_KEY>   (workerd-compatible)
 */
export class DeepgramTTSProvider implements TTSProvider {
  readonly name = "deepgram";
  readonly clientSideOnly = false;

  constructor(private apiKey: string, private opts: { model?: string } = {}) {}

  async *synthesizeStream(params: {
    text: AsyncIterable<string> | string;
    signal: AbortSignal;
  }): AsyncIterable<TTSEvent> {
    yield { type: "start" };

    const url = `wss://api.deepgram.com/v1/speak?${new URLSearchParams({
      model: this.opts.model ?? "aura-2-asteria-en",
      encoding: "linear16",
      sample_rate: "24000",
      container: "none",
    }).toString()}`;

    let ws: WebSocket;
    try {
      ws = new WebSocket(url, ["token", this.apiKey]);
    } catch (err) {
      yield { type: "error", error: `Deepgram TTS WS open failed: ${(err as Error).message}` };
      return;
    }

    // Audio chunks land in a queue the generator drains.
    const audio: Uint8Array[] = [];
    let resolveWake: (() => void) | null = null;
    const wake = () => { const w = resolveWake; resolveWake = null; w?.(); };
    let socketClosed = false;
    let socketError: string | null = null;
    let flushed = false;

    ws.binaryType = "arraybuffer";
    ws.addEventListener("message", (ev) => {
      if (typeof ev.data === "string") {
        // {"type":"Flushed"} signals end of current synthesis.
        try {
          const m = JSON.parse(ev.data);
          if (m.type === "Flushed") flushed = true;
        } catch { /* ignore */ }
      } else if (ev.data instanceof ArrayBuffer) {
        audio.push(new Uint8Array(ev.data));
        wake();
      }
    });
    ws.addEventListener("close", () => { socketClosed = true; wake(); });
    ws.addEventListener("error", () => { socketError = "Deepgram TTS WS error"; wake(); });

    await new Promise<void>((resolve, reject) => {
      const onOpen = () => { ws.removeEventListener("error", onErr); resolve(); };
      const onErr = () => { ws.removeEventListener("open", onOpen); reject(new Error("ws error")); };
      ws.addEventListener("open", onOpen, { once: true });
      ws.addEventListener("error", onErr, { once: true });
    }).catch(() => { socketError = "Deepgram TTS WS open error"; });
    if (socketError) {
      yield { type: "error", error: socketError };
      return;
    }

    // Producer: read text chunks → send Speak/Flush frames.
    const send = (text: string) => {
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: "Speak", text }));
    };
    const finish = () => {
      try { if (ws.readyState === 1) ws.send(JSON.stringify({ type: "Flush" })); } catch { /* ignore */ }
    };
    const closeWs = () => { try { ws.close(); } catch { /* ignore */ } };

    const producer = (async () => {
      try {
        if (typeof params.text === "string") {
          send(params.text);
        } else {
          for await (const chunk of params.text) {
            if (params.signal.aborted) break;
            const t = chunk.trim();
            if (t) send(t);
          }
        }
      } finally {
        finish();
      }
    })();
    let producerDone = false;
    producer.finally(() => { producerDone = true; wake(); });

    // ~20ms frames at 24kHz int16 mono = 960 bytes — keeps SFU pacing smooth.
    const FRAME = 960;
    let leftover = new Uint8Array(0);

    try {
      while (true) {
        if (params.signal.aborted) break;
        if (socketError) { yield { type: "error", error: socketError }; break; }

        // Drain any pending audio bytes into FRAME-sized pieces.
        while (audio.length) {
          const next = audio.shift()!;
          const combined = new Uint8Array(leftover.byteLength + next.byteLength);
          combined.set(leftover, 0);
          combined.set(next, leftover.byteLength);
          let off = 0;
          while (off + FRAME <= combined.byteLength) {
            const slice = combined.slice(off, off + FRAME);
            yield {
              type: "audio",
              audio: slice.buffer,
              mimeType: "audio/l16;rate=24000",
              timestampMs: Date.now(),
            };
            off += FRAME;
          }
          leftover = combined.slice(off);
        }

        // Termination: producer drained AND server flushed AND no audio queued.
        if (producerDone && flushed && audio.length === 0) break;
        if (socketClosed && audio.length === 0) break;

        if (!audio.length) await new Promise<void>((r) => (resolveWake = r));
      }

      // Flush trailing partial frame.
      if (leftover.byteLength > 0 && !params.signal.aborted) {
        yield {
          type: "audio",
          audio: leftover.buffer.slice(leftover.byteOffset, leftover.byteOffset + leftover.byteLength),
          mimeType: "audio/l16;rate=24000",
          timestampMs: Date.now(),
        };
      }
    } finally {
      closeWs();
    }

    yield { type: "done" };
  }
}
