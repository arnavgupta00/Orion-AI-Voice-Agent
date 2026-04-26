/**
 * Coordinates barge-in. The runtime hands us an AbortController for the
 * in-flight LLM+TTS streams; on `userInterrupt()` we abort it, flip state,
 * and let the runtime restart cleanly.
 *
 * To tune sensitivity:
 *   - Increase Deepgram `utterance_end_ms` to wait longer before final.
 *   - Add a min-amplitude gate in the frontend AudioWorklet before
 *     emitting `user.interrupt`.
 */
import type { TurnStateMachine } from "./TurnStateMachine.js";

export class BargeInController {
  private current: AbortController | null = null;
  private interruptListeners = new Set<() => void>();

  constructor(private fsm: TurnStateMachine) {}

  start(): AbortController {
    this.current?.abort();
    this.current = new AbortController();
    return this.current;
  }

  userInterrupt(): void {
    if (this.fsm.state !== "speaking" && this.fsm.state !== "thinking") return;
    this.current?.abort();
    this.current = null;
    this.fsm.transition("interrupted");
    this.fsm.transition("listening");
    for (const cb of this.interruptListeners) {
      try { cb(); } catch (e) { console.error("[BargeIn] listener threw:", e); }
    }
  }

  /** Subscribe to user-interrupt events (e.g. to call tts.stop()). */
  onInterrupt(cb: () => void): () => void {
    this.interruptListeners.add(cb);
    return () => this.interruptListeners.delete(cb);
  }
}
