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
      ? `${header}port = 8585\ntoken = "${token}"\nallowedRoots = ["${path.join(os.homedir(), "programming/projects")}"]\n`
      : "";
  if (block) {
    fs.writeFileSync(CONFIG_PATH, block, { mode: 0o600 });
    console.info(`[bridge] wrote default config to ${CONFIG_PATH}`);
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
  console.info(`  pairing token: ${token}`);
  console.info(`  set in browser: localStorage.voiceAgentBridgeToken = "${token}"`);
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
