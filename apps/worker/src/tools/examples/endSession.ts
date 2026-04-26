import type { Tool, ToolContext } from "../Tool.js";

/**
 * Lets the agent end the call when the user says they're done
 * ("hang up", "goodbye", "that's all", etc.). The LLM is instructed
 * (in DEFAULT_SYSTEM_PROMPT) to call this tool in those cases.
 *
 * Implementation just delegates to `ctx.endSession()`, which the
 * runtime wires to the Durable Object's session-shutdown path.
 */
export const endSessionTool: Tool = {
  definition: {
    name: "end_session",
    description:
      "End the current voice call. Use when the user clearly wants to hang up, " +
      "say goodbye, or finish the conversation (e.g. 'we're done', 'goodbye', " +
      "'hang up', 'stop the call'). Speak a brief farewell first.",
    parameters: {
      type: "object",
      properties: {
        reason: {
          type: "string",
          description: "Short reason for ending (e.g. 'user said goodbye').",
        },
      },
      required: [],
    },
    risk: "destructive",
    requiresConfirmation: false,
  },
  async execute(args: unknown, ctx: ToolContext): Promise<unknown> {
    const reason = (args as { reason?: string } | null)?.reason ?? "user requested";
    if (!ctx.endSession) return { ok: false, error: "endSession unavailable" };
    await ctx.endSession(reason);
    return { ok: true, reason };
  },
};
