import { z } from "zod";

export const QualityPresetSchema = z.enum(["dev", "balanced", "premium", "ultra"]);
export const ExecutorModeSchema = z.enum(["llm", "codex", "claude"]);
export type ExecutorMode = z.infer<typeof ExecutorModeSchema>;
export const ReasoningEffortSchema = z.enum(["auto", "minimal", "low", "medium", "high", "extra-high"]);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export const SessionStartRequestSchema = z.object({
  preset: QualityPresetSchema.optional(),
  systemPrompt: z.string().max(4000).optional(),
  executorMode: ExecutorModeSchema.optional(),
  cloudModel: z.string().min(1).max(160).optional(),
  cloudReasoning: ReasoningEffortSchema.optional(),
  codexModel: z.string().min(1).max(160).optional(),
  codexReasoning: ReasoningEffortSchema.optional(),
});
export type SessionStartRequest = z.infer<typeof SessionStartRequestSchema>;

export const SessionStartResponseSchema = z.object({
  sessionId: z.string(),
  meetingId: z.string(),
  rtkAuthToken: z.string(),
  rtkBaseUrl: z.string().url(),
  controlWsUrl: z.string(),
});
export type SessionStartResponse = z.infer<typeof SessionStartResponseSchema>;
