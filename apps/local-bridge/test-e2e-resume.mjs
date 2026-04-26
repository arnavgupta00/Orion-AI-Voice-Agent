// Test resumeThread by doing two turns sharing a threadId.
import WebSocket from "ws";
const TOKEN = "aa7e0b1dd207410eaa9c701a94304652";
const URL = "ws://127.0.0.1:8585";
const CWD = "/Users/arnav/programming/projects/voice-agent";

function runTurn({ prompt, threadId }) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(URL);
    const requestId = `t_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    let outThreadId = null;
    let text = "";
    let error = null;
    const t0 = Date.now();
    const log = (...a) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
    const to = setTimeout(() => { ws.close(); reject(new Error("timeout")); }, 90_000);
    ws.on("open", () => ws.send(JSON.stringify({ type: "bridge.hello", protocolVersion: 1, token: TOKEN, clientId: "e2e-test" })));
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.type === "bridge.welcome") {
        const body = { type: "bridge.request", requestId, executor: "codex", prompt, cwd: CWD, sandbox: "workspace-write", approvalPolicy: "on-request" };
        if (threadId) body.threadId = threadId;
        ws.send(JSON.stringify(body));
        return;
      }
      if (msg.type === "bridge.event" && msg.requestId === requestId) {
        const ev = msg.event;
        if (ev.kind === "started") { outThreadId = ev.threadId; log("STARTED", ev.threadId); }
        else if (ev.kind === "text_delta") { text += ev.text; log("TEXT", ev.text.slice(0, 100).replace(/\n/g, "\\n")); }
        else if (ev.kind === "tool_started") log("TOOL_START", ev.tool, ev.detail ?? "");
        else if (ev.kind === "tool_output") log("TOOL_OUT exit=" + ev.exitCode);
        else if (ev.kind === "error") { error = ev.error; log("ERROR", ev.error); }
        else if (ev.kind === "done") { clearTimeout(to); ws.close(); resolve({ threadId: outThreadId, text, error }); }
      } else if (msg.type === "bridge.error") { clearTimeout(to); ws.close(); reject(new Error("bridge.error: " + JSON.stringify(msg.error))); }
    });
    ws.on("error", reject);
  });
}

(async () => {
  console.log("=== TURN 1 (fresh) ===");
  const r1 = await runTurn({ prompt: "Reply with exactly: turn1-ok" });
  console.log("turn1 result:", r1);
  if (r1.error || !r1.threadId) { console.log("FAIL turn1"); process.exit(1); }
  console.log("\n=== TURN 2 (resume same thread) ===");
  const r2 = await runTurn({ prompt: "Reply with exactly: turn2-ok", threadId: r1.threadId });
  console.log("turn2 result:", r2);
  const ok = !r2.error && r2.text.length > 0;
  console.log("\nRESULT:", ok ? "PASS" : "FAIL");
  process.exit(ok ? 0 : 1);
})().catch((e) => { console.error("CRASH:", e); process.exit(2); });
