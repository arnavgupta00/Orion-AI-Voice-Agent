/**
 * VoiceAgentRuntime — orchestrates one call.
 *
 *   STT events → TurnStateMachine → LLMProvider → ResponsePlanner → TTSProvider
 *
 * Provider implementations are injected, so this file knows nothing about
 * Deepgram/OpenAI/ElevenLabs specifically. To change *what* the agent does
 * during a turn, this is the file. To change *which* providers run, see
 * `config/providers.ts`.
 */
import type { ServerEvent } from "@voice-agent/shared";
import type { STTEvent, STTProvider } from "../providers/stt/STTProvider.js";
import type { LLMProvider } from "../providers/llm/LLMProvider.js";
import type { TTSProvider } from "../providers/tts/TTSProvider.js";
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
}

export class VoiceAgentRuntime {
  readonly fsm = new TurnStateMachine();
  readonly transcript: TranscriptBuffer;
  readonly bargeIn: BargeInController;
  readonly traces = new TraceLogger();

  private turnId = 0;
  private currentTurnTraces: Record<string, number> = {};

  constructor(private deps: RuntimeDeps) {
    this.transcript = new TranscriptBuffer(deps.systemPrompt);
    this.bargeIn = new BargeInController(this.fsm);

    this.fsm.onChange((s) => deps.emit({ type: "state", state: s }));

    deps.stt.onEvent((ev) => {
      this.handleSTT(ev).catch((e) => deps.emit({ type: "error", error: String(e) }));
    });
  }

  async start(): Promise<void> {
    await this.deps.stt.connect();
    this.fsm.transition("listening");
  }

  async stop(): Promise<void> {
    this.bargeIn.userInterrupt();
    await this.deps.stt.close();
  }

  /** Forward audio frames from the transport into STT. */
  async pushAudio(chunk: ArrayBuffer): Promise<void> {
    await this.deps.stt.sendAudio(chunk);
  }

  userInterrupt(): void {
    this.bargeIn.userInterrupt();
  }

  /** Test hook: simulate a final STT transcript. */
  debugInjectFinal(text: string): void {
    void this.runTurn(text);
  }

  private async handleSTT(ev: STTEvent): Promise<void> {
    switch (ev.type) {
      case "speech_started":
        // NB: Deepgram's `SpeechStarted` is energy-based and fires on
        // ambient noise, keyboard taps, or background voices. Using it as
        // a barge-in trigger causes false interruptions while the agent
        // is speaking. We only use it to flip the IDLE/LISTENING UI to
        // `user_speaking` for the visual; barge-in itself is gated on a
        // *substantive* partial transcript (see `partial` below).
        if (this.fsm.state !== "speaking" && this.fsm.state !== "thinking") {
          this.fsm.transition("user_speaking");
        }
        return;

      case "partial":
        this.deps.emit({ type: "transcript.partial", text: ev.text });
        // Only barge in when we actually transcribed real words — not on
        // energy alone. Two short words or 6+ chars is enough signal that
        // the user is really talking, not just clearing their throat.
        if (this.fsm.state === "speaking" || this.fsm.state === "thinking") {
          const t = ev.text.trim();
          const wordCount = t ? t.split(/\s+/).length : 0;
          if (wordCount >= 2 || t.length >= 6) {
            this.bargeIn.userInterrupt();
          }
        }
        return;

      case "final":
        this.currentTurnTraces.finalTranscriptAt = Date.now();
        this.deps.emit({ type: "transcript.final", text: ev.text });
        await this.runTurn(ev.text);
        return;

      case "utterance_end":
        if (this.fsm.state === "user_speaking") this.fsm.transition("end_of_turn_pending");
        return;

      case "error":
        this.deps.emit({ type: "error", error: ev.error });
        return;
    }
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

    // Accumulate text deltas into a queue we can stream into TTS.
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
        if (textQueue.length) {
          const next = textQueue.shift()!;
          yield next;
          continue;
        }
        if (textDone) return;
        await new Promise<void>((r) => (textWaker = r));
      }
    })();

    // Start TTS in parallel with LLM streaming.
    let firstAudioAt: number | undefined;
    let audioStartEmitted = false;
    const ttsTask = (async () => {
      this.fsm.transition("speaking");
      for await (const ev of this.deps.tts.synthesizeStream({ text: textStream, signal: ctrl.signal })) {
        if (ctrl.signal.aborted) break;
        if (ev.type === "audio") {
          firstAudioAt ??= Date.now();
          if (!audioStartEmitted) {
            audioStartEmitted = true;
            // Parse `audio/l16;rate=24000` -> { mimeType, sampleRate }.
            const m = /rate=(\d+)/.exec(ev.mimeType);
            this.deps.emit({
              type: "agent.audio.start",
              mimeType: ev.mimeType,
              sampleRate: m ? Number(m[1]) : undefined,
            });
          }
          if (this.deps.publishAudio) await this.deps.publishAudio(ev.audio, ev.mimeType);
          // Cheap RMS so the Safari frontend can drive AI-side reactivity
          // without an AnalyserNode on the remote track.
          this.deps.emit({ type: "agent.amplitude", rms: rmsLinear16(ev.audio), t: Date.now() });
        } else if (ev.type === "text_for_browser_speech") {
          // Browser TTS path: tell the client to speak it locally.
          // Use a dedicated event so the client doesn't conflate it with
          // streaming `agent.text.delta` tokens (which would cancel each
          // other in `speechSynthesis`).
          this.deps.emit({ type: "agent.speak", text: ev.text });
        } else if (ev.type === "error") {
          this.deps.emit({ type: "error", error: ev.error });
        }
      }
      if (audioStartEmitted) this.deps.emit({ type: "agent.audio.end" });
    })();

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
          if (chunk) {
            textQueue.push(chunk + " ");
            wake();
          }
        } else if (ev.type === "tool_call") {
          toolCalls += 1;
          await this.handleToolCall(ev.id, ev.name, ev.arguments);
        } else if (ev.type === "error") {
          this.deps.emit({ type: "error", error: ev.error });
        }
      }
    } finally {
      const tail = planner.flush();
      if (tail) {
        textQueue.push(tail);
        wake();
      }
      textDone = true;
      wake();
    }

    await ttsTask.catch(() => {});
    this.transcript.appendAssistant(assembled);

    if (!ctrl.signal.aborted) this.fsm.transition("listening");

    this.traces.record({
      sessionId: this.deps.sessionId,
      turnId,
      timings: { ...this.currentTurnTraces, firstAudioAt, doneAt: Date.now() },
      providers: { stt: this.deps.stt.name, llm: this.deps.llm.name, tts: this.deps.tts.name },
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
      const result = await tool.execute(args, { sessionId: this.deps.sessionId });
      this.transcript.appendToolResult(id, result);
      this.deps.emit({ type: "tool.result", id, result });
    } catch (err) {
      this.transcript.appendToolResult(id, { error: String(err) });
    }
  }
}

/** Quick RMS over Int16 PCM. */
function rmsLinear16(buf: ArrayBuffer): number {
  const view = new Int16Array(buf);
  if (!view.length) return 0;
  let sum = 0;
  for (let i = 0; i < view.length; i++) sum += view[i]! * view[i]!;
  return Math.sqrt(sum / view.length) / 32768;
}
