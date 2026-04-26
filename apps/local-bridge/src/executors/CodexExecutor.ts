/**
 * CodexExecutor — wraps the official @openai/codex-sdk.
 *
 * Voice-aware: every reply is split into <speak> (TTS) and <display>
 * (markdown panel) blocks via the shared voice-response convention.
 *
 * Robustness: a stale thread id (rollout file deleted between turns)
 * surfaces both as a runStreamed() rejection AND as a mid-stream
 * exception. We retry with a fresh thread in both cases — exactly once.
 */
import type { AgentExecutor, ExecutorStartParams } from "./AgentExecutor.js";
import type { ExecutorEvent } from "../protocol.js";
import { VOICE_RESPONSE_FORMAT_INSTRUCTIONS, splitVoiceResponse, stripMarkdownForSpeech } from "@voice-agent/shared";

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
    modelReasoningEffort?: "minimal" | "low" | "medium" | "high" | "extra-high";
  }): Thread;
  resumeThread(
    id: string,
    opts?: {
      workingDirectory?: string;
      skipGitRepoCheck?: boolean;
      sandboxMode?: "read-only" | "workspace-write" | "danger-full-access";
      model?: string;
      modelReasoningEffort?: "minimal" | "low" | "medium" | "high" | "extra-high";
    },
  ): Thread;
}

interface Thread {
  readonly id?: string;
  runStreamed(input: string): Promise<{ events: AsyncIterable<RunEvent> }>;
}

type RunEvent =
  | { type: "thread.started"; thread_id: string }
  | { type: "turn.started" }
  | { type: "item.started" | "item.updated" | "item.completed"; item: AnyItem }
  | { type: "turn.completed"; usage?: unknown }
  | { type: "turn.failed"; error: { message: string } }
  | { type: "error"; message: string };

type AnyItem =
  | { id: string; type: "agent_message"; text: string }
  | { id: string; type: "reasoning"; text: string }
  | {
      id: string;
      type: "command_execution";
      command: string;
      aggregated_output: string;
      exit_code?: number;
      status: "in_progress" | "completed" | "failed";
    }
  | {
      id: string;
      type: "file_change";
      changes: Array<{ path: string; kind: "add" | "delete" | "update" }>;
      status: "completed" | "failed";
    }
  | { id: string; type: "mcp_tool_call"; server: string; tool: string; status: string }
  | { id: string; type: "web_search"; query: string }
  | { id: string; type: "todo_list"; items: Array<{ text: string; completed: boolean }> }
  | { id: string; type: "error"; message: string };

const STALE_THREAD_RE = /no rollout found|thread\/resume|not found|stale|trusted directory/i;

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
    // The Codex CLI accepts model_reasoning_effort ∈ {minimal, low, medium, high}.
    // - "minimal"/"low" force OpenAI to reject tool-enabled models (web_search,
    //   image_gen are forbidden at minimal effort, and the CLI maps low→minimal
    //   for some model variants). Floor to "medium".
    // - "extra-high" is our own UI label; the CLI doesn't know it. Map → "high".
    // - "auto"/undefined → omit the option entirely so the CLI uses its default.
    const clampedEffort = (e: string | undefined): "medium" | "high" | undefined => {
      if (!e || e === "auto") return undefined;
      if (e === "minimal" || e === "low") return "medium";
      if (e === "extra-high") return "high";
      if (e === "medium" || e === "high") return e;
      return "medium";
    };
    const effort = clampedEffort(params.reasoningEffort);
    const modelOpts: { model?: string; modelReasoningEffort?: "medium" | "high" } = {
      ...(params.model && params.model !== "auto" ? { model: params.model } : {}),
      ...(effort ? { modelReasoningEffort: effort } : {}),
    };
    const startFresh = (): Thread =>
      codex.startThread({
        workingDirectory: params.cwd,
        skipGitRepoCheck: true,
        sandboxMode: params.sandbox,
        ...modelOpts,
      });
    const resume = (id: string): Thread =>
      codex.resumeThread(id, {
        workingDirectory: params.cwd,
        skipGitRepoCheck: true,
        sandboxMode: params.sandbox,
        ...modelOpts,
      });

    const fullPrompt = buildPrompt(params);

    let thread: Thread = params.threadId ? resume(params.threadId) : startFresh();
    let usingResume = Boolean(params.threadId);
    let started = false;
    let threadId = thread.id ?? params.threadId;

    const ensureStarted = (id: string): ExecutorEvent | null => {
      if (started) return null;
      started = true;
      threadId = id;
      return { kind: "started", threadId: id };
    };

    const openStream = async (): Promise<AsyncIterable<RunEvent>> => {
      const s = await thread.runStreamed(fullPrompt);
      return s.events;
    };

    let iter: AsyncIterable<RunEvent>;
    try {
      iter = await openStream();
    } catch (err) {
      const msg = String(err);
      if (usingResume && STALE_THREAD_RE.test(msg)) {
        console.warn(`[codex] resume failed at open, retrying with fresh thread: ${msg}`);
        thread = startFresh();
        usingResume = false;
        try {
          iter = await openStream();
        } catch (err2) {
          yield { kind: "error", error: `codex.runStreamed failed (after fresh-start retry): ${String(err2)}` };
          yield { kind: "done" };
          return;
        }
      } else {
        yield { kind: "error", error: `codex.runStreamed failed: ${msg}` };
        yield { kind: "done" };
        return;
      }
    }

    if (threadId) {
      const ev = ensureStarted(threadId);
      if (ev) yield ev;
    }

    let madeProgress = false;
    let retried = false;

    // We use a labeled outer loop so we can `continue` after rebuilding
    // the iterator for a fresh-thread retry.
    iteration: while (true) {
      try {
        for await (const ev of iter) {
          if (params.signal.aborted) break iteration;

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
          switch (item.type) {
            case "agent_message": {
              madeProgress = true;
              // Per-message voice split. Each agent_message is a complete
              // logical chunk (status update OR final reply). If it has
              // <speak>/<display> tags, route them appropriately. If not
              // (intermediate codex prose like "Checking the file…"),
              // treat the whole thing as speakable so the user hears
              // progress instead of silence until the very end.
              const raw = item.text;
              const hasTags = /<speak>|<display>/i.test(raw);
              if (hasTags) {
                const { speak, display } = splitVoiceResponse(raw);
                const cleanSpeak = stripMarkdownForSpeech(speak);
                if (cleanSpeak.trim()) yield { kind: "text_delta", text: cleanSpeak };
                if (display.trim()) yield { kind: "display", markdown: display };
              } else if (raw.trim()) {
                const cleanSpeak = stripMarkdownForSpeech(raw);
                if (cleanSpeak.trim()) yield { kind: "text_delta", text: cleanSpeak };
              }
              break;
            }
            case "reasoning":
              yield { kind: "reasoning", text: item.text };
              break;
            case "command_execution":
              madeProgress = true;
              yield { kind: "tool_started", tool: "shell", detail: item.command };
              yield {
                kind: "tool_output",
                tool: "shell",
                output: truncate(item.aggregated_output, 4000),
                ...(item.exit_code !== undefined ? { exitCode: item.exit_code } : {}),
              };
              break;
            case "file_change":
              madeProgress = true;
              for (const c of item.changes) {
                yield {
                  kind: "file_change",
                  path: c.path,
                  change:
                    c.kind === "add" ? "create" : c.kind === "delete" ? "delete" : "modify",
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
              break;
          }
        }
        break iteration;
      } catch (err) {
        const msg = String(err);
        const stale = STALE_THREAD_RE.test(msg);
        if (stale && usingResume && !madeProgress && !retried) {
          console.warn(`[codex] mid-stream stale-thread error, retrying with fresh thread: ${msg}`);
          retried = true;
          usingResume = false;
          thread = startFresh();
          try {
            iter = await openStream();
            continue iteration;
          } catch (err2) {
            yield { kind: "error", error: `codex stream error (retry failed): ${String(err2)}` };
            break iteration;
          }
        }
        yield { kind: "error", error: `codex stream error: ${msg}` };
        break iteration;
      }
    }

    yield { kind: "done" };
  }
}

function buildPrompt(params: ExecutorStartParams): string {
  const sysParts: string[] = [];
  if (params.systemPrompt && params.systemPrompt.trim()) {
    sysParts.push(params.systemPrompt.trim());
  }
  if (!sysParts.join("\n").includes("<speak>")) {
    sysParts.push(VOICE_RESPONSE_FORMAT_INSTRUCTIONS);
  }
  return `${sysParts.join("\n\n")}\n\n---\n\nUser: ${params.prompt}`;
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max) + `\n…(truncated ${s.length - max} chars)`;
}
