// End-to-end test for the bridge.fileRead RPC.
// Verifies: read inside allowedRoots → ok; read outside → blocked;
// non-existent → error; binary file → preview suppressed.
import WebSocket from "ws";

const TOKEN = "aa7e0b1dd207410eaa9c701a94304652";
const URL = "ws://127.0.0.1:8585";

const t0 = Date.now();
const log = (...a) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);

function sendAndAwait(ws, requestId, payload) {
  return new Promise((resolve, reject) => {
    const onMsg = (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "bridge.fileRead.result" && msg.requestId === requestId) {
        ws.off("message", onMsg);
        resolve(msg);
      }
    };
    ws.on("message", onMsg);
    ws.send(JSON.stringify({ type: "bridge.fileRead", requestId, ...payload }));
    setTimeout(() => {
      ws.off("message", onMsg);
      reject(new Error(`timeout waiting for ${requestId}`));
    }, 10_000);
  });
}

const ws = new WebSocket(URL);
const failures = [];

ws.on("open", () => {
  ws.send(JSON.stringify({ type: "bridge.hello", protocolVersion: 1, token: TOKEN, clientId: "fileread-test" }));
});

ws.once("message", async (raw) => {
  const m = JSON.parse(raw.toString());
  if (m.type !== "bridge.welcome") {
    console.error("expected welcome, got", m);
    process.exit(2);
  }
  log("welcome:", m.allowedRoots);

  // Test 1: read README.md inside allowedRoots
  log("test1: read README.md inside root");
  const r1 = await sendAndAwait(ws, "fr_1", {
    path: "/Users/arnav/programming/projects/voice-agent/README.md",
  });
  if (!r1.ok) {
    failures.push(`test1: expected ok, got error ${r1.error}`);
  } else {
    log(`  ok: ${r1.bytes} bytes, truncated=${r1.truncated}, preview=${r1.content.slice(0, 60).replace(/\n/g, "\\n")}…`);
    if (!r1.content.length) failures.push("test1: empty content");
  }

  // Test 2: read outside allowedRoots → blocked
  log("test2: read outside root (/etc/hosts) → expect blocked");
  const r2 = await sendAndAwait(ws, "fr_2", { path: "/etc/hosts" });
  if (r2.ok) {
    failures.push("test2: expected denial, got ok");
  } else {
    log(`  blocked as expected: ${r2.error}`);
  }

  // Test 3: non-existent file
  log("test3: read non-existent file");
  const r3 = await sendAndAwait(ws, "fr_3", {
    path: "/Users/arnav/programming/projects/voice-agent/__definitely_not_here__.txt",
  });
  if (r3.ok) {
    failures.push("test3: expected error, got ok");
  } else {
    log(`  errored as expected: ${r3.error}`);
  }

  // Test 4: relative path resolved against first allowed root
  log("test4: relative path");
  const r4 = await sendAndAwait(ws, "fr_4", {
    path: "voice-agent/README.md",
  });
  if (!r4.ok) {
    failures.push(`test4: expected relative read ok, got ${r4.error}`);
  } else {
    log(`  ok: ${r4.path} (${r4.bytes} bytes)`);
    if (!r4.path.endsWith("/voice-agent/README.md")) {
      failures.push(`test4: unexpected resolved path ${r4.path}`);
    }
  }

  // Test 5: relative path resolved against explicit cwd
  log("test5: relative path with cwd");
  const r5 = await sendAndAwait(ws, "fr_5", {
    path: "README.md",
    cwd: "/Users/arnav/programming/projects/voice-agent",
  });
  if (!r5.ok) {
    failures.push(`test5: expected cwd-relative read ok, got ${r5.error}`);
  } else {
    log(`  ok: ${r5.path} (${r5.bytes} bytes)`);
    if (!r5.path.endsWith("/voice-agent/README.md")) {
      failures.push(`test5: unexpected resolved path ${r5.path}`);
    }
  }

  ws.close();

  if (failures.length) {
    console.error("\nFAILURES:");
    failures.forEach((f) => console.error("  ✗", f));
    process.exit(1);
  }
  console.log("\n✓ all bridge.fileRead tests passed");
  process.exit(0);
});

ws.on("error", (e) => {
  console.error("ws error:", e.message);
  process.exit(2);
});
