/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 * STAGE 3 — TEXT TO SPEECH  ✏️ EDITABLE
 * Iterate freely on voices/vendors/playback. Keep the interface stable.
 * See providers/tts/README.md.
 * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */
/** TTS provider interface — vendor agnostic streaming. */
export type TTSAudioChunk = {
  type: "audio";
  audio: ArrayBuffer;
  mimeType: string;
  timestampMs: number;
};

export type TTSEvent =
  | TTSAudioChunk
  | { type: "start" }
  | { type: "done" }
  | { type: "error"; error: string }
  // For Browser TTS: the actual synthesis happens client-side. The provider
  // emits a `text_for_browser_speech` event that the runtime forwards to the
  // browser via the data channel; the browser then speaks it via Web Speech.
  | { type: "text_for_browser_speech"; text: string };

export interface TTSProvider {
  readonly name: string;
  /** True when audio is synthesized client-side (Browser TTS). */
  readonly clientSideOnly: boolean;
  synthesizeStream(params: {
    text: AsyncIterable<string> | string;
    signal: AbortSignal;
  }): AsyncIterable<TTSEvent>;
}
