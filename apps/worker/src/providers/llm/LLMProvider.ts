/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 * STAGE 2 — LLM PROCESSING  🔒 LOCKED
 * Streaming delta + tool-call contract owner. See providers/llm/README.md.
 * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */
/** LLM provider interface — vendor agnostic streaming. */
import type { Tool } from "../../tools/Tool.js";

export type LLMMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolCallId?: string;
};

export type LLMStreamEvent =
  | { type: "text_delta"; text: string }
  | { type: "tool_call"; name: string; arguments: unknown; id: string }
  | { type: "done" }
  | { type: "error"; error: string };

export interface LLMProvider {
  readonly name: string;
  streamResponse(params: {
    messages: LLMMessage[];
    tools: Tool[];
    signal: AbortSignal;
  }): AsyncIterable<LLMStreamEvent>;
}
