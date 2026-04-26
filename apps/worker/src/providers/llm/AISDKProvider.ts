/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 * AISDKProvider — wraps Vercel AI SDK `streamText` to produce our internal
 * LLMStreamEvent shape. Uses NATIVE tool-calling (no string-parsing fallback).
 *
 *   Workers AI:    createWorkersAI({ binding: env.AI })(modelId)
 *   OpenAI-compat: createOpenAICompatible({ baseURL, apiKey })(modelId)
 *
 * Tool calls arrive only as structured `tool-call` parts — never text.
 * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */
import { streamText, stepCountIs, tool, jsonSchema } from "ai";
import type { LanguageModel, ModelMessage, ToolSet } from "ai";
import { createWorkersAI } from "workers-ai-provider";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LLMMessage, LLMProvider, LLMStreamEvent } from "./LLMProvider.js";
import type { Tool } from "../../tools/Tool.js";

export class AISDKProvider implements LLMProvider {
  readonly name: string;
  constructor(
    private model: LanguageModel,
    flavour: string,
  ) {
    this.name = `ai-sdk:${flavour}`;
  }

  async *streamResponse(params: {
    messages: LLMMessage[];
    tools: Tool[];
    signal: AbortSignal;
  }): AsyncIterable<LLMStreamEvent> {
    const tools = buildToolSet(params.tools);
    const messages = toModelMessages(params.messages);

    let result;
    try {
      result = streamText({
        model: this.model,
        messages,
        tools,
        // Single LLM call per provider invocation; the Brain runs its own
        // outer iteration loop and handles tool-result reinjection. We let
        // AI SDK do at most one auto-step here.
        stopWhen: stepCountIs(1),
        abortSignal: params.signal,
      });
    } catch (e) {
      yield { type: "error", error: errMsg(e) };
      return;
    }

    try {
      for await (const part of result.fullStream) {
        if (params.signal.aborted) break;
        switch (part.type) {
          case "text-delta":
            if (part.text) yield { type: "text_delta", text: part.text };
            break;
          case "tool-call":
            yield {
              type: "tool_call",
              id: part.toolCallId,
              // Some Workers AI models (e.g. gpt-oss-20b) append "<|channel|>…"
              // separator tokens to tool names. Strip them so lookups succeed.
              name: part.toolName.replace(/<\|[^|]*\|>.*$/, "").trim(),
              arguments: part.input ?? {},
            };
            break;
          case "error":
            yield { type: "error", error: errMsg(part.error) };
            break;
          case "abort":
            return;
          // text-start, text-end, finish, finish-step, start, start-step,
          // tool-input-*, reasoning-* — ignored. Reasoning tokens are NOT
          // forwarded to TTS.
          default:
            break;
        }
      }
    } catch (e) {
      yield { type: "error", error: errMsg(e) };
    }
    yield { type: "done" };
  }
}

function buildToolSet(tools: Tool[]): ToolSet {
  const set: Record<string, ReturnType<typeof tool>> = {};
  for (const t of tools) {
    set[t.definition.name] = tool({
      description: t.definition.description,
      // Pass JSON Schema through directly so we don't need Zod conversions.
      // Cast: AI SDK's JSONSchema7 type is structurally compatible with our
      // simpler ToolJSONSchema.
      inputSchema: jsonSchema(t.definition.parameters as never),
      // Tool execution is handled by Brain.executeAndRecordTool so that
      // approvals, activity emission, and transcript recording stay in one
      // place. Returning no execute() makes the SDK emit `tool-call` and
      // stop — which is exactly the contract Brain consumes.
    });
  }
  return set as ToolSet;
}

function toModelMessages(messages: LLMMessage[]): ModelMessage[] {
  const out: ModelMessage[] = [];
  for (const m of messages) {
    if (m.role === "system") {
      out.push({ role: "system", content: m.content });
    } else if (m.role === "user") {
      out.push({ role: "user", content: m.content });
    } else if (m.role === "assistant") {
      const parts: Array<
        | { type: "text"; text: string }
        | { type: "tool-call"; toolCallId: string; toolName: string; input: unknown }
      > = [];
      if (m.content) parts.push({ type: "text", text: m.content });
      for (const tc of m.toolCalls ?? []) {
        let input: unknown = {};
        try {
          input = tc.arguments ? JSON.parse(tc.arguments) : {};
        } catch {
          input = {};
        }
        parts.push({ type: "tool-call", toolCallId: tc.id, toolName: tc.name, input });
      }
      out.push({ role: "assistant", content: parts as never });
    } else if (m.role === "tool") {
      out.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: m.toolCallId ?? "",
            toolName: "",
            output: { type: "text", value: m.content },
          },
        ] as never,
      });
    }
  }
  return out;
}

function errMsg(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "string") return e;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

/** Workers AI factory. */
export function createWorkersAIProvider(binding: unknown, modelId: string): AISDKProvider {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const wa = createWorkersAI({ binding: binding as any });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new AISDKProvider(wa(modelId as any), `workers-ai:${modelId}`);
}

/** OpenAI-compatible (OpenAI API or any provider exposing the same shape). */
export function createOpenAICompatibleProvider(
  apiKey: string,
  baseURL: string | undefined,
  modelId: string,
): AISDKProvider {
  const oa = createOpenAICompatible({
    name: "openai-compatible",
    apiKey,
    baseURL: baseURL ?? "https://api.openai.com/v1",
  });
  return new AISDKProvider(oa(modelId), `openai:${modelId}`);
}
