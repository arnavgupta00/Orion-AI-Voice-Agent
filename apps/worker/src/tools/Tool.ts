/** Tool primitives. Voice-safe by default: writes/destructive require confirmation. */
export type ToolRisk = "read" | "write" | "destructive" | "external";

export type ToolDefinition = {
  name: string;
  description: string;
  /** JSON Schema. Forwarded as-is to the LLM. */
  parameters: Record<string, unknown>;
  risk: ToolRisk;
  requiresConfirmation: boolean;
};

export interface ToolContext {
  sessionId: string;
  /** End the call. Provided by the runtime; tools call this for hangup. */
  endSession?: (reason?: string) => Promise<void> | void;
  // Add app-specific service handles here as the template grows.
}

export interface Tool {
  definition: ToolDefinition;
  execute(args: unknown, ctx: ToolContext): Promise<unknown>;
}
