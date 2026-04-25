/**
 * Lightweight per-turn trace logger. In production, ship to Workers
 * Analytics Engine or KV. Here we just keep last N turns in memory.
 *
 * To wire to Analytics Engine: add an AE binding in wrangler.jsonc and
 * replace `record()` with `env.AE.writeDataPoint(...)`.
 */
export type VoiceTurnTrace = {
  sessionId: string;
  turnId: number;
  timings: Record<string, number | undefined>;
  providers: { stt: string; llm: string; tts: string };
  quality: { interrupted: boolean; toolCalls: number };
};

export class TraceLogger {
  private buf: VoiceTurnTrace[] = [];
  constructor(private cap = 50) {}
  record(t: VoiceTurnTrace) {
    this.buf.push(t);
    if (this.buf.length > this.cap) this.buf.shift();
    console.log("[trace]", JSON.stringify(t));
  }
  recent(): VoiceTurnTrace[] {
    return [...this.buf];
  }
}
