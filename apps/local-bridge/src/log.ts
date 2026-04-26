/**
 * Lightweight structured logger for the bridge daemon.
 *
 * - Writes pretty lines to stdout (dev experience).
 * - Appends every event as JSONL to `~/.voice-agent-bridge.log` (audit trail).
 *
 * One log entry per "event": auth, request, executor event (text_delta,
 * tool_started, file_change, error, done…). Sensitive values (token) are
 * redacted on the way in; full prompts/responses ARE recorded since the
 * user explicitly asked for a local audit log.
 */
import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExecutorEvent } from "./protocol.js";

const LOG_PATH = process.env.VOICE_AGENT_BRIDGE_LOG_PATH ||
  join(homedir(), ".voice-agent-bridge.log");

let initPromise: Promise<void> | null = null;
async function ensureDir(): Promise<void> {
  if (!initPromise) {
    initPromise = mkdir(dirname(LOG_PATH), { recursive: true }).then(() => {});
  }
  await initPromise;
}

interface LogEntry {
  ts: string;
  kind: string;
  [key: string]: unknown;
}

async function write(entry: LogEntry): Promise<void> {
  try {
    await ensureDir();
    await appendFile(LOG_PATH, JSON.stringify(entry) + "\n", "utf8");
  } catch (err) {
    console.warn("[bridge.log] failed to write:", err);
  }
}

export const bridgeLog = {
  path: LOG_PATH,

  connection(remote: string): void {
    const ts = new Date().toISOString();
    console.info(`[bridge] [${ts}] connection from ${remote}`);
    void write({ ts, kind: "connection", remote });
  },

  auth(ok: boolean, clientId?: string, reason?: string): void {
    const ts = new Date().toISOString();
    console.info(`[bridge] [${ts}] auth ${ok ? "ok" : "FAIL"}${clientId ? ` clientId=${clientId}` : ""}${reason ? ` reason=${reason}` : ""}`);
    void write({ ts, kind: "auth", ok, clientId, reason });
  },

  request(args: {
    requestId: string;
    executor: string;
    cwd: string;
    sandbox: string;
    approvalPolicy: string;
    threadId?: string;
    promptPreview: string;
    promptLength: number;
  }): void {
    const ts = new Date().toISOString();
    console.info(
      `[bridge] [${ts}] REQUEST ${args.requestId} executor=${args.executor} model=auto cwd=${args.cwd} thread=${args.threadId ?? "(new)"} prompt="${args.promptPreview}"`,
    );
    void write({ ts, kind: "request", ...args });
  },

  event(requestId: string, ev: ExecutorEvent): void {
    const ts = new Date().toISOString();
    // Console: only the interesting kinds, terse.
    switch (ev.kind) {
      case "started":
        console.info(`[bridge] [${ts}]   ${requestId} started thread=${ev.threadId}`);
        break;
      case "text_delta":
        console.info(`[bridge] [${ts}]   ${requestId} speak="${preview(ev.text, 120)}"`);
        break;
      case "display":
        console.info(`[bridge] [${ts}]   ${requestId} display(${ev.markdown.length} chars)`);
        break;
      case "tool_started":
        console.info(`[bridge] [${ts}]   ${requestId} tool→ ${ev.tool}${ev.detail ? ` ${preview(ev.detail, 80)}` : ""}`);
        break;
      case "tool_output":
        console.info(`[bridge] [${ts}]   ${requestId} tool← exit=${ev.exitCode ?? "?"}`);
        break;
      case "file_change":
        console.info(`[bridge] [${ts}]   ${requestId} file ${ev.change} ${ev.path}`);
        break;
      case "error":
        console.warn(`[bridge] [${ts}]   ${requestId} ERROR ${ev.error}`);
        break;
      case "done":
        console.info(`[bridge] [${ts}]   ${requestId} done`);
        break;
      default:
        break;
    }
    void write({ ts, kind: "event", requestId, event: ev });
  },

  cancel(requestId: string): void {
    const ts = new Date().toISOString();
    console.info(`[bridge] [${ts}] cancel ${requestId}`);
    void write({ ts, kind: "cancel", requestId });
  },
};

function preview(s: string, max: number): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : flat.slice(0, max) + "…";
}
