/**
 * Wire protocol between the browser bridge-client and the local daemon.
 *
 * All messages are JSON over a single WebSocket. Validated with zod so a
 * malformed message can never make it into the executors.
 */
import { z } from "zod";

// ── client → daemon ────────────────────────────────────────────────────────

export const BridgeHelloSchema = z.object({
  type: z.literal("bridge.hello"),
  token: z.string().min(1),
  clientId: z.string().min(1),
});

export const BridgeRequestSchema = z.object({
  type: z.literal("bridge.request"),
  requestId: z.string().min(1),
  executor: z.enum(["codex", "claude"]),
  prompt: z.string().min(1),
  /** Resume a Codex/Claude thread by id. */
  threadId: z.string().optional(),
  /** Absolute path or ~-expanded path. Must resolve under allowedRoots. */
  cwd: z.string().min(1),
  sandbox: z
    .enum(["read-only", "workspace-write", "danger-full-access"])
    .default("workspace-write"),
  approvalPolicy: z
    .enum(["untrusted", "on-request", "never"])
    .default("on-request"),
  /** Optional structured system instructions. */
  systemPrompt: z.string().optional(),
});

export const BridgeCancelSchema = z.object({
  type: z.literal("bridge.cancel"),
  requestId: z.string().min(1),
});

export const BridgeHeartbeatSchema = z.object({
  type: z.literal("bridge.heartbeat"),
  t: z.number(),
});

export const ClientMessageSchema = z.discriminatedUnion("type", [
  BridgeHelloSchema,
  BridgeRequestSchema,
  BridgeCancelSchema,
  BridgeHeartbeatSchema,
]);
export type ClientMessage = z.infer<typeof ClientMessageSchema>;

// ── daemon → client ────────────────────────────────────────────────────────

export type DaemonEvent =
  | { type: "bridge.welcome"; serverVersion: string; allowedRoots: string[] }
  | { type: "bridge.auth.failed"; reason: string }
  | { type: "bridge.heartbeat.ack"; t: number }
  | { type: "bridge.event"; requestId: string; event: ExecutorEvent }
  | { type: "bridge.error"; requestId?: string; error: string };

export type ExecutorEvent =
  | { kind: "started"; threadId: string }
  | { kind: "text_delta"; text: string }
  | { kind: "reasoning"; text: string }
  | { kind: "tool_started"; tool: string; detail?: string }
  | { kind: "tool_output"; tool: string; output: string; exitCode?: number }
  | { kind: "file_change"; path: string; change: "create" | "modify" | "delete" }
  | { kind: "approval_request"; description: string; id: string }
  | { kind: "final"; text: string }
  | { kind: "error"; error: string }
  | { kind: "done" };
