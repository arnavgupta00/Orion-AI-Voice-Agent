# Stage 1 — Speech to Text  🔒 LOCKED

> **Do not modify files in this folder unless changing the STT vendor itself.**
> This stage is stable and the rest of the pipeline depends on its event contract.

## Responsibility

Convert raw mic PCM (16 kHz, 16-bit, mono) into a stream of transcript events.

## Files

| File                       | Purpose                                                          |
| -------------------------- | ---------------------------------------------------------------- |
| `STTProvider.ts`           | Interface every STT adapter must implement                       |
| `DeepgramSTTProvider.ts`   | Production: Deepgram `nova-3` over WSS, interim + final results  |
| `MockSTTProvider.ts`       | Dev/tests: emits canned transcripts                              |

## Event contract (what downstream consumes)

```ts
type STTEvent =
  | { type: "speech_started" }                       // VAD energy onset (advisory only)
  | { type: "partial";   text: string; words: number }
  | { type: "final";     text: string }
  | { type: "utterance_end" }                        // endpointing fired
  | { type: "error";     error: string };
```

## Tuning surface (safe to change)

These are runtime params on `DeepgramSTTProvider`, not code structure:

- `endpointing` (ms of silence → final). Default **300**.
- `utterance_end_ms` (hard cap). Default **1200**.
- `filler_words: false` so "um/uh" don't trigger barge-in.

## Why locked

- Barge-in (in `runtime/BargeInController.ts`) gates on partial transcripts.
- `TurnStateMachine` consumes `final` + `utterance_end`.
- `VoiceAgentRuntime.handleSTT` switches on the exact event names above.

If you change event names, shapes, or timing semantics here, the whole turn-taking
FSM must be retested.
