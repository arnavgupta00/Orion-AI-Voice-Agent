/**
 * Quality presets — see spec §6 and `config/providers.ts`.
 *
 * To change which preset is the default at deploy time, edit
 * `VOICE_AGENT_DEFAULT_PRESET` in `wrangler.jsonc`.
 */
export type QualityPreset = "dev" | "balanced" | "premium" | "ultra";

export const PRESET_DESCRIPTIONS: Record<QualityPreset, string> = {
  dev: "Mock providers + browser TTS. Works without any keys.",
  balanced: "Deepgram nova-3 STT + GPT-4o-mini + Deepgram aura-2 TTS.",
  premium: "Deepgram flux STT + GPT-4o + ElevenLabs TTS.",
  ultra: "Deepgram flux STT + best LLM available + ElevenLabs TTS.",
};
