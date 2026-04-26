/**
 * Typed Worker bindings. Mirrors `wrangler.jsonc` `vars` + DO + secrets.
 * Update this whenever you add a binding so the DO and routes stay strict.
 */
export interface Env {
  // Bindings
  VOICE_SESSION: DurableObjectNamespace;
  AI: { run: (model: string, opts: unknown) => Promise<unknown> };

  // Vars (public)
  VOICE_AGENT_DEFAULT_PRESET: "dev" | "balanced" | "premium" | "ultra";
  RTK_BASE_URL: string;
  OPENAI_BASE_URL: string;
  OPENAI_MODEL: string;
  WORKERS_AI_MODEL: string;
  ALLOWED_ORIGINS: string;
  /**
   * Selects the LLM stack:
   *   - "llm"    (default): use the configured cloud LLM (workers-ai / openai)
   *   - "codex"  : route turns to the local-bridge daemon's Codex executor
   *   - "claude" : route turns to the local-bridge daemon's Claude executor
   */
  VOICE_AGENT_EXECUTOR?: "llm" | "codex" | "claude";
  VOICE_AGENT_BRIDGE_DEFAULT_CWD?: string;
  VOICE_AGENT_BRIDGE_SANDBOX?: "read-only" | "workspace-write" | "danger-full-access";
  VOICE_AGENT_BRIDGE_APPROVAL_POLICY?: "untrusted" | "on-request" | "never";

  // Secrets (server-only)
  DEEPGRAM_API_KEY: string;
  RTK_ORG_ID: string;
  RTK_API_KEY: string;
  CLOUDFLARE_ACCOUNT_ID: string;
  CLOUDFLARE_API_TOKEN: string;
  /** Cloudflare Realtime SFU (Calls) app id + bearer token. */
  REALTIME_SFU_APP_ID: string;
  REALTIME_SFU_APP_TOKEN: string;

  // Optional upgrade keys
  OPENAI_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;

  // Optional search key — enables the `web_search` tool.
  // Free tier: https://brave.com/search/api/ (2000 req/month, no card)
  // Set via: wrangler secret put BRAVE_SEARCH_API_KEY
  BRAVE_SEARCH_API_KEY?: string;
  GEMINI_API_KEY?: string;
  ELEVENLABS_API_KEY?: string;
  ELEVENLABS_VOICE_ID?: string;
  CARTESIA_API_KEY?: string;
  CARTESIA_VOICE_ID?: string;
}
