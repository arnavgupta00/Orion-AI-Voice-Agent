/**
 * AgentDisplayPanel — renders the markdown <display> block from the
 * agent's most recent reply. Clicking on file links opens the in-app
 * file viewer, which fetches contents via the local bridge.
 *
 * We intentionally use a tiny custom renderer (no react-markdown) to
 * keep the bundle slim; the agent emits a constrained subset of
 * markdown (headings, lists, inline code, fenced code, links, bold/italic).
 */
import { useAgentSession } from "@/lib/use-agent-session.js";

export function AgentDisplayPanel() {
  const md = useAgentSession((s) => s.displayMarkdown);
  if (!md) return null;

  return (
    <div
      className="pointer-events-auto mx-auto max-h-36 w-full max-w-3xl overflow-y-auto rounded-lg border border-white/10 bg-[#07111d]/65 px-4 py-3 text-left text-sm leading-6 text-white/80 shadow-[0_16px_48px_rgba(0,0,0,0.32)] backdrop-blur-sm [text-shadow:0_1px_8px_rgba(0,0,0,0.85)]"
      data-testid="agent-display-panel"
    >
      {renderMarkdown(md)}
    </div>
  );
}

/** Render a constrained markdown subset to React nodes. */
function renderMarkdown(src: string): React.ReactNode {
  const lines = src.split("\n");
  const out: React.ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";

    // Fenced code block
    const fence = line.match(/^```(\w+)?\s*$/);
    if (fence) {
      const buf: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i] ?? "")) {
        buf.push(lines[i] ?? "");
        i++;
      }
      i++; // skip closing fence
      out.push(
        <pre
          key={key++}
          className="my-1 overflow-x-auto rounded bg-black/40 px-2 py-1 font-mono text-[11px] text-emerald-200/90"
        >
          <code>{buf.join("\n")}</code>
        </pre>,
      );
      continue;
    }

    // Heading
    const h = line.match(/^(#{1,3})\s+(.*)$/);
    if (h) {
      const level = h[1]!.length;
      const text = h[2] ?? "";
      const cls =
        level === 1
          ? "text-sm font-semibold text-white"
          : level === 2
            ? "text-xs font-semibold text-white/95"
            : "text-xs font-medium text-white/85";
      out.push(
        <div key={key++} className={`mt-1 ${cls}`}>
          {renderInline(text)}
        </div>,
      );
      i++;
      continue;
    }

    // Bullet list
    if (/^[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i] ?? "")) {
        items.push((lines[i] ?? "").replace(/^[-*]\s+/, ""));
        i++;
      }
      out.push(
        <ul key={key++} className="my-1 list-disc pl-4">
          {items.map((it, k) => (
            <li key={k}>{renderInline(it)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    // Blank line
    if (line.trim() === "") {
      out.push(<div key={key++} className="h-1" />);
      i++;
      continue;
    }

    // Plain paragraph line
    out.push(
      <div key={key++} className="leading-snug">
        {renderInline(line)}
      </div>,
    );
    i++;
  }

  return out;
}

/** Inline markdown: links, inline code, bold, italic. */
function renderInline(text: string): React.ReactNode {
  const out: React.ReactNode[] = [];
  let rest = text;
  let key = 0;

  // Combined regex; iterate matches in order.
  const re =
    /\[([^\]]+)\]\(([^)]+)\)|`([^`]+)`|\*\*([^*]+)\*\*|\*([^*]+)\*/g;

  let lastIdx = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(rest)) !== null) {
    if (m.index > lastIdx) out.push(rest.slice(lastIdx, m.index));
    if (m[1] !== undefined && m[2] !== undefined) {
      // link
      const label = m[1];
      const target = m[2];
      out.push(
        <FileLink key={key++} label={label} target={target} />,
      );
    } else if (m[3] !== undefined) {
      out.push(
        <code
          key={key++}
          className="rounded bg-black/40 px-1 py-px font-mono text-[11px] text-emerald-200/90"
        >
          {m[3]}
        </code>,
      );
    } else if (m[4] !== undefined) {
      out.push(
        <strong key={key++} className="font-semibold text-white">
          {m[4]}
        </strong>,
      );
    } else if (m[5] !== undefined) {
      out.push(
        <em key={key++} className="italic">
          {m[5]}
        </em>,
      );
    }
    lastIdx = m.index + m[0].length;
  }
  if (lastIdx < rest.length) out.push(rest.slice(lastIdx));
  return out;
}

/**
 * Render a markdown link target as a clickable file link. Absolute
 * filesystem paths and `path#L12` line refs open in VS Code via the
 * `vscode://file` scheme; everything else opens as a plain link.
 */
function FileLink({ label, target }: { label: string; target: string }) {
  const openFileViewer = useAgentSession((s) => s.openFileViewer);
  // Detect filesystem-ish paths (absolute or relative without scheme).
  const looksLikeFile =
    !/^[a-z]+:\/\//i.test(target) &&
    !target.startsWith("mailto:") &&
    /[./]/.test(target);

  const href = target;
  const fileTarget = normalizeFileTarget(target);

  return (
    <a
      href={href}
      onClick={
        looksLikeFile
          ? (e) => {
              e.preventDefault();
              openFileViewer(fileTarget);
            }
          : undefined
      }
      target="_blank"
      rel="noreferrer"
      className="text-cyan-200 underline decoration-cyan-300/40 underline-offset-2 hover:decoration-cyan-200"
    >
      {label}
    </a>
  );
}

function normalizeFileTarget(target: string): string {
  if (target.startsWith("vscode://file")) {
    return target.replace(/^vscode:\/\/file/, "").replace(/:\d+(?:-\d+)?(?:#.*)?$/, "");
  }
  const lineMatch = target.match(/^(.+?)#L\d+(?:-L\d+)?$/);
  return lineMatch?.[1] ?? target;
}
