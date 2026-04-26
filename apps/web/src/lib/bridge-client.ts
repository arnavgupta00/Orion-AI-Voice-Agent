/**
 * BridgeClient — browser ↔ local-bridge daemon (ws://127.0.0.1:8585).
 *
 * Responsibilities:
 *   1. Hold a single WS connection to the daemon, with auto-reconnect.
 *   2. On `hello` handshake, send the pairing token from
 *      `localStorage.voiceAgentBridgeToken`.
 *   3. Receive `bridge.event` messages from the daemon and surface them
 *      to a callback (the agent-client relays them to the worker).
 *   4. Send `bridge.request` and `bridge.cancel` originating from the
 *      worker (relayed by the agent-client) down to the daemon.
 *
 * The daemon binds to 127.0.0.1 only. Cross-origin WS to localhost is
 * allowed by browsers as long as the daemon doesn't enforce Origin.
 */
import type { BridgeExecutorEvent } from "@voice-agent/shared";

export type BridgeStatus =
  | { kind: "disconnected" }
  | { kind: "connecting" }
  | { kind: "connected"; allowedRoots: string[] }
  | { kind: "auth_failed"; reason: string }
  | { kind: "error"; error: string };

export interface BridgeClientCallbacks {
  onStatus: (status: BridgeStatus) => void;
  onEvent: (requestId: string, event: BridgeExecutorEvent) => void;
}

interface DaemonRequest {
  type: "bridge.request";
  requestId: string;
  executor: "codex" | "claude";
  prompt: string;
  threadId?: string;
  cwd: string;
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  approvalPolicy: "untrusted" | "on-request" | "never";
  systemPrompt?: string;
}

export class BridgeClient {
  private ws: WebSocket | null = null;
  private url: string;
  private token: string;
  private clientId: string;
  private cbs: BridgeClientCallbacks;
  private reconnectTimer: number | null = null;
  private explicitlyClosed = false;
  private heartbeatTimer: number | null = null;
  /** Pending `bridge.request` queued before the WS is connected. */
  private outbox: string[] = [];

  constructor(
    opts: { url?: string; token: string },
    callbacks: BridgeClientCallbacks,
  ) {
    this.url = opts.url ?? "ws://127.0.0.1:8585";
    this.token = opts.token;
    this.clientId = `web_${Math.random().toString(36).slice(2, 10)}`;
    this.cbs = callbacks;
  }

  connect(): void {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    this.explicitlyClosed = false;
    this.cbs.onStatus({ kind: "connecting" });
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch (err) {
      this.cbs.onStatus({ kind: "error", error: String(err) });
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.addEventListener("open", () => {
      ws.send(
        JSON.stringify({
          type: "bridge.hello",
          token: this.token,
          clientId: this.clientId,
        }),
      );
    });
    ws.addEventListener("message", (ev) => this.onMessage(String(ev.data)));
    ws.addEventListener("close", (ev) => {
      this.stopHeartbeat();
      this.ws = null;
      if (ev.code === 4401) {
        this.cbs.onStatus({ kind: "auth_failed", reason: ev.reason || "unauthorized" });
        return;
      }
      this.cbs.onStatus({ kind: "disconnected" });
      if (!this.explicitlyClosed) this.scheduleReconnect();
    });
    ws.addEventListener("error", () => {
      // Browsers don't expose error details; details land in `close`.
    });
  }

  close(): void {
    this.explicitlyClosed = true;
    this.stopHeartbeat();
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.ws?.close(1000, "client closed");
    this.ws = null;
  }

  /** Send a bridge.request from the worker to the daemon. */
  sendRequest(req: Omit<DaemonRequest, "type">): void {
    const msg = JSON.stringify({ type: "bridge.request", ...req });
    this.sendOrQueue(msg);
  }

  cancel(requestId: string): void {
    this.sendOrQueue(JSON.stringify({ type: "bridge.cancel", requestId }));
  }

  private sendOrQueue(msg: string): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(msg);
    } else {
      this.outbox.push(msg);
      if (this.outbox.length > 64) this.outbox.shift(); // bound
    }
  }

  private flushOutbox(): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    for (const m of this.outbox) this.ws.send(m);
    this.outbox.length = 0;
  }

  private onMessage(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    const msg = parsed as { type?: string };
    if (!msg || typeof msg.type !== "string") return;

    switch (msg.type) {
      case "bridge.welcome": {
        const m = parsed as { allowedRoots: string[] };
        this.cbs.onStatus({ kind: "connected", allowedRoots: m.allowedRoots });
        this.startHeartbeat();
        this.flushOutbox();
        return;
      }
      case "bridge.auth.failed": {
        const m = parsed as { reason: string };
        this.cbs.onStatus({ kind: "auth_failed", reason: m.reason });
        return;
      }
      case "bridge.heartbeat.ack":
        return;
      case "bridge.event": {
        const m = parsed as { requestId: string; event: BridgeExecutorEvent };
        this.cbs.onEvent(m.requestId, m.event);
        return;
      }
      case "bridge.error": {
        const m = parsed as { requestId?: string; error: string };
        if (m.requestId) {
          this.cbs.onEvent(m.requestId, { kind: "error", error: m.error });
          this.cbs.onEvent(m.requestId, { kind: "done" });
        } else {
          this.cbs.onStatus({ kind: "error", error: m.error });
        }
        return;
      }
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = window.setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: "bridge.heartbeat", t: Date.now() }));
      }
    }, 15000);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null) return;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, 2000);
  }
}

/** Read the pairing token from localStorage. */
export function getBridgeTokenFromStorage(): string | null {
  try {
    return window.localStorage.getItem("voiceAgentBridgeToken");
  } catch {
    return null;
  }
}

/** Persist a pairing token in localStorage. */
export function setBridgeTokenInStorage(token: string): void {
  try {
    window.localStorage.setItem("voiceAgentBridgeToken", token);
  } catch {
    // ignore — Safari private mode etc.
  }
}

/** Forget the pairing token (e.g. on "Unpair" click). */
export function clearBridgeTokenFromStorage(): void {
  try {
    window.localStorage.removeItem("voiceAgentBridgeToken");
  } catch {
    // ignore
  }
}

/**
 * If the current URL carries `?bridgeToken=…`, persist it and strip the
 * param from history so reloads stay clean. Returns the token captured
 * (if any) so the caller can decide whether to surface a toast.
 *
 * This enables one-click pairing: the local-bridge daemon prints a URL
 * like `https://your-app/?bridgeToken=abc123`; clicking it pairs the
 * browser without ever hand-pasting into devtools.
 */
export function consumeBridgeTokenFromUrl(): string | null {
  if (typeof window === "undefined") return null;
  let url: URL;
  try {
    url = new URL(window.location.href);
  } catch {
    return null;
  }
  const token = url.searchParams.get("bridgeToken");
  if (!token) return null;
  setBridgeTokenInStorage(token);
  url.searchParams.delete("bridgeToken");
  const cleaned = url.pathname + (url.searchParams.toString() ? `?${url.searchParams}` : "") + url.hash;
  try {
    window.history.replaceState(null, "", cleaned);
  } catch {
    // ignore
  }
  return token;
}
