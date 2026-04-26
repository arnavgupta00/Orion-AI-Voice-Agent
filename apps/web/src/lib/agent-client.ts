/**
 * AgentClient — orchestrates the full client side:
 *   1. POST /session to get a controlWsUrl + sessionId.
 *   2. Open the control WebSocket (transcripts, state, tool calls).
 *   3. SFU path (default): negotiate WebRTC with the worker via
 *      `/sfu/connect`. Mic + AI audio flow over WebRTC. Control WS
 *      stays text-only.
 *   4. Legacy path (SFU disabled or fails): start MicCapture and pipe
 *      Int16 PCM frames to the control WS; play TTS frames received
 *      back via PCMPlayer.
 *   5. Forward server events into the zustand store.
 */
import type { ClientEvent, ServerEvent, QualityPreset, ExecutorMode, ReasoningEffort } from "@voice-agent/shared";
import { MicCapture } from "./audio/mic-capture.js";
import { PCMPlayer } from "./audio/pcm-player.js";
import { SfuTransport } from "./webrtc/sfu-transport.js";
import { useAgentSession, applyServerEventToStore } from "./use-agent-session.js";
import { speakWithWebSpeech, cancelWebSpeech } from "./tts/web-speech.js";
import {
  getSharedBridge,
  subscribeBridgeStatus,
  subscribeBridgeEvents,
  type BridgeStatus,
} from "./bridge-client.js";

export type AgentClientOpts = {
  workerBaseUrl: string;
  preset?: QualityPreset;
  systemPrompt?: string;
  /** "llm" = Workers AI / OpenAI on the worker. "codex"/"claude" = local Mac via bridge. */
  executorMode?: ExecutorMode;
  cloudModel?: string;
  cloudReasoning?: ReasoningEffort;
  codexModel?: string;
  codexReasoning?: ReasoningEffort;
  /** Force-disable SFU (debug). Defaults to false (SFU enabled). */
  disableSfu?: boolean;
  /**
   * Optional override for the local-bridge daemon URL. Defaults to
   * `ws://127.0.0.1:8585`. Token is read from
   * `localStorage.voiceAgentBridgeToken`.
   */
  bridgeUrl?: string;
};

export class AgentClient {
  private ws: WebSocket | null = null;
  private mic = new MicCapture();
  private pcm = new PCMPlayer();
  private sfu: SfuTransport | null = null;
  private rafId: number | null = null;
  private opts: AgentClientOpts;
  private sfuActive = false;
  private bridge: ReturnType<typeof getSharedBridge> = null;
  private bridgeStatus: BridgeStatus = { kind: "disconnected" };
  private unsubStatus: (() => void) | null = null;
  private unsubEvents: (() => void) | null = null;
  private _sessionInfo: { sessionId: string; controlWsUrl: string; rtkAuthToken: string; meetingId: string } | null = null;

  /** Session tokens from the last successful /session POST. Null before start() or after stop(). */
  get sessionInfo() { return this._sessionInfo ? { ...this._sessionInfo } : null; }

  constructor(opts: AgentClientOpts) {
    this.opts = opts;
    this.maybeStartBridge();
  }

  private maybeStartBridge(): void {
    this.bridge = getSharedBridge();
    if (!this.bridge) return;
    this.unsubStatus = subscribeBridgeStatus((status) => {
      this.bridgeStatus = status;
      useAgentSession.getState().set({ bridge: status });
      if (status.kind === "connected") {
        this.send({ type: "bridge.status", connected: true });
      } else if (
        status.kind === "disconnected" ||
        status.kind === "auth_failed" ||
        status.kind === "error"
      ) {
        this.send({
          type: "bridge.status",
          connected: false,
          reason: "reason" in status ? status.reason : status.kind,
        });
      }
    });
    this.unsubEvents = subscribeBridgeEvents((requestId, event) => {
      // Relay daemon events upstream to the worker so the
      // RemoteAgentLLMProvider sees them.
      this.send({ type: "bridge.event", requestId, event });
    });
  }

  async start(): Promise<void> {
    // PCMPlayer is initialised inside the user gesture in case we fall
    // back to the legacy ws-PCM path mid-call.
    this.pcm.init(24000);

    const res = await fetch(`${this.opts.workerBaseUrl}/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        preset: this.opts.preset,
        systemPrompt: this.opts.systemPrompt,
        executorMode: this.opts.executorMode,
        cloudModel: this.opts.cloudModel,
        cloudReasoning: this.opts.cloudReasoning,
        codexModel: this.opts.codexModel,
        codexReasoning: this.opts.codexReasoning,
      }),
    });
    if (!res.ok) throw new Error(`Session create ${res.status}`);
    const data = (await res.json()) as {
      sessionId: string;
      controlWsUrl: string;
      meetingId: string;
      rtkAuthToken: string;
    };

    this._sessionInfo = {
      sessionId: data.sessionId,
      controlWsUrl: data.controlWsUrl,
      rtkAuthToken: data.rtkAuthToken,
      meetingId: data.meetingId,
    };

    await this.openControlWs(data.controlWsUrl);

    // Try SFU first — low latency WebRTC path.
    let useSfu = !this.opts.disableSfu;
    if (useSfu) {
      try {
        this.sfu = new SfuTransport();
        await this.sfu.start(this.opts.workerBaseUrl, data.sessionId, {
          onConnected: () => console.info("[sfu] connected"),
          onError: (err) => console.warn("[sfu] error:", err),
        });
        this.sfuActive = true;
      } catch (err) {
        console.warn("[sfu] setup failed, falling back to ws-PCM:", err);
        await this.sfu?.stop();
        this.sfu = null;
        useSfu = false;
      }
    }

    if (!useSfu) {
      await this.mic.start();
      this.mic.onPcmChunk = (buf) => {
        if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(buf);
      };
    }

    this.startAmpLoop();
  }

  async stop(): Promise<void> {
    this.send({ type: "session.end" });
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    cancelWebSpeech();
    this.pcm.stop();
    await this.pcm.dispose();
    if (this.sfu) {
      await this.sfu.stop();
      this.sfu = null;
    } else {
      await this.mic.stop();
    }
    this.ws?.close();
    this.ws = null;
    this.sfuActive = false;
    this._sessionInfo = null;
    this.unsubStatus?.();
    this.unsubEvents?.();
    this.unsubStatus = null;
    this.unsubEvents = null;
    // Don't close the shared bridge — the file viewer still needs it.
    this.bridge = null;
  }

  private _muted = false;
  get isMuted() { return this._muted; }

  setMuted(muted: boolean): void {
    this._muted = muted;
    if (this.sfu) {
      this.sfu.setMicMuted(muted);
    } else {
      this.mic.setMuted(muted);
    }
  }

  interrupt(): void {
    cancelWebSpeech();
    this.pcm.stop();
    this.send({ type: "user.interrupt", timestampMs: Date.now() });
  }

  private send(event: ClientEvent): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(event));
  }

  private openControlWs(url: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.binaryType = "arraybuffer";
      this.ws = ws;
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("control ws error")), { once: true });
      ws.addEventListener("message", (ev) => {
        if (typeof ev.data === "string") {
          try {
            const msg = JSON.parse(ev.data) as ServerEvent;
            this.handleServerEvent(msg);
          } catch (err) {
            console.warn("bad server event", err);
          }
          return;
        }
        // Binary frame = streamed PCM16 TTS audio (legacy path only).
        // When SFU is active, audio plays via the WebRTC remote track
        // and we ignore any stray binary frames.
        if (this.sfuActive) return;
        if (ev.data instanceof ArrayBuffer) {
          this.pcm.push(ev.data);
        } else if (ev.data instanceof Blob) {
          void ev.data.arrayBuffer().then((buf) => this.pcm.push(buf));
        }
      });
      ws.addEventListener("close", () => {
        useAgentSession.getState().set({ state: "idle" });
      });
    });
  }

  private handleServerEvent(msg: ServerEvent): void {
    const s = useAgentSession.getState();
    switch (msg.type) {
      case "state":
        s.set({ state: msg.state });
        return;
      case "transcript.partial":
        s.set({ partial: msg.text });
        return;
      case "transcript.final": {
        // If the agent had been streaming text without a TTS commit, flush
        // it as a final AI line before recording the user's new turn.
        if (s.agentPartial && s.agentPartial.trim()) {
          s.appendFinal(`AI: ${s.agentPartial.trim()}`);
        }
        s.set({ agentPartial: "" });
        s.appendFinal(`You: ${msg.text}`);
        // New user turn — clear the previous reply's panels (markdown,
        // activity, files).
        applyServerEventToStore(msg);
        return;
      }
      case "agent.text.delta":
        s.set({ agentPartial: (s.agentPartial ?? "") + msg.text });
        return;
      case "agent.display":
        applyServerEventToStore(msg);
        return;
      case "agent.activity":
        applyServerEventToStore(msg);
        return;
      case "agent.thinking":
        applyServerEventToStore(msg);
        return;
      case "agent.speak":
        s.set({ partial: "", agentPartial: "" });
        void speakWithWebSpeech(msg.text, {
          onStart: () => s.set({ state: "speaking" }),
          onEnd: () => s.set({ state: "listening" }),
          onAmp: (amp) => s.set({ aiAmp: amp }),
        });
        s.appendFinal(`AI: ${msg.text}`);
        return;
      case "agent.amplitude":
        s.set({ aiAmp: Math.min(1, msg.rms * 4) });
        return;
      case "agent.audio.start":
        if (!this.sfuActive) {
          if (msg.sampleRate) this.pcm.setSampleRate(msg.sampleRate);
          this.pcm.start();
        }
        s.set({ state: "speaking" });
        return;
      case "agent.audio.end":
        if (!this.sfuActive) this.pcm.stop();
        s.set({ aiAmp: 0, state: "listening", agentPartial: "" });
        return;
      case "sfu.ready":
        console.info("[sfu] adapters ready");
        return;
      case "session.ended":
        console.info("[session] ended:", msg.reason);
        s.set({ partial: "", agentPartial: "", aiAmp: 0, userAmp: 0, state: "idle" });
        s.appendFinal(`(call ended: ${msg.reason})`);
        // Tear down transports — the worker has already closed its side.
        void this.stop().catch(() => {/* ignore */});
        return;
      case "error":
        s.set({ error: msg.error });
        return;
      case "bridge.request":
        s.set({ activeCwd: msg.cwd });
        if (!this.bridge) {
          // No daemon configured — fail the request immediately so the
          // LLM stream terminates instead of hanging.
          this.send({
            type: "bridge.event",
            requestId: msg.requestId,
            event: {
              kind: "error",
              error:
                "local-bridge daemon not paired. Set localStorage.voiceAgentBridgeToken and run `pnpm -C apps/local-bridge dev`.",
            },
          });
          this.send({
            type: "bridge.event",
            requestId: msg.requestId,
            event: { kind: "done" },
          });
          return;
        }
        this.bridge.sendRequest({
          requestId: msg.requestId,
          executor: msg.executor,
          prompt: msg.prompt,
          ...(msg.threadId ? { threadId: msg.threadId } : {}),
          cwd: msg.cwd,
          sandbox: msg.sandbox,
          approvalPolicy: msg.approvalPolicy,
          ...(msg.systemPrompt ? { systemPrompt: msg.systemPrompt } : {}),
          ...(msg.model ? { model: msg.model } : {}),
          ...(msg.reasoningEffort ? { reasoningEffort: msg.reasoningEffort } : {}),
        });
        return;
      case "bridge.cancel":
        this.bridge?.cancel(msg.requestId);
        return;
    }
  }

  private startAmpLoop(): void {
    const userBuf = new Uint8Array(256);
    const aiBuf = new Uint8Array(256);
    const tick = () => {
      const userAn = this.sfuActive ? this.sfu?.userAnalyser : this.mic.analyser;
      if (userAn) {
        userAn.getByteTimeDomainData(userBuf);
        let sum = 0;
        for (let i = 0; i < userBuf.length; i++) {
          const v = (userBuf[i]! - 128) / 128;
          sum += v * v;
        }
        const rms = Math.sqrt(sum / userBuf.length);
        useAgentSession.getState().set({ userAmp: Math.min(1, rms * 3) });
      }

      // AI amplitude: prefer the SFU remote-track analyser, then fall
      // back to the PCMPlayer's amplitude (legacy ws-PCM path).
      const aiAn = this.sfuActive ? this.sfu?.aiAnalyser : null;
      if (aiAn) {
        aiAn.getByteTimeDomainData(aiBuf);
        let sum = 0;
        for (let i = 0; i < aiBuf.length; i++) {
          const v = (aiBuf[i]! - 128) / 128;
          sum += v * v;
        }
        const rms = Math.sqrt(sum / aiBuf.length);
        useAgentSession.getState().set({ aiAmp: Math.min(1, rms * 3) });
      } else {
        const aiAmp = this.pcm.amplitude();
        if (aiAmp > 0) useAgentSession.getState().set({ aiAmp });
      }
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }
}
