/**
 * FileViewerSheet — slide-in panel from the right that shows the full
 * contents of a file fetched from the user's machine via the local
 * bridge daemon (no LLM involved).
 *
 * Triggered by clicking a file in the FilesSidebar or a `[…](path)` link
 * inside the AgentDisplayPanel markdown.
 */
import { useEffect, useState } from "react";
import { useAgentSession } from "../lib/use-agent-session.js";
import { getSharedBridge } from "../lib/bridge-client.js";

const LANG_BY_EXT: Record<string, string> = {
  ts: "ts", tsx: "tsx", js: "js", jsx: "jsx", json: "json",
  py: "py", rs: "rs", go: "go", java: "java", kt: "kt",
  rb: "rb", sh: "sh", zsh: "sh", bash: "sh",
  md: "md", yml: "yaml", yaml: "yaml", toml: "toml",
  html: "html", css: "css", scss: "scss",
  sql: "sql", graphql: "gql", gql: "gql",
};

function langFromPath(p: string): string {
  const m = /\.([a-z0-9]+)$/i.exec(p);
  if (!m || !m[1]) return "txt";
  return LANG_BY_EXT[m[1].toLowerCase()] ?? m[1].toLowerCase();
}

function basename(p: string): string {
  return p.split("/").pop() || p;
}

export default function FileViewerSheet() {
  const openFile = useAgentSession((s) => s.openFile);
  const file = useAgentSession((s) => (s.openFile ? s.files[s.openFile] : null));
  const activeCwd = useAgentSession((s) => s.activeCwd);
  const setOpen = useAgentSession((s) => s.openFileViewer);
  const setContent = useAgentSession((s) => s.setFileContent);
  const setError = useAgentSession((s) => s.setFileError);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!openFile || !file) return;
    if (file.content !== undefined || file.error) return;
    const bridge = getSharedBridge();
    if (!bridge) {
      setError(openFile, "local-bridge not paired");
      return;
    }
    setLoading(true);
    bridge
      .readFile(openFile, activeCwd ? { cwd: activeCwd } : undefined)
      .then((res) => setContent(openFile, res))
      .catch((err) => setError(openFile, err instanceof Error ? err.message : String(err)))
      .finally(() => setLoading(false));
  }, [openFile, file, activeCwd, setContent, setError]);

  // ESC to close.
  useEffect(() => {
    if (!openFile) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(null); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openFile, setOpen]);

  if (!openFile || !file) return null;

  const displayPath = file.resolvedPath ?? file.path;
  const lang = langFromPath(displayPath);
  const vscodeUri = file.resolvedPath?.startsWith("/")
    ? `vscode://file${file.resolvedPath}`
    : null;

  return (
    <>
      {/* backdrop */}
      <div
        onClick={() => setOpen(null)}
        className="fixed inset-0 z-40 bg-black/50 backdrop-blur-sm animate-in fade-in duration-150"
      />
      {/* sheet */}
      <div
        className="fixed inset-y-0 right-0 z-50 w-full max-w-2xl flex flex-col
                   bg-[#0a0e17]/95 backdrop-blur-xl border-l border-white/15 shadow-2xl
                   animate-in slide-in-from-right duration-200"
      >
        {/* header */}
        <div className="sticky top-0 z-10 flex items-center justify-between gap-3 px-4 py-3
                        border-b border-white/10 bg-gradient-to-b from-white/10 to-white/5 backdrop-blur-md">
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <span className="text-emerald-400/70 text-xs font-mono">[{lang}]</span>
            <div className="flex flex-col min-w-0">
              <span className="font-mono text-[13px] text-white/90 truncate">
                {basename(displayPath)}
              </span>
              <span className="font-mono text-[10px] text-white/40 truncate">
                {displayPath}
              </span>
            </div>
          </div>
          <div className="flex items-center gap-1.5 flex-shrink-0">
            {file.bytes !== undefined && (
              <span className="text-[10px] text-white/40 font-mono">
                {formatBytes(file.bytes)}
                {file.truncated ? " · truncated" : ""}
              </span>
            )}
            {file.content !== undefined && (
              <button
                onClick={() => navigator.clipboard?.writeText(file.content!).catch(() => {})}
                className="px-2 py-1 rounded-md hover:bg-white/10 text-white/60 hover:text-white/90
                           text-[11px] font-medium transition"
                title="Copy contents"
              >
                Copy
              </button>
            )}
            {vscodeUri && (
              <a
                href={vscodeUri}
                className="px-2 py-1 rounded-md bg-emerald-600/20 hover:bg-emerald-600/30
                           border border-emerald-500/30 hover:border-emerald-500/50
                           text-emerald-300/90 text-[11px] font-medium transition"
                title="Open in VS Code"
              >
                Open in VS Code
              </a>
            )}
            <button
              onClick={() => setOpen(null)}
              className="px-2 py-1 rounded-md hover:bg-white/10 text-white/60 hover:text-white/90
                         text-lg leading-none font-light transition"
              aria-label="Close"
            >
              ×
            </button>
          </div>
        </div>

        {/* body */}
        <div className="flex-1 overflow-auto bg-black/40">
          {loading && (
            <div className="flex items-center gap-2 px-4 py-6 text-white/50 text-xs">
              <span className="inline-block w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse" />
              Reading {basename(displayPath)}…
            </div>
          )}
          {file.error && (
            <div className="px-4 py-4 text-red-300/90 text-xs font-mono leading-relaxed">
              <div className="font-semibold mb-1">Failed to read file</div>
              <div className="text-red-200/70">{file.error}</div>
            </div>
          )}
          {file.content !== undefined && (
            <CodeBlock code={file.content} />
          )}
        </div>
      </div>
    </>
  );
}

function CodeBlock({ code }: { code: string }) {
  const lines = code.split("\n");
  return (
    <pre className="font-mono text-[11.5px] leading-[1.55] text-white/80 px-0 py-3
                    overflow-x-auto whitespace-pre-wrap break-words">
      {lines.map((line, i) => (
        <div key={i} className="flex">
          <span className="select-none w-12 flex-shrink-0 pr-3 text-right text-white/25">
            {i + 1}
          </span>
          <span className="flex-1 px-2">{line || "\u00a0"}</span>
        </div>
      ))}
    </pre>
  );
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}
