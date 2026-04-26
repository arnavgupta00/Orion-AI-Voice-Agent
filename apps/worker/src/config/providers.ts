import type { Env } from "../env.js";
import type { VoiceAgentProviderConfig } from "@voice-agent/shared";
import type { QualityPreset } from "./quality-presets.js";

/**
 * resolveProviderConfig — single source of truth for which providers run.
 *
 * Rule: adding an env key (e.g. ELEVENLABS_API_KEY) auto-upgrades the stack
 * for the preset it unlocks. No code changes required when keys arrive.
 *
 * To change defaults: edit this function or `wrangler.jsonc` vars.
 */
export function resolveProviderConfig(
  env: Env,
  requestedPreset?: QualityPreset,
): VoiceAgentProviderConfig {
  const preset: QualityPreset = requestedPreset ?? env.VOICE_AGENT_DEFAULT_PRESET ?? "balanced";

  const haveDeepgram = !!env.DEEPGRAM_API_KEY;
  const haveOpenAI = !!env.OPENAI_API_KEY;
  const haveEleven = !!env.ELEVENLABS_API_KEY && !!env.ELEVENLABS_VOICE_ID;

  // STT
  const stt: VoiceAgentProviderConfig["stt"] = haveDeepgram
    ? { provider: "deepgram", model: preset === "premium" || preset === "ultra" ? "flux" : "nova-3", language: "en" }
    : { provider: "mock" };

  // LLM auto-upgrade order: RemoteAgent (Codex/Claude on the user's Mac) >
  // OpenAI-compatible (paid) > Workers AI (free) > Mock
  let llm: VoiceAgentProviderConfig["llm"];
  const executorMode = env.VOICE_AGENT_EXECUTOR ?? "llm";
  if (executorMode === "codex" || executorMode === "claude") {
    llm = {
      provider: "remote-agent",
      executor: executorMode,
      defaultCwd: env.VOICE_AGENT_BRIDGE_DEFAULT_CWD ?? "~/programming/projects",
      sandbox: env.VOICE_AGENT_BRIDGE_SANDBOX ?? "workspace-write",
      approvalPolicy: env.VOICE_AGENT_BRIDGE_APPROVAL_POLICY ?? "on-request",
    };
  } else if (haveOpenAI) {
    llm = {
      provider: "openai-compatible",
      baseUrl: env.OPENAI_BASE_URL,
      apiKey: env.OPENAI_API_KEY!,
      model: env.OPENAI_MODEL,
    };
  } else if (env.AI) {
    llm = { provider: "workers-ai", model: env.WORKERS_AI_MODEL || "@cf/meta/llama-3.1-8b-instruct" };
  } else {
    llm = { provider: "mock" };
  }

  // TTS — auto-upgrade order: ElevenLabs > Deepgram > Browser
  let tts: VoiceAgentProviderConfig["tts"];
  if (haveEleven) {
    tts = { provider: "elevenlabs", voiceId: env.ELEVENLABS_VOICE_ID! };
  } else if (haveDeepgram && preset !== "dev") {
    tts = { provider: "deepgram", model: "aura-2-asteria-en", voice: "asteria" };
  } else {
    tts = { provider: "browser" };
  }

  return { stt, llm, tts, qualityPreset: preset };
}
