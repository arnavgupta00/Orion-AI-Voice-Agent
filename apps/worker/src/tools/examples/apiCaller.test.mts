/**
 * Ad-hoc smoke test for apiCallerTool. Run via:
 *   pnpm -C apps/worker exec tsx src/tools/examples/apiCaller.test.mts
 * (no test framework needed — uses node's built-in fetch + assert)
 */
import assert from "node:assert/strict";
import { apiCallerTool } from "./apiCaller.js";

const ctx = { sessionId: "test" };
let failures = 0;

async function t(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`  \u2713 ${name}`);
  } catch (err) {
    failures++;
    console.error(`  \u2717 ${name}`);
    console.error(err);
  }
}

console.log("api_caller smoke tests");

await t("GET httpbin /get returns JSON", async () => {
  const r = (await apiCallerTool.execute(
    { url: "https://httpbin.org/get", queryParams: { hello: "world" } },
    ctx,
  )) as { ok: boolean; status: number; body: { args: { hello: string } } };
  assert.equal(r.ok, true);
  assert.equal(r.status, 200);
  assert.equal(r.body.args.hello, "world");
});

await t("POST httpbin /post with JSON body", async () => {
  const r = (await apiCallerTool.execute(
    {
      url: "https://httpbin.org/post",
      method: "POST",
      body: { foo: 42, bar: "baz" },
    },
    ctx,
  )) as { ok: boolean; status: number; body: { json: { foo: number; bar: string }; headers: Record<string, string> } };
  assert.equal(r.ok, true);
  assert.equal(r.body.json.foo, 42);
  assert.equal(r.body.json.bar, "baz");
  assert.match(
    r.body.headers["Content-Type"] ?? r.body.headers["content-type"] ?? "",
    /application\/json/i,
  );
});

await t("custom headers forwarded", async () => {
  const r = (await apiCallerTool.execute(
    {
      url: "https://httpbin.org/headers",
      headers: { "X-Test-Header": "voice-agent-test" },
    },
    ctx,
  )) as { ok: boolean; body: { headers: Record<string, string> } };
  assert.equal(r.ok, true);
  assert.equal(r.body.headers["X-Test-Header"], "voice-agent-test");
});

await t("404 returns ok=false but status 404", async () => {
  const r = (await apiCallerTool.execute(
    { url: "https://httpbin.org/status/404" },
    ctx,
  )) as { ok: boolean; status: number };
  assert.equal(r.ok, false);
  assert.equal(r.status, 404);
});

await t("invalid URL → error", async () => {
  const r = (await apiCallerTool.execute(
    { url: "not-a-url" },
    ctx,
  )) as { ok: boolean; error: string };
  assert.equal(r.ok, false);
  assert.match(r.error, /Invalid URL/);
});

await t("missing URL → error", async () => {
  const r = (await apiCallerTool.execute({}, ctx)) as { ok: boolean; error: string };
  assert.equal(r.ok, false);
  assert.match(r.error, /Missing/);
});

await t("non-http protocol rejected", async () => {
  const r = (await apiCallerTool.execute(
    { url: "ftp://example.com/file" },
    ctx,
  )) as { ok: boolean; error: string };
  assert.equal(r.ok, false);
  assert.match(r.error, /Unsupported protocol/);
});

await t("timeout fires", async () => {
  const r = (await apiCallerTool.execute(
    { url: "https://httpbin.org/delay/5", timeoutSeconds: 1 },
    ctx,
  )) as { ok: boolean; timeout?: boolean };
  assert.equal(r.ok, false);
  assert.equal(r.timeout, true);
});

await t("text/plain endpoint returns string body", async () => {
  const r = (await apiCallerTool.execute(
    { url: "https://httpbin.org/robots.txt" },
    ctx,
  )) as { ok: boolean; body: unknown };
  assert.equal(r.ok, true);
  assert.equal(typeof r.body, "string");
});

if (failures > 0) {
  console.error(`\n${failures} test(s) failed`);
  process.exit(1);
}
console.log("\nAll tests passed");
