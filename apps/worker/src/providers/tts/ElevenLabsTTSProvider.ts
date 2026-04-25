/* STAGE 3 — TEXT TO SPEECH ✏️ EDITABLE. See providers/tts/README.md. */
import type { TTSEvent, TTSProvider } from "./TTSProvider.js";

/**
 * ElevenLabs streaming TTS. Auto-selected when `ELEVENLABS_API_KEY` is set.
 * For richer prosody control add SSML or model params here.
 */
export class ElevenLabsTTSProvider implements TTSProvider {
  readonly name = "elevenlabs";
  readonly clientSideOnly = false;

  constructor(
    private apiKey: string,
    private voiceId: string,
    private modelId = "eleven_turbo_v2_5",
  ) {}

  async *synthesizeStream(params: {
    text: AsyncIterable<string> | string;
    signal: AbortSignal;
  }): AsyncIterable<TTSEvent> {
    yield { type: "start" };
    const text = typeof params.text === "string" ? params.text : await collect(params.text, params.signal);
    if (params.signal.aborted) return;

    const url = `https://api.elevenlabs.io/v1/text-to-speech/${this.voiceId}/stream?output_format=pcm_24000`;
    const res = await fetch(url, {
      method: "POST",
      signal: params.signal,
      headers: {
        "content-type": "application/json",
        "xi-api-key": this.apiKey,
      },
      body: JSON.stringify({
        text,
        model_id: this.modelId,
        voice_settings: { stability: 0.4, similarity_boost: 0.7, style: 0.0, use_speaker_boost: true },
      }),
    });
    if (!res.ok || !res.body) {
      yield { type: "error", error: `ElevenLabs HTTP ${res.status}` };
      return;
    }
    const reader = res.body.getReader();
    while (!params.signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        yield {
          type: "audio",
          audio: value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer,
          mimeType: "audio/l16;rate=24000",
          timestampMs: Date.now(),
        };
      }
    }
    yield { type: "done" };
  }
}

async function collect(stream: AsyncIterable<string>, signal: AbortSignal): Promise<string> {
  let out = "";
  for await (const chunk of stream) {
    if (signal.aborted) break;
    out += chunk;
  }
  return out;
}
