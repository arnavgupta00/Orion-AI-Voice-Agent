/**
 * ActivityFeed — compact activity summary for the top/bottom dock.
 * It shows the latest event inline and opens a bounded popover for history.
 */
import { useState } from "react";
import { useAgentSession, type ActivityEntry } from "../lib/use-agent-session.js";

export default function ActivityFeed() {
  const [open, setOpen] = useState(false);
  const activity = useAgentSession((s) => s.activity);
  const openViewer = useAgentSession((s) => s.openFileViewer);
  const latest = activity.at(-1);

  if (!latest) return null;

  return (
    <div className="pointer-events-auto relative mx-auto flex w-full max-w-3xl justify-end">
      <button
        onClick={() => setOpen((v) => !v)}
        className="inline-flex max-w-full items-center gap-2 rounded-lg border border-white/10 bg-[#07111d]/65 px-3 py-2 text-left text-xs text-white/75 shadow-[0_12px_32px_rgba(0,0,0,0.28)] backdrop-blur-sm transition hover:bg-[#0a1828]/80 hover:text-white"
        title="Show agent activity"
      >
        <span className="text-[10px] font-semibold uppercase tracking-[0.18em] text-white/35">
          Activity · {activity.length}
        </span>
        <span className="hidden h-3 w-px bg-white/10 sm:block" />
        <span className="max-w-[28rem] truncate font-mono text-[11px]">
          {summary(latest)}
        </span>
      </button>

      {open && (
        <div className="absolute right-0 top-full z-40 mt-2 w-[min(360px,calc(100vw-2rem))] max-h-80 overflow-auto rounded-lg border border-white/10 bg-[#07111d]/92 p-2 shadow-2xl backdrop-blur-sm animate-in fade-in slide-in-from-top-1 duration-150">
          <div className="mb-2 flex items-center justify-between px-1">
            <span className="text-[10px] font-semibold uppercase tracking-[0.18em] text-white/40">
              Turn activity
            </span>
            <button
              onClick={() => setOpen(false)}
              className="rounded px-1.5 py-0.5 text-sm leading-none text-white/40 transition hover:bg-white/10 hover:text-white/80"
              aria-label="Close activity"
            >
              ×
            </button>
          </div>
          <ul className="space-y-1.5">
            {activity.slice(-12).reverse().map((entry) => (
              <li key={entry.id}>
                <ActivityRow entry={entry} onFileClick={openViewer} />
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function ActivityRow({
  entry,
  onFileClick,
}: {
  entry: ActivityEntry;
  onFileClick: (p: string) => void;
}) {
  const tone = toneFor(entry);
  if (entry.kind === "file") {
    return (
      <button
        onClick={() => onFileClick(entry.path)}
        className={`w-full rounded-md border px-2.5 py-2 text-left font-mono text-[11px] transition hover:brightness-125 ${tone}`}
      >
        <div className="flex items-center gap-2">
          <span className="text-white/35">{entry.change}</span>
          <span className="truncate text-white/80">{entry.path}</span>
        </div>
      </button>
    );
  }

  return (
    <div className={`rounded-md border px-2.5 py-2 text-[11px] ${tone}`}>
      <div className="flex items-center gap-2">
        <span className="font-semibold uppercase tracking-[0.14em] text-white/35">
          {label(entry)}
        </span>
        {entry.kind === "thinking" && (
          <span className="h-1.5 w-1.5 rounded-full bg-amber-200 animate-pulse" />
        )}
      </div>
      {entry.kind === "tool" && entry.detail && (
        <div className="mt-1 truncate font-mono text-white/60">{entry.detail}</div>
      )}
      {entry.kind === "tool" && entry.output && (
        <pre className="mt-1 max-h-16 overflow-hidden whitespace-pre-wrap rounded bg-black/25 px-2 py-1 font-mono text-[10px] text-white/45">
          {truncate(entry.output, 260)}
        </pre>
      )}
      {entry.kind === "reasoning" && (
        <div className="mt-1 leading-snug text-white/55">{truncate(entry.text, 220)}</div>
      )}
      {entry.kind === "error" && (
        <div className="mt-1 leading-snug text-red-100/80">{entry.message}</div>
      )}
    </div>
  );
}

function summary(entry: ActivityEntry): string {
  if (entry.kind === "thinking") return "thinking";
  if (entry.kind === "tool") return `${entry.tool} · ${entry.status}${entry.detail ? ` · ${entry.detail}` : ""}`;
  if (entry.kind === "file") return `${entry.change} · ${entry.path}`;
  if (entry.kind === "reasoning") return truncate(entry.text, 90);
  return entry.message;
}

function label(entry: ActivityEntry): string {
  if (entry.kind === "thinking") return "thinking";
  if (entry.kind === "tool") return `${entry.tool} · ${entry.status}`;
  if (entry.kind === "reasoning") return "thought";
  if (entry.kind === "error") return "error";
  return entry.kind;
}

function toneFor(entry: ActivityEntry): string {
  if (entry.kind === "thinking") return "border-amber-300/20 bg-amber-300/[0.06] text-amber-100/80";
  if (entry.kind === "tool" && entry.status === "failed") return "border-red-300/20 bg-red-400/[0.06] text-red-100/80";
  if (entry.kind === "tool" && entry.status === "completed") return "border-emerald-300/20 bg-emerald-300/[0.06] text-emerald-100/80";
  if (entry.kind === "tool") return "border-cyan-300/20 bg-cyan-300/[0.06] text-cyan-100/80";
  if (entry.kind === "file") return "border-white/10 bg-white/[0.04] text-white/75";
  if (entry.kind === "error") return "border-red-300/20 bg-red-400/[0.06] text-red-100/80";
  return "border-white/10 bg-white/[0.035] text-white/75";
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}
