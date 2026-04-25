/**
 * Worker entry. Hono on top, then a manual `/session/:id/ws` upgrade
 * route that hands off to the per-session Durable Object.
 */
import { Hono } from "hono";
import { cors } from "hono/cors";
import type { Env } from "./env.js";
import healthRoute from "./routes/health.js";
import sessionRoute from "./routes/session.js";

export { VoiceSessionDO } from "./durable-objects/VoiceSessionDO.js";

const app = new Hono<{ Bindings: Env }>();

app.use("*", cors({ origin: (origin: string | undefined, c) => {
  const allowed = c.env.ALLOWED_ORIGINS ?? "*";
  if (allowed === "*") return origin ?? "*";
  return allowed.split(",").map((s: string) => s.trim()).includes(origin ?? "") ? origin! : "";
}}));

app.route("/health", healthRoute);
app.route("/session", sessionRoute);

app.get("/", (c) =>
  c.json({
    name: "voice-agent-worker",
    routes: [
      "GET /health",
      "POST /session",
      "GET /session/:id/ws",
      "POST /session/:id/sfu/connect",
      "GET /session/:id/sfu/up",
      "GET /session/:id/sfu/down",
    ],
  }),
);

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const origin = request.headers.get("origin");
    const corsHeaders = buildCorsHeaders(origin, env.ALLOWED_ORIGINS);

    // Preflight for any /session/* sub-path (the WS upgrade itself never
    // preflights, but the SFU connect POST does).
    if (request.method === "OPTIONS" && url.pathname.startsWith("/session/")) {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    // Direct WS upgrades to the per-session DO
    const wsMatch = url.pathname.match(/^\/session\/([^/]+)\/ws$/);
    if (wsMatch) {
      const id = env.VOICE_SESSION.idFromString(wsMatch[1]!);
      const stub = env.VOICE_SESSION.get(id);
      const inner = new URL(request.url);
      inner.pathname = "/ws";
      return stub.fetch(new Request(inner.toString(), request));
    }

    // SFU sub-paths: /session/:id/sfu/{connect|pull|renegotiate|up|down}
    const sfuMatch = url.pathname.match(/^\/session\/([^/]+)\/sfu\/(connect|pull|renegotiate|up|down)$/);
    if (sfuMatch) {
      const id = env.VOICE_SESSION.idFromString(sfuMatch[1]!);
      const stub = env.VOICE_SESSION.get(id);
      const inner = new URL(request.url);
      inner.pathname = `/sfu/${sfuMatch[2]}`;
      // Forward the public origin so the DO can mint adapter callback URLs.
      const headers = new Headers(request.headers);
      headers.set("x-forwarded-host", url.host);
      headers.set("x-forwarded-proto", url.protocol.replace(":", ""));
      const forwarded = new Request(inner.toString(), {
        method: request.method,
        headers,
        body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
        // @ts-expect-error workerd accepts duplex on request init for streaming bodies
        duplex: "half",
      });
      const res = await stub.fetch(forwarded);
      // WS upgrades (/sfu/up, /sfu/down) come back as 101 — never set
      // CORS on those, the response is immutable anyway.
      if (res.status === 101) return res;
      const merged = new Response(res.body, res);
      for (const [k, v] of Object.entries(corsHeaders)) merged.headers.set(k, v);
      return merged;
    }

    return app.fetch(request, env, ctx);
  },
};

function buildCorsHeaders(origin: string | null, allowed: string | undefined): Record<string, string> {
  const allow = allowed ?? "*";
  const allowOrigin =
    allow === "*"
      ? origin ?? "*"
      : allow
          .split(",")
          .map((s) => s.trim())
          .includes(origin ?? "")
        ? origin!
        : "";
  return {
    "access-control-allow-origin": allowOrigin,
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "86400",
    vary: "origin",
  };
}
