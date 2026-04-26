import { weatherTool } from "../tools/examples/weather.js";
import { createTicketTool } from "../tools/examples/createTicket.js";
import { endSessionTool } from "../tools/examples/endSession.js";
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
  "Speak naturally \u2014 no emojis, no markdown, no bullet lists. If you need to call a tool, do so silently. " +
  "If the user clearly wants to end the call (e.g. 'goodbye', 'hang up', 'we're done', 'stop the call'), " +
  "first say a brief farewell, then call the `end_session` tool.";

/** Build the default tool registry. Add new tools here. */
export function defaultTools(): ToolRegistry {
  return new ToolRegistry([weatherTool, createTicketTool, endSessionTool]);
}
