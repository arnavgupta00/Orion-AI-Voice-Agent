/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 * RemoteAgentLLMProvider — speaks the LLMProvider interface but routes
 * each turn to a local Codex/Claude daemon via the browser bridge.
 *
 *   Brain.runTurn ─▶ this.streamResponse ─▶ emit ServerEvent("bridge.request")
 *                          │                          │
 *                          │                          ▼
 *                          │                  browser bridge-client
 *                          │                          │
 *                          │                          ▼
 *                          │                  ws://127.0.0.1:8585  (daemon)
 *                          │                          │
 *                          │                          ▼
 *                          ◀─────── ClientEvent("bridge.event") ◀────
 *
 * The DO instantiates this provider with two callbacks:
 *   - emit(ServerEvent)     → used to push bridge.request to the browser
 *   - registerSubscriber(id) → register/unregister to receive bridge.event
 *                              messages from the browser
 *
 * Bridge events are mapped onto LLMStreamEvent so the existing planner /
 * TTS path works unchanged.
 * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */
import type {
  ServerEvent,
  BridgeExecutorEvent,
} from "@voice-agent/shared";
import type {
  LLMMessage,
  LLMProvider,
  LLMStreamEvent,
} from "./LLMProvider.js";
import type { Tool } from "../../tools/Tool.js";

export type BridgeSubscription = {
  /** Resolves with the next bridge event for this requestId, or null on close. */
  next(): Promise<BridgeExecutorEvent | null>;
  /** Stop receiving and release resources. */
  close(): void;
};

export interface RemoteAgentLLMProviderOptions {
  executor: "codex" | "claude";
  defaultCwd: string;
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  approvalPolicy: "untrusted" | "on-request" | "never";
  model?: string;
  reasoningEffort?: "auto" | "minimal" | "low" | "medium" | "high" | "extra-high";
  /** Push a server event to the browser. */
  emit: (event: ServerEvent) => void;
  /** Open a stream of bridge events for a specific requestId. */
  subscribe: (requestId: string) => BridgeSubscription;
  /** Override per-call working directory if the agent wants to. Optional. */
  getCwd?: () => string | undefined;
}

export class RemoteAgentLLMProvider implements LLMProvider {
  readonly name: string;
  /**
   * Persisted thread id from the daemon. Reusing it across turns lets Codex
   * keep its context window across the whole call.
   */
  private threadId: string | undefined;

  constructor(private opts: RemoteAgentLLMProviderOptions) {
    this.name = `remote-agent:${opts.executor}`;
  }

  async *streamResponse(params: {
    messages: LLMMessage[];
    tools: Tool[];
    signal: AbortSignal;
  }): AsyncIterable<LLMStreamEvent> {
    // The Codex/Claude SDK manages its own conversation state inside the
    // thread, but for resilience we also forward a brief recent-history
    // block so context survives even if the daemon restarts the thread.
    const lastUser = [...params.messages].reverse().find((m) => m.role === "user");
    if (!lastUser || !lastUser.content.trim()) {
      yield { type: "error", error: "no user message to forward to bridge" };
      yield { type: "done" };
      return;
    }
    const systemPrompt = params.messages.find((m) => m.role === "system")?.content;

    // Build a compact history block from the last ~10 non-system messages
    // (excluding the latest user turn, which becomes the primary `prompt`).
    const nonSystem = params.messages.filter((m) => m.role !== "system" && m.role !== "tool");
    const lastUserIdx = nonSystem.lastIndexOf(lastUser);
    const historySlice = nonSystem.slice(Math.max(0, lastUserIdx - 10), lastUserIdx);
    const historyBlock = historySlice
      .map((m) => {
        const tag = m.role === "user" ? "User" : "Assistant";
        const body = m.content.trim();
        return body ? `${tag}: ${body}` : "";
      })
      .filter((l) => l.length > 0)
      .join("\n");
    const prompt = historyBlock
      ? `Recent conversation (for context):\n${historyBlock}\n\nUser: ${lastUser.content}`
      : lastUser.content;

    const requestId = `br_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const sub = this.opts.subscribe(requestId);

    const cwd = this.opts.getCwd?.() ?? this.opts.defaultCwd;

    // Fire the request to the browser → daemon.
    this.opts.emit({
      type: "bridge.request",
      requestId,
      executor: this.opts.executor,
      prompt,
      ...(this.threadId ? { threadId: this.threadId } : {}),
      cwd,
      sandbox: this.opts.sandbox,
      approvalPolicy: this.opts.approvalPolicy,
      ...(systemPrompt ? { systemPrompt } : {}),
      ...(this.opts.model ? { model: this.opts.model } : {}),
      ...(this.opts.reasoningEffort ? { reasoningEffort: this.opts.reasoningEffort } : {}),
    });

    const onAbort = () => {
      this.opts.emit({ type: "bridge.cancel", requestId } as ServerEvent);
      sub.close();
    };
    if (params.signal.aborted) {
      onAbort();
      yield { type: "done" };
      return;
    }
    params.signal.addEventListener("abort", onAbort, { once: true });

    try {
      while (true) {
        const ev = await sub.next();
        if (ev === null) break; // subscriber closed
        if (params.signal.aborted) break;

        switch (ev.kind) {
          case "started":
            this.threadId = ev.threadId;
            break;
          case "text_delta":
            yield { type: "text_delta", text: ev.text };
            break;
          case "display":
            // Push the rich markdown panel out as a side-channel server
            // event. The TTS pipeline ignores it; the browser shows it
            // in the markdown response panel.
            this.opts.emit({ type: "agent.display", markdown: ev.markdown });
            break;
          case "final":
            // Codex emits assistant_message on item.completed which we
            // already mapped to text_delta. `final` (if used in future)
            // is a synonym; only emit if we haven't already streamed it.
            if (ev.text) yield { type: "text_delta", text: ev.text };
            break;
          case "tool_started":
            // Surface the tool call in the side activity feed (visual).
            // We no longer narrate it via TTS — codex's own agent_message
            // updates now stream through and are spoken per-message,
            // so the user already hears progress in natural language.
            this.opts.emit({
              type: "agent.activity",
              activity: {
                kind: "tool",
                tool: ev.tool,
                status: "started",
                ...(ev.detail ? { detail: ev.detail } : {}),
                ts: Date.now(),
              },
            });
            break;
          case "tool_output":
            this.opts.emit({
              type: "agent.activity",
              activity: {
                kind: "tool",
                tool: ev.tool,
                status: ev.exitCode === undefined || ev.exitCode === 0 ? "completed" : "failed",
                output: ev.output,
                ...(ev.exitCode !== undefined ? { exitCode: ev.exitCode } : {}),
                ts: Date.now(),
              },
            });
            break;
          case "file_change":
            this.opts.emit({
              type: "agent.activity",
              activity: {
                kind: "file",
                path: ev.path,
                change: ev.change,
                ts: Date.now(),
              },
            });
            break;
          case "reasoning":
            this.opts.emit({
              type: "agent.activity",
              activity: { kind: "reasoning", text: ev.text, ts: Date.now() },
            });
            break;
          case "approval_request":
            // v1: just narrate. v3 will plumb a real approval round-trip.
            yield {
              type: "text_delta",
              text: ` Pending approval: ${truncate(ev.description, 200)}. `,
            };
            break;
          case "error":
            yield { type: "error", error: ev.error };
            break;
          case "done":
            sub.close();
            yield { type: "done" };
            params.signal.removeEventListener("abort", onAbort);
            return;
        }
      }
    } finally {
      sub.close();
      params.signal.removeEventListener("abort", onAbort);
    }
  }
}

// ── helpers ─────────────────────────────────────────────────────

function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max) + "…";
}
