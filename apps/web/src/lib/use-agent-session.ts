/**
 * Tiny zustand store for the voice UI. Keeps transcript, agent state,
 * and amplitude levels for the visual.
 */
import { create } from "zustand";
import type { AgentState } from "@voice-agent/shared";
import type { BridgeStatus } from "./bridge-client.js";

type Store = {
  state: AgentState;
  partial: string;
  finalLines: string[];
  userAmp: number; // 0..1
  aiAmp: number;   // 0..1 (server-sent for Safari, or analyser-driven)
  error: string | null;
  /** Local-bridge daemon connection status; `null` until first event. */
  bridge: BridgeStatus | null;
  set: (p: Partial<Store>) => void;
  appendFinal: (line: string) => void;
};

export const useAgentSession = create<Store>((set) => ({
  state: "idle",
  partial: "",
  finalLines: [],
  userAmp: 0,
  aiAmp: 0,
  error: null,
  bridge: null,
  set: (p) => set(p),
  appendFinal: (line) =>
    set((s) => ({ finalLines: [...s.finalLines.slice(-5), line], partial: "" })),
}));
