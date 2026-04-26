"use client";

/**
 * Voice agent UI. Two distinct regions:
 *   - Top: dedicated sphere panel (the orb has its own bounded canvas)
 *   - Bottom: info card with state pill, transcript, controls
 *
 * "Connecting…" loading state is driven by a local boolean since SFU
 * negotiation (connect → pull → renegotiate) can take 5–7s and the
 * server may not emit any state event during that window.
 */
import { useEffect, useRef, useState } from "react";
import { AgentClient } from "@/lib/agent-client";
import { useAgentSession } from "@/lib/use-agent-session";
import VoiceSphere from "@/components/VoiceSphere";
import { primeWebSpeech } from "@/lib/tts/web-speech";
import {
  consumeBridgeTokenFromUrl,
  clearBridgeTokenFromStorage,
  getBridgeTokenFromStorage,
} from "@/lib/bridge-client";

const META = import.meta as unknown as { env?: Record<string, string | undefined> };
const WORKER_URL =
  META.env?.VITE_WORKER_URL ||
  META.env?.NEXT_PUBLIC_WORKER_URL ||
  "https://voice-agent-worker.adv-dep-test.workers.dev";

export default function AgentPanel() {
  const [running, setRunning] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const clientRef = useRef<AgentClient | null>(null);
  const { state, partial, finalLines, error, bridge } = useAgentSession();
  const [pairedToast, setPairedToast] = useState<string | null>(null);
  const [hasBridgeToken, setHasBridgeToken] = useState(false);

  useEffect(() => {
    // One-click pairing: ?bridgeToken=… in URL → persist + strip param.
    const captured = consumeBridgeTokenFromUrl();
    setHasBridgeToken(captured !== null || getBridgeTokenFromStorage() !== null);
    if (captured) {
      setPairedToast("Local bridge paired ✓ Reload pending operations to use Codex.");
      const t = window.setTimeout(() => setPairedToast(null), 6000);
      return () => {
        window.clearTimeout(t);
        void clientRef.current?.stop();
      };
    }
    return () => {
      void clientRef.current?.stop();
    };
  }, []);

  const unpair = () => {
    clearBridgeTokenFromStorage();
    setHasBridgeToken(false);
    setPairedToast("Local bridge unpaired.");
    window.setTimeout(() => setPairedToast(null), 3000);
  };

  const start = async () => {
    setStartError(null);
    setConnecting(true);
    primeWebSpeech();
    try {
      const client = new AgentClient({ workerBaseUrl: WORKER_URL });
      clientRef.current = client;
      await client.start();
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
  };

  return (
    <div className="relative h-screen w-screen overflow-hidden bg-[#05080f] text-white">
      {/* ─── Fullscreen sphere canvas (lives behind everything) ─── */}
      <div className="absolute inset-0 z-0">
        <VoiceSphere />
      </div>

      {/* Top-left brand */}
      <div className="pointer-events-none absolute left-6 top-6 z-20 text-xs uppercase tracking-[0.3em] text-white/40">
        Voice Agent
      </div>

      {/* Top-right bridge status */}
      {hasBridgeToken && (
        <div className="pointer-events-auto absolute right-6 top-6 z-20 flex items-center gap-2">
          <BridgePill bridge={bridge} />
          <button
            onClick={unpair}
            className="rounded-full border border-white/10 bg-white/5 px-3 py-1 text-[11px] uppercase tracking-wider text-white/60 backdrop-blur-md transition hover:bg-white/10"
            title="Forget bridge token"
          >
            Unpair
          </button>
        </div>
      )}

      {pairedToast && (
        <div className="pointer-events-none absolute inset-x-0 top-20 z-30 flex justify-center">
          <div className="rounded-full border border-emerald-300/30 bg-emerald-500/15 px-4 py-2 text-xs text-emerald-100 backdrop-blur-md">
            {pairedToast}
          </div>
        </div>
      )}

      {/* ─── Idle CTA — centered above the bottom info row ─── */}
      {!running && !connecting && (
        <div className="pointer-events-none absolute inset-x-0 bottom-32 z-20 flex flex-col items-center gap-4">
          <button
            onClick={start}
            className="pointer-events-auto rounded-full border border-white/15 bg-white/5 px-8 py-3 text-sm tracking-wide text-white/90 backdrop-blur-md transition hover:bg-white/10 hover:border-white/30"
          >
            Tap to talk
          </button>
          {startError && (
            <div className="pointer-events-auto max-w-sm rounded-xl border border-rose-400/20 bg-rose-950/40 px-4 py-3 text-center text-xs text-rose-200">
              {startError.includes("Permission") || startError.includes("NotAllowed")
                ? "Microphone access denied. Allow mic in your browser then try again."
                : startError}
            </div>
          )}
        </div>
      )}

      {/* Connecting overlay */}
      {connecting && (
        <div className="pointer-events-none absolute inset-x-0 bottom-32 z-20 flex flex-col items-center gap-4">
          <div className="flex items-center gap-3 rounded-full border border-cyan-300/25 bg-cyan-400/10 px-6 py-3 text-sm tracking-wide text-cyan-100 backdrop-blur-md">
            <Spinner />
            <span>Connecting…</span>
          </div>
        </div>
      )}

      {/* ─── Info / control row — floats over the canvas, no panel ─── */}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 z-20">
        <div className="mx-auto flex max-w-3xl flex-col items-center gap-3 px-6 pb-6 pt-10">
          {/* Row 1: status + actions */}
          <div className="pointer-events-auto flex w-full items-center justify-center gap-3">
            <StatePill state={connecting ? "connecting" : state} />
            {running && (
              <>
                <button
                  onClick={() => clientRef.current?.interrupt()}
                  className="rounded-full border border-white/10 bg-white/5 px-4 py-1.5 text-xs text-white/80 backdrop-blur-md transition hover:bg-white/10"
                >
                  Interrupt
                </button>
                <button
                  onClick={stop}
                  className="rounded-full border border-rose-400/20 bg-rose-400/10 px-4 py-1.5 text-xs text-rose-200 backdrop-blur-md transition hover:bg-rose-400/20"
                >
                  End
                </button>
              </>
            )}
          </div>

          {/* Row 2: transcript */}
          <div className="min-h-[2.5rem] w-full text-center text-sm text-white/80 [text-shadow:0_1px_8px_rgba(0,0,0,0.85)]">
            {partial && <span className="text-white/65">{partial}</span>}
            {!partial && finalLines.length > 0 && (
              <span>{finalLines.at(-1)}</span>
            )}
            {!partial && finalLines.length === 0 && !running && !connecting && (
              <span className="text-white/40">Tap the button above to start a conversation.</span>
            )}
          </div>

          {error && <div className="text-xs text-rose-300/90 [text-shadow:0_1px_8px_rgba(0,0,0,0.85)]">{error}</div>}
        </div>
      </div>
    </div>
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

function BridgePill({
  bridge,
}: {
  bridge: import("@/lib/bridge-client").BridgeStatus | null;
}) {
  const kind = bridge?.kind ?? "disconnected";
  const styles: Record<string, string> = {
    connected: "bg-emerald-400/10 text-emerald-200 border-emerald-300/30",
    connecting: "bg-cyan-400/10 text-cyan-100 border-cyan-300/30",
    disconnected: "bg-white/5 text-white/45 border-white/10",
    auth_failed: "bg-rose-400/15 text-rose-200 border-rose-400/40",
    error: "bg-rose-400/15 text-rose-200 border-rose-400/40",
  };
  const label: Record<string, string> = {
    connected: "Bridge ✓",
    connecting: "Bridge …",
    disconnected: "Bridge offline",
    auth_failed: "Bridge auth failed",
    error: "Bridge error",
  };
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full border px-3 py-1 text-[11px] uppercase tracking-wider ${
        styles[kind] ?? styles.disconnected
      }`}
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
    idle: "bg-white/5 text-white/50 border-white/10",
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
    end_of_turn_pending: "…",
    thinking: "Thinking",
    speaking: "Speaking",
    interrupted: "Interrupted",
    error: "Error",
  };
  return (
    <span
      className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-[11px] uppercase tracking-wider ${
        styles[state] ?? styles.idle
      }`}
    >
      {state === "connecting" && <Spinner />}
      {label[state] ?? state}
    </span>
  );
}
