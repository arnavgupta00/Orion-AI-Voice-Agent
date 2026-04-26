/**
 * api_caller — universal HTTP request tool for the Cloud LLM.
 *
 * Loosely modelled on the human-symbiote api-caller, but stripped down to a
 * basic, security-less, fully-functioning core:
 *   - GET / POST / PUT / DELETE / PATCH / HEAD / OPTIONS
 *   - inline headers, query params, JSON or string body
 *   - adaptive timeout via AbortController (Cloudflare Workers compatible)
 *   - JSON / text auto-parsing of response
 *
 * No saved credentials, no retries, no SSE handling — keep it simple.
 */
import type { Tool } from "../Tool.js";

type Method = "GET" | "POST" | "PUT" | "DELETE" | "PATCH" | "HEAD" | "OPTIONS";

interface Args {
  url?: string;
  method?: Method;
  headers?: Record<string, string>;
  queryParams?: Record<string, string>;
  body?: unknown;
  timeoutSeconds?: number;
}

const MAX_RESPONSE_CHARS = 16_000;
const DEFAULT_TIMEOUT_S = 15;
const MAX_TIMEOUT_S = 60;

function buildUrl(rawUrl: string, queryParams?: Record<string, string>): string {
  if (!queryParams || Object.keys(queryParams).length === 0) return rawUrl;
  const u = new URL(rawUrl);
  for (const [k, v] of Object.entries(queryParams)) {
    u.searchParams.set(k, String(v));
  }
  return u.toString();
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function truncate(text: string, max = MAX_RESPONSE_CHARS): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  return { text: text.slice(0, max), truncated: true };
}

export const apiCallerTool: Tool = {
  definition: {
    name: "api_caller",
    description:
      "Call any external HTTP API. Use this for fetching data, hitting webhooks, " +
      "or calling third-party services. Returns the response status, headers, and parsed body. " +
      "Supports GET/POST/PUT/DELETE/PATCH/HEAD/OPTIONS. Pass headers and JSON body as needed. " +
      "Adaptive timeout: bump timeoutSeconds (max 60) on retry if the call times out.",
    parameters: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Full URL to call, e.g. https://api.example.com/v1/users.",
        },
        method: {
          type: "string",
          enum: ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"],
          description: "HTTP method (default: GET).",
        },
        headers: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Optional request headers, e.g. {\"Authorization\":\"Bearer ...\"}.",
        },
        queryParams: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Optional query string parameters appended to the URL.",
        },
        body: {
          type: "string",
          description:
            "Optional request body. Pass a JSON-encoded string (e.g. '{\"key\":\"value\"}') " +
            "or a raw string. Content-Type is auto-set to application/json when the string parses as JSON.",
        },
        timeoutSeconds: {
          type: "number",
          description: "Request timeout in seconds (default: 15, max: 60).",
        },
      },
      required: ["url"],
    },
    risk: "external",
    requiresConfirmation: false,
  },

  async execute(args) {
    const a = (args ?? {}) as Args;

    // ── Validate ────────────────────────────────────────────────────────
    if (!a.url || typeof a.url !== "string") {
      return { ok: false, error: "Missing or invalid 'url' argument." };
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(a.url);
    } catch {
      return { ok: false, error: `Invalid URL: ${a.url}` };
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      return { ok: false, error: `Unsupported protocol: ${parsedUrl.protocol}` };
    }

    const method: Method = (a.method ?? "GET") as Method;
    const timeoutS = Math.min(
      Math.max(1, a.timeoutSeconds ?? DEFAULT_TIMEOUT_S),
      MAX_TIMEOUT_S,
    );

    // ── Build request ───────────────────────────────────────────────────
    const finalUrl = buildUrl(a.url, a.queryParams);
    const headers: Record<string, string> = { ...(a.headers ?? {}) };

    let body: BodyInit | undefined;
    if (a.body !== undefined && a.body !== null && method !== "GET" && method !== "HEAD") {
      if (typeof a.body === "string") {
        body = a.body;
        // If the string looks like JSON and no content-type is set, mark it.
        const trimmed = a.body.trim();
        const looksJson = trimmed.startsWith("{") || trimmed.startsWith("[");
        if (
          looksJson &&
          !Object.keys(headers).some((k) => k.toLowerCase() === "content-type")
        ) {
          headers["content-type"] = "application/json";
        }
      } else {
        body = JSON.stringify(a.body);
        if (
          !Object.keys(headers).some(
            (k) => k.toLowerCase() === "content-type",
          )
        ) {
          headers["content-type"] = "application/json";
        }
      }
    }

    // ── Execute with timeout ────────────────────────────────────────────
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutS * 1000);
    const startedAt = Date.now();

    let response: Response;
    try {
      response = await fetch(finalUrl, {
        method,
        headers,
        body,
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timeoutId);
      const elapsed = Date.now() - startedAt;
      if (err instanceof Error && err.name === "AbortError") {
        return {
          ok: false,
          error: `Request timed out after ${timeoutS}s. Increase timeoutSeconds (max ${MAX_TIMEOUT_S}) and retry.`,
          durationMs: elapsed,
          timeout: true,
        };
      }
      return {
        ok: false,
        error: `Network error: ${err instanceof Error ? err.message : String(err)}`,
        durationMs: elapsed,
      };
    }
    clearTimeout(timeoutId);

    // ── Parse response ──────────────────────────────────────────────────
    const durationMs = Date.now() - startedAt;
    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((v, k) => {
      responseHeaders[k] = v;
    });

    const contentType = (responseHeaders["content-type"] ?? "").toLowerCase();
    const rawText = await response.text();
    const { text: bodyText, truncated } = truncate(rawText);

    let parsedBody: unknown = bodyText;
    if (contentType.includes("application/json") || contentType.includes("+json")) {
      const json = safeJsonParse(bodyText);
      if (json !== null) parsedBody = json;
    }

    return {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText,
      url: response.url,
      headers: responseHeaders,
      body: parsedBody,
      truncated,
      durationMs,
    };
  },
};
