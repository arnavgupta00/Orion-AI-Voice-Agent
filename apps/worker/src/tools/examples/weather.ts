import type { Tool } from "../Tool.js";

/** Demo READ-risk tool — no confirmation required. */
export const weatherTool: Tool = {
  definition: {
    name: "get_weather",
    description: "Get the current weather for a city.",
    parameters: {
      type: "object",
      properties: { city: { type: "string", description: "City name" } },
      required: ["city"],
    },
    risk: "read",
    requiresConfirmation: false,
  },
  async execute(args) {
    const { city } = (args ?? {}) as { city?: string };
    return { city: city ?? "unknown", tempC: 21, condition: "clear" };
  },
};
