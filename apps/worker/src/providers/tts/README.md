# TTS Plugin

`TtsPlugin` is the **"voice function"** the agent calls. It wraps any `TTSProvider`
(Deepgram, ElevenLabs, Browser, or your own) with a queue-backed, interruptible
speech API.

The big idea: **the agent decides what to speak.** You don't have to pipe every
LLM token through TTS. You can:

```ts
await tts.speak("Got it.");                   // short ack now
tts.enqueue("Looking that up for you…");      // queue more
tts.stop();                                   // hard interrupt
tts.setVoice("aura-2-luna-en");               // hot-swap voice
await tts.speakStream(llmTokenStream);        // pipe an LLM stream when you do want it
```

The runtime uses `speakStream()` for the default LLM-driven response, but tool
handlers and custom agent code can call `speak()` / `enqueue()` whenever they
want to say something specific (or interrupt the in-flight stream).

---

## Quick start

```ts
import { TtsPlugin } from "./TtsPlugin.js";
import { DeepgramTTSProvider } from "./DeepgramTTSProvider.js";

const tts = new TtsPlugin({
  provider: new DeepgramTTSProvider(env.DEEPGRAM_API_KEY, { model: "aura-2-asteria-en" }),
  voice: { rate: 1.0, language: "en-US" },
  audioSink: (chunk, mime) => publishToWebRTC(chunk, mime), // optional
});

tts.onAudioStart(({ mimeType, sampleRate }) => emit({ type: "agent.audio.start", mimeType, sampleRate }));
tts.onAudioChunk(({ rms }) => emit({ type: "agent.amplitude", rms, t: Date.now() }));
tts.onSpeakEnd(() => emit({ type: "agent.audio.end" }));
tts.onTextForBrowser(({ text }) => emit({ type: "agent.speak", text })); // browser-side TTS

await tts.speak("Hello there.");
```

---

## Constructor options

| Option | Type | Default | Notes |
| --- | --- | --- | --- |
| `provider` | `TTSProvider` | required | Vendor adapter. |
| `voice` | `VoiceConfig` | `{}` | Initial voice/prosody. |
| `audioSink` | `(chunk, mime) => void \| Promise<void>` | `undefined` | Where audio bytes go. Replace any time with `setAudioSink()`. |

`VoiceConfig`: `{ voice?, rate?, pitch?, volume?, language? }` — vendor-dependent;
some providers ignore some fields.

## The voice function

| Method | Description |
| --- | --- |
| `speak(text, opts?)` | Say `text`; resolves on completion, rejects if cancelled. |
| `speakStream(asyncIter, opts?)` | Stream sentence chunks (e.g. from `ResponsePlanner`) as one speech. |
| `enqueue(text, opts?)` | Fire-and-forget. Returns the speech `id`. |

`SpeakOptions` extends `VoiceConfig` and adds:

| Option | Default | Notes |
| --- | --- | --- |
| `id` | auto | Override the speech id used in events. |
| `interrupt` | `false` | If true, stop current speech and jump the queue. |

## Control

| Method | Effect |
| --- | --- |
| `stop()` | Cancel current + clear queue. Future `speak()` still works. |
| `cancelCurrent()` | Cancel only the active speech; queued items still run. |
| `clearQueue()` | Drop queued items, let current finish. |
| `pause()` / `resume()` | Suspend the audio sink (provider keeps streaming so it doesn't stall). |
| `destroy()` | `stop()` + remove all listeners + drop sink. |

## Voice config (hot-swap any time)

```ts
tts.setVoice("aura-2-luna-en");
tts.setRate(1.1);
tts.setPitch(0);
tts.setVolume(0.9);
tts.setLanguage("en-GB");
tts.getVoice(); // → readonly snapshot
tts.setAudioSink(newSink);
```

## Subscriptions

Both `on(event, cb)` and the convenience helpers return an **unsubscribe**.

| Helper | Event | Payload |
| --- | --- | --- |
| `onSpeakStart` | `speakStart` | `{ id, text }` (`text=null` if streamed) |
| `onAudioStart` | `audioStart` | `{ id, mimeType, sampleRate? }` |
| `onAudioChunk` | `audioChunk` | `{ id, audio, mimeType, rms, timestampMs }` |
| `onSentenceEnd` | `sentenceEnd` | `{ id, text }` |
| `onTextForBrowser` | `textForBrowser` | `{ id, text }` (browser-side TTS path) |
| `onSpeakEnd` | `speakEnd` | `{ id, durationMs, chunks }` |
| `onSpeakCancelled` | `speakCancelled` | `{ id }` |
| `onQueueDrained` | `queueDrained` | `{}` |
| `onError` | `error` | `{ id, error }` |
| — | `paused` / `resumed` / `destroyed` | `{}` |

## Inspection

| Method | Returns |
| --- | --- |
| `isSpeaking()` / `isPaused()` | `boolean` |
| `isClientSide()` | true for `BrowserTTSProvider` (no audio bytes are produced server-side) |
| `getQueueLength()` | pending speeches |
| `getCurrentId()` | active speech id, or `null` |
| `getStats()` | `{ speeches, cancelled, errors, totalChunks, totalAudioBytes, lastSpeakStartedAt, lastSpeakEndedAt }` |
| `providerName` | wrapped vendor's `name` |

---

## Patterns

**Agent picks what to speak (don't echo every LLM token):**

```ts
// inside a tool handler:
const result = await api.lookup(args);
if (result.confidence < 0.5) {
  await tts.speak("I'm not sure about that — could you clarify?", { interrupt: true });
  return;
}
await tts.speak(`Found it. The answer is ${result.value}.`);
```

**Hard barge-in:**

```ts
bargeIn.onInterrupt(() => tts.stop());
```

**Hot-swap voice between sentences:**

```ts
await tts.speak("In English: hello.");
tts.setVoice("aura-2-luna-en");
await tts.speak("And again, with a different voice.");
```

---

## Files

| File | Role | Edit? |
| --- | --- | --- |
| `TtsPlugin.ts` | Public API. Tune queue/voice defaults here. | yes |
| `TTSProvider.ts` | Vendor-neutral transport interface. | rarely |
| `DeepgramTTSProvider.ts` | Deepgram REST adapter (linear16 frames). | only for vendor params |
| `ElevenLabsTTSProvider.ts` | ElevenLabs adapter. | only for vendor params |
| `BrowserTTSProvider.ts` | Routes text to client `speechSynthesis`. | yes |
