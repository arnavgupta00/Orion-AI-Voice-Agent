/**
 * Buffers user/assistant turns. Caps stored history to keep DO memory small.
 */
import type { LLMMessage, LLMToolCall } from "../providers/llm/LLMProvider.js";

export class TranscriptBuffer {
  private history: LLMMessage[] = [];
  private maxTurns: number;

  constructor(systemPrompt: string, maxTurns = 20) {
    this.maxTurns = maxTurns;
    this.history.push({ role: "system", content: systemPrompt });
  }

  appendUser(text: string) {
    this.history.push({ role: "user", content: text });
    this.trim();
  }

  appendAssistant(text: string) {
    if (!text.trim()) return;
    this.history.push({ role: "assistant", content: text });
    this.trim();
  }

  /** Record an assistant message that issued one or more tool calls. */
  appendAssistantWithToolCalls(text: string, toolCalls: LLMToolCall[]) {
    if (!toolCalls.length) {
      if (text.trim()) this.appendAssistant(text);
      return;
    }
    this.history.push({ role: "assistant", content: text, toolCalls });
    this.trim();
  }

  appendToolResult(toolCallId: string, result: unknown) {
    this.history.push({
      role: "tool",
      toolCallId,
      content: typeof result === "string" ? result : JSON.stringify(result),
    });
    this.trim();
  }

  messages(): LLMMessage[] {
    return [...this.history];
  }

  private trim() {
    // Keep system + last N turns
    if (this.history.length <= this.maxTurns + 1) return;
    const sys = this.history[0]!;
    this.history = [sys, ...this.history.slice(-this.maxTurns)];
  }
}
