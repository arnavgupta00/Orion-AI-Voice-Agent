/**
 * Hard-deny layer. Runs BEFORE a request reaches the executor and BEFORE
 * the working directory is passed to the Codex/Claude SDK.
 *
 * The agent sandbox (`workspace-write`) is the soft layer; this is the
 * absolute floor.
 */
import * as path from "node:path";
import * as os from "node:os";

export interface SafetyConfig {
  allowedRoots: string[];
}

export class SafetyDenied extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SafetyDenied";
  }
}

/** Tilde-expand and resolve to an absolute, normalized path. */
export function expandPath(input: string): string {
  if (input.startsWith("~/") || input === "~") {
    return path.resolve(input.replace(/^~/, os.homedir()));
  }
  return path.resolve(input);
}

/** Throws SafetyDenied if `cwd` is not inside any of the allowed roots. */
export function assertCwdAllowed(cwd: string, cfg: SafetyConfig): string {
  const abs = expandPath(cwd);
  const roots = cfg.allowedRoots.map(expandPath);
  const ok = roots.some(
    (root) => abs === root || abs.startsWith(root + path.sep),
  );
  if (!ok) {
    throw new SafetyDenied(
      `cwd ${abs} is outside allowed roots: ${roots.join(", ")}`,
    );
  }
  return abs;
}

/** Forbidden cwd patterns regardless of allowedRoots — defense in depth. */
const FORBIDDEN_PATH_PATTERNS = [
  /(^|\/)\.ssh($|\/)/,
  /(^|\/)\.aws($|\/)/,
  /(^|\/)\.codex($|\/)/,
  /(^|\/)\.config\/gh($|\/)/,
  /(^|\/)\.gnupg($|\/)/,
];

export function assertCwdNotSensitive(absCwd: string): void {
  for (const re of FORBIDDEN_PATH_PATTERNS) {
    if (re.test(absCwd)) {
      throw new SafetyDenied(`cwd touches a sensitive path: ${absCwd}`);
    }
  }
}

/**
 * Heuristic prompt scrubber. We can't fully sandbox the model's *intent*
 * but we can reject obviously-malicious one-liners pasted into the prompt.
 *
 * Codex's own sandbox catches most of these; this is pre-flight UX.
 */
const PROMPT_HARD_DENY = [
  /\brm\s+-rf\s+\/(?:\s|$)/i,
  /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, // fork bomb
  /\bsudo\s+rm\b/i,
  /\bmkfs(\.|\s)/i,
  /\bdd\s+if=.*of=\/dev\/(sd|nvme|disk)/i,
  /\bcurl\s+[^|]*\|\s*(sh|bash|zsh)\b/i,
  /\bwget\s+[^|]*\|\s*(sh|bash|zsh)\b/i,
];

export function assertPromptNotMalicious(prompt: string): void {
  for (const re of PROMPT_HARD_DENY) {
    if (re.test(prompt)) {
      throw new SafetyDenied(
        `prompt rejected: matches hard-deny pattern ${re}`,
      );
    }
  }
}

export function runAllChecks(
  prompt: string,
  cwd: string,
  cfg: SafetyConfig,
): string {
  assertPromptNotMalicious(prompt);
  const abs = assertCwdAllowed(cwd, cfg);
  assertCwdNotSensitive(abs);
  return abs;
}
