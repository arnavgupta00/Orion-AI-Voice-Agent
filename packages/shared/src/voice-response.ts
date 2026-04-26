/**
 * Voice-agent response protocol — SDK-agnostic.
 *
 * The agent (Codex / Claude / cloud LLM) is asked to format its final reply
 * with two channels:
 *
 *   <speak>
 *   short, conversational sentence(s) suitable for TTS
 *   </speak>
 *   <display>
 *   detailed markdown — bullet lists, code, file links like [src/foo.ts](/abs/path)
 *   </display>
 *
 * `splitVoiceResponse` extracts both channels. If the tags are missing
 * (older models, partial output) we fall back to: speak = first 2 sentences,
 * display = full text.
 */

export const VOICE_RESPONSE_FORMAT_INSTRUCTIONS = `
Output format (MANDATORY for every reply):

<speak>
A natural, conversational ≤2 sentence summary suitable for text-to-speech.
No markdown, no code, no emojis, no bullet points. Plain prose only.
This is what the user will HEAR.
</speak>
<display>
A detailed markdown report. Use headings, bullet lists, fenced code blocks,
and inline code freely. Reference files using markdown links with absolute
or workspace-relative paths so the user can click them, e.g.
\`[apps/web/src/foo.ts](apps/web/src/foo.ts)\`.
This is what the user will SEE.
</display>

Both blocks are required. Do not omit one. Do not add any text outside the
two blocks.
`.trim();

export interface VoiceResponseSplit {
  speak: string;
  display: string;
}

const SPEAK_RE = /<speak>([\s\S]*?)<\/speak>/i;
const DISPLAY_RE = /<display>([\s\S]*?)<\/display>/i;

export function splitVoiceResponse(text: string): VoiceResponseSplit {
  const speakMatch = text.match(SPEAK_RE);
  const displayMatch = text.match(DISPLAY_RE);

  if (speakMatch && displayMatch) {
    return {
      speak: (speakMatch[1] ?? "").trim(),
      display: (displayMatch[1] ?? "").trim(),
    };
  }
  if (speakMatch && !displayMatch) {
    const s = (speakMatch[1] ?? "").trim();
    return {
      speak: s,
      display: text.replace(SPEAK_RE, "").trim() || s,
    };
  }
  if (!speakMatch && displayMatch) {
    const d = (displayMatch[1] ?? "").trim();
    return {
      speak: firstSentences(d, 2),
      display: d,
    };
  }
  // No tags — degrade gracefully.
  const cleaned = text.trim();
  return {
    speak: firstSentences(cleaned, 2),
    display: cleaned,
  };
}

/**
 * Strip markdown / code formatting from a string so it sounds natural
 * when spoken by TTS. Removes #, *, _, backticks, fenced code blocks,
 * link syntax, blockquote markers, and collapses whitespace. Safe to
 * apply to streaming chunks (does not require the full message).
 */
export function stripMarkdownForSpeech(s: string): string {
  return s
    // fenced code blocks → drop entirely
    .replace(/```[\s\S]*?```/g, " ")
    // inline code → keep contents
    .replace(/`([^`]+)`/g, "$1")
    // images ![alt](url) → alt
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    // links [label](url) → label
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    // bold **x** / __x__ → x
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    // italic *x* / _x_ → x  (avoid mid-word underscores like foo_bar)
    .replace(/(^|[\s(])[*_]([^*_\n]+?)[*_]([\s).,!?]|$)/g, "$1$2$3")
    // strikethrough ~~x~~ → x
    .replace(/~~(.+?)~~/g, "$1")
    // headings: leading # ## ###
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    // blockquote / list markers at line start
    .replace(/^\s{0,3}[>\-*+]\s+/gm, "")
    // ordered list markers "1. "
    .replace(/^\s{0,3}\d+\.\s+/gm, "")
    // tables / pipes
    .replace(/\|/g, " ")
    // stray emphasis chars
    .replace(/[*_#~`]/g, "")
    // collapse whitespace but preserve single boundary spaces so streaming
    // chunks concatenate correctly (do NOT .trim() here)
    .replace(/[ \t]+/g, " ")
    .replace(/\s*\n\s*/g, " ");
}

function firstSentences(s: string, count: number): string {
  // Strip code fences/markdown for the spoken summary.
  const flat = stripMarkdownForSpeech(s).trim();
  if (!flat) return s.slice(0, 200);
  const parts = flat.match(/[^.!?]+[.!?]+/g);
  if (!parts) return flat.slice(0, 200);
  return parts.slice(0, count).join(" ").trim() || flat.slice(0, 200);
}
