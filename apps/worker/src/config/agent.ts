import { weatherTool } from "../tools/examples/weather.js";
import { createTicketTool } from "../tools/examples/createTicket.js";
import { ToolRegistry } from "../tools/ToolRegistry.js";

/**
 * Per-session agent configuration: system prompt, persona, tools, voice.
 *
 * To change the agent's role / personality / instructions:
 *   - Edit DEFAULT_SYSTEM_PROMPT below, OR
 *   - Override `VOICE_AGENT_SYSTEM_PROMPT` env var in wrangler.jsonc, OR
 *   - Pass `systemPrompt` in the POST /session request body.
 */
export const DEFAULT_SYSTEM_PROMPT =
  "You are a friendly, concise voice assistant. Keep replies under two sentences. " +
  "Speak naturally — no emojis, no markdown, no bullet lists. If you need to call a tool, do so silently.";

/** Build the default tool registry. Add new tools here. */
export function defaultTools(): ToolRegistry {
  return new ToolRegistry([weatherTool, createTicketTool]);
}
