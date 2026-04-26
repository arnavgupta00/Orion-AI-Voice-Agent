#!/usr/bin/env node
/**
 * test-llm.mjs  — smoke-tests the deployed voice-agent worker
 *
 * Usage:
 *   node test-llm.mjs                          # run all 4 prompts
 *   node test-llm.mjs "What time is it in India?"
 *
 * Connects via WebSocket (debug.say), bypasses mic/TTS, and prints every
 * LLM event (text deltas, tool calls, tool results, errors, agent speak).
 *
 * env vars:
 *   WORKER_URL   default: https://voice-agent-worker.adv-dep-test.workers.dev
 *   MODEL        default: @cf/openai/gpt-oss-20b
 *   TIMEOUT_MS   default: 30000
 */
import { WebSocket } from "ws";

const WORKER_URL = process.env.WORKER_URL ?? "https://voice-agent-worker.adv-dep-test.workers.dev";
const MODEL      = process.env.MODEL ?? "@cf/openai/gpt-oss-20b";
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS ?? 40_000);

async function createSession() {
  const res = await fetch(`${WORKER_URL}/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cloudModel: MODEL }),
  });
  if (!res.ok) throw new Error(`POST /session failed: ${res.status} ${await res.text()}`);
  const data = await res.json();
  return { sessionId: data.sessionId, wsUrl: data.controlWsUrl };
}

const DEFAULT_PROMPTS = [
  "What is the current time in India?",
  "Tell me about the Bully album by Mitski.",
  "What is the latest news about Donald Trump?",
  "Goodbye.",
];

const prompts = process.argv.slice(2).length
  ? process.argv.slice(2)
  : DEFAULT_PROMPTS;

// ANSI colours
const C = {
  reset: "\x1b[0m",
  bold:  "\x1b[1m",
  red:   "\x1b[31m",
  green: "\x1b[32m",
  yellow:"\x1b[33m",
  cyan:  "\x1b[36m",
  gray:  "\x1b[90m",
};

function tag(label, color) {
  return `${color}${C.bold}[${label}]${C.reset}`;
}

async function runPrompt(promptText) {
  console.log(`\n${C.bold}${"─".repeat(60)}${C.reset}`);
  console.log(`${tag("PROMPT", C.cyan)} ${promptText}`);
  console.log(`${C.bold}${"─".repeat(60)}${C.reset}`);

  const { sessionId, wsUrl } = await createSession();
  console.log(`${tag("SESSION", C.gray)} ${sessionId.slice(0, 16)}… → ${wsUrl.slice(0, 60)}…`);

  return new Promise((resolve) => {
    const ws = new WebSocket(wsUrl);
    let started = false;
    let spokenText = "";
    let toolCalls = 0;
    let errors = 0;

    const finish = (reason) => {
      clearTimeout(timer);
      ws.removeAllListeners();
      try { ws.close(); } catch {}
      console.log(
        `\n${tag("SUMMARY", C.gray)} spoken=${JSON.stringify(spokenText)} ` +
        `tools=${toolCalls} errors=${errors} reason=${reason}`
      );
      resolve({ spokenText, toolCalls, errors });
    };

    const timer = setTimeout(() => {
      console.log(`${tag("TIMEOUT", C.red)} No session.ready or took too long`);
      finish("timeout");
    }, TIMEOUT_MS);

    ws.on("error", (err) => {
      console.error(`${tag("WS ERROR", C.red)}`, err.message);
      finish("ws-error");
    });

    ws.on("message", (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }

      switch (msg.type) {
        case "session.ready":
          if (started) return;
          started = true;
          console.log(`${tag("READY", C.green)} sending: ${promptText}`);
          ws.send(JSON.stringify({ type: "debug.say", text: promptText }));
          break;

        case "agent.thinking":
          process.stdout.write(`${tag("THINK", C.yellow)} …\n`);
          break;

        case "agent.text.delta":
          process.stdout.write(msg.text ?? "");
          spokenText += msg.text ?? "";
          break;

        case "agent.speak":
          // Full TTS sentence from BrowserTTSProvider
          console.log(`\n${tag("SPEAK", C.green)} ${msg.text}`);
          spokenText = msg.text;
          break;

        case "tool.call":
          toolCalls++;
          console.log(
            `\n${tag("TOOL→", C.yellow)} ${msg.name}  ` +
            C.gray + JSON.stringify(msg.arguments).slice(0, 120) + C.reset
          );
          break;

        case "tool.result":
          console.log(
            `${tag("←TOOL", C.yellow)} ` +
            C.gray + JSON.stringify(msg.result).slice(0, 200) + C.reset
          );
          break;

        case "agent.activity":
          if (msg.activity?.kind === "tool") {
            const a = msg.activity;
            const statusColor = a.status === "failed" ? C.red : C.green;
            console.log(`${tag("ACT", statusColor)} ${a.tool} · ${a.status}${a.detail ? ` · ${a.detail}` : ""}`);
          }
          break;

        case "error":
          errors++;
          console.log(`\n${tag("ERROR", C.red)} ${msg.error}`);
          break;

        case "session.ended":
          console.log(`${tag("ENDED", C.cyan)} ${msg.reason}`);
          finish("session-ended");
          break;

        case "agent.audio.end":
          // Audio stream finished — prompt is done
          if (spokenText || toolCalls) finish("audio-end");
          break;

        default:
          // ignore pong, transcript.partial, amplitude, etc.
          break;
      }
    });

    ws.on("close", () => finish("ws-close"));
  });
}

// Ensure ws package is available
try {
  await import("ws");
} catch {
  console.error('Missing ws package. Run: npm install ws  (or: pnpm add ws)');
  process.exit(1);
}

for (const p of prompts) {
  await runPrompt(p);
  // small gap between prompts so we don't share DO state
  await new Promise(r => setTimeout(r, 1500));
}
console.log(`\n${C.bold}Done.${C.reset}\n`);
