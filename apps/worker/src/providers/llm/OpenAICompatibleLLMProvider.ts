/* STAGE 2 — LLM PROCESSING 🔒 LOCKED. See providers/llm/README.md. */
import type { LLMMessage, LLMProvider, LLMStreamEvent } from "./LLMProvider.js";
import type { Tool } from "../../tools/Tool.js";

/**
 * Single adapter that speaks the OpenAI Chat Completions streaming protocol.
 * Works against:
 *   - OpenAI                (baseUrl=https://api.openai.com/v1)
 *   - Groq                  (baseUrl=https://api.groq.com/openai/v1)
 *   - OpenRouter            (baseUrl=https://openrouter.ai/api/v1)
 *   - Cloudflare Workers AI (baseUrl=https://api.cloudflare.com/client/v4/accounts/<id>/ai/v1)
 *
 * To switch model/provider, change `OPENAI_BASE_URL` + `OPENAI_MODEL` env
 * vars (see `apps/worker/wrangler.jsonc`). No code change required.
 */
export class OpenAICompatibleLLMProvider implements LLMProvider {
  readonly name = "openai-compatible";

  constructor(
    private apiKey: string,
    private baseUrl: string,
    private model: string,
  ) {}

  async *streamResponse(params: {
    messages: LLMMessage[];
    tools: Tool[];
    signal: AbortSignal;
  }): AsyncIterable<LLMStreamEvent> {
    const body = {
      model: this.model,
      stream: true,
      messages: params.messages.map((m) => ({
        role: m.role === "tool" ? "tool" : m.role,
        content: m.content,
        ...(m.toolCallId ? { tool_call_id: m.toolCallId } : {}),
      })),
      ...(params.tools.length
        ? {
            tools: params.tools.map((t) => ({
              type: "function" as const,
              function: {
                name: t.definition.name,
                description: t.definition.description,
                parameters: t.definition.parameters,
              },
            })),
          }
        : {}),
    };

    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      signal: params.signal,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(body),
    });

    if (!res.ok || !res.body) {
      yield { type: "error", error: `LLM HTTP ${res.status}: ${await res.text().catch(() => "")}` };
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    // Tool-call deltas come as fragments; assemble per index.
    const toolBuf = new Map<number, { id: string; name: string; args: string }>();

    while (!params.signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") {
          yield { type: "done" };
          return;
        }
        try {
          const json = JSON.parse(payload);
          const delta = json.choices?.[0]?.delta;
          if (!delta) continue;
          if (typeof delta.content === "string" && delta.content) {
            yield { type: "text_delta", text: delta.content };
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const i = tc.index ?? 0;
              const cur = toolBuf.get(i) ?? { id: "", name: "", args: "" };
              if (tc.id) cur.id = tc.id;
              if (tc.function?.name) cur.name = tc.function.name;
              if (tc.function?.arguments) cur.args += tc.function.arguments;
              toolBuf.set(i, cur);
            }
          }
          if (json.choices?.[0]?.finish_reason === "tool_calls") {
            for (const call of toolBuf.values()) {
              let parsed: unknown = {};
              try {
                parsed = call.args ? JSON.parse(call.args) : {};
              } catch {
                parsed = { _raw: call.args };
              }
              yield { type: "tool_call", id: call.id, name: call.name, arguments: parsed };
            }
            toolBuf.clear();
          }
        } catch {
          /* ignore malformed chunks */
        }
      }
    }
    yield { type: "done" };
  }
}
