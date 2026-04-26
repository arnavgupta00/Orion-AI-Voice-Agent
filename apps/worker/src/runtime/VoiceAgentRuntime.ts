/**
 * VoiceAgentRuntime — orchestrates one call.
 *
 *   SttPlugin events → TurnStateMachine → LLMProvider → ResponsePlanner → TtsPlugin.speak()
 *
 * The runtime is the "agent": it consumes STT plugin callbacks, decides what
 * to do, and calls `tts.speak()` / `tts.speakStream()` for anything it wants
 * the user to hear. Future tool/agent code can call `tts.speak()` directly
 * (e.g. from a tool handler) to bypass the LLM stream entirely.
 *
 * Provider implementations are injected (and wrapped in plugins below), so
 * this file knows nothing about Deepgram/OpenAI/ElevenLabs specifically.
 */
import type { ServerEvent } from "@voice-agent/shared";
import type { STTProvider } from "../providers/stt/STTProvider.js";
import { SttPlugin } from "../providers/stt/SttPlugin.js";
import type { LLMProvider } from "../providers/llm/LLMProvider.js";
import type { TTSProvider } from "../providers/tts/TTSProvider.js";
import { TtsPlugin } from "../providers/tts/TtsPlugin.js";
import type { ToolRegistry } from "../tools/ToolRegistry.js";
import { TurnStateMachine } from "./TurnStateMachine.js";
import { TranscriptBuffer } from "./TranscriptBuffer.js";
import { BargeInController } from "./BargeInController.js";
import { ResponsePlanner } from "./ResponsePlanner.js";
import { TraceLogger } from "./TraceLogger.js";

export interface RuntimeDeps {
  sessionId: string;
  systemPrompt: string;
  stt: STTProvider;
  llm: LLMProvider;
  tts: TTSProvider;
  tools: ToolRegistry;
  /** Push events to the connected browser over the control channel. */
  emit: (event: ServerEvent) => void;
  /** Publish synthesized audio to the WebRTC track (if server-side TTS). */
  publishAudio?: (chunk: ArrayBuffer, mimeType: string) => Promise<void>;
  /** End the call (close transports, tear down). Called by the `end_session` tool. */
  endSession?: (reason?: string) => Promise<void> | void;
}

export class VoiceAgentRuntime {
  readonly fsm = new TurnStateMachine();
  readonly transcript: TranscriptBuffer;
  readonly bargeIn: BargeInController;
  readonly traces = new TraceLogger();
  /** Public plugin handles — agent / tool code can call `runtime.tts.speak()` etc. */
  readonly stt: SttPlugin;
  readonly tts: TtsPlugin;

  private turnId = 0;
  private currentTurnTraces: Record<string, number> = {};

  constructor(private deps: RuntimeDeps) {
    this.transcript = new TranscriptBuffer(deps.systemPrompt);
    this.bargeIn = new BargeInController(this.fsm);

    // Wrap raw providers in rich plugin APIs.
    this.stt = new SttPlugin({
      provider: deps.stt,
      // Sensible defaults; tweak via stt.setMinFinalChars() etc at runtime.
      minFinalChars: 0,
      dedupeConsecutiveFinals: true,
      bargeInThreshold: { words: 2, chars: 6 },
    });
    this.tts = new TtsPlugin({
      provider: deps.tts,
      audioSink: deps.publishAudio
        ? async (chunk, mime) => { await deps.publishAudio!(chunk, mime); }
        : undefined,
    });

    this.fsm.onChange((s) => deps.emit({ type: "state", state: s }));

    // ── STT plugin → agent reactions ──────────────────────────────────────────
    this.stt.onSpeechStart(() => {
      // NB: Energy-based; not a reliable barge-in signal on its own.
      if (this.fsm.state !== "speaking" && this.fsm.state !== "thinking") {
        this.fsm.transition("user_speaking");
      }
    });
    this.stt.onPartial(({ text }) => {
      deps.emit({ type: "transcript.partial", text });
      if ((this.fsm.state === "speaking" || this.fsm.state === "thinking") && this.stt.isBargeInWorthy(text)) {
        this.bargeIn.userInterrupt();
      }
    });
    this.stt.onUtteranceEnd(() => {
      if (this.fsm.state === "user_speaking") this.fsm.transition("end_of_turn_pending");
    });
    this.stt.onError(({ error }) => deps.emit({ type: "error", error }));
    this.stt.onAcceptedFinal(({ text }) => {
      this.currentTurnTraces.finalTranscriptAt = Date.now();
      deps.emit({ type: "transcript.final", text });
      void this.runTurn(text).catch((e) => deps.emit({ type: "error", error: String(e) }));
    });

    // ── TTS plugin → control-channel events for the browser ──────────────────
    this.tts.onAudioStart(({ mimeType, sampleRate }) => {
      deps.emit({ type: "agent.audio.start", mimeType, sampleRate });
    });
    this.tts.onAudioChunk(({ rms }) => {
      deps.emit({ type: "agent.amplitude", rms, t: Date.now() });
    });
    this.tts.onSpeakEnd(() => deps.emit({ type: "agent.audio.end" }));
    this.tts.onSpeakCancelled(() => deps.emit({ type: "agent.audio.end" }));
    this.tts.onTextForBrowser(({ text }) => deps.emit({ type: "agent.speak", text }));
    this.tts.onError(({ error }) => deps.emit({ type: "error", error }));

    // Cancel TTS immediately on barge-in.
    this.bargeIn.onInterrupt(() => this.tts.stop());
  }

  async start(): Promise<void> {
    await this.stt.start();
    this.fsm.transition("listening");
  }

  async stop(): Promise<void> {
    this.bargeIn.userInterrupt();
    this.tts.stop();
    await this.stt.stop();
  }

  /** Forward audio frames from the transport into STT. */
  async pushAudio(chunk: ArrayBuffer): Promise<void> {
    await this.stt.feed(chunk);
  }

  userInterrupt(): void {
    this.bargeIn.userInterrupt();
    this.tts.stop();
  }

  /** Test hook: simulate a final STT transcript. */
  debugInjectFinal(text: string): void {
    void this.runTurn(text);
  }

  private async runTurn(userText: string): Promise<void> {
    if (!userText.trim()) return;
    this.turnId += 1;
    const turnId = this.turnId;
    this.transcript.appendUser(userText);
    this.fsm.transition("thinking");
    this.deps.emit({ type: "agent.thinking" });
    this.currentTurnTraces.llmStartedAt = Date.now();

    const ctrl = this.bargeIn.start();
    const planner = new ResponsePlanner();
    let assembled = "";
    let toolCalls = 0;

    // Bridge LLM deltas into a TTS-friendly async stream of sentence chunks.
    const textQueue: string[] = [];
    let textDone = false;
    let textWaker: (() => void) | null = null;
    const wake = (): void => {
      const w = textWaker;
      textWaker = null;
      if (w) w();
    };
    const textStream = (async function* () {
      while (true) {
        if (textQueue.length) { yield textQueue.shift()!; continue; }
        if (textDone) return;
        await new Promise<void>((r) => (textWaker = r));
      }
    })();

    // Hand the stream to the TTS plugin. The agent could equally call
    // `this.tts.speak("just this")` here to suppress most of the LLM
    // output and selectively voice back only chosen text.
    this.fsm.transition("speaking");
    let firstAudioAt: number | undefined;
    const firstAudioOff = this.tts.onAudioStart(() => { firstAudioAt ??= Date.now(); });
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
          if (chunk) { textQueue.push(chunk + " "); wake(); }
        } else if (ev.type === "tool_call") {
          toolCalls += 1;
          await this.handleToolCall(ev.id, ev.name, ev.arguments);
        } else if (ev.type === "error") {
          this.deps.emit({ type: "error", error: ev.error });
        }
      }
    } finally {
      const tail = planner.flush();
      if (tail) { textQueue.push(tail); wake(); }
      textDone = true;
      wake();
    }

    await ttsTask;
    firstAudioOff();
    this.transcript.appendAssistant(assembled);

    if (!ctrl.signal.aborted) this.fsm.transition("listening");

    this.traces.record({
      sessionId: this.deps.sessionId,
      turnId,
      timings: { ...this.currentTurnTraces, firstAudioAt, doneAt: Date.now() },
      providers: { stt: this.stt.providerName, llm: this.deps.llm.name, tts: this.tts.providerName },
      quality: { interrupted: ctrl.signal.aborted, toolCalls },
    });
    this.currentTurnTraces = {};
  }

  private async handleToolCall(id: string, name: string, args: unknown): Promise<void> {
    const tool = this.deps.tools.get(name);
    if (!tool) {
      this.transcript.appendToolResult(id, { error: `Unknown tool ${name}` });
      return;
    }
    if (tool.definition.requiresConfirmation) {
      this.deps.emit({ type: "tool.call", id, name, arguments: args, requiresConfirmation: true });
      // Confirmation handled in DO; result will be appended when the user confirms.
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

  /** Resolve once TTS has finished speaking and queue is empty. */
  private waitForSpeechDrain(): Promise<void> {
    if (!this.tts.isSpeaking() && this.tts.getQueueLength() === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const off = this.tts.onQueueDrained(() => { off(); resolve(); });
    });
  }
}
