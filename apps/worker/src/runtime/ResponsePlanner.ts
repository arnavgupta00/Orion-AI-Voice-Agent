/**
 * Buffers LLM text deltas into TTS-friendly chunks.
 *
 * Strategy (optimised for "first audio fast", then natural prosody):
 *   1. As soon as we have a full sentence (ending in . ! ? + whitespace),
 *      flush it.
 *   2. Otherwise, if we have a comma/semicolon/colon AND at least
 *      `EARLY_FLUSH_WORDS` words, flush at the comma. This ships a
 *      speakable phrase to TTS within a few hundred ms of the first LLM
 *      token instead of waiting for a full sentence.
 *   3. As a hard backstop, flush after `MAX_BUFFER_WORDS` words even
 *      without a punctuation boundary.
 */
const EARLY_FLUSH_WORDS = 6;
const MAX_BUFFER_WORDS = 22;

export class ResponsePlanner {
  private buf = "";
  private flushedFirst = false;

  /** Returns a chunk to flush, or null. */
  push(delta: string): string | null {
    this.buf += delta;
    // (1) Sentence boundary — always flush.
    const sentence = this.buf.match(/^(.+?[.!?])\s+/s);
    if (sentence) return this.consume(sentence[0].length, sentence[1]!);

    const words = this.buf.trim().split(/\s+/).length;

    // (2) First chunk only: flush at the first comma/colon/semicolon
    //     once we have enough words to sound natural. This is the big
    //     latency win for the opening utterance.
    if (!this.flushedFirst && words >= EARLY_FLUSH_WORDS) {
      const early = this.buf.match(/^(.+?[,;:])\s+/s);
      if (early) return this.consume(early[0].length, early[1]!);
    }

    // (3) Backstop — never let the buffer grow unbounded.
    if (words >= MAX_BUFFER_WORDS) {
      const tail = this.buf.match(/^(.+?\s)/s);
      if (tail) return this.consume(tail[0].length, tail[1]!.trim());
    }
    return null;
  }

  /** Flush whatever is left at end of stream. */
  flush(): string | null {
    if (!this.buf.trim()) return null;
    const out = this.buf.trim();
    this.buf = "";
    this.flushedFirst = true;
    return out;
  }

  private consume(advance: number, chunk: string): string {
    this.buf = this.buf.slice(advance);
    this.flushedFirst = true;
    return chunk;
  }
}
