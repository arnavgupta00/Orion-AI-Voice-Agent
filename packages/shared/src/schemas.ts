import { z } from "zod";

export const QualityPresetSchema = z.enum(["dev", "balanced", "premium", "ultra"]);

export const SessionStartRequestSchema = z.object({
  preset: QualityPresetSchema.optional(),
  systemPrompt: z.string().max(4000).optional(),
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
