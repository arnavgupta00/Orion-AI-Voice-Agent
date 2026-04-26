// End-to-end test: connect to local daemon, send a bridge.request,
// stream events, verify success.
import WebSocket from "ws";

const TOKEN = "aa7e0b1dd207410eaa9c701a94304652";
const URL = "ws://127.0.0.1:8585";
const PROMPT = process.argv[2] ?? "Run `ls` in this directory and reply with the first 5 filenames.";
const CWD = "/Users/arnav/programming/projects/voice-agent";

const ws = new WebSocket(URL);
const requestId = `test_${Date.now()}`;
let firstStarted = false;
let textOut = "";
let toolEvents = 0;
let fileEvents = 0;
let errored = null;
const t0 = Date.now();

function log(...a) {
  console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
}

const timeout = setTimeout(() => {
  console.error("TIMEOUT after 90s");
  process.exit(2);
}, 90_000);

ws.on("open", () => {
  log("connected, sending hello");
    ws.send(JSON.stringify({ type: "bridge.hello", protocolVersion: 1, token: TOKEN, clientId: "e2e-test" }));
});

ws.on("message", (data) => {
  const msg = JSON.parse(data.toString());
  if (msg.type === "bridge.welcome") {
    log("welcome:", msg.allowedRoots);
    ws.send(JSON.stringify({
      type: "bridge.request",
      requestId,
      executor: "codex",
      prompt: PROMPT,
      cwd: CWD,
      sandbox: "workspace-write",
      approvalPolicy: "on-request",
    }));
    log("sent bridge.request");
    return;
  }
  if (msg.type === "bridge.event" && msg.requestId === requestId) {
    const ev = msg.event;
    switch (ev.kind) {
      case "started":
        firstStarted = true;
        log("STARTED thread", ev.threadId);
        break;
      case "text_delta":
        textOut += ev.text;
        log("TEXT:", ev.text.slice(0, 120).replace(/\n/g, "\\n"));
        break;
      case "display":
        log("DISPLAY (" + ev.markdown.length + " chars):", ev.markdown.slice(0, 120).replace(/\n/g, "\\n"));
        break;
      case "tool_started":
        toolEvents++;
        log("TOOL_START", ev.tool, ev.detail ?? "");
        break;
      case "tool_output":
        log("TOOL_OUT exit=" + ev.exitCode, (ev.output ?? "").slice(0, 80).replace(/\n/g, "\\n"));
        break;
      case "file_change":
        fileEvents++;
        log("FILE_CHANGE", ev.change, ev.path);
        break;
      case "reasoning":
        log("REASONING", ev.text.slice(0, 80));
        break;
      case "error":
        errored = ev.error;
        log("ERROR", ev.error);
        break;
      case "done":
        log("DONE");
        clearTimeout(timeout);
        ws.close();
        const ok = firstStarted && !errored && textOut.length > 0;
        console.log("\n=== SUMMARY ===");
        console.log("started:", firstStarted);
        console.log("text length:", textOut.length);
        console.log("tools:", toolEvents);
        console.log("file changes:", fileEvents);
        console.log("error:", errored);
        console.log("FINAL_TEXT:", textOut);
        console.log("RESULT:", ok ? "PASS" : "FAIL");
        process.exit(ok ? 0 : 1);
    }
  } else if (msg.type === "bridge.error") {
    log("BRIDGE.ERROR", msg.error);
    process.exit(1);
  } else {
    log("MSG", msg.type);
  }
});

ws.on("error", (e) => {
  console.error("ws error:", e.message);
  process.exit(1);
});
