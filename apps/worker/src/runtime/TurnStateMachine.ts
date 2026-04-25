import type { AgentState } from "@voice-agent/shared";

/**
 * Deterministic FSM for one voice call. Owned by VoiceSessionDO.
 *
 *   IDLE → LISTENING → USER_SPEAKING → END_OF_TURN_PENDING
 *        → THINKING → SPEAKING → (INTERRUPTED) → LISTENING
 *
 * Transition table is intentionally permissive on backwards transitions
 * (e.g. INTERRUPTED → LISTENING) so barge-in always recovers cleanly.
 */
export class TurnStateMachine {
  private current: AgentState = "idle";
  private listeners = new Set<(s: AgentState) => void>();

  get state(): AgentState {
    return this.current;
  }

  onChange(cb: (s: AgentState) => void) {
    this.listeners.add(cb);
  }

  transition(to: AgentState): void {
    if (this.current === to) return;
    this.current = to;
    for (const l of this.listeners) l(to);
  }
}
