/**
 * ClaudeCodeExecutor — stub.
 *
 * Claude Code SDK has the same shape (subprocess wrapper). Implementing
 * this is a follow-up; for now we surface a clear error.
 */
import type { AgentExecutor, ExecutorStartParams } from "./AgentExecutor.js";
import type { ExecutorEvent } from "../protocol.js";

export class ClaudeCodeExecutor implements AgentExecutor {
  readonly name = "claude" as const;

  async *run(_params: ExecutorStartParams): AsyncIterable<ExecutorEvent> {
    yield {
      kind: "error",
      error:
        "Claude Code executor is not implemented yet. Set executor=\"codex\" or wait for v2.",
    };
    yield { kind: "done" };
  }
}
