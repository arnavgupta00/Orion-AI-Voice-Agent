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
    // thread, so we only forward the *latest* user turn as the prompt.
    // System prompt is sent once per request as a separate field.
    const lastUser = [...params.messages].reverse().find((m) => m.role === "user");
    if (!lastUser || !lastUser.content.trim()) {
      yield { type: "error", error: "no user message to forward to bridge" };
      yield { type: "done" };
      return;
    }
    const systemPrompt = params.messages.find((m) => m.role === "system")?.content;

    const requestId = `br_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const sub = this.opts.subscribe(requestId);

    const cwd = this.opts.getCwd?.() ?? this.opts.defaultCwd;

    // Fire the request to the browser → daemon.
    this.opts.emit({
      type: "bridge.request",
      requestId,
      executor: this.opts.executor,
      prompt: lastUser.content,
      ...(this.threadId ? { threadId: this.threadId } : {}),
      cwd,
      sandbox: this.opts.sandbox,
      approvalPolicy: this.opts.approvalPolicy,
      ...(systemPrompt ? { systemPrompt } : {}),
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
          case "final":
            // Codex emits assistant_message on item.completed which we
            // already mapped to text_delta. `final` (if used in future)
            // is a synonym; only emit if we haven't already streamed it.
            if (ev.text) yield { type: "text_delta", text: ev.text };
            break;
          case "tool_started":
            // Narrate tool activity so the user hears progress. Keep it
            // short — TTS-friendly.
            yield {
              type: "text_delta",
              text: narrateToolStart(ev.tool, ev.detail),
            };
            break;
          case "tool_output":
            // Don't read raw command output aloud — it's noisy and may
            // contain secrets. Emit a brief acknowledgement only when
            // there's an interesting non-zero exit code.
            if (ev.exitCode !== undefined && ev.exitCode !== 0) {
              yield {
                type: "text_delta",
                text: ` (exit code ${ev.exitCode}). `,
              };
            }
            break;
          case "file_change":
            yield {
              type: "text_delta",
              text: narrateFileChange(ev.change, ev.path),
            };
            break;
          case "reasoning":
            // Skip — keep TTS focused on the user-facing answer.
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

// ── narration helpers ─────────────────────────────────────────────────────

function narrateToolStart(tool: string, detail?: string): string {
  if (tool === "shell" && detail) {
    // Read just the command name, not its args (safer + shorter).
    const head = detail.trim().split(/\s+/)[0] ?? "command";
    return ` Running ${head}. `;
  }
  if (tool === "web_search") return ` Searching the web. `;
  return ` Using ${tool}. `;
}

function narrateFileChange(
  kind: "create" | "modify" | "delete",
  filePath: string,
): string {
  const base = filePath.split("/").pop() ?? filePath;
  if (kind === "create") return ` Created ${base}. `;
  if (kind === "delete") return ` Deleted ${base}. `;
  return ` Edited ${base}. `;
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max) + "…";
}
