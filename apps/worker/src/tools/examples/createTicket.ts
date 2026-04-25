import type { Tool } from "../Tool.js";

/** Demo WRITE-risk tool — confirmation required before execution. */
export const createTicketTool: Tool = {
  definition: {
    name: "create_ticket",
    description: "Create a support ticket.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string" },
        priority: { type: "string", enum: ["low", "medium", "high"] },
      },
      required: ["title"],
    },
    risk: "write",
    requiresConfirmation: true,
  },
  async execute(args) {
    const { title, priority = "medium" } = (args ?? {}) as { title?: string; priority?: string };
    return { id: `ticket_${Date.now()}`, title, priority, status: "open" };
  },
};
