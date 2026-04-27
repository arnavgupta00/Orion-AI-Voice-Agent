"use client";

/**
 * Globe-first voice UI. The sphere owns the page; controls stay compact:
 * top toolbar for mode/model/bridge, bottom dock for speech, files,
 * activity, and display markdown.
 */
import { useEffect, useRef, useState } from "react";
import { AgentClient } from "@/lib/agent-client";
import { useAgentSession } from "@/lib/use-agent-session";
import VoiceSphere from "@/components/VoiceSphere";
import SpeakingSubtitle from "@/components/SpeakingSubtitle";
import ActivityFeed from "@/components/ActivityFeed";
import FilesSidebar from "@/components/FilesSidebar";
import FileViewerSheet from "@/components/FileViewerSheet";
import { AgentDisplayPanel } from "@/components/AgentDisplayPanel";
import { primeWebSpeech } from "@/lib/tts/web-speech";
import type { ExecutorMode, ReasoningEffort } from "@voice-agent/shared";
import {
  consumeBridgeTokenFromUrl,
  clearBridgeTokenFromStorage,
  getBridgeTokenFromStorage,
  disposeSharedBridge,
} from "@/lib/bridge-client";

const META = import.meta as unknown as { env?: Record<string, string | undefined> };
const WORKER_URL =
  META.env?.VITE_WORKER_URL ||
  META.env?.NEXT_PUBLIC_WORKER_URL ||
  "https://voice-agent-worker.adv-dep-test.workers.dev";

// Workers AI models verified to support native function-calling via the
// AI SDK. Keep this list short — adding non-function-calling models breaks
// the tool path.
const WORKERS_AI_MODELS = [
  { value: "@cf/openai/gpt-oss-20b", label: "GPT-OSS 20B (default)" },
  { value: "@cf/openai/gpt-oss-120b", label: "GPT-OSS 120B" },
  { value: "@cf/qwen/qwen2.5-coder-32b-instruct", label: "Qwen2.5 Coder 32B" },
  { value: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", label: "Llama 3.3 70B (fast)" },
];

// Codex-SDK model identifiers actually accepted by the OpenAI Codex API.
const CODEX_MODELS = [
  { value: "gpt-5.5", label: "GPT-5.5" },
  { value: "gpt-5.4", label: "GPT-5.4" },
  { value: "gpt-5.4-mini", label: "GPT-5.4-Mini" },
  { value: "gpt-5.3-codex", label: "GPT-5.3-Codex" },
  { value: "gpt-5.2", label: "GPT-5.2" },
];

const REASONING: Array<{ value: ReasoningEffort; label: string }> = [
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "extra-high", label: "Extra High" },
];

export default function AgentPanel() {
  const [running, setRunning] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [muted, setMutedState] = useState(false);
  const clientRef = useRef<AgentClient | null>(null);
  const { state, error, bridge } = useAgentSession();
  const [pairedToast, setPairedToast] = useState<string | null>(null);
  const [hasBridgeToken, setHasBridgeToken] = useState(false);
  type SessionInfo = { sessionId: string; controlWsUrl: string; rtkAuthToken: string; meetingId: string };
  const [sessionInfo, setSessionInfo] = useState<SessionInfo | null>(null);
  const [showInfo, setShowInfo] = useState(false);
  const infoRef = useRef<HTMLDivElement>(null);
  const [executorMode, setExecutorMode] = useStoredState<ExecutorMode>(
    "voiceAgentExecutorMode",
    "llm",
    (v): v is ExecutorMode => v === "llm" || v === "codex" || v === "claude",
  );
  const [cloudModel, setCloudModel] = useStoredState(
    "voiceAgentCloudModel",
    WORKERS_AI_MODELS[0]!.value,
  );
  const [cloudReasoning, setCloudReasoning] = useStoredState<ReasoningEffort>(
    "voiceAgentCloudReasoning",
    "auto",
    isReasoning,
  );
  const [codexModel, setCodexModel] = useStoredState<string>(
    "voiceAgentCodexModel",
    "gpt-5.4-mini",
  );
  const [codexReasoning, setCodexReasoning] = useStoredState<ReasoningEffort>(
    "voiceAgentCodexReasoning",
    "low",
    isReasoning,
  );
  const [headerCollapsed, setHeaderCollapsed] = useStoredState<"0" | "1">(
    "voiceAgentHeaderCollapsed",
    "0",
    (v): v is "0" | "1" => v === "0" || v === "1",
  );
  const isCollapsed = headerCollapsed === "1";

  useEffect(() => {
    if (!showInfo) return;
    const handler = (e: MouseEvent) => {
      if (infoRef.current && !infoRef.current.contains(e.target as Node)) setShowInfo(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [showInfo]);

  useEffect(() => {
    const captured = consumeBridgeTokenFromUrl();
    setHasBridgeToken(captured !== null || getBridgeTokenFromStorage() !== null);
    if (captured) {
      setPairedToast("Local bridge paired");
      const timeout = window.setTimeout(() => setPairedToast(null), 4500);
      return () => {
        window.clearTimeout(timeout);
        void clientRef.current?.stop();
      };
    }
    return () => {
      void clientRef.current?.stop();
    };
  }, []);

  const unpair = () => {
    clearBridgeTokenFromStorage();
    disposeSharedBridge();
    setHasBridgeToken(false);
    setPairedToast("Local bridge unpaired.");
    window.setTimeout(() => setPairedToast(null), 3000);
  };

  const start = async () => {
    setStartError(null);
    setConnecting(true);
    primeWebSpeech();
    try {
      const client = new AgentClient({
        workerBaseUrl: WORKER_URL,
        executorMode,
        cloudModel,
        cloudReasoning,
        codexModel,
        codexReasoning,
      });
      clientRef.current = client;
      await client.start();
      setSessionInfo(client.sessionInfo);
      setRunning(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setStartError(msg);
      console.error("[AgentPanel] start failed:", err);
    } finally {
      setConnecting(false);
    }
  };

  const stop = async () => {
    await clientRef.current?.stop();
    clientRef.current = null;
    setRunning(false);
    setSessionInfo(null);
    setMutedState(false);
  };

  const toggleMute = () => {
    const next = !muted;
    clientRef.current?.setMuted(next);
    setMutedState(next);
  };

  /** Interrupt the AI's current turn and ensure mic is live so the user can speak immediately. */
  const takeTurn = () => {
    clientRef.current?.interrupt();
    if (muted) {
      clientRef.current?.setMuted(false);
      setMutedState(false);
    }
  };

  const controlsDisabled = running || connecting;

  return (
    <div className="relative h-screen w-screen overflow-hidden bg-[#05080f] text-white">
      <div className="absolute inset-0 z-0">
        <VoiceSphere />
      </div>

      <header className="pointer-events-none fixed inset-x-0 top-0 z-30 flex justify-center px-4 pt-4 sm:px-6">
        <div className="pointer-events-auto flex w-fit max-w-6xl items-center justify-between gap-3 rounded-lg border border-white/10 bg-[#05080f]/45 px-3 py-2 shadow-[0_12px_40px_rgba(0,0,0,.25)] backdrop-blur-sm transition-[width] duration-300">
          {/* Left: title + horizontally-sliding controls */}
          <div className="flex min-w-0 items-center gap-3 overflow-hidden">
            <span className="shrink-0 text-xs uppercase tracking-[0.3em] text-white/50">Orion</span>
            <div
              className={`flex items-center gap-3 overflow-hidden transition-[max-width,max-height,opacity] duration-300 ${
                isCollapsed ? "max-w-0 max-h-0 opacity-0" : "max-w-[800px] max-h-[80px] opacity-100"
              }`}
            >
              <ExecutorToggle
                value={executorMode}
                onChange={setExecutorMode}
                hasBridge={hasBridgeToken}
                disabled={controlsDisabled}
              />
              <ModelControls
                executorMode={executorMode}
                disabled={controlsDisabled}
                cloudModel={cloudModel}
                cloudReasoning={cloudReasoning}
                codexModel={codexModel}
                codexReasoning={codexReasoning}
                setCloudModel={setCloudModel}
                setCloudReasoning={setCloudReasoning}
                setCodexModel={setCodexModel}
                setCodexReasoning={setCodexReasoning}
              />
            </div>
          </div>

          {/* Right: status pills + action buttons */}
          <div className="flex shrink-0 items-center gap-2">
            <StatePill state={connecting ? "connecting" : state} />
            {hasBridgeToken && <BridgePill bridge={bridge} />}
            {hasBridgeToken && (
              <button
                onClick={unpair}
                className="rounded-md border border-white/10 bg-white/[0.035] px-2.5 py-1.5 text-[11px] uppercase tracking-wider text-white/55 transition hover:bg-white/[0.08] hover:text-white/80"
                title="Forget bridge token"
              >
                Unpair
              </button>
            )}
            {/* Info popover */}
            <div className="relative" ref={infoRef}>
              <button
                onClick={() => setShowInfo((v) => !v)}
                title="Session info & tokens"
                className={`rounded-md border border-white/10 p-1.5 transition hover:bg-white/[0.08] hover:text-white/70 ${showInfo ? "bg-white/[0.08] text-white/70" : "bg-white/[0.035] text-white/40"}`}
              >
                <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="12" cy="12" r="10" />
                  <path d="M12 16v-4M12 8h.01" />
                </svg>
              </button>
              {showInfo && (
                <InfoPopover
                  workerUrl={WORKER_URL}
                  executorMode={executorMode}
                  cloudModel={cloudModel}
                  codexModel={codexModel}
                  sessionInfo={sessionInfo}
                />
              )}
            </div>
            {/* Horizontal collapse toggle */}
            <button
              onClick={() => setHeaderCollapsed(isCollapsed ? "0" : "1")}
              title={isCollapsed ? "Expand settings" : "Collapse settings"}
              className="rounded-md border border-white/10 bg-white/[0.035] p-1.5 text-white/40 transition hover:bg-white/[0.08] hover:text-white/70"
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                className={`transition-transform duration-300 ${isCollapsed ? "" : "rotate-180"}`}
              >
                {/* chevron-right: shows > when collapsed (expand), < when expanded (collapse) */}
                <polyline points="9 18 15 12 9 6" />
              </svg>
            </button>
          </div>
        </div>
      </header>

      {pairedToast && (
        <div className="pointer-events-none absolute inset-x-0 top-20 z-30 flex justify-center">
          <div className="rounded-lg border border-emerald-300/25 bg-emerald-500/15 px-4 py-2 text-xs text-emerald-100 shadow-xl backdrop-blur-sm">
            {pairedToast}
          </div>
        </div>
      )}

      <div className="pointer-events-none fixed inset-x-0 bottom-0 z-20 px-4 pb-5 pt-20 bg-gradient-to-t from-[#05080f]/85 via-[#05080f]/35 to-transparent">
        <div className="mx-auto flex max-w-3xl flex-col items-center gap-2">
          <ActivityFeed />
          <AgentDisplayPanel />
          <FilesSidebar />

          {running && (
            <div className="pointer-events-auto flex items-center gap-1 rounded-xl border border-white/10 bg-[#07111d]/55 p-1.5 shadow-[0_12px_32px_rgba(0,0,0,0.28)] backdrop-blur-sm">
              {/* Mic mute toggle */}
              <button
                onClick={toggleMute}
                title={muted ? "Unmute microphone" : "Mute microphone"}
                className={`flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs transition ${
                  muted
                    ? "bg-rose-400/20 text-rose-200 hover:bg-rose-400/30"
                    : "text-white/70 hover:bg-white/[0.08] hover:text-white"
                }`}
              >
                {muted ? (
                  <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <line x1="1" y1="1" x2="23" y2="23" />
                    <path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6" />
                    <path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2a7 7 0 0 1-.11 1.23" />
                    <line x1="12" y1="19" x2="12" y2="23" />
                    <line x1="8" y1="23" x2="16" y2="23" />
                  </svg>
                ) : (
                  <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z" />
                    <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                    <line x1="12" y1="19" x2="12" y2="23" />
                    <line x1="8" y1="23" x2="16" y2="23" />
                  </svg>
                )}
                <span>{muted ? "Muted" : "Mic"}</span>
              </button>

              <div className="h-4 w-px bg-white/10" />

              {/* My Turn — interrupt AI and unmute mic */}
              <button
                onClick={takeTurn}
                title="End AI turn and take the mic"
                className={`flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium transition ${
                  state === "thinking" || state === "speaking"
                    ? "bg-indigo-500/25 text-indigo-200 hover:bg-indigo-500/40 ring-1 ring-indigo-400/30"
                    : "text-white/60 hover:bg-white/[0.08] hover:text-white"
                }`}
              >
                <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z" />
                  <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                  <line x1="12" y1="19" x2="12" y2="23" />
                  <line x1="8" y1="23" x2="16" y2="23" />
                </svg>
                <span>My Turn</span>
              </button>

              <div className="h-4 w-px bg-white/10" />

              {/* End session */}
              <button
                onClick={stop}
                title="End session"
                className="flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs text-rose-100/85 transition bg-rose-400/10 hover:bg-rose-400/25"
              >
                <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M18.36 6.64A9 9 0 1 1 5.64 19.36" />
                  <line x1="12" y1="2" x2="12" y2="12" />
                </svg>
                <span>End</span>
              </button>
            </div>
          )}

          {connecting && (
            <div className="pointer-events-auto flex items-center gap-3 rounded-lg border border-cyan-300/25 bg-cyan-400/10 px-4 py-2 text-sm tracking-wide text-cyan-100 shadow-xl backdrop-blur-sm">
              <Spinner />
              <span>Connecting...</span>
            </div>
          )}

          {!running && !connecting && (
            <button
              onClick={start}
              className="pointer-events-auto flex items-center gap-2.5 rounded-xl border border-white/15 bg-white/[0.055] px-7 py-3 text-sm tracking-wide text-white/90 shadow-[0_14px_40px_rgba(0,0,0,0.3)] backdrop-blur-sm transition hover:border-white/30 hover:bg-white/[0.09]"
            >
              <svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z" />
                <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                <line x1="12" y1="19" x2="12" y2="23" />
                <line x1="8" y1="23" x2="16" y2="23" />
              </svg>
              Tap to talk
            </button>
          )}

          <SpeakingSubtitle />

          {startError && (
            <div className="pointer-events-auto max-w-sm rounded-lg border border-rose-400/20 bg-rose-950/45 px-4 py-3 text-center text-xs text-rose-200 shadow-xl backdrop-blur-sm">
              {startError.includes("Permission") || startError.includes("NotAllowed")
                ? "Microphone access denied. Allow mic in your browser then try again."
                : startError}
            </div>
          )}

          {error && (
            <div className="pointer-events-auto rounded-lg border border-rose-400/20 bg-rose-950/40 px-3 py-2 text-xs text-rose-200 shadow-xl backdrop-blur-sm">
              {error}
            </div>
          )}
        </div>
      </div>

      <FileViewerSheet />

      {/* Watermark */}
      <div className="pointer-events-none fixed bottom-3 right-4 z-10 text-[10px] tracking-widest text-white/20 uppercase select-none">
        developed by Arnav
      </div>
    </div>
  );
}

function ExecutorToggle({
  value,
  onChange,
  hasBridge,
  disabled,
}: {
  value: ExecutorMode;
  onChange: (m: ExecutorMode) => void;
  hasBridge: boolean;
  disabled: boolean;
}) {
  const opts = [
    { id: "llm" as const, label: "Cloud LLM" },
    { id: "codex" as const, label: "Codex" },
  ];
  return (
    <div className="flex items-center gap-1 rounded-lg border border-white/10 bg-[#07111d]/65 p-1">
      {opts.map((opt) => {
        const active = value === opt.id;
        const needsBridge = opt.id === "codex" && !hasBridge;
        return (
          <button
            key={opt.id}
            disabled={disabled}
            onClick={() => onChange(opt.id)}
            title={
              needsBridge
                ? "Pair the local bridge to route to Codex."
                : opt.id === "codex"
                  ? "Run turns through local Codex."
                  : "Use the worker cloud LLM."
            }
            className={`rounded-md px-2.5 py-1.5 text-[11px] uppercase tracking-wider transition ${
              active
                ? "bg-white/14 text-white"
                : disabled
                  ? "cursor-not-allowed text-white/25"
                  : "text-white/55 hover:bg-white/[0.06] hover:text-white/85"
            }`}
          >
            {opt.label}
            {needsBridge && <span className="ml-1.5 inline-block h-1.5 w-1.5 rounded-full bg-amber-300/80" />}
          </button>
        );
      })}
    </div>
  );
}

function ModelControls({
  executorMode,
  disabled,
  cloudModel,
  cloudReasoning,
  codexModel,
  codexReasoning,
  setCloudModel,
  setCloudReasoning,
  setCodexModel,
  setCodexReasoning,
}: {
  executorMode: ExecutorMode;
  disabled: boolean;
  cloudModel: string;
  cloudReasoning: ReasoningEffort;
  codexModel: string;
  codexReasoning: ReasoningEffort;
  setCloudModel: (v: string) => void;
  setCloudReasoning: (v: ReasoningEffort) => void;
  setCodexModel: (v: string) => void;
  setCodexReasoning: (v: ReasoningEffort) => void;
}) {
  const isCodex = executorMode === "codex";
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <LabeledSelect
        label="Model"
        value={isCodex ? codexModel : cloudModel}
        onChange={isCodex ? setCodexModel : setCloudModel}
        options={isCodex ? CODEX_MODELS : WORKERS_AI_MODELS}
        disabled={disabled}
      />
      <LabeledSelect
        label="Reasoning"
        value={isCodex ? codexReasoning : cloudReasoning}
        onChange={(v) => (isCodex ? setCodexReasoning(v as ReasoningEffort) : setCloudReasoning(v as ReasoningEffort))}
        options={REASONING}
        disabled={disabled}
      />
    </div>
  );
}

function LabeledSelect<T extends string>({
  label,
  value,
  onChange,
  options,
  disabled,
}: {
  label: string;
  value: T;
  onChange: (v: T) => void;
  options: Array<{ value: T; label: string }>;
  disabled: boolean;
}) {
  return (
    <label className="flex items-center gap-1 rounded-lg border border-white/10 bg-[#07111d]/65 px-2 py-1 text-[10px] uppercase tracking-[0.16em] text-white/35">
      <span className="hidden sm:inline">{label}</span>
      <select
        value={value}
        onChange={(e) => onChange(e.currentTarget.value as T)}
        disabled={disabled}
        className="max-w-44 rounded-md border border-white/10 bg-[#07111d]/80 px-2.5 py-1.5 text-xs normal-case tracking-normal text-white/80 outline-none transition focus:border-cyan-300/40 disabled:text-white/30"
      >
        {options.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {opt.label}
          </option>
        ))}
      </select>
    </label>
  );
}

function Spinner() {
  return (
    <span
      className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-[1.5px] border-cyan-200/30 border-t-cyan-200"
      aria-hidden
    />
  );
}

function BridgePill({ bridge }: { bridge: import("@/lib/bridge-client").BridgeStatus | null }) {
  const kind = bridge?.kind ?? "disconnected";
  const styles: Record<string, string> = {
    connected: "bg-emerald-400/10 text-emerald-200 border-emerald-300/30",
    connecting: "bg-cyan-400/10 text-cyan-100 border-cyan-300/30",
    disconnected: "bg-white/[0.035] text-white/45 border-white/10",
    auth_failed: "bg-rose-400/15 text-rose-200 border-rose-400/40",
    error: "bg-rose-400/15 text-rose-200 border-rose-400/40",
  };
  const label: Record<string, string> = {
    connected: "Bridge OK",
    connecting: "Bridge...",
    disconnected: "Bridge off",
    auth_failed: "Bridge auth",
    error: "Bridge error",
  };
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-[11px] uppercase tracking-wider ${styles[kind] ?? styles.disconnected}`}
      title={
        bridge?.kind === "connected"
          ? `Allowed roots: ${bridge.allowedRoots.join(", ")}`
          : bridge?.kind === "auth_failed" || bridge?.kind === "error"
            ? bridge.kind === "auth_failed"
              ? bridge.reason
              : bridge.error
            : undefined
      }
    >
      {label[kind] ?? kind}
    </span>
  );
}

function StatePill({ state }: { state: string }) {
  const styles: Record<string, string> = {
    idle: "bg-white/[0.035] text-white/50 border-white/10",
    connecting: "bg-cyan-400/10 text-cyan-100 border-cyan-300/30",
    listening: "bg-cyan-400/10 text-cyan-200 border-cyan-300/30",
    user_speaking: "bg-cyan-400/15 text-cyan-100 border-cyan-300/40",
    end_of_turn_pending: "bg-cyan-400/10 text-cyan-100 border-cyan-300/30",
    thinking: "bg-violet-400/10 text-violet-200 border-violet-300/30",
    speaking: "bg-amber-400/15 text-amber-100 border-amber-300/40",
    interrupted: "bg-rose-400/10 text-rose-200 border-rose-300/30",
    error: "bg-rose-400/15 text-rose-200 border-rose-400/40",
  };
  const label: Record<string, string> = {
    idle: "Idle",
    connecting: "Connecting",
    listening: "Listening",
    user_speaking: "Hearing you",
    end_of_turn_pending: "...",
    thinking: "Thinking",
    speaking: "Speaking",
    interrupted: "Interrupted",
    error: "Error",
  };
  return (
    <span
      className={`inline-flex items-center gap-2 rounded-md border px-2.5 py-1.5 text-[11px] uppercase tracking-wider ${styles[state] ?? styles.idle}`}
    >
      {state === "connecting" && <Spinner />}
      {label[state] ?? state}
    </span>
  );
}

function useStoredState<T extends string>(
  key: string,
  fallback: T,
  isValid?: (v: string) => v is T,
): [T, (v: T) => void] {
  const [value, setValue] = useState<T>(() => {
    if (typeof window === "undefined") return fallback;
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    return isValid ? (isValid(raw) ? raw : fallback) : (raw as T);
  });
  const update = (v: T) => {
    setValue(v);
    if (typeof window !== "undefined") window.localStorage.setItem(key, v);
  };
  return [value, update];
}

function isReasoning(v: string): v is ReasoningEffort {
  return v === "auto" || v === "minimal" || v === "low" || v === "medium" || v === "high";
}

// ── Info popover ───────────────────────────────────────────────────────────────

function InfoPopover({
  workerUrl,
  executorMode,
  cloudModel,
  codexModel,
  sessionInfo,
}: {
  workerUrl: string;
  executorMode: string;
  cloudModel: string;
  codexModel: string;
  sessionInfo: { sessionId: string; controlWsUrl: string; rtkAuthToken: string; meetingId: string } | null;
}) {
  const model = executorMode === "codex" ? codexModel : cloudModel;
  return (
    <div className="absolute right-0 top-full z-50 mt-2 w-80 rounded-lg border border-white/10 bg-[#07111d]/95 p-3 shadow-[0_16px_48px_rgba(0,0,0,0.5)] backdrop-blur-md">
      {/* Config */}
      <p className="mb-2 text-[10px] uppercase tracking-[0.18em] text-white/30">Config</p>
      <InfoRow label="Worker" value={workerUrl} mono />
      <InfoRow label="Executor" value={executorMode} />
      <InfoRow label="Model" value={model} mono />
      <InfoRow label="Web Search" value="Brave Search (server-side)" />

      {/* Session tokens */}
      <p className="mb-2 mt-3 text-[10px] uppercase tracking-[0.18em] text-white/30">
        Session {sessionInfo ? "" : <span className="text-white/20">· not active</span>}
      </p>
      {sessionInfo ? (
        <>
          <InfoRow label="Session ID" value={sessionInfo.sessionId} mono blurred />
          <InfoRow label="Meeting ID" value={sessionInfo.meetingId} mono blurred />
          <InfoRow label="RTK Token" value={sessionInfo.rtkAuthToken} mono blurred />
          <InfoRow label="Control WS" value={sessionInfo.controlWsUrl} mono blurred />
        </>
      ) : (
        <p className="text-[11px] text-white/25">Start a session to see tokens.</p>
      )}
    </div>
  );
}

function InfoRow({
  label,
  value,
  mono,
  blurred,
}: {
  label: string;
  value: string;
  mono?: boolean;
  blurred?: boolean;
}) {
  const [revealed, setRevealed] = useState(false);
  return (
    <div className="flex items-start gap-2 py-0.5">
      <span className="w-20 shrink-0 text-[11px] text-white/35">{label}</span>
      <span
        onClick={() => blurred && setRevealed((v) => !v)}
        title={blurred ? (revealed ? "Click to hide" : "Click to reveal") : undefined}
        className={`min-w-0 break-all text-[11px] transition-[filter] duration-200 ${mono ? "font-mono" : ""} ${
          blurred && !revealed
            ? "cursor-pointer select-none text-white/60 blur-sm hover:blur-[3px]"
            : "cursor-pointer text-white/75"
        }`}
      >
        {value || "—"}
      </span>
    </div>
  );
}
