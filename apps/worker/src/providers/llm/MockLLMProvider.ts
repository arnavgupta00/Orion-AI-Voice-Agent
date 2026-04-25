import type { LLMMessage, LLMProvider, LLMStreamEvent } from "./LLMProvider.js";

/**
 * Trivial provider that streams back an echo response token-by-token.
 * Used when no real LLM key is set so the full pipeline still works.
 */
export class MockLLMProvider implements LLMProvider {
  readonly name = "mock";
  async *streamResponse(params: {
    messages: LLMMessage[];
    signal: AbortSignal;
  }): AsyncIterable<LLMStreamEvent> {
    const last = params.messages.filter((m) => m.role === "user").at(-1);
    const reply = last?.content ? `You said: ${last.content}` : "I'm listening.";
    for (const word of reply.split(" ")) {
      if (params.signal.aborted) return;
      await new Promise((r) => setTimeout(r, 40));
      yield { type: "text_delta", text: word + " " };
    }
    yield { type: "done" };
  }
}
