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
import type { LLMProvider, LLMToolCall } from "../providers/llm/LLMProvider.js";
import type { TTSProvider } from "../providers/tts/TTSProvider.js";
import type { ToolRegistry } from "../tools/ToolRegistry.js";
import { SttPlugin } from "../providers/stt/SttPlugin.js";
import { TtsPlugin } from "../providers/tts/TtsPlugin.js";
import { TranscriptBuffer } from "./TranscriptBuffer.js";
import { VoiceStreamSplitter } from "./VoiceStreamSplitter.js";
import { stripMarkdownForSpeech } from "@voice-agent/shared";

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
  /** Affects post-utterance debounce: codex needs more pause to avoid mid-sentence triggers. */
  executorMode?: "llm" | "codex" | "claude";
}

/** Phrases that always end the call, no matter what the LLM decides to do. */
const GOODBYE_RE = /\b(good ?bye|bye(?: ?bye)?|hang ?up|end (?:the )?(?:call|session)|stop the call|that'?s all|we(?:'re| are) done|i'?m done|talk to you later|see ?ya|catch you later)\b/i;

/** Wake word — the agent only reacts to utterances that contain it OR
 *  that arrive within {@link GRACE_WINDOW_MS} after its previous reply. */
const AGENT_NAME = "Orion";
const WAKE_RE = /\b(?:hey\s+|okay\s+|ok\s+)?orion\b[\s,.!?-]*/i;
/** How long after the agent's last response the user can speak freely without re-saying the name. */
const GRACE_WINDOW_MS = 15_000;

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
  /** Until this timestamp the user can speak without re-saying the wake word. */
  private awakeUntil = 0;
  /** Pending debounced turn — cancellable if user keeps talking. */
  private pendingTurn: { text: string; timer: ReturnType<typeof setTimeout> } | null = null;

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
      this.handleAcceptedFinal(text);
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
    // Bypass wake-word + debounce for debug — always run immediately.
    this.awakeUntil = Date.now() + GRACE_WINDOW_MS;
    void this.runTurn(text);
  }

  // ── wake word + debounce ──────────────────────────────────────────────────

  /**
   * Decide whether an accepted-final transcript should trigger the LLM.
   * Rules:
   *   • If text contains the wake word → trigger (strip wake word from prompt).
   *     If the agent is currently speaking/thinking, that's an explicit interrupt.
   *   • Else if we're inside the grace window after the agent's last reply → trigger.
   *   • Else → ignore the utterance (UI still shows the transcript).
   * After deciding to trigger, debounce briefly so a brief pause doesn't fire
   * before the user finishes their thought. Codex gets a longer debounce.
   */
  private handleAcceptedFinal(text: string): void {
    const isCodex = this.deps.executorMode === "codex" || this.deps.executorMode === "claude";
    const hasWake = WAKE_RE.test(text);
    const inGrace = Date.now() < this.awakeUntil;
    const isBusy = this._state === "speaking" || this._state === "thinking";

    let prompt = text;

    if (isCodex) {
      // Codex/Claude mode: no wake-word gate — always respond.
      // Strip the wake word if it happens to be present (convenience).
      if (hasWake) {
        prompt = text.replace(new RegExp(WAKE_RE.source, "gi"), "").trim();
      }
      if (!prompt) prompt = "Hi.";
      // Still allow barge-in: if agent is speaking/thinking and user talks, interrupt.
      if (isBusy) this.userInterrupt();
    } else {
      // Cloud LLM mode: wake-word required outside the grace window.
      if (hasWake) {
        prompt = text.replace(new RegExp(WAKE_RE.source, "gi"), "").trim();
      }
      if (!hasWake && isBusy) return;
      if (!hasWake && !inGrace) return;
      if (!prompt) prompt = "Hi.";
      if (hasWake && isBusy) this.userInterrupt();
    }

    // Coalesce rapid utterances: cancel any pending debounced run.
    if (this.pendingTurn) {
      clearTimeout(this.pendingTurn.timer);
      // Concatenate so we don't lose what was already queued.
      prompt = `${this.pendingTurn.text} ${prompt}`.trim();
    }

    const debounceMs = this.deps.executorMode === "codex" ? 1800 : 800;
    const timer = setTimeout(() => {
      this.pendingTurn = null;
      void this.runTurn(prompt).catch((e) =>
        this.deps.emit({ type: "error", error: String(e) }),
      );
    }, debounceMs);
    this.pendingTurn = { text: prompt, timer };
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

    // Splitter is only used for the legacy `<speak>/<display>` prompt path
    // (older Codex/remote-agent flows). New cloud LLM prompt is single-channel
    // — text deltas go straight to TTS.
    const useSplitter = false;

    // (no inline parser — AI SDK provider emits native tool_call events)

    // Speech pipeline — TTS task spans the whole turn (multiple LLM
    // iterations push into the same queue).
    const planner = new SentencePlanner();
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
    const enqueueSpeak = (text: string): void => {
      const clean = stripMarkdownForSpeech(text);
      if (!clean) return;
      // Drop deltas that look like leaked JSON tool-call args (e.g.
      // `{"reason":"user said goodbye"}`). Open-weight models sometimes
      // emit the tool's argument object as text. We never want to speak
      // raw JSON.
      if (/^\s*[{[]/.test(clean) || /^\s*"\w+"\s*:/.test(clean)) return;
      this.deps.emit({ type: "agent.text.delta", text: clean });
      const c = planner.push(clean);
      if (c) { queue.push(c + " "); wake(); }
    };

    this.setState("speaking");
    let firstAudioAt: number | undefined;
    const offFirst = this.tts.onAudioStart(() => { firstAudioAt ??= Date.now(); });
    const ttsTask = this.tts.speakStream(textStream).catch(() => {/* cancelled */});

    const MAX_ITERATIONS = 2;
    let iteration = 0;
    let totalToolCalls = 0;
    let lastError: string | null = null;
    /** Circuit breaker — if the model repeats the same tool call, bail. */
    let lastToolKey: string | null = null;
    /** Total speakable chars produced across all iterations. */
    let totalSpokenChars = 0;

    try {
      while (iteration < MAX_ITERATIONS && !ctrl.signal.aborted) {
        iteration++;
        const splitter = useSplitter ? new VoiceStreamSplitter() : null;

        // Per-iteration accumulators.
        let assistantText = "";          // raw text the model produced
        let displayMarkdown = "";        // <display> block content (legacy)
        const pendingCalls: Array<{ id: string; name: string; arguments: unknown }> = [];

        const handleTextChunk = (text: string): void => {
          if (!text) return;
          assistantText += text;
          totalSpokenChars += text.length;
          if (splitter) {
            const speakChunk = splitter.push(text);
            if (speakChunk) enqueueSpeak(speakChunk);
          } else {
            enqueueSpeak(text);
          }
        };

        try {
          for await (const ev of this.deps.llm.streamResponse({
            messages: this.transcript.messages(),
            tools: this.deps.tools.list(),
            signal: ctrl.signal,
          })) {
            if (ctrl.signal.aborted) break;
            if (ev.type === "text_delta") {
              handleTextChunk(ev.text);
            } else if (ev.type === "tool_call") {
              pendingCalls.push({ id: ev.id, name: ev.name, arguments: ev.arguments });
            } else if (ev.type === "error") {
              lastError = ev.error;
              this.deps.emit({ type: "error", error: ev.error });
            }
          }
        } finally {
          if (splitter) {
            const { speakRest, display } = splitter.flush();
            if (speakRest) enqueueSpeak(speakRest);
            if (display) displayMarkdown = display;
          }
        }

        // Emit display panel once per iteration if we have one (legacy).
        if (displayMarkdown) {
          this.deps.emit({ type: "agent.display", markdown: displayMarkdown });
        }

        // Persist this iteration's assistant turn (text + any tool calls).
        const llmToolCalls: LLMToolCall[] = pendingCalls.map((c) => ({
          id: c.id,
          name: c.name,
          arguments: typeof c.arguments === "string" ? c.arguments : JSON.stringify(c.arguments ?? {}),
        }));
        this.transcript.appendAssistantWithToolCalls(assistantText, llmToolCalls);

        // No tool calls → final answer reached, exit loop.
        if (pendingCalls.length === 0) break;

        // Circuit breaker: if all calls in this iteration are identical to
        // the previous iteration's calls, stop the loop instead of looping.
        const thisKey = pendingCalls
          .map((c) => `${c.name}:${JSON.stringify(c.arguments ?? {})}`)
          .sort()
          .join("|");
        if (lastToolKey === thisKey) {
          lastError = "repeated identical tool call — aborting loop";
          this.deps.emit({ type: "error", error: lastError });
          break;
        }
        lastToolKey = thisKey;

        // Execute tool calls sequentially, recording each result.
        totalToolCalls += pendingCalls.length;
        for (const call of pendingCalls) {
          if (ctrl.signal.aborted) break;
          await this.executeAndRecordTool(call.id, call.name, call.arguments);
        }
      }

      // Forced-synthesis fallback: tools ran but model never spoke.
      // Do one more LLM call with NO tools and a strong "answer now"
      // instruction so the user always gets a spoken reply.
      if (totalToolCalls > 0 && totalSpokenChars === 0 && !ctrl.signal.aborted) {
        this.transcript.appendUser(
          "Now reply to the original question in ONE short spoken sentence using the tool results above. Plain English only — no JSON, no URLs, no markdown.",
        );
        let synthText = "";
        try {
          for await (const ev of this.deps.llm.streamResponse({
            messages: this.transcript.messages(),
            tools: [], // no tools — force a text answer
            signal: ctrl.signal,
          })) {
            if (ctrl.signal.aborted) break;
            if (ev.type === "text_delta") {
              synthText += ev.text;
              enqueueSpeak(ev.text);
            } else if (ev.type === "error") {
              lastError = ev.error;
            }
          }
        } catch (e) {
          lastError = String(e);
        }
        if (synthText) {
          this.transcript.appendAssistantWithToolCalls(synthText, []);
        } else {
          enqueueSpeak("I couldn't find a clear answer for that.");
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

    if (!ctrl.signal.aborted) {
      this.setState("listening");
      // Open the grace window: user can keep talking without re-saying the wake word.
      this.awakeUntil = Date.now() + GRACE_WINDOW_MS;
    }

    console.log("[trace]", JSON.stringify({
      sessionId: this.deps.sessionId, turnId,
      timings: { llmStartedAt, firstAudioAt, doneAt: Date.now() },
      providers: { stt: this.stt.providerName, llm: this.deps.llm.name, tts: this.tts.providerName },
      quality: { interrupted: ctrl.signal.aborted, toolCalls: totalToolCalls, iterations: iteration, error: lastError },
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

  /**
   * Execute a tool and append its result to the transcript so the next LLM
   * iteration can read it. Emits tool.call / tool.result events for the UI.
   */
  private async executeAndRecordTool(id: string, name: string, args: unknown): Promise<void> {
    const tool = this.deps.tools.get(name);
    if (!tool) {
      this.deps.emit({ type: "tool.call", id, name, arguments: args, requiresConfirmation: false });
      const err = { error: `Unknown tool ${name}` };
      this.transcript.appendToolResult(id, err);
      this.deps.emit({ type: "tool.result", id, result: err });
      this.deps.emit({
        type: "agent.activity",
        activity: { kind: "tool", tool: name, status: "failed", detail: "unknown tool", ts: Date.now() },
      });
      return;
    }
    this.deps.emit({ type: "tool.call", id, name, arguments: args, requiresConfirmation: false });
    this.deps.emit({
      type: "agent.activity",
      activity: { kind: "tool", tool: name, status: "started", detail: summarizeArgs(args), ts: Date.now() },
    });
    if (tool.definition.requiresConfirmation) {
      // Confirmation flow not yet wired — auto-decline and record so the
      // model can react instead of hanging the loop.
      const declined = { error: `Tool ${name} requires user confirmation (not implemented)` };
      this.transcript.appendToolResult(id, declined);
      this.deps.emit({ type: "tool.result", id, result: declined });
      this.deps.emit({
        type: "agent.activity",
        activity: { kind: "tool", tool: name, status: "failed", detail: "requires confirmation", ts: Date.now() },
      });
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
      this.deps.emit({
        type: "agent.activity",
        activity: { kind: "tool", tool: name, status: "completed", output: summarizeResult(result), ts: Date.now() },
      });
    } catch (err) {
      const errResult = { error: String(err) };
      this.transcript.appendToolResult(id, errResult);
      this.deps.emit({ type: "tool.result", id, result: errResult });
      this.deps.emit({
        type: "agent.activity",
        activity: { kind: "tool", tool: name, status: "failed", detail: String(err), ts: Date.now() },
      });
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

// ── activity helpers ────────────────────────────────────────────────────────
function summarizeArgs(args: unknown): string {
  try {
    const obj = typeof args === "string" ? JSON.parse(args) : args;
    if (obj && typeof obj === "object") {
      const o = obj as Record<string, unknown>;
      if (typeof o.url === "string") {
        const method = typeof o.method === "string" ? o.method : "GET";
        return `${method} ${o.url}`;
      }
      const json = JSON.stringify(o);
      return json.length > 120 ? json.slice(0, 117) + "..." : json;
    }
  } catch { /* fall through */ }
  const s = String(args ?? "");
  return s.length > 120 ? s.slice(0, 117) + "..." : s;
}

function summarizeResult(result: unknown): string {
  try {
    if (result && typeof result === "object") {
      const r = result as Record<string, unknown>;
      if (typeof r.status === "number" && typeof r.url === "string") {
        return `${r.status} · ${r.url}`;
      }
    }
    const s = typeof result === "string" ? result : JSON.stringify(result);
    return s.length > 200 ? s.slice(0, 197) + "..." : s;
  } catch {
    return String(result);
  }
}
