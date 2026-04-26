/**
 * Wire protocol shared between browser, Worker, and Durable Object.
 * The data channel and dev WebSocket transport both use these JSON messages.
 *
 * Audio itself flows over WebRTC (RealtimeKit meeting) — these events
 * carry control + transcript + state only.
 */

export type ClientEvent =
  | { type: "session.start"; preset?: QualityPreset }
  | { type: "user.interrupt"; timestampMs: number }
  | { type: "tool.confirm"; toolCallId: string; approved: boolean }
  | { type: "session.end" }
  | { type: "ping"; t: number }
  | { type: "debug.say"; text: string }; // dev: drive a turn without speaking

export type ServerEvent =
  | { type: "session.ready"; sessionId: string; meetingId: string; rtkAuthToken: string }
  | { type: "state"; state: AgentState }
  | { type: "transcript.partial"; text: string }
  | { type: "transcript.final"; text: string }
  | { type: "agent.thinking" }
  | { type: "agent.text.delta"; text: string }
  | { type: "agent.speak"; text: string } // BrowserTTSProvider asks client to speak via Web Speech
  | { type: "agent.audio.start"; mimeType?: string; sampleRate?: number }
  | { type: "agent.audio.end" }
  | { type: "agent.amplitude"; rms: number; t: number } // Safari fallback for AI-side reactivity
  | { type: "sfu.ready" } // SFU adapters are connected; AI audio will arrive over WebRTC
  | { type: "tool.call"; id: string; name: string; arguments: unknown; requiresConfirmation: boolean }
  | { type: "tool.result"; id: string; result: unknown }
  | { type: "session.ended"; reason: string }
  | { type: "error"; error: string }
  | { type: "pong"; t: number };

export type AgentState =
  | "idle"
  | "connecting"
  | "listening"
  | "user_speaking"
  | "end_of_turn_pending"
  | "thinking"
  | "speaking"
  | "interrupted"
  | "error";

export type QualityPreset = "dev" | "balanced" | "premium" | "ultra";
