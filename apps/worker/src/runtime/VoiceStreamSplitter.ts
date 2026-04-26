/**
 * VoiceStreamSplitter — extracts <speak> and <display> blocks from a
 * streaming text source.
 *
 * The agent is instructed (see VOICE_RESPONSE_FORMAT_INSTRUCTIONS) to
 * format every reply like:
 *
 *   <speak>short conversational reply</speak>
 *   <display>detailed markdown</display>
 *
 * This splitter runs as text deltas arrive and gives back:
 *   - `speakChunk` — text inside the current <speak>…</speak> region,
 *     ready to be passed to TTS.
 *   - On flush(), the accumulated display markdown.
 *
 * If the stream never produces tags (older models, error path), flush()
 * falls back to the entire buffered text as both speak and display
 * (truncated speak via splitVoiceResponse).
 */
import { splitVoiceResponse } from "@voice-agent/shared";

type State = "before_speak" | "in_speak" | "between" | "in_display" | "after_display";

const SPEAK_OPEN = "<speak>";
const SPEAK_CLOSE = "</speak>";
const DISPLAY_OPEN = "<display>";
const DISPLAY_CLOSE = "</display>";

export class VoiceStreamSplitter {
  private buf = "";
  private rawBuf = "";
  private state: State = "before_speak";
  private displayBuf = "";
  private sawAnyTag = false;

  /**
   * Push a delta and return any text that should be sent to TTS.
   * Returns "" when no spoken content is ready yet (e.g. still
   * scanning for `<speak>` opening, or buffering across a tag boundary).
   */
  push(delta: string): string {
    this.rawBuf += delta;
    this.buf += delta;
    let speakOut = "";

    // Process the buffer in a loop because a single delta could cross
    // multiple state transitions (rare but possible).
    while (true) {
      if (this.state === "before_speak") {
        const idx = this.buf.indexOf(SPEAK_OPEN);
        if (idx >= 0) {
          this.sawAnyTag = true;
          this.buf = this.buf.slice(idx + SPEAK_OPEN.length);
          this.state = "in_speak";
          continue;
        }
        // Keep only enough trailing chars to potentially complete the
        // tag on the next delta.
        const safe = this.buf.length - (SPEAK_OPEN.length - 1);
        if (safe > 0) this.buf = this.buf.slice(safe);
        return speakOut;
      }
      if (this.state === "in_speak") {
        const idx = this.buf.indexOf(SPEAK_CLOSE);
        if (idx >= 0) {
          speakOut += this.buf.slice(0, idx);
          this.buf = this.buf.slice(idx + SPEAK_CLOSE.length);
          this.state = "between";
          continue;
        }
        // Emit everything except a tail that might be the start of `</speak>`.
        const tail = SPEAK_CLOSE.length - 1;
        if (this.buf.length > tail) {
          speakOut += this.buf.slice(0, this.buf.length - tail);
          this.buf = this.buf.slice(this.buf.length - tail);
        }
        return speakOut;
      }
      if (this.state === "between") {
        const idx = this.buf.indexOf(DISPLAY_OPEN);
        if (idx >= 0) {
          this.buf = this.buf.slice(idx + DISPLAY_OPEN.length);
          this.state = "in_display";
          continue;
        }
        const safe = this.buf.length - (DISPLAY_OPEN.length - 1);
        if (safe > 0) this.buf = this.buf.slice(safe);
        return speakOut;
      }
      if (this.state === "in_display") {
        const idx = this.buf.indexOf(DISPLAY_CLOSE);
        if (idx >= 0) {
          this.displayBuf += this.buf.slice(0, idx);
          this.buf = this.buf.slice(idx + DISPLAY_CLOSE.length);
          this.state = "after_display";
          continue;
        }
        const tail = DISPLAY_CLOSE.length - 1;
        if (this.buf.length > tail) {
          this.displayBuf += this.buf.slice(0, this.buf.length - tail);
          this.buf = this.buf.slice(this.buf.length - tail);
        }
        return speakOut;
      }
      // after_display — discard remaining text.
      this.buf = "";
      return speakOut;
    }
  }

  /**
   * Flush at end-of-stream. Returns the markdown for the display panel,
   * plus any remaining speakable text we might have buffered (rare).
   */
  flush(): { speakRest: string; display: string } {
    let speakRest = "";
    if (this.state === "in_speak") {
      // Closing tag never arrived — emit what we have.
      speakRest = this.buf;
      this.buf = "";
      this.state = "after_display";
    }
    if (this.state === "in_display") {
      this.displayBuf += this.buf;
      this.buf = "";
      this.state = "after_display";
    }
    if (!this.sawAnyTag) {
      // No tags at all — fall back to the heuristic split.
      const { speak, display } = splitVoiceResponse(this.rawBuf);
      return { speakRest: speak, display };
    }
    return { speakRest, display: this.displayBuf.trim() };
  }
}
