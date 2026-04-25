/* STAGE 3 — TEXT TO SPEECH ✏️ EDITABLE. See providers/tts/README.md. */
import type { TTSEvent, TTSProvider } from "./TTSProvider.js";

/**
 * Day-zero fallback. Emits the planned response text as a single
 * `text_for_browser_speech` event; the browser uses Web Speech API
 * (`speechSynthesis`) to actually play it. Free, works everywhere,
 * lets the full pipeline ship before any premium TTS key is added.
 */
export class BrowserTTSProvider implements TTSProvider {
  readonly name = "browser";
  readonly clientSideOnly = true;

  async *synthesizeStream(params: {
    text: AsyncIterable<string> | string;
    signal: AbortSignal;
  }): AsyncIterable<TTSEvent> {
    yield { type: "start" };
    let acc = "";
    if (typeof params.text === "string") {
      acc = params.text;
    } else {
      for await (const chunk of params.text) {
        if (params.signal.aborted) return;
        acc += chunk;
      }
    }
    yield { type: "text_for_browser_speech", text: acc.trim() };
    yield { type: "done" };
  }
}
