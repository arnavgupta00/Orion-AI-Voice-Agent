# Stage 3 — Text to Speech  ✏️ EDITABLE

> This is the stage you'll iterate on most: voice swap, vendor swap, prosody,
> per-sentence streaming behavior, client playback. Edit freely — just keep
> the public `TTSProvider` interface stable so `ResponsePlanner` and the web
> client keep working.

## Responsibility

Take the planner's sentence-level chunks (already split by `ResponsePlanner`)
and produce audio the browser can play, while supporting **mid-sentence abort**
on barge-in.

## Files

| File                      | Purpose                                                     |
| ------------------------- | ----------------------------------------------------------- |
| `TTSProvider.ts`          | Interface (KEEP STABLE)                                     |
| `DeepgramTTSProvider.ts`  | Production: Deepgram `aura-2-asteria-en` per-sentence stream |
| `ElevenLabsTTSProvider.ts`| Optional: ElevenLabs streaming                              |
| `BrowserTTSProvider.ts`   | Fallback / no-key dev: Web Speech API on the client         |

## Event contract (what the web client consumes)

```ts
type TTSEvent =
  | { type: "audio"; chunk: ArrayBuffer; mime: string }   // server-side providers
  | { type: "say";   text: string }                        // browser-side provider
  | { type: "sentence_end" }
  | { type: "done" }
  | { type: "error"; error: string };
```

## Things you'll probably want to change here

- **Voice / model**: `aura-2-asteria-en` → another aura voice, or ElevenLabs voice ID.
- **Streaming granularity**: per-sentence vs per-clause vs full-utterance.
- **Client playback**: see `apps/web/src/lib/tts/web-speech.ts` and the audio
  playback path in `apps/web/src/lib/agent-client.ts`.
- **Prosody / SSML / pitch / rate**: provider constructor args.
- **Caching**: identical assistant outputs could be cached to KV/R2 for cost.

## What you must NOT break

- `provider.abort()` must immediately stop emitting `audio` events and resolve
  the in-flight `synthesize()` call. `BargeInController` depends on this for
  sub-300ms interruption.
- `sentence_end` events must continue to fire so the UI can update mouth/orb
  amplitude in time.
