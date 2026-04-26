#!/usr/bin/env node
/**
 * CLI entry point. Loads `~/.voice-agent-bridge.toml`, generates a token
 * if missing, and starts the server.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { startServer, generateToken } from "./server.js";

interface FileConfig {
  port?: number;
  token?: string;
  allowedRoots?: string[];
  /**
   * Optional: web origin used to print a one-click pairing URL.
   * e.g. "https://voice-agent-web.pages.dev" or "http://localhost:5173".
   * Falls back to env VOICE_AGENT_WEB_URL or a Pages-style guess.
   */
  webUrl?: string;
}

const CONFIG_PATH = path.join(os.homedir(), ".voice-agent-bridge.toml");

function readConfig(): FileConfig {
  if (!fs.existsSync(CONFIG_PATH)) return {};
  const raw = fs.readFileSync(CONFIG_PATH, "utf8");
  // Minimal TOML parser — we only support `key = value` and arrays of
  // strings. No sections. Keeps the daemon dependency-light.
  const cfg: FileConfig = {};
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^\s*([a-zA-Z_]+)\s*=\s*(.+?)\s*(#.*)?$/);
    if (!m) continue;
    const key = m[1]!;
    const val = m[2]!.trim();
    if (val.startsWith("[") && val.endsWith("]")) {
      const inner = val.slice(1, -1).trim();
      if (!inner) {
        (cfg as Record<string, unknown>)[key] = [];
      } else {
        (cfg as Record<string, unknown>)[key] = inner
          .split(",")
          .map((s) => s.trim().replace(/^["']|["']$/g, ""))
          .filter(Boolean);
      }
    } else if (/^["'].*["']$/.test(val)) {
      (cfg as Record<string, unknown>)[key] = val.slice(1, -1);
    } else if (/^\d+$/.test(val)) {
      (cfg as Record<string, unknown>)[key] = Number(val);
    } else {
      (cfg as Record<string, unknown>)[key] = val;
    }
  }
  return cfg;
}

function writeTokenIfNew(token: string): void {
  const exists = fs.existsSync(CONFIG_PATH);
  const header = exists ? "" : "# voice-agent local bridge config\n";
  const block =
    !exists
      ? `${header}port = 8585\ntoken = "${token}"\nallowedRoots = ["${path.join(os.homedir(), "programming/projects")}"]\nwebUrl = ""\n`
      : "";
  if (block) {
    fs.writeFileSync(CONFIG_PATH, block, { mode: 0o600 });
    console.info(`[bridge] wrote default config to ${CONFIG_PATH}`);
  }
}

/**
 * Pre-flight: confirm the user has logged into Codex (i.e. the SDK
 * will find credentials). The Codex CLI writes auth to ~/.codex/auth.json
 * after `codex login`.
 */
function checkCodexAuth(): { ok: boolean; detail: string } {
  const authPath = path.join(os.homedir(), ".codex", "auth.json");
  if (!fs.existsSync(authPath)) {
    return {
      ok: false,
      detail:
        "no ~/.codex/auth.json — run `codex login` (uses your ChatGPT subscription)",
    };
  }
  try {
    const raw = fs.readFileSync(authPath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") {
      return { ok: false, detail: "~/.codex/auth.json is malformed" };
    }
    return { ok: true, detail: authPath };
  } catch (err) {
    return { ok: false, detail: `cannot read ~/.codex/auth.json: ${String(err)}` };
  }
}

function pairingUrl(webUrl: string | undefined, token: string): string | null {
  const base = webUrl?.trim() || process.env.VOICE_AGENT_WEB_URL?.trim();
  if (!base) return null;
  try {
    const u = new URL(base);
    u.searchParams.set("bridgeToken", token);
    return u.toString();
  } catch {
    return null;
  }
}

function main(): void {
  const file = readConfig();
  const port = file.port ?? 8585;
  let token = file.token;
  if (!token) {
    token = generateToken();
    writeTokenIfNew(token);
  }
  const allowedRoots =
    file.allowedRoots && file.allowedRoots.length > 0
      ? file.allowedRoots
      : [path.join(os.homedir(), "programming/projects")];

  console.info("════════════════════════════════════════════════════════════");
  console.info("  voice-agent local bridge");
  console.info(`  listening:     ws://127.0.0.1:${port}`);
  console.info(`  allowed roots: ${allowedRoots.join(", ")}`);
  console.info(`  pairing token: ${token}`);

  const pair = pairingUrl(file.webUrl, token);
  if (pair) {
    console.info(`  pairing URL:   ${pair}`);
    console.info("                 ↑ open this in the browser to auto-pair");
  } else {
    console.info("  pairing URL:   (set webUrl in ~/.voice-agent-bridge.toml or");
    console.info("                  VOICE_AGENT_WEB_URL env to enable one-click pairing)");
    console.info(`  manual pair:   localStorage.voiceAgentBridgeToken = "${token}"`);
  }

  const auth = checkCodexAuth();
  if (auth.ok) {
    console.info(`  codex auth:    ✓ (${auth.detail})`);
  } else {
    console.info(`  codex auth:    ✗ ${auth.detail}`);
  }
  console.info("════════════════════════════════════════════════════════════");

  const server = startServer({
    host: "127.0.0.1",
    port,
    token,
    allowedRoots,
  });

  const shutdown = () => {
    console.info("\n[bridge] shutting down…");
    void server.close().then(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main();
