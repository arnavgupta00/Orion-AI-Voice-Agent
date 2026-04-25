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
  VOICE_AGENT_SYSTEM_PROMPT: string;
  RTK_BASE_URL: string;
  OPENAI_BASE_URL: string;
  OPENAI_MODEL: string;
  WORKERS_AI_MODEL: string;
  ALLOWED_ORIGINS: string;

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
  GEMINI_API_KEY?: string;
  ELEVENLABS_API_KEY?: string;
  ELEVENLABS_VOICE_ID?: string;
  CARTESIA_API_KEY?: string;
  CARTESIA_VOICE_ID?: string;
}
