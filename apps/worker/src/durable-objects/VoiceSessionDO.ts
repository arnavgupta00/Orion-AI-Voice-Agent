/**
 * VoiceSessionDO — one Durable Object instance per voice call.
 *
 * Responsibilities:
 *   - Holds the VoiceAgentRuntime (STT/LLM/TTS pipeline + state machine).
 *   - Hosts the **control** WebSocket the browser uses for transcript/state
 *     events and barge-in signals.
 *   - When SFU transport is enabled (default), additionally hosts:
 *        - `POST /sfu/connect` — exchanges browser SDP through the
 *          Cloudflare Realtime SFU and provisions ingest + stream
 *          adapters that bridge our PCM <-> the SFU's Opus tracks.
 *        - `GET /sfu/up`       — WS endpoint the SFU connects to and
 *          pushes mic PCM packets into. We resample 48k stereo -> 16k
 *          mono and feed them to STT.
 *        - `GET /sfu/down`     — WS endpoint the SFU connects to and
 *          reads TTS PCM packets from. Our `publishAudio` handler
 *          resamples 24k mono -> 48k stereo and frames into Packets.
 *   - In `ws-dev` legacy mode (no SFU), audio still flows as binary
 *     frames over the control WebSocket. Behaviour is preserved as a
 *     fallback when SFU credentials are absent.
 *
 * To change call lifecycle behavior: edit this file.
 * To change *what* the agent does mid-turn: see runtime/VoiceAgentRuntime.ts.
 */
import type { Env } from "../env.js";
import type { ClientEvent, ServerEvent, QualityPreset, ExecutorMode, ReasoningEffort } from "@voice-agent/shared";
import { Brain } from "../runtime/Brain.js";
import { resolveProviderConfig } from "../config/providers.js";
import { CLOUD_SYSTEM_PROMPT, CODEX_SYSTEM_PROMPT, defaultTools } from "../config/agent.js";
import { DeepgramSTTProvider } from "../providers/stt/DeepgramSTTProvider.js";
import { MockSTTProvider } from "../providers/stt/MockSTTProvider.js";
import { MockLLMProvider } from "../providers/llm/MockLLMProvider.js";
import { createWorkersAIProvider, createOpenAICompatibleProvider } from "../providers/llm/AISDKProvider.js";
import {
  RemoteAgentLLMProvider,
  type BridgeSubscription,
} from "../providers/llm/RemoteAgentLLMProvider.js";
import { BrowserTTSProvider } from "../providers/tts/BrowserTTSProvider.js";
import { DeepgramTTSProvider } from "../providers/tts/DeepgramTTSProvider.js";
import { ElevenLabsTTSProvider } from "../providers/tts/ElevenLabsTTSProvider.js";
import { SfuClient } from "../sfu/sfuClient.js";
import { parseAudioMids } from "../sfu/sdp.js";
import { decodePacket, encodePayloadPacket } from "../sfu/packet.js";
import {
  downmix48kStereoTo16kMono,
  upmix24kMonoTo48kStereo,
  u8ToI16LE,
  i16ToU8LE,
} from "../sfu/resample.js";

/** Max payload bytes per outbound SFU Packet (SFU caps at 32 KB total). */
const SFU_FRAME_BYTES = 16384; // 4096 stereo samples = 4096 * 2ch * 2B

interface SfuState {
  client: SfuClient;
  /** Browser-side SFU session (carries mic + plays AI). */
  browserSessionId: string;
  /** AI-side SFU session created by the ingest adapter. */
  aiSessionId: string;
  aiTrackName: string;
  aiAdapterId: string;
  micAdapterId?: string;
  /** WS the SFU pushes mic PCM into us on. */
  upWs: WebSocket | null;
  /** WS we push TTS PCM through to the SFU on. */
  downWs: WebSocket | null;
}

export class VoiceSessionDO {
  private runtime: Brain | null = null;
  private clientWs: WebSocket | null = null;
  private sessionId: string;
  private sfu: SfuState | null = null;
  /** Public origin (https://...) used to mint adapter callback URLs. */
  private publicOrigin = "";
  /**
   * Per-requestId subscribers fed by `bridge.event` ClientEvents from the
   * browser. `RemoteAgentLLMProvider` registers a subscription for the
   * lifetime of one turn.
   */
  private bridgeSubscribers = new Map<
    string,
    {
      push: (ev: import("@voice-agent/shared").BridgeExecutorEvent) => void;
      end: () => void;
    }
  >();

  constructor(
    private state: DurableObjectState,
    private env: Env,
  ) {
    this.sessionId = state.id.toString();
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/ws") {
      return this.handleWebSocket(request);
    }
    if (url.pathname === "/sfu/connect") {
      return this.handleSfuConnect(request);
    }
    if (url.pathname === "/sfu/pull") {
      return this.handleSfuPull(request);
    }
    if (url.pathname === "/sfu/renegotiate") {
      return this.handleSfuRenegotiate(request);
    }
    if (url.pathname === "/sfu/up") {
      return this.handleSfuUp(request);
    }
    if (url.pathname === "/sfu/down") {
      return this.handleSfuDown(request);
    }
    if (url.pathname === "/health") {
      return Response.json({ ok: true, sessionId: this.sessionId, state: this.runtime?.state ?? "idle" });
    }
    return new Response("Not found", { status: 404 });
  }

  private async handleWebSocket(request: Request): Promise<Response> {
    const upgrade = request.headers.get("upgrade");
    if (upgrade !== "websocket") return new Response("Expected WebSocket", { status: 426 });

    const url = new URL(request.url);
    const preset = (url.searchParams.get("preset") as QualityPreset | null) ?? undefined;
    const executorMode = (url.searchParams.get("executorMode") as ExecutorMode | null) ?? undefined;
    const cloudModel = url.searchParams.get("cloudModel") ?? undefined;
    const cloudReasoning = (url.searchParams.get("cloudReasoning") as ReasoningEffort | null) ?? undefined;
    const codexModel = url.searchParams.get("codexModel") ?? undefined;
    const codexReasoning = (url.searchParams.get("codexReasoning") as ReasoningEffort | null) ?? undefined;
    const isRemoteExecutor = executorMode === "codex" || executorMode === "claude";
    const defaultPrompt = isRemoteExecutor ? CODEX_SYSTEM_PROMPT : CLOUD_SYSTEM_PROMPT;
    const systemPrompt = url.searchParams.get("systemPrompt") ?? defaultPrompt;

    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    server.accept();
    this.clientWs = server;

    await this.bootRuntime(preset, systemPrompt, executorMode, {
      ...(cloudModel ? { cloudModel } : {}),
      ...(cloudReasoning ? { cloudReasoning } : {}),
      ...(codexModel ? { codexModel } : {}),
      ...(codexReasoning ? { codexReasoning } : {}),
    });

    server.addEventListener("message", async (event) => {
      try {
        if (typeof event.data === "string") {
          const msg = JSON.parse(event.data) as ClientEvent;
          await this.handleClientEvent(msg);
        } else {
          // Binary = raw audio frames (Int16 PCM @ 16kHz mono) from ws-dev transport.
          const buf = event.data instanceof ArrayBuffer ? event.data : await (event.data as Blob).arrayBuffer();
          await this.runtime?.pushAudio(buf);
        }
      } catch (err) {
        this.send({ type: "error", error: String(err) });
      }
    });

    server.addEventListener("close", () => {
      void this.runtime?.stop();
      this.runtime = null;
      this.clientWs = null;
    });

    return new Response(null, { status: 101, webSocket: client });
  }

  private async bootRuntime(
    preset: QualityPreset | undefined,
    systemPrompt: string,
    executorMode?: ExecutorMode,
    providerOverrides: Parameters<typeof resolveProviderConfig>[3] = {},
  ): Promise<void> {
    if (this.runtime) return;
    const cfg = resolveProviderConfig(this.env, preset, executorMode, providerOverrides);

    const stt =
      cfg.stt.provider === "deepgram"
        ? new DeepgramSTTProvider(this.env.DEEPGRAM_API_KEY, {
            model: cfg.stt.model,
            language: cfg.stt.language,
            sampleRate: 16000,
          })
        : new MockSTTProvider();

    const llm =
      cfg.llm.provider === "openai-compatible"
        ? createOpenAICompatibleProvider(cfg.llm.apiKey, cfg.llm.baseUrl, cfg.llm.model)
        : cfg.llm.provider === "workers-ai"
          ? createWorkersAIProvider(this.env.AI, cfg.llm.model)
          : cfg.llm.provider === "remote-agent"
            ? new RemoteAgentLLMProvider({
                executor: cfg.llm.executor,
                defaultCwd: cfg.llm.defaultCwd,
                sandbox: cfg.llm.sandbox,
                approvalPolicy: cfg.llm.approvalPolicy,
                model: cfg.llm.model,
                reasoningEffort: cfg.llm.reasoningEffort,
                emit: (ev) => this.send(ev),
                subscribe: (id) => this.openBridgeSubscription(id),
              })
            : new MockLLMProvider();

    const tts =
      cfg.tts.provider === "elevenlabs"
        ? new ElevenLabsTTSProvider(this.env.ELEVENLABS_API_KEY!, cfg.tts.voiceId, cfg.tts.modelId)
        : cfg.tts.provider === "deepgram"
          ? new DeepgramTTSProvider(this.env.DEEPGRAM_API_KEY, { model: cfg.tts.model })
          : new BrowserTTSProvider();

    this.runtime = new Brain({
      sessionId: this.sessionId,
      systemPrompt,
      stt,
      llm,
      tts,
      tools: defaultTools(this.env),
      executorMode,
      emit: (ev) => this.send(ev),
      // Forward server-side TTS audio. When SFU is active, frame + send
      // through the SFU ingest WS so the browser hears it as a real
      // WebRTC remote track (low-latency, jitter-buffered, Opus).
      // When SFU is not active, fall back to raw binary frames over the
      // control WebSocket (legacy ws-dev path).
      publishAudio: async (chunk) => {
        if (this.sfu?.downWs && this.sfu.downWs.readyState === 1) {
          this.publishAudioToSfu(chunk);
          return;
        }
        if (this.clientWs && this.clientWs.readyState === 1) {
          this.clientWs.send(chunk);
        }
      },
      // Agent-driven hangup: the `end_session` tool calls this after
      // the farewell finishes speaking.
      endSession: async (reason) => {
        this.send({ type: "session.ended", reason: reason ?? "agent ended" });
        await this.runtime?.stop();
        this.runtime = null;
        try { this.clientWs?.close(1000, reason ?? "agent ended"); } catch {}
        this.clientWs = null;
      },
    });
    await this.runtime.start();

    this.send({
      type: "session.ready",
      sessionId: this.sessionId,
      meetingId: "",
      rtkAuthToken: "",
    });
  }

  private async handleClientEvent(msg: ClientEvent): Promise<void> {
    switch (msg.type) {
      case "session.start":
        // Already booted on WS upgrade.
        return;
      case "user.interrupt":
        this.runtime?.userInterrupt();
        return;
      case "tool.confirm":
        // Hook for confirming pending tool calls; left as an extension point.
        return;
      case "session.end":
        await this.runtime?.stop();
        this.runtime = null;
        this.clientWs?.close(1000, "client ended");
        return;
      case "ping":
        this.send({ type: "pong", t: msg.t });
        return;
      case "debug.say":
        // Test hook: inject a final transcript to trigger a full turn
        // (LLM → TTS → audio frames) without needing a microphone.
        this.runtime?.debugInjectFinal(msg.text);
        return;
      case "bridge.event": {
        const sub = this.bridgeSubscribers.get(msg.requestId);
        if (!sub) return;
        sub.push(msg.event);
        if (msg.event.kind === "done" || msg.event.kind === "error") {
          sub.end();
        }
        return;
      }
      case "bridge.status":
        // Informational only — web layer surfaces this to the user. The
        // worker does not act on it directly today.
        if (!msg.connected) {
          // If the bridge dropped mid-turn, fail any in-flight subscribers
          // so the LLM stream terminates instead of hanging.
          for (const sub of this.bridgeSubscribers.values()) {
            sub.push({
              kind: "error",
              error: `bridge disconnected${msg.reason ? `: ${msg.reason}` : ""}`,
            });
            sub.end();
          }
        }
        return;
    }
  }

  /**
   * Open a bridge-event subscription for one Codex/Claude turn. Backed by
   * a small async queue so the LLM provider can `await next()` between
   * chunks.
   */
  private openBridgeSubscription(requestId: string): BridgeSubscription {
    const queue: import("@voice-agent/shared").BridgeExecutorEvent[] = [];
    let waker: (() => void) | null = null;
    let closed = false;

    const wake = () => {
      const w = waker;
      waker = null;
      w?.();
    };

    const entry = {
      push: (ev: import("@voice-agent/shared").BridgeExecutorEvent) => {
        if (closed) return;
        queue.push(ev);
        wake();
      },
      end: () => {
        closed = true;
        wake();
        this.bridgeSubscribers.delete(requestId);
      },
    };
    this.bridgeSubscribers.set(requestId, entry);

    return {
      next: async () => {
        while (true) {
          if (queue.length) return queue.shift()!;
          if (closed) return null;
          await new Promise<void>((r) => (waker = r));
        }
      },
      close: () => entry.end(),
    };
  }

  private send(event: ServerEvent): void {
    if (this.clientWs && this.clientWs.readyState === 1) {
      this.clientWs.send(JSON.stringify(event));
    }
  }

  // ---------------------------------------------------------------------
  // SFU bridge — provisioning + per-direction WS pumps
  // ---------------------------------------------------------------------

  /**
   * POST /sfu/connect — body `{ sdp: <browser offer>, origin: <https://...> }`.
   *
   * Returns `{ sdp: <answer> }`. Side effects:
   *   1. Lazily creates an ingest adapter (TTS -> SFU). The SFU spins up
   *      its own session for this and we cross-pull the produced track
   *      into the browser session below.
   *   2. Creates a fresh browser SFU session.
   *   3. Adds the browser's mic transceiver as a local track and pulls
   *      the AI track (remote) into the same answer SDP. Single
   *      negotiation -> bidirectional audio.
   *   4. Creates a stream adapter on the browser session's mic track so
   *      mic PCM flows to /sfu/up for STT.
   */
  private async handleSfuConnect(request: Request): Promise<Response> {
    try {
      if (!this.env.REALTIME_SFU_APP_ID || !this.env.REALTIME_SFU_APP_TOKEN) {
        return Response.json({ error: "SFU not configured" }, { status: 501 });
      }
      const body = (await request.json()) as { sdp?: string };
      if (!body.sdp) return Response.json({ error: "missing sdp" }, { status: 400 });
      const fwHost = request.headers.get("x-forwarded-host");
      const fwProto = request.headers.get("x-forwarded-proto") ?? "https";
      if (fwHost) this.publicOrigin = `${fwProto}://${fwHost}`;
      if (!this.publicOrigin) {
        return Response.json({ error: "missing forwarded host" }, { status: 400 });
      }

      const client = new SfuClient(this.env.REALTIME_SFU_APP_ID, this.env.REALTIME_SFU_APP_TOKEN);

      const wssOrigin = this.publicOrigin.replace(/^http/, "ws");
      const downUrl = `${wssOrigin}/session/${this.sessionId}/sfu/down`;
      const upUrl = `${wssOrigin}/session/${this.sessionId}/sfu/up`;

      // Initialize SFU state up-front so the WebSocket upgrade handlers
      // for /sfu/up and /sfu/down can attach their server-side sockets
      // as soon as the SFU connects back. Otherwise, those upgrades can
      // arrive before this.sfu is assigned (race) and the refs are lost,
      // so audio never flows in either direction.
      this.sfu = {
        client,
        browserSessionId: "",
        aiSessionId: "",
        aiTrackName: "",
        aiAdapterId: "",
        micAdapterId: undefined,
        upWs: null,
        downWs: null,
      };

      // (1) Ingest adapter — creates an SFU session+track for AI audio.
      // The SFU will connect to our /sfu/down WS shortly and start pulling
      // payload frames off it.
      const ingest = await client.createIngestAdapter({
        trackName: `ai-${this.sessionId.slice(0, 8)}`,
        endpoint: downUrl,
      });
      const ingestTrack = ingest.tracks[0];
      if (!ingestTrack) throw new Error("ingest adapter returned no tracks");
      this.sfu.aiSessionId = ingestTrack.sessionId;
      this.sfu.aiTrackName = ingestTrack.trackName;
      this.sfu.aiAdapterId = ingestTrack.adapterId;

      // (2) Browser SFU session.
      const browserSession = await client.newSession();
      this.sfu.browserSessionId = browserSession.sessionId;

      // (3a) Push only — local mic. SFU rejects push+pull in one request,
      // AND requires the browser PeerConnection to be ICE-connected before
      // a pull can be added. So we only push here and defer the pull to
      // /sfu/pull, which the browser invokes once ICE is up.
      const mids = parseAudioMids(body.sdp);
      const micMid = mids[0];
      if (!micMid) throw new Error("offer has no audio m= section");
      const pushRes = await client.newTracks(browserSession.sessionId, {
        sessionDescription: { type: "offer", sdp: body.sdp },
        tracks: [{ location: "local", mid: micMid, trackName: "mic" }],
      });
      if (!pushRes.sessionDescription) throw new Error("SFU did not return an answer");

      // NB: createStreamAdapter for the mic is deferred to /sfu/pull —
      // the SFU rejects it with `not_found_track_error` until the browser
      // PC is ICE-connected and sending RTP for the mic track.

      this.send({ type: "sfu.ready" });
      return Response.json({ sdp: pushRes.sessionDescription.sdp });
    } catch (err) {
      console.error("[sfu] connect failed:", err);
      return Response.json({ error: String(err) }, { status: 500 });
    }
  }

  /**
   * POST /sfu/pull — invoked by the browser after its PeerConnection is
   * ICE-connected to the SFU. We add the AI remote track here; the SFU
   * answers with a renegotiation offer the browser must answer.
   */
  private async handleSfuPull(_request: Request): Promise<Response> {
    try {
      if (!this.sfu) return Response.json({ error: "no sfu session" }, { status: 400 });

      // Create the mic stream adapter now that the browser PC is
      // ICE-connected to the SFU and publishing RTP for `mic`. Doing this
      // earlier (in /sfu/connect) yields `not_found_track_error` from SFU.
      if (!this.sfu.micAdapterId) {
        const wssOrigin = this.publicOrigin.replace(/^http/, "ws");
        const upUrl = `${wssOrigin}/session/${this.sessionId}/sfu/up`;
        const stream = await this.sfu.client.createStreamAdapter({
          sessionId: this.sfu.browserSessionId,
          trackName: "mic",
          endpoint: upUrl,
        });
        this.sfu.micAdapterId = stream.tracks[0]?.adapterId;
        console.info(`[sfu] mic stream adapter created: ${this.sfu.micAdapterId}`);
      }

      const pullRes = await this.sfu.client.newTracks(this.sfu.browserSessionId, {
        tracks: [
          {
            location: "remote",
            sessionId: this.sfu.aiSessionId,
            trackName: this.sfu.aiTrackName,
          },
        ],
      });
      if (!pullRes.sessionDescription) {
        throw new Error("SFU did not return a renegotiation offer");
      }
      return Response.json({ sdp: pullRes.sessionDescription.sdp });
    } catch (err) {
      console.error("[sfu] pull failed:", err);
      return Response.json({ error: String(err) }, { status: 500 });
    }
  }

  /**
   * Browser POSTs its SDP answer for the SFU's renegotiation offer
   * (the second m-section that pulls the AI track in).
   */
  private async handleSfuRenegotiate(request: Request): Promise<Response> {
    try {
      if (!this.sfu) return Response.json({ error: "no sfu session" }, { status: 400 });
      const body = (await request.json()) as { sdp?: string };
      if (!body.sdp) return Response.json({ error: "missing sdp" }, { status: 400 });
      await this.sfu.client.renegotiate(this.sfu.browserSessionId, {
        sessionDescription: { type: "answer", sdp: body.sdp },
      });
      return Response.json({ ok: true });
    } catch (err) {
      console.error("[sfu] renegotiate failed:", err);
      return Response.json({ error: String(err) }, { status: 500 });
    }
  }

  /** WS upgrade for /sfu/up — SFU pushes mic PCM packets to us. */
  private async handleSfuUp(request: Request): Promise<Response> {
    if (request.headers.get("upgrade") !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    server.accept();
    if (this.sfu) this.sfu.upWs = server;
    else console.warn("[sfu] /sfu/up upgraded but this.sfu is null (race)");
    console.info("[sfu] /sfu/up WS open");

    let upPacketCount = 0;
    server.addEventListener("message", (ev) => {
      try {
        const data = ev.data;
        if (typeof data === "string") return; // ignore text frames
        const buf = data instanceof ArrayBuffer ? new Uint8Array(data) : null;
        if (!buf) return;
        const pkt = decodePacket(buf);
        if (pkt.payload.length === 0) return;
        if (upPacketCount === 0) console.info(`[sfu] first /sfu/up packet, ${pkt.payload.length} bytes`);
        upPacketCount++;
        // 48 kHz interleaved stereo Int16 LE -> 16 kHz mono for STT.
        const int16Stereo48 = u8ToI16LE(pkt.payload);
        const int16Mono16 = downmix48kStereoTo16kMono(int16Stereo48);
        const out = i16ToU8LE(int16Mono16);
        // Runtime expects ArrayBuffer of Int16 LE @ 16 kHz mono.
        void this.runtime?.pushAudio(out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) as ArrayBuffer);
      } catch (err) {
        console.warn("[sfu] up decode error:", err);
      }
    });
    server.addEventListener("close", () => {
      console.info(`[sfu] /sfu/up WS closed (${upPacketCount} packets)`);
      if (this.sfu) this.sfu.upWs = null;
    });
    return new Response(null, { status: 101, webSocket: client });
  }

  /** WS upgrade for /sfu/down — SFU pulls AI PCM packets from us. */
  private async handleSfuDown(request: Request): Promise<Response> {
    if (request.headers.get("upgrade") !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    server.accept();
    if (this.sfu) this.sfu.downWs = server;
    else console.warn("[sfu] /sfu/down upgraded but this.sfu is null (race)");
    console.info("[sfu] /sfu/down WS open");

    server.addEventListener("close", () => {
      console.info("[sfu] /sfu/down WS closed");
      if (this.sfu) this.sfu.downWs = null;
    });
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * Resample 24 kHz mono Int16 (Deepgram TTS) to 48 kHz interleaved
   * stereo and frame into Packets for the SFU ingest WS. Sub-32KB chunks.
   */
  private publishAudioToSfu(chunk: ArrayBuffer): void {
    const ws = this.sfu?.downWs;
    if (!ws || ws.readyState !== 1) return;
    const monoBytes = new Uint8Array(chunk);
    const int16Mono24 = u8ToI16LE(monoBytes);
    const int16Stereo48 = upmix24kMonoTo48kStereo(int16Mono24);
    const stereoBytes = i16ToU8LE(int16Stereo48);

    let off = 0;
    while (off < stereoBytes.length) {
      const end = Math.min(off + SFU_FRAME_BYTES, stereoBytes.length);
      const slice = stereoBytes.subarray(off, end);
      const packet = encodePayloadPacket(slice);
      try {
        ws.send(packet);
      } catch (err) {
        console.warn("[sfu] down send error:", err);
        return;
      }
      off = end;
    }
  }
}
