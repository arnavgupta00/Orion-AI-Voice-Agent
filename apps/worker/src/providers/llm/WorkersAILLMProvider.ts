/* STAGE 2 — LLM PROCESSING 🔒 LOCKED. See providers/llm/README.md. */
import type { LLMMessage, LLMProvider, LLMStreamEvent } from "./LLMProvider.js";

/**
 * Cloudflare Workers AI LLM. Used as a free fallback when no
 * `OPENAI_API_KEY` is configured but the `AI` binding is available.
 *
 * Default model: `@cf/meta/llama-3.1-8b-instruct` (fast, good for voice).
 * Override via env var `WORKERS_AI_MODEL`.
 *
 * Streaming protocol: Workers AI returns an SSE-formatted ReadableStream
 * of `data: {"response": "<token>"}` lines, terminated by `data: [DONE]`.
 */
export class WorkersAILLMProvider implements LLMProvider {
  readonly name = "workers-ai";

  constructor(
    private ai: { run: (model: string, opts: unknown) => Promise<unknown> },
    private model: string = "@cf/meta/llama-3.1-8b-instruct",
  ) {}

  async *streamResponse(params: {
    messages: LLMMessage[];
    signal: AbortSignal;
  }): AsyncIterable<LLMStreamEvent> {
    const result = (await this.ai.run(this.model, {
      messages: params.messages.map((m) => ({ role: m.role, content: m.content })),
      stream: true,
    })) as ReadableStream<Uint8Array>;

    const reader = result.getReader();
    const decoder = new TextDecoder();
    let buf = "";

    try {
      while (true) {
        if (params.signal.aborted) {
          await reader.cancel();
          return;
        }
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });

        // Parse SSE lines: each event is a "data: ..." line ending in \n\n.
        let nl: number;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;
          try {
            const obj = JSON.parse(payload) as { response?: string };
            if (obj.response) yield { type: "text_delta", text: obj.response };
          } catch {
            /* ignore malformed chunks */
          }
        }
      }
      yield { type: "done" };
    } catch (err) {
      yield { type: "error", error: err instanceof Error ? err.message : String(err) };
    }
  }
}
