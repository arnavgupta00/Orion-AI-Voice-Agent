/**
 * Wire protocol shared between browser, Worker, and Durable Object.
 * The data channel and dev WebSocket transport both use these JSON messages.
 *
 * Audio itself flows over WebRTC (RealtimeKit meeting) — these events
 * carry control + transcript + state only.
 */
import type { ReasoningEffort } from "./schemas.js";

export type ClientEvent =
  | { type: "session.start"; preset?: QualityPreset }
  | { type: "user.interrupt"; timestampMs: number }
  | { type: "tool.confirm"; toolCallId: string; approved: boolean }
  | { type: "session.end" }
  | { type: "ping"; t: number }
  | { type: "debug.say"; text: string } // dev: drive a turn without speaking
  // Codex/Claude bridge — relayed by the browser between the worker and
  // the local daemon (apps/local-bridge). The worker treats the daemon's
  // events as if they were its own LLM stream.
  | { type: "bridge.event"; requestId: string; event: BridgeExecutorEvent }
  | { type: "bridge.status"; connected: boolean; reason?: string };

export type ServerEvent =
  | { type: "session.ready"; sessionId: string; meetingId: string; rtkAuthToken: string }
  | { type: "state"; state: AgentState }
  | { type: "transcript.partial"; text: string }
  | { type: "transcript.final"; text: string }
  | { type: "agent.thinking" }
  | { type: "agent.text.delta"; text: string }
  | { type: "agent.speak"; text: string } // BrowserTTSProvider asks client to speak via Web Speech
  | { type: "agent.audio.start"; mimeType?: string; sampleRate?: number }
  | { type: "agent.audio.end" }
  | { type: "agent.amplitude"; rms: number; t: number } // Safari fallback for AI-side reactivity
  | { type: "sfu.ready" } // SFU adapters are connected; AI audio will arrive over WebRTC
  | { type: "tool.call"; id: string; name: string; arguments: unknown; requiresConfirmation: boolean }
  | { type: "tool.result"; id: string; result: unknown }
  | { type: "session.ended"; reason: string }
  | { type: "error"; error: string }
  | { type: "pong"; t: number }
  /** Rich markdown panel for the current assistant turn (separate from TTS speech). */
  | { type: "agent.display"; markdown: string }
  /** Live activity stream for the side panel (tool calls, file changes, reasoning). */
  | {
      type: "agent.activity";
      activity:
        | {
            kind: "tool";
            tool: string;
            status: "started" | "completed" | "failed";
            detail?: string;
            output?: string;
            exitCode?: number;
            ts: number;
          }
        | { kind: "file"; path: string; change: "create" | "modify" | "delete"; ts: number }
        | { kind: "reasoning"; text: string; ts: number }
        | { kind: "thinking"; ts: number };
    }
  // Codex/Claude bridge — emitted by the worker when its LLM is the
  // RemoteAgentLLMProvider. The browser relays these to the daemon.
  | {
      type: "bridge.request";
      requestId: string;
      executor: "codex" | "claude";
      prompt: string;
      threadId?: string;
      cwd: string;
      sandbox: "read-only" | "workspace-write" | "danger-full-access";
      approvalPolicy: "untrusted" | "on-request" | "never";
      systemPrompt?: string;
      model?: string;
      reasoningEffort?: ReasoningEffort;
    }
  | { type: "bridge.cancel"; requestId: string };

export type AgentState =
  | "idle"
  | "connecting"
  | "listening"
  | "user_speaking"
  | "end_of_turn_pending"
  | "thinking"
  | "speaking"
  | "interrupted"
  | "error";

export type QualityPreset = "dev" | "balanced" | "premium" | "ultra";

/**
 * Mirror of `apps/local-bridge/src/protocol.ts` ExecutorEvent. Kept as a
 * structural type here so the worker and web don't need to import the
 * daemon package.
 */
export type BridgeExecutorEvent =
  | { kind: "started"; threadId: string }
  | { kind: "text_delta"; text: string }
  | { kind: "reasoning"; text: string }
  | { kind: "tool_started"; tool: string; detail?: string }
  | { kind: "tool_output"; tool: string; output: string; exitCode?: number }
  | { kind: "file_change"; path: string; change: "create" | "modify" | "delete" }
  | { kind: "approval_request"; description: string; id: string }
  | { kind: "final"; text: string }
  /** Rich markdown panel content (separate channel from spoken text). */
  | { kind: "display"; markdown: string }
  | { kind: "error"; error: string }
  | { kind: "done" };
