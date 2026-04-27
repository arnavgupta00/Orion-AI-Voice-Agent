/**
 * SpeakingSubtitle — bottom-dock caption with linger, history scroll.
 *
 * - User STT shown in cyan, agent reply in amber.
 * - Text lingers 3 s after it clears (last message stays 8 s).
 * - Click the caption area or scroll up to reveal full conversation history.
 */
import { useEffect, useRef, useState } from "react";
import { useAgentSession } from "../lib/use-agent-session.js";

// Strip markdown noise from caption text.
function clean(s: string): string {
  return s
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}[>\-*+]\s+/gm, "")
    .replace(/[*_#~`|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Keep the previous non-empty value for `lingerMs` after it goes blank. */
function useLingering(value: string, lingerMs: number): { text: string; fading: boolean } {
  const [displayed, setDisplayed] = useState(value);
  const [fading, setFading] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (value) {
      // New content — show immediately, cancel any pending fade.
      if (timerRef.current) clearTimeout(timerRef.current);
      setDisplayed(value);
      setFading(false);
    } else if (displayed) {
      // Content just cleared — start fading after a short delay.
      setFading(true);
      timerRef.current = setTimeout(() => {
        setDisplayed("");
        setFading(false);
      }, lingerMs);
    }
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  return { text: displayed, fading };
}

function lineLabel(line: string): { label: string; color: string; text: string } {
  if (line.startsWith("You:")) {
    return { label: "You", color: "cyan", text: clean(line.replace(/^You:\s*/, "")) };
  }
  if (line.startsWith("AI:") || line.startsWith("Agent:")) {
    return { label: "Agent", color: "amber", text: clean(line.replace(/^(?:AI|Agent):\s*/, "")) };
  }
  return { label: "", color: "white", text: clean(line) };
}

export default function SpeakingSubtitle() {
  const userPartial = useAgentSession((s) => s.partial);
  const agentPartial = useAgentSession((s) => s.agentPartial);
  const finalLines = useAgentSession((s) => s.finalLines);
  const state = useAgentSession((s) => s.state);

  const [historyOpen, setHistoryOpen] = useState(false);
  const historyRef = useRef<HTMLDivElement>(null);
  const liveRef = useRef<HTMLDivElement>(null);
  const [userScrolled, setUserScrolled] = useState(false);

  const lastFinal = finalLines.at(-1) ?? "";
  const fallbackAgent =
    lastFinal.startsWith("AI:") || lastFinal.startsWith("Agent:")
      ? lastFinal.replace(/^(?:AI|Agent):\s*/, "")
      : "";

  const userText = clean(userPartial);
  const agentTextLive = clean(agentPartial || fallbackAgent);

  // Linger: user text stays 3 s, agent text stays 8 s after clearing.
  const { text: lingeredUser, fading: fadingUser } = useLingering(userText, 3000);
  const { text: lingeredAgent, fading: fadingAgent } = useLingering(agentTextLive, 8000);

  const showThinking = state === "thinking" && !lingeredAgent && !lingeredUser;

  // Auto-scroll live box to bottom as agent text grows — unless user manually scrolled up.
  useEffect(() => {
    const el = liveRef.current;
    if (!el || userScrolled) return;
    el.scrollTop = el.scrollHeight;
  }, [lingeredAgent, lingeredUser, userScrolled]);

  // Auto-scroll history to bottom when opened.
  useEffect(() => {
    if (historyOpen && historyRef.current) {
      historyRef.current.scrollTop = historyRef.current.scrollHeight;
    }
  }, [historyOpen, finalLines.length]);

  // Reset user-scroll flag when agent finishes speaking (new turn starts fresh).
  useEffect(() => {
    if (state === "listening" || state === "user_speaking") {
      setUserScrolled(false);
    }
  }, [state]);

  // Close history when a new partial starts (user is speaking again).
  useEffect(() => {
    if (userPartial) setHistoryOpen(false);
  }, [userPartial]);

  const hasLiveContent = showThinking || !!lingeredUser || !!lingeredAgent;

  return (
    <div className="relative w-full max-w-3xl mx-auto">
      {/* ── History panel (slides up above the caption) ── */}
      {historyOpen && (
        <div
          ref={historyRef}
          className="absolute bottom-full left-0 right-0 mb-2 max-h-64 overflow-y-auto rounded-xl bg-black/75 px-4 py-3 backdrop-blur-md animate-in slide-in-from-bottom-2 duration-200"
          onClick={(e) => e.stopPropagation()}
        >
          {finalLines.length === 0 ? (
            <p className="text-center text-sm text-white/40">No messages yet.</p>
          ) : (
            <div className="space-y-2">
              {finalLines.map((line, i) => {
                const { label, color, text } = lineLabel(line);
                if (!text) return null;
                return (
                  <div key={i} className="flex items-start gap-2 text-sm leading-5">
                    {label && (
                      <span
                        className={`mt-0.5 shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider ${
                          color === "cyan"
                            ? "bg-cyan-500/20 text-cyan-200"
                            : color === "amber"
                            ? "bg-amber-500/20 text-amber-200"
                            : "bg-white/10 text-white/60"
                        }`}
                      >
                        {label}
                      </span>
                    )}
                    <span
                      className={
                        color === "cyan"
                          ? "text-cyan-100/90"
                          : color === "amber"
                          ? "text-amber-100/90"
                          : "text-white/60"
                      }
                    >
                      {text}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
          <button
            className="mt-3 w-full text-center text-xs text-white/30 hover:text-white/60"
            onClick={() => setHistoryOpen(false)}
          >
            ▾ close
          </button>
        </div>
      )}

      {/* ── Live caption box — fixed height, scrollable ── */}
      <div
        ref={liveRef}
        onScroll={() => {
          const el = liveRef.current;
          if (!el) return;
          const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
          setUserScrolled(!atBottom);
        }}
        className="max-h-36 overflow-y-auto rounded-xl px-4 py-2 cursor-pointer scrollbar-thin scrollbar-thumb-white/10 scrollbar-track-transparent"
        title="Scroll to read · Click to view full history"
        onClick={() => setHistoryOpen((o) => !o)}
      >
        {!hasLiveContent && (
          <p className="text-center text-sm text-white/20 py-1">Click to view history</p>
        )}
        {showThinking && (
          <div className="flex items-center justify-center gap-2 py-1 text-sm font-medium tracking-wide text-amber-100/75">
            <span className="inline-block h-1.5 w-1.5 rounded-full bg-amber-300 animate-pulse" />
            Thinking…
          </div>
        )}
        {lingeredUser && (
          <p
            className={`text-center text-base font-medium leading-6 text-cyan-200 transition-opacity duration-700 [text-shadow:0_2px_16px_rgba(0,0,0,0.85)] ${
              fadingUser ? "opacity-0" : "opacity-100"
            }`}
          >
            <span className="mr-2 rounded-full bg-cyan-500/20 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-cyan-200/90">
              You
            </span>
            {lingeredUser}
          </p>
        )}
        {lingeredAgent && (
          <p
            className={`mt-1 text-center text-base font-medium leading-6 text-amber-100 transition-opacity duration-700 [text-shadow:0_2px_16px_rgba(0,0,0,0.85)] ${
              fadingAgent ? "opacity-0" : "opacity-100"
            }`}
          >
            <span className="mr-2 rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-amber-200/90">
              Agent
            </span>
            {lingeredAgent}
          </p>
        )}
        {/* Scroll-to-bottom nudge when user has scrolled up */}
        {userScrolled && (
          <div className="sticky bottom-0 flex justify-center pt-1">
            <button
              className="rounded-full bg-black/60 px-2 py-0.5 text-[10px] text-white/40 hover:text-white/70 backdrop-blur-sm"
              onClick={(e) => {
                e.stopPropagation();
                setUserScrolled(false);
                if (liveRef.current) liveRef.current.scrollTop = liveRef.current.scrollHeight;
              }}
            >
              ▾ latest
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

