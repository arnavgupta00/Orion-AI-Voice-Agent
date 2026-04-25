/**
 * Thin client over the Cloudflare Realtime SFU (Calls) HTTPS API and the
 * WebSocket Media-Transport-Adapter API.
 *
 *   Base URL: https://rtc.live.cloudflare.com/v1/apps/{appId}
 *   Auth    : Authorization: Bearer {appToken}
 *
 * Docs:
 *   https://developers.cloudflare.com/realtime/sfu/https-api/
 *   https://developers.cloudflare.com/realtime/sfu/media-transport-adapters/websocket-adapter/
 */

const BASE = "https://rtc.live.cloudflare.com/v1";

export class SfuClient {
  constructor(
    private appId: string,
    private appToken: string,
  ) {}

  private async req<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${BASE}/apps/${this.appId}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.appToken}`,
        "content-type": "application/json",
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const err = new Error(`SFU ${method} ${path} ${res.status}: ${text.slice(0, 300)}`) as Error & {
        status?: number;
      };
      err.status = res.status;
      throw err;
    }
    return (await res.json()) as T;
  }

  /** Retry an SFU request while it returns 425 "session not ready". */
  private async reqWithReadyRetry<T>(
    method: string,
    path: string,
    body: unknown,
    { tries = 30, delayMs = 250, maxDelayMs = 1000 }: { tries?: number; delayMs?: number; maxDelayMs?: number } = {},
  ): Promise<T> {
    let lastErr: unknown;
    for (let i = 0; i < tries; i++) {
      try {
        return await this.req<T>(method, path, body);
      } catch (err) {
        const status = (err as { status?: number }).status;
        if (status !== 425) throw err;
        lastErr = err;
        const wait = Math.min(maxDelayMs, delayMs * (i + 1));
        await new Promise((r) => setTimeout(r, wait));
      }
    }
    throw lastErr ?? new Error("SFU not ready after retries");
  }

  /** Create a new SFU session. Returns its sessionId. */
  async newSession(): Promise<{ sessionId: string }> {
    return this.req("POST", "/sessions/new");
  }

  /**
   * Add tracks to an existing SFU session.
   *
   * For pushing local tracks you supply an SDP offer with a sendrecv (or
   * sendonly) transceiver and a `mid`; the SFU returns an SDP answer.
   *
   * For pulling remote tracks (cross-session) supply
   *   `{ location: "remote", sessionId, trackName }`
   * with no mid; the SFU returns a new transceiver in its answer.
   */
  async newTracks(
    sessionId: string,
    body: {
      sessionDescription?: { type: "offer"; sdp: string };
      tracks: Array<
        | { location: "local"; mid: string; trackName: string }
        | { location: "remote"; sessionId: string; trackName: string }
      >;
    },
  ): Promise<{
    sessionDescription?: { type: "answer"; sdp: string };
    requiresImmediateRenegotiation?: boolean;
    tracks: Array<{
      trackName: string;
      mid?: string;
      sessionId?: string;
      location?: "local" | "remote";
      errorCode?: string;
      errorDescription?: string;
    }>;
  }> {
    return this.reqWithReadyRetry("POST", `/sessions/${sessionId}/tracks/new`, body);
  }

  /**
   * Create a WebSocket ingest adapter (audio enters SFU from your WS).
   * Returns the new SFU sessionId + trackName the audio is published as.
   */
  async createIngestAdapter(opts: {
    trackName: string;
    /** Public wss:// URL. SFU connects to this and reads Packet messages. */
    endpoint: string;
  }): Promise<{
    tracks: Array<{ trackName: string; adapterId: string; sessionId: string; endpoint: string }>;
  }> {
    return this.req("POST", "/adapters/websocket/new", {
      tracks: [
        {
          location: "local",
          trackName: opts.trackName,
          endpoint: opts.endpoint,
          inputCodec: "pcm",
          mode: "buffer",
        },
      ],
    });
  }

  /**
   * Create a WebSocket stream adapter (audio leaves SFU to your WS).
   * SFU connects to your endpoint and pushes Packet messages.
   */
  async createStreamAdapter(opts: {
    sessionId: string;
    trackName: string;
    endpoint: string;
  }): Promise<{
    tracks: Array<{ trackName: string; adapterId: string; endpoint: string }>;
  }> {
    return this.req("POST", "/adapters/websocket/new", {
      tracks: [
        {
          location: "remote",
          sessionId: opts.sessionId,
          trackName: opts.trackName,
          endpoint: opts.endpoint,
          // SFU requires `outputCodec` for stream adapters. Audio is sent
          // out as 48 kHz interleaved stereo Int16 LE inside Packet frames,
          // matching what the worker decodes in /sfu/up.
          outputCodec: "pcm",
          mode: "stream",
        },
      ],
    });
  }

  async closeAdapter(adapterId: string): Promise<void> {
    await this.req("POST", "/adapters/websocket/close", { tracks: [{ adapterId }] });
  }

  /** Renegotiate a session with a fresh SDP answer/offer. */
  async renegotiate(
    sessionId: string,
    body: { sessionDescription: { type: "answer" | "offer"; sdp: string } },
  ): Promise<void> {
    await this.req("PUT", `/sessions/${sessionId}/renegotiate`, body);
  }
}
