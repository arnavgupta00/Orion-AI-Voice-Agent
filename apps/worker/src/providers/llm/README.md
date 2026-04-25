# Stage 2 — LLM Processing  🔒 LOCKED

> **Do not modify files in this folder unless changing the LLM vendor itself.**
> The streaming delta contract here is what `ResponsePlanner` chunks into TTS sentences.

## Responsibility

Take the conversation history (`TranscriptBuffer`) + tool definitions and stream
back assistant tokens (or a tool-call). One call per user turn.

## Files

| File                              | Purpose                                                   |
| --------------------------------- | --------------------------------------------------------- |
| `LLMProvider.ts`                  | Interface every LLM adapter implements                    |
| `OpenAICompatibleLLMProvider.ts`  | Production: any OpenAI-shaped endpoint (OpenAI, Groq, OpenRouter, …) |
| `WorkersAILLMProvider.ts`         | Cloudflare Workers AI (`@cf/meta/llama-3.1-8b-instruct`)  |
| `MockLLMProvider.ts`              | Dev/tests: echoes the user's last line                    |

## Event contract (what `ResponsePlanner` consumes)

```ts
type LLMEvent =
  | { type: "delta";     text: string }
  | { type: "tool_call"; name: string; args: unknown; id: string }
  | { type: "done";      finishReason: "stop" | "length" | "tool_calls" }
  | { type: "error";     error: string };
```

The provider is expected to **stream deltas character-by-character or
token-by-token** so the planner can flush completed sentences to TTS as soon
as they arrive (this is what gives the agent its low time-to-first-audio).

## Tuning surface (safe to change)

- `OPENAI_BASE_URL`, `OPENAI_MODEL` env vars — swap providers without touching code.
- System prompt + tool list — see `apps/worker/src/config/agent.ts`.
- `temperature`, `max_tokens` — provider constructor args.

## Why locked

- `ResponsePlanner` assumes deltas arrive in order and `done` terminates.
- `BargeInController` calls `provider.abort()` on user interrupt — the abort
  contract must remain synchronous and idempotent.
- Tool-call arg parsing is JSON-streamed; changing shape breaks `ToolRegistry`.
