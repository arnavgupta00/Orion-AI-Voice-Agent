/**
 * CodexExecutor — wraps the official @openai/codex-sdk.
 *
 * The SDK is a Node-only subprocess wrapper around the `codex` binary. It
 * emits a stream of typed items (`agent_message`, `command_execution`,
 * `file_change`, …) that we map onto our normalized ExecutorEvent shape.
 *
 * Auth: the `codex` binary uses `codex login` (ChatGPT entitlement) or the
 * `CODEX_API_KEY` env var. We do NOT pass an API key from here.
 */
import type { AgentExecutor, ExecutorStartParams } from "./AgentExecutor.js";
import type { ExecutorEvent } from "../protocol.js";

// The SDK is loaded lazily so the daemon still starts even if the package
// isn't installed yet (gives a friendly error instead of import-time crash).
type CodexCtor = new (opts?: {
  baseUrl?: string;
  apiKey?: string;
  pathToCodex?: string;
}) => CodexInstance;

interface CodexInstance {
  startThread(opts?: {
    workingDirectory?: string;
    skipGitRepoCheck?: boolean;
    sandboxMode?: "read-only" | "workspace-write" | "danger-full-access";
    model?: string;
  }): Thread;
  resumeThread(id: string, opts?: { workingDirectory?: string }): Thread;
}

interface Thread {
  readonly id?: string;
  runStreamed(input: string): Promise<{ events: AsyncIterable<RunEvent> }>;
}

type RunEvent =
  | { type: "thread.started"; thread_id: string }
  | { type: "turn.started" }
  | {
      type: "item.started" | "item.updated" | "item.completed";
      item: AnyItem;
    }
  | { type: "turn.completed"; usage?: unknown }
  | { type: "turn.failed"; error: { message: string } }
  | { type: "error"; message: string };

type AnyItem =
  | { id: string; item_type: "agent_message"; text: string }
  | { id: string; item_type: "reasoning"; text: string }
  | {
      id: string;
      item_type: "command_execution";
      command: string;
      aggregated_output: string;
      exit_code?: number;
      status: "in_progress" | "completed" | "failed";
    }
  | {
      id: string;
      item_type: "file_change";
      changes: Array<{
        path: string;
        kind: "add" | "delete" | "update";
      }>;
      status: "completed" | "failed";
    }
  | { id: string; item_type: "mcp_tool_call"; server: string; tool: string; status: string }
  | { id: string; item_type: "web_search"; query: string }
  | { id: string; item_type: "todo_list"; items: Array<{ text: string; completed: boolean }> }
  | { id: string; item_type: "error"; message: string };

export class CodexExecutor implements AgentExecutor {
  readonly name = "codex" as const;

  async *run(params: ExecutorStartParams): AsyncIterable<ExecutorEvent> {
    let CodexClass: CodexCtor;
    try {
      const mod = (await import("@openai/codex-sdk")) as { Codex: CodexCtor };
      CodexClass = mod.Codex;
    } catch (err) {
      yield {
        kind: "error",
        error: `@openai/codex-sdk not installed: ${String(err)}. Run \`pnpm -C apps/local-bridge install\`.`,
      };
      yield { kind: "done" };
      return;
    }

    const codex = new CodexClass();
    const thread = params.threadId
      ? codex.resumeThread(params.threadId, { workingDirectory: params.cwd })
      : codex.startThread({
          workingDirectory: params.cwd,
          skipGitRepoCheck: true,
          sandboxMode: params.sandbox,
        });

    let threadId = thread.id;
    let started = false;
    const ensureStarted = (id: string): ExecutorEvent | null => {
      if (started) return null;
      started = true;
      threadId = id;
      return { kind: "started", threadId: id };
    };

    let stream: { events: AsyncIterable<RunEvent> };
    try {
      stream = await thread.runStreamed(params.prompt);
    } catch (err) {
      yield { kind: "error", error: `codex.runStreamed failed: ${String(err)}` };
      yield { kind: "done" };
      return;
    }

    // Emit `started` synthesized event if the SDK already had an id.
    if (threadId) {
      const ev = ensureStarted(threadId);
      if (ev) yield ev;
    }

    try {
      for await (const ev of stream.events) {
        if (params.signal.aborted) break;

        if (ev.type === "thread.started") {
          const startEv = ensureStarted(ev.thread_id);
          if (startEv) yield startEv;
          continue;
        }
        if (ev.type === "error") {
          yield { kind: "error", error: ev.message };
          continue;
        }
        if (ev.type === "turn.failed") {
          yield { kind: "error", error: ev.error.message };
          continue;
        }
        if (ev.type !== "item.completed") continue;

        const item = ev.item;
        switch (item.item_type) {
          case "agent_message":
            // The SDK delivers full assistant messages on completion; we
            // treat the entire message as a single text_delta so the
            // worker's sentence planner can chunk it for TTS.
            yield { kind: "text_delta", text: item.text };
            break;
          case "reasoning":
            yield { kind: "reasoning", text: item.text };
            break;
          case "command_execution":
            yield {
              kind: "tool_started",
              tool: "shell",
              detail: item.command,
            };
            yield {
              kind: "tool_output",
              tool: "shell",
              output: truncate(item.aggregated_output, 4000),
              ...(item.exit_code !== undefined ? { exitCode: item.exit_code } : {}),
            };
            break;
          case "file_change":
            for (const c of item.changes) {
              yield {
                kind: "file_change",
                path: c.path,
                change:
                  c.kind === "add"
                    ? "create"
                    : c.kind === "delete"
                      ? "delete"
                      : "modify",
              };
            }
            break;
          case "mcp_tool_call":
            yield { kind: "tool_started", tool: `${item.server}.${item.tool}` };
            break;
          case "web_search":
            yield { kind: "tool_started", tool: "web_search", detail: item.query };
            break;
          case "todo_list":
            // Surface as reasoning so the user hears progress without an
            // explicit UI surface.
            yield {
              kind: "reasoning",
              text: item.items
                .map((t) => `${t.completed ? "[x]" : "[ ]"} ${t.text}`)
                .join("\n"),
            };
            break;
          case "error":
            yield { kind: "error", error: item.message };
            break;
          default:
            // ignore unknown item types
            break;
        }
      }
    } catch (err) {
      yield { kind: "error", error: `codex stream error: ${String(err)}` };
    } finally {
      yield { kind: "done" };
    }
  }
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max) + `\n…(truncated ${s.length - max} chars)`;
}
