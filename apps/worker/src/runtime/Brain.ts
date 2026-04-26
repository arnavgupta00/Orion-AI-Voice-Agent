/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 * Brain — the single-file orchestrator for one voice call.
 *
 *   Mic → SttPlugin → [Brain] → LLMProvider → planner → TtsPlugin → Speaker
 *                          ↑
 *                  TurnStateMachine + BargeIn
 *
 * Everything that decides "what does the agent do next" lives here. Provider
 * adapters (Deepgram, OpenAI, ElevenLabs, …) are injected.
 *
 * Public API used by the Durable Object:
 *   start(), stop(), pushAudio(buf), userInterrupt(),
 *   debugInjectFinal(text), state (getter)
 * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */
import type { AgentState, ServerEvent } from "@voice-agent/shared";
import type { STTProvider } from "../providers/stt/STTProvider.js";
import type { LLMProvider } from "../providers/llm/LLMProvider.js";
import type { TTSProvider } from "../providers/tts/TTSProvider.js";
import type { ToolRegistry } from "../tools/ToolRegistry.js";
import { SttPlugin } from "../providers/stt/SttPlugin.js";
import { TtsPlugin } from "../providers/tts/TtsPlugin.js";
import { TranscriptBuffer } from "./TranscriptBuffer.js";

export interface BrainDeps {
  sessionId: string;
  systemPrompt: string;
  stt: STTProvider;
  llm: LLMProvider;
  tts: TTSProvider;
  tools: ToolRegistry;
  emit: (event: ServerEvent) => void;
  publishAudio?: (chunk: ArrayBuffer, mimeType: string) => Promise<void>;
  /** Tear down the call. Wired by the DO. Called by `end_session` tool or the
   *  goodbye-detection backstop after the farewell finishes speaking. */
  endSession?: (reason?: string) => Promise<void> | void;
}

/** Phrases that always end the call, no matter what the LLM decides to do. */
const GOODBYE_RE = /\b(good ?bye|bye(?: ?bye)?|hang ?up|end (?:the )?(?:call|session)|stop the call|that'?s all|we(?:'re| are) done|i'?m done|talk to you later|see ?ya|catch you later)\b/i;

export class Brain {
  readonly stt: SttPlugin;
  readonly tts: TtsPlugin;
  readonly transcript: TranscriptBuffer;

  private _state: AgentState = "idle";
  private currentTurn: AbortController | null = null;
  private interruptListeners = new Set<() => void>();
  private turnId = 0;
  /** Set when goodbye phrase detected; runtime ends call after current TTS drains. */
  private pendingHangup: string | null = null;

  constructor(private deps: BrainDeps) {
    this.transcript = new TranscriptBuffer(deps.systemPrompt);

    this.stt = new SttPlugin({ provider: deps.stt, dedupeConsecutiveFinals: true });
    this.tts = new TtsPlugin({
      provider: deps.tts,
      audioSink: deps.publishAudio
        ? (chunk, mime) => deps.publishAudio!(chunk, mime)
        : undefined,
    });

    // STT events ────────────────────────────────────────────────────────
    this.stt.onSpeechStart(() => {
      if (this._state !== "speaking" && this._state !== "thinking") this.setState("user_speaking");
    });
    this.stt.onPartial(({ text }) => {
      deps.emit({ type: "transcript.partial", text });
      if ((this._state === "speaking" || this._state === "thinking") && this.stt.isBargeInWorthy(text)) {
        this.userInterrupt();
      }
    });
    this.stt.onUtteranceEnd(() => {
      if (this._state === "user_speaking") this.setState("end_of_turn_pending");
    });
    this.stt.onAcceptedFinal(({ text }) => {
      deps.emit({ type: "transcript.final", text });
      if (GOODBYE_RE.test(text)) this.pendingHangup = "user said goodbye";
      void this.runTurn(text).catch((e) => deps.emit({ type: "error", error: String(e) }));
    });
    this.stt.onError(({ error }) => deps.emit({ type: "error", error }));

    // TTS events → control channel ─────────────────────────────────────
    this.tts.onAudioStart(({ mimeType, sampleRate }) => deps.emit({ type: "agent.audio.start", mimeType, sampleRate }));
    this.tts.onAudioChunk(({ rms }) => deps.emit({ type: "agent.amplitude", rms, t: Date.now() }));
    this.tts.onSpeakEnd(() => deps.emit({ type: "agent.audio.end" }));
    this.tts.onSpeakCancelled(() => deps.emit({ type: "agent.audio.end" }));
    this.tts.onTextForBrowser(({ text }) => deps.emit({ type: "agent.speak", text }));
    this.tts.onError(({ error }) => deps.emit({ type: "error", error }));
  }

  // ── public ─────────────────────────────────────────────────────────────────

  get state(): AgentState { return this._state; }

  async start(): Promise<void> {
    await this.stt.start();
    this.setState("listening");
  }

  async stop(): Promise<void> {
    this.userInterrupt();
    this.tts.stop();
    await this.stt.stop();
  }

  async pushAudio(chunk: ArrayBuffer): Promise<void> { await this.stt.feed(chunk); }

  userInterrupt(): void {
    if (this._state !== "speaking" && this._state !== "thinking") return;
    this.currentTurn?.abort();
    this.currentTurn = null;
    this.tts.stop();
    this.setState("listening");
    for (const cb of this.interruptListeners) { try { cb(); } catch { /* ignore */ } }
  }

  /** Test hook: simulate a final transcript without microphone input. */
  debugInjectFinal(text: string): void {
    if (GOODBYE_RE.test(text)) this.pendingHangup = "user said goodbye";
    void this.runTurn(text);
  }

  // ── turn loop ──────────────────────────────────────────────────────────────

  private async runTurn(userText: string): Promise<void> {
    if (!userText.trim()) return;
    const turnId = ++this.turnId;
    this.transcript.appendUser(userText);
    this.setState("thinking");
    this.deps.emit({ type: "agent.thinking" });
    const llmStartedAt = Date.now();

    const ctrl = new AbortController();
    this.currentTurn?.abort();
    this.currentTurn = ctrl;

    const planner = new SentencePlanner();
    let assembled = "";
    let toolCalls = 0;

    // Bridge LLM deltas into a backpressured async stream of speakable chunks.
    const queue: string[] = [];
    let done = false;
    let waker: (() => void) | null = null;
    const wake = () => { const w = waker; waker = null; w?.(); };
    const textStream = (async function* () {
      while (true) {
        if (queue.length) { yield queue.shift()!; continue; }
        if (done) return;
        await new Promise<void>((r) => (waker = r));
      }
    })();

    this.setState("speaking");
    let firstAudioAt: number | undefined;
    const offFirst = this.tts.onAudioStart(() => { firstAudioAt ??= Date.now(); });
    const ttsTask = this.tts.speakStream(textStream).catch(() => {/* cancelled */});

    try {
      for await (const ev of this.deps.llm.streamResponse({
        messages: this.transcript.messages(),
        tools: this.deps.tools.list(),
        signal: ctrl.signal,
      })) {
        if (ctrl.signal.aborted) break;
        if (ev.type === "text_delta") {
          assembled += ev.text;
          this.deps.emit({ type: "agent.text.delta", text: ev.text });
          const chunk = planner.push(ev.text);
          if (chunk) { queue.push(chunk + " "); wake(); }
        } else if (ev.type === "tool_call") {
          toolCalls++;
          await this.handleToolCall(ev.id, ev.name, ev.arguments);
        } else if (ev.type === "error") {
          this.deps.emit({ type: "error", error: ev.error });
        }
      }
    } finally {
      const tail = planner.flush();
      if (tail) { queue.push(tail); wake(); }
      done = true;
      wake();
    }

    await ttsTask;
    offFirst();
    this.transcript.appendAssistant(assembled);

    if (!ctrl.signal.aborted) this.setState("listening");

    console.log("[trace]", JSON.stringify({
      sessionId: this.deps.sessionId, turnId,
      timings: { llmStartedAt, firstAudioAt, doneAt: Date.now() },
      providers: { stt: this.stt.providerName, llm: this.deps.llm.name, tts: this.tts.providerName },
      quality: { interrupted: ctrl.signal.aborted, toolCalls },
    }));

    // Goodbye backstop: if user said goodbye, end the call after the
    // farewell finishes — independent of whether the LLM called the tool.
    if (this.pendingHangup && this.deps.endSession) {
      const reason = this.pendingHangup;
      this.pendingHangup = null;
      await this.waitForSpeechDrain();
      await this.deps.endSession(reason);
    }
  }

  private async handleToolCall(id: string, name: string, args: unknown): Promise<void> {
    const tool = this.deps.tools.get(name);
    if (!tool) {
      this.transcript.appendToolResult(id, { error: `Unknown tool ${name}` });
      return;
    }
    if (tool.definition.requiresConfirmation) {
      this.deps.emit({ type: "tool.call", id, name, arguments: args, requiresConfirmation: true });
      return;
    }
    try {
      const result = await tool.execute(args, {
        sessionId: this.deps.sessionId,
        endSession: this.deps.endSession
          ? async (reason) => {
              await this.waitForSpeechDrain();
              await this.deps.endSession!(reason);
            }
          : undefined,
      });
      this.transcript.appendToolResult(id, result);
      this.deps.emit({ type: "tool.result", id, result });
    } catch (err) {
      this.transcript.appendToolResult(id, { error: String(err) });
    }
  }

  /** Resolve once TTS finished speaking and queue is empty. */
  private waitForSpeechDrain(): Promise<void> {
    if (!this.tts.isSpeaking() && this.tts.getQueueLength() === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const off = this.tts.onQueueDrained(() => { off(); resolve(); });
    });
  }

  private setState(to: AgentState): void {
    if (this._state === to) return;
    this._state = to;
    this.deps.emit({ type: "state", state: to });
  }
}

// ── Sentence planner ────────────────────────────────────────────────────────
/**
 * Buffers LLM text deltas into TTS-friendly chunks.
 *  1. Sentence boundary (`. ! ?` + whitespace) → flush.
 *  2. First chunk: as soon as ≥3 words AND a comma/colon/semicolon → flush
 *     (huge first-audio latency win).
 *  3. Hard backstop after 22 words.
 */
class SentencePlanner {
  private buf = "";
  private flushedFirst = false;

  push(delta: string): string | null {
    this.buf += delta;
    const sentence = this.buf.match(/^(.+?[.!?])\s+/s);
    if (sentence) return this.consume(sentence[0].length, sentence[1]!);

    const words = this.buf.trim().split(/\s+/).length;
    if (!this.flushedFirst && words >= 3) {
      const early = this.buf.match(/^(.+?[,;:])\s+/s);
      if (early) return this.consume(early[0].length, early[1]!);
    }
    if (words >= 22) {
      const tail = this.buf.match(/^(.+?\s)/s);
      if (tail) return this.consume(tail[0].length, tail[1]!.trim());
    }
    return null;
  }

  flush(): string | null {
    const out = this.buf.trim();
    this.buf = "";
    this.flushedFirst = true;
    return out || null;
  }

  private consume(advance: number, chunk: string): string {
    this.buf = this.buf.slice(advance);
    this.flushedFirst = true;
    return chunk;
  }
}
