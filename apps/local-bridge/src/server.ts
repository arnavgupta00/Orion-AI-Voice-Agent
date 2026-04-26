/**
 * The bridge daemon — WS server on 127.0.0.1:8585.
 *
 *   browser ──┐
 *             ├──ws──▶ this server ──▶ Codex / Claude executor
 *   browser ──┘
 *
 * One process can serve multiple browser tabs. Each request is identified
 * by `requestId`. Cancellation is per-request via AbortController.
 */
import { WebSocketServer, WebSocket } from "ws";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import {
  ClientMessageSchema,
  type ClientMessage,
  type DaemonEvent,
  type ExecutorEvent,
} from "./protocol.js";
import { runAllChecks, SafetyDenied } from "./safety.js";
import { CodexExecutor } from "./executors/CodexExecutor.js";
import { ClaudeCodeExecutor } from "./executors/ClaudeCodeExecutor.js";
import type { AgentExecutor } from "./executors/AgentExecutor.js";
import { bridgeLog } from "./log.js";

const SERVER_VERSION = "0.1.0";

export interface ServerConfig {
  port: number;
  host: string;
  token: string;
  allowedRoots: string[];
}

export function startServer(cfg: ServerConfig): { close: () => Promise<void> } {
  if (cfg.host !== "127.0.0.1" && cfg.host !== "localhost") {
    throw new Error(
      `Refusing to bind to non-loopback host "${cfg.host}". Use 127.0.0.1.`,
    );
  }

  const wss = new WebSocketServer({
    host: cfg.host,
    port: cfg.port,
  });

  console.info(
    `[bridge] listening on ws://${cfg.host}:${cfg.port}  (token: ${cfg.token.slice(0, 6)}…)`,
  );
  console.info(`[bridge] allowedRoots: ${cfg.allowedRoots.join(", ")}`);
  console.info(`[bridge] audit log:    ${bridgeLog.path}`);

  wss.on("connection", (ws, req) => {
    const remote = req.socket.remoteAddress ?? "?";
    if (remote !== "127.0.0.1" && remote !== "::1" && remote !== "::ffff:127.0.0.1") {
      console.warn(`[bridge] rejecting non-loopback connection from ${remote}`);
      ws.close(1008, "loopback only");
      return;
    }
    bridgeLog.connection(remote);

    const session = new Session(ws, cfg);
    ws.on("message", (raw) => session.onMessage(raw.toString()));
    ws.on("close", () => session.onClose());
    ws.on("error", (err) => console.warn("[bridge] ws error", err));
  });

  return {
    close: async () => {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}

class Session {
  private authed = false;
  private inflight = new Map<string, AbortController>();

  constructor(private ws: WebSocket, private cfg: ServerConfig) {}

  private send(ev: DaemonEvent): void {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(ev));
  }

  onMessage(raw: string): void {
    let parsed: ClientMessage;
    try {
      const json = JSON.parse(raw);
      parsed = ClientMessageSchema.parse(json);
    } catch (err) {
      this.send({ type: "bridge.error", error: `bad message: ${String(err)}` });
      return;
    }

    if (parsed.type === "bridge.hello") {
      if (parsed.token !== this.cfg.token) {
        bridgeLog.auth(false, parsed.clientId, "token mismatch");
        this.send({ type: "bridge.auth.failed", reason: "token mismatch" });
        this.ws.close(4401, "auth failed");
        return;
      }
      this.authed = true;
      bridgeLog.auth(true, parsed.clientId);
      this.send({
        type: "bridge.welcome",
        serverVersion: SERVER_VERSION,
        allowedRoots: this.cfg.allowedRoots,
      });
      return;
    }

    if (!this.authed) {
      this.send({ type: "bridge.auth.failed", reason: "must hello first" });
      this.ws.close(4401, "not authed");
      return;
    }

    if (parsed.type === "bridge.heartbeat") {
      this.send({ type: "bridge.heartbeat.ack", t: parsed.t });
      return;
    }

    if (parsed.type === "bridge.fileRead") {
      void this.handleFileRead(parsed);
      return;
    }

    if (parsed.type === "bridge.cancel") {
      bridgeLog.cancel(parsed.requestId);
      const ctrl = this.inflight.get(parsed.requestId);
      ctrl?.abort();
      this.inflight.delete(parsed.requestId);
      return;
    }

    // bridge.request
    void this.handleRequest(parsed);
  }

  onClose(): void {
    for (const ctrl of this.inflight.values()) ctrl.abort();
    this.inflight.clear();
  }

  private async handleRequest(req: Extract<ClientMessage, { type: "bridge.request" }>): Promise<void> {
    const requestId = req.requestId;
    const emit = (event: ExecutorEvent) => {
      bridgeLog.event(requestId, event);
      this.send({ type: "bridge.event", requestId, event });
    };

    bridgeLog.request({
      requestId,
      executor: req.executor,
      cwd: req.cwd,
      sandbox: req.sandbox,
      approvalPolicy: req.approvalPolicy,
      ...(req.threadId ? { threadId: req.threadId } : {}),
      promptPreview: req.prompt.slice(0, 200).replace(/\s+/g, " "),
      promptLength: req.prompt.length,
    });

    let safeCwd: string;
    try {
      safeCwd = runAllChecks(req.prompt, req.cwd, {
        allowedRoots: this.cfg.allowedRoots,
      });
    } catch (err) {
      const msg = err instanceof SafetyDenied ? err.message : String(err);
      emit({ kind: "error", error: `safety: ${msg}` });
      emit({ kind: "done" });
      return;
    }

    const executor: AgentExecutor =
      req.executor === "codex" ? new CodexExecutor() : new ClaudeCodeExecutor();

    const ctrl = new AbortController();
    this.inflight.set(requestId, ctrl);

    try {
      for await (const ev of executor.run({
        prompt: req.prompt,
        ...(req.threadId ? { threadId: req.threadId } : {}),
        cwd: safeCwd,
        sandbox: req.sandbox,
        approvalPolicy: req.approvalPolicy,
        ...(req.systemPrompt ? { systemPrompt: req.systemPrompt } : {}),
        ...(req.model ? { model: req.model } : {}),
        ...(req.reasoningEffort ? { reasoningEffort: req.reasoningEffort } : {}),
        signal: ctrl.signal,
      })) {
        emit(ev);
        if (ev.kind === "done") break;
      }
    } catch (err) {
      emit({ kind: "error", error: `executor crashed: ${String(err)}` });
      emit({ kind: "done" });
    } finally {
      this.inflight.delete(requestId);
    }
  }

  private async handleFileRead(
    req: Extract<ClientMessage, { type: "bridge.fileRead" }>,
  ): Promise<void> {
    const requestId = req.requestId;
    const maxBytes = req.maxBytes ?? 512 * 1024; // 512 KiB cap
    let resolved: string;
    try {
      const expanded = req.path.startsWith("~")
        ? path.join(os.homedir(), req.path.slice(1))
        : req.path;
      const cwdRaw = req.cwd ?? this.cfg.allowedRoots[0] ?? process.cwd();
      const expandedCwd = cwdRaw.startsWith("~")
        ? path.join(os.homedir(), cwdRaw.slice(1))
        : cwdRaw;
      resolved = path.isAbsolute(expanded)
        ? path.resolve(expanded)
        : path.resolve(expandedCwd, expanded);
    } catch (err) {
      this.send({
        type: "bridge.fileRead.result",
        requestId,
        ok: false,
        path: req.path,
        error: `bad path: ${String(err)}`,
      });
      return;
    }

    const allowed = this.cfg.allowedRoots.some((root) => {
      const r = path.resolve(root);
      return resolved === r || resolved.startsWith(r + path.sep);
    });
    if (!allowed) {
      this.send({
        type: "bridge.fileRead.result",
        requestId,
        ok: false,
        path: req.path,
        error: `path not under allowedRoots: ${this.cfg.allowedRoots.join(", ")}`,
      });
      return;
    }

    try {
      const stat = await fs.stat(resolved);
      if (!stat.isFile()) {
        this.send({
          type: "bridge.fileRead.result",
          requestId,
          ok: false,
          path: req.path,
          error: "not a regular file",
        });
        return;
      }
      const buf = await fs.readFile(resolved);
      const truncated = buf.byteLength > maxBytes;
      const slice = truncated ? buf.subarray(0, maxBytes) : buf;
      // Detect binary roughly: > 1% NUL bytes in first 4KiB.
      const probe = slice.subarray(0, Math.min(4096, slice.byteLength));
      let nulls = 0;
      for (let i = 0; i < probe.byteLength; i++) if (probe[i] === 0) nulls++;
      const isBinary = nulls / Math.max(1, probe.byteLength) > 0.01;
      const content = isBinary
        ? `<binary file, ${stat.size} bytes — preview suppressed>`
        : slice.toString("utf8");
      this.send({
        type: "bridge.fileRead.result",
        requestId,
        ok: true,
        path: resolved,
        content,
        bytes: stat.size,
        truncated,
      });
    } catch (err) {
      this.send({
        type: "bridge.fileRead.result",
        requestId,
        ok: false,
        path: req.path,
        error: `read failed: ${String(err)}`,
      });
    }
  }
}

export function generateToken(): string {
  return randomUUID().replace(/-/g, "");
}
