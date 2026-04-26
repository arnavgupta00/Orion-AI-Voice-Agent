/**
 * POST /session — issue ephemeral credentials for a new voice call.
 *
 * Returns:
 *   - sessionId           : opaque DO id, also used as the WS path suffix
 *   - controlWsUrl        : ws(s):// URL the browser should connect to
 *   - meetingId/rtkToken  : populated only when RTK transport is enabled
 *
 * Adding RTK (Cloudflare RealtimeKit) meeting creation: implement
 * `createRtkMeeting()` below using your `RTK_ORG_ID` + `RTK_API_KEY`.
 * The frontend will join that meeting; the realtime-agents DO will be
 * spawned as the AI participant.
 */
import { Hono } from "hono";
import { SessionStartRequestSchema } from "@voice-agent/shared";
import type { Env } from "../env.js";

const route = new Hono<{ Bindings: Env }>();

route.post("/", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const parsed = SessionStartRequestSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);

  const id = c.env.VOICE_SESSION.newUniqueId();
  const sessionId = id.toString();

  // Build the WS URL the browser will connect to. Use wss:// behind any TLS
  // termination; same-origin so CORS isn't a concern.
  const url = new URL(c.req.url);
  const wsProto = url.protocol === "https:" ? "wss:" : "ws:";
  const params = new URLSearchParams();
  if (parsed.data.preset) params.set("preset", parsed.data.preset);
  if (parsed.data.systemPrompt) params.set("systemPrompt", parsed.data.systemPrompt);
  if (parsed.data.executorMode) params.set("executorMode", parsed.data.executorMode);
  if (parsed.data.cloudModel) params.set("cloudModel", parsed.data.cloudModel);
  if (parsed.data.cloudReasoning) params.set("cloudReasoning", parsed.data.cloudReasoning);
  if (parsed.data.codexModel) params.set("codexModel", parsed.data.codexModel);
  if (parsed.data.codexReasoning) params.set("codexReasoning", parsed.data.codexReasoning);
  const controlWsUrl = `${wsProto}//${url.host}/session/${sessionId}/ws?${params.toString()}`;

  // RTK meeting (optional, only when keys are configured).
  let meetingId = "";
  let rtkAuthToken = "";
  if (c.env.RTK_ORG_ID && c.env.RTK_API_KEY) {
    try {
      const m = await createRtkMeeting(c.env, sessionId);
      meetingId = m.meetingId;
      rtkAuthToken = m.authToken;
    } catch (err) {
      console.warn("[session] RTK meeting creation failed; falling back to ws-dev:", err);
    }
  }

  return c.json({
    sessionId,
    meetingId,
    rtkAuthToken,
    rtkBaseUrl: c.env.RTK_BASE_URL,
    controlWsUrl,
  });
});

/** Create an RTK meeting + a participant token. See RealtimeKit REST docs. */
async function createRtkMeeting(env: Env, sessionId: string): Promise<{ meetingId: string; authToken: string }> {
  const auth = "Basic " + btoa(`${env.RTK_ORG_ID}:${env.RTK_API_KEY}`);

  // 1. Create meeting
  const meetingRes = await fetch(`${env.RTK_BASE_URL}/meetings`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: auth },
    body: JSON.stringify({ title: `voice-${sessionId}`, preferred_region: "ap-south-1" }),
  });
  if (!meetingRes.ok) throw new Error(`RTK meeting create ${meetingRes.status}: ${await meetingRes.text()}`);
  const meetingJson = (await meetingRes.json()) as { data: { id: string } };
  const meetingId = meetingJson.data.id;

  // 2. Add a participant (the human user)
  const partRes = await fetch(`${env.RTK_BASE_URL}/meetings/${meetingId}/participants`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: auth },
    body: JSON.stringify({ name: "User", picture_url: "", preset_name: "group_call_host" }),
  });
  if (!partRes.ok) throw new Error(`RTK participant create ${partRes.status}`);
  const partJson = (await partRes.json()) as { data: { token: string } };

  return { meetingId, authToken: partJson.data.token };
}

export default route;
