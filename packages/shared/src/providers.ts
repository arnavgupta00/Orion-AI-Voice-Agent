import type { QualityPreset } from "./protocol.js";

/**
 * Provider-routing config. Resolved server-side from env + preset; never sent
 * to the browser. Adding a key in `.env` is enough to upgrade the stack:
 * see `apps/worker/src/config/providers.ts` → `resolveProviderConfig()`.
 */
export type VoiceAgentProviderConfig = {
  stt: STTConfig;
  llm: LLMConfig;
  tts: TTSConfig;
  qualityPreset: QualityPreset;
};

export type STTConfig =
  | { provider: "deepgram"; model: "nova-3" | "flux"; language?: string }
  | { provider: "mock" };

export type LLMConfig =
  | { provider: "mock" }
  | { provider: "workers-ai"; model: string }
  | {
      provider: "openai-compatible";
      baseUrl: string;
      apiKey: string;
      model: string;
    }
  | {
      /**
       * Routes "LLM" calls to the local-bridge daemon over the browser.
       * No keys live in the worker — auth is `codex login` / `claude login`
       * on the user's Mac.
       */
      provider: "remote-agent";
      executor: "codex" | "claude";
      defaultCwd: string;
      sandbox: "read-only" | "workspace-write" | "danger-full-access";
      approvalPolicy: "untrusted" | "on-request" | "never";
    };

export type TTSConfig =
  | { provider: "browser" }
  | { provider: "deepgram"; model: string; voice: string }
  | { provider: "elevenlabs"; voiceId: string; modelId?: string }
  | { provider: "cartesia"; voiceId: string; modelId?: string };
