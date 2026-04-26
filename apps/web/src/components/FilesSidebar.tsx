/**
 * FilesSidebar — compact horizontal strip listing files referenced or
 * modified during this turn. Click → opens FileViewerSheet.
 */
import { useAgentSession } from "../lib/use-agent-session.js";

function basename(p: string): string {
  return p.split("/").pop() || p;
}
function dirname(p: string): string {
  const idx = p.lastIndexOf("/");
  return idx <= 0 ? "" : p.slice(0, idx);
}

export default function FilesSidebar() {
  const files = useAgentSession((s) => s.files);
  const openViewer = useAgentSession((s) => s.openFileViewer);
  const entries = Object.values(files);

  if (entries.length === 0) return null;

  return (
    <div className="pointer-events-auto mx-auto flex w-full max-w-3xl items-center gap-1.5 overflow-x-auto rounded-lg border border-white/10 bg-[#07111d]/55 p-1.5 shadow-[0_12px_32px_rgba(0,0,0,0.28)] backdrop-blur-sm">
      <span className="flex-shrink-0 px-2 text-[10px] font-semibold uppercase tracking-[0.18em] text-white/35">
        Files
      </span>
      {entries.map((f) => (
        <button
          key={f.path}
          onClick={() => openViewer(f.path)}
          className="group flex h-8 max-w-[220px] flex-shrink-0 items-center gap-1.5 rounded-md border border-white/10 bg-white/[0.035] px-2.5 text-left font-mono text-[11px] text-white/75 transition hover:bg-white/[0.08] hover:text-white"
          title={f.resolvedPath ?? f.path}
        >
          <span
            className={`h-1.5 w-1.5 flex-shrink-0 rounded-full ${
              f.source === "change" ? "bg-amber-300/80" : "bg-emerald-300/75"
            }`}
          />
          <span className="truncate">{basename(f.resolvedPath ?? f.path)}</span>
          <span className="hidden text-white/30 sm:inline">·</span>
          <span className="hidden max-w-28 truncate text-white/35 sm:inline">
            {dirname(f.resolvedPath ?? f.path)}
          </span>
        </button>
      ))}
    </div>
  );
}
