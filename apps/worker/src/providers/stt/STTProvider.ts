/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 * STAGE 1 — SPEECH TO TEXT  🔒 LOCKED
 * Pipeline contract owner. See providers/stt/README.md before editing.
 * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */
/**
 * STT provider interface — the runtime never knows which vendor is plugged in.
 *
 * Implementations live alongside this file:
 *   - DeepgramSTTProvider.ts  (default, day-one)
 *   - MockSTTProvider.ts      (tests)
 *
 * To add a new STT vendor: implement this interface, then wire it in
 * `apps/worker/src/config/providers.ts`.
 */
export type STTPartial = { type: "partial"; text: string; confidence?: number; timestampMs: number };
export type STTFinal = { type: "final"; text: string; confidence?: number; startMs?: number; endMs?: number };
export type STTEvent =
  | STTPartial
  | STTFinal
  | { type: "speech_started"; timestampMs: number }
  | { type: "utterance_end"; timestampMs: number }
  | { type: "error"; error: string };

export interface STTProvider {
  readonly name: string;
  connect(): Promise<void>;
  sendAudio(chunk: ArrayBuffer): Promise<void>;
  onEvent(callback: (event: STTEvent) => void): void;
  flush?(): Promise<void>;
  close(): Promise<void>;
}
