/**
 * Vendor-agnostic interface for an autonomous coding agent backend.
 *
 * Codex and Claude Code both expose a "send a turn, stream events" shape
 * around a long-lived thread. We normalize that here.
 */
import type { ExecutorEvent } from "../protocol.js";

export interface ExecutorStartParams {
  prompt: string;
  threadId?: string;
  cwd: string;
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  approvalPolicy: "untrusted" | "on-request" | "never";
  systemPrompt?: string;
  model?: string;
  reasoningEffort?: "auto" | "minimal" | "low" | "medium" | "high" | "extra-high";
  signal: AbortSignal;
}

export interface AgentExecutor {
  readonly name: "codex" | "claude";
  /**
   * Run a single turn. Implementations MUST yield `{kind:"started", threadId}`
   * as the first event (so the caller can persist the thread id) and
   * `{kind:"done"}` as the last event.
   */
  run(params: ExecutorStartParams): AsyncIterable<ExecutorEvent>;
}
