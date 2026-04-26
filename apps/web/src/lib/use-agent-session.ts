/**
 * Tiny zustand store for the voice UI. Keeps transcript, agent state,
 * amplitude levels, activity feed, and referenced-file cache for the
 * side panels.
 */
import { create } from "zustand";
import type { AgentState, ServerEvent } from "@voice-agent/shared";
import type { BridgeStatus } from "./bridge-client.js";

/** A single entry in the right-rail activity feed. */
export type ActivityEntry =
  | {
      id: string;
      kind: "tool";
      tool: string;
      status: "started" | "completed" | "failed";
      detail?: string;
      output?: string;
      exitCode?: number;
      ts: number;
    }
  | { id: string; kind: "file"; path: string; change: "create" | "modify" | "delete"; ts: number }
  | { id: string; kind: "reasoning"; text: string; ts: number }
  | { id: string; kind: "thinking"; ts: number }
  | { id: string; kind: "error"; message: string; ts: number };

export type FileEntry = {
  path: string;
  /** Absolute path returned by the bridge after a successful read. */
  resolvedPath?: string;
  /** Source: "ref" = mentioned in agent display markdown; "change" = edited by agent. */
  source: "ref" | "change";
  /** Cached content, fetched lazily from the bridge. */
  content?: string;
  /** Set if fetching failed. */
  error?: string;
  truncated?: boolean;
  bytes?: number;
};

type Store = {
  state: AgentState;
  /** In-flight user STT transcript (cyan caption). */
  partial: string;
  /** In-flight agent reply text (orange caption). */
  agentPartial: string;
  finalLines: string[];
  userAmp: number;
  aiAmp: number;
  error: string | null;
  bridge: BridgeStatus | null;
  /** Markdown <display> block from the latest agent reply. */
  displayMarkdown: string;
  /** Streaming activity entries for the right rail. */
  activity: ActivityEntry[];
  /** Files referenced in the current turn, keyed by absolute/relative path. */
  files: Record<string, FileEntry>;
  /** Currently open file in the viewer popup, or null. */
  openFile: string | null;
  /** Latest bridge working directory from the current/last Codex request. */
  activeCwd: string | null;

  set: (p: Partial<Store>) => void;
  appendFinal: (line: string) => void;
  pushActivity: (entry: Omit<ActivityEntry, "id">) => void;
  upsertFile: (entry: FileEntry) => void;
  setFileContent: (
    path: string,
    data: { path?: string; content: string; bytes: number; truncated: boolean },
  ) => void;
  setFileError: (path: string, error: string) => void;
  openFileViewer: (path: string | null) => void;
  resetTurn: () => void;
};

let _aid = 0;
const aid = () => `a_${Date.now().toString(36)}_${(_aid++).toString(36)}`;

export const useAgentSession = create<Store>((set) => ({
  state: "idle",
  partial: "",
  agentPartial: "",
  finalLines: [],
  userAmp: 0,
  aiAmp: 0,
  error: null,
  bridge: null,
  displayMarkdown: "",
  activity: [],
  files: {},
  openFile: null,
  activeCwd: null,

  set: (p) => set(p),
  appendFinal: (line) =>
    set((s) => ({
      finalLines: [...s.finalLines.slice(-5), line],
      partial: "",
      // Agent line finished → clear the streaming agent caption too.
      ...(line.startsWith("AI:") ? { agentPartial: "" } : {}),
    })),
  pushActivity: (entry) =>
    set((s) => ({ activity: [...s.activity.slice(-49), { id: aid(), ...entry } as ActivityEntry] })),
  upsertFile: (entry) =>
    set((s) => ({ files: { ...s.files, [entry.path]: { ...s.files[entry.path], ...entry } } })),
  setFileContent: (path, data) =>
    set((s) => {
      const prev = s.files[path] ?? { path, source: "ref" as const };
      return {
        files: {
          ...s.files,
          [path]: {
            ...prev,
            resolvedPath: data.path ?? prev.resolvedPath,
            content: data.content,
            bytes: data.bytes,
            truncated: data.truncated,
            error: undefined,
          },
        },
      };
    }),
  setFileError: (path, error) =>
    set((s) => {
      const prev = s.files[path] ?? { path, source: "ref" as const };
      return { files: { ...s.files, [path]: { ...prev, error } } };
    }),
  openFileViewer: (path) => set({ openFile: path }),
  resetTurn: () => set({ activity: [], files: {}, displayMarkdown: "" }),
}));

/**
 * Apply a server event into the store. Centralised so the agent-client
 * doesn't have to know about every store field.
 */
export function applyServerEventToStore(msg: ServerEvent): void {
  const s = useAgentSession.getState();
  if (msg.type === "agent.activity") {
    const a = msg.activity;
    s.pushActivity(a as Omit<ActivityEntry, "id">);
    if (a.kind === "file") {
      s.upsertFile({ path: a.path, source: "change" });
    }
    return;
  }
  if (msg.type === "agent.display") {
    s.set({ displayMarkdown: msg.markdown });
    for (const path of extractFilePathsFromMarkdown(msg.markdown)) {
      s.upsertFile({ path, source: "ref" });
    }
    return;
  }
  if (msg.type === "agent.thinking") {
    s.pushActivity({ kind: "thinking", ts: Date.now() });
    return;
  }
  if (msg.type === "transcript.final") {
    s.resetTurn();
    return;
  }
}

/** Pull file paths out of a markdown blob — heuristic, no LLM. */
export function extractFilePathsFromMarkdown(md: string): string[] {
  const out = new Set<string>();
  const linkRe = /\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(md))) {
    const target = m[1];
    if (!target) continue;
    if (/^(?:https?:|mailto:|tel:)/i.test(target)) continue;
    if (target.startsWith("vscode://file")) {
      const stripped = target
        .replace(/^vscode:\/\/file/, "")
        .replace(/:\d+(?:-\d+)?(?:#.*)?$/, "");
      out.add(stripped);
    } else {
      const cleaned = target.split(/[#?]/)[0] ?? target;
      out.add(cleaned);
    }
  }
  return Array.from(out);
}
