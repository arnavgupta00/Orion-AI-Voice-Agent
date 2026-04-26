/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 * STAGE 2 — LLM PROCESSING  🔒 LOCKED
 * Streaming delta + tool-call contract owner. See providers/llm/README.md.
 * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */
/** LLM provider interface — vendor agnostic streaming. */
import type { Tool } from "../../tools/Tool.js";

export type LLMToolCall = {
  id: string;
  name: string;
  /** Stringified JSON arguments. */
  arguments: string;
};

export type LLMMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** Set on `tool` messages: matches the assistant's tool_call id. */
  toolCallId?: string;
  /** Set on `assistant` messages that issued tool calls. */
  toolCalls?: LLMToolCall[];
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
