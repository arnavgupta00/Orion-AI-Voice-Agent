import type { Tool, ToolContext } from "./Tool.js";

/**
 * Registry holds the tools available to one session. To add a tool:
 *   1. Implement `Tool` under `tools/examples/`
 *   2. Add it to the `defaultTools()` factory in `config/agent.ts`
 */
export class ToolRegistry {
  private tools = new Map<string, Tool>();

  constructor(tools: Tool[] = []) {
    for (const t of tools) this.tools.set(t.definition.name, t);
  }

  list(): Tool[] {
    return [...this.tools.values()];
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  async execute(name: string, args: unknown, ctx: ToolContext): Promise<unknown> {
    const tool = this.tools.get(name);
    if (!tool) throw new Error(`Unknown tool: ${name}`);
    return tool.execute(args, ctx);
  }
}
