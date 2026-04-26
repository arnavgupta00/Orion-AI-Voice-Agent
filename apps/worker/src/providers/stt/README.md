# STT Plugin

`SttPlugin` is the **public speech-to-text API** the voice agent uses. It wraps any
`STTProvider` (Deepgram, Mock, or your own) with:

- typed event subscriptions (`onPartial`, `onFinal`, `onAcceptedFinal`, …)
- pluggable filters that decide which finals are "real" enough to react to
- a barge-in detector you can tune at runtime
- lifecycle controls (`start/stop/pause/resume/restart/destroy`)
- runtime stats

The underlying `STTProvider` is **transport only**. Treat it as locked vendor glue —
do all your tuning at the plugin level.

---

## Quick start

```ts
import { SttPlugin } from "./SttPlugin.js";
import { DeepgramSTTProvider } from "./DeepgramSTTProvider.js";

const stt = new SttPlugin({
  provider: new DeepgramSTTProvider(env.DEEPGRAM_API_KEY, {
    model: "nova-3",
    language: "en-US",
    sampleRate: 16000,
  }),
  minFinalChars: 2,             // drop one-letter finals
  dedupeConsecutiveFinals: true,
  bargeInThreshold: { words: 2, chars: 6 },
});

stt.onAcceptedFinal(({ text }) => {
  console.log("user said:", text);
  // …feed into LLM
});
stt.onPartial(({ text }) => updateUI(text));
stt.onError(({ error }) => console.error(error));

await stt.start();
// inside your audio handler:
await stt.feed(arrayBufferChunk);
```

---

## Constructor options

| Option | Type | Default | Notes |
| --- | --- | --- | --- |
| `provider` | `STTProvider` | required | Vendor adapter (Deepgram/Mock/…). |
| `minFinalChars` | `number` | `0` | Reject finals whose trimmed text is shorter. |
| `minFinalWords` | `number` | `0` | Same, by word count. |
| `dedupeConsecutiveFinals` | `boolean` | `true` | Drop a final identical to the previous one. |
| `bargeInThreshold` | `{ words?: number; chars?: number }` | `{ words: 2, chars: 6 }` | Used by `isBargeInWorthy()`. |
| `filters` | `FinalFilter[]` | `[]` | Custom predicates run on each final. |

---

## Lifecycle

| Method | Description |
| --- | --- |
| `start()` | Connect provider; transition to running. |
| `stop()` | Close provider; emit `stopped`. |
| `pause()` | Drop incoming audio without disconnecting. |
| `resume()` | Resume forwarding audio. |
| `restart()` | `stop()` + `start()`. |
| `destroy()` | `stop()` + remove all listeners. |
| `feed(chunk)` | Push an `ArrayBuffer` of PCM into the provider. |
| `flush()` | Vendor flush hint (e.g. Deepgram `Finalize`). |

## Subscriptions

Both `on(event, cb)` and the convenience helpers return an **unsubscribe function**.

```ts
const off = stt.onAcceptedFinal((p) => …);
off();
```

| Helper | Event | Payload |
| --- | --- | --- |
| `onPartial` | `partial` | `{ text }` |
| `onFinal` | `final` | `{ text }` (raw, pre-filter) |
| `onAcceptedFinal` | `acceptedFinal` | `{ text }` (passed all filters) |
| `onRejectedFinal` | `rejectedFinal` | `{ text, reason }` |
| `onSpeechStart` | `speechStart` | `{}` |
| `onUtteranceEnd` | `utteranceEnd` | `{}` |
| `onError` | `error` | `{ error }` |
| — | `started` / `stopped` / `paused` / `resumed` | `{}` |
| — | `activity` | `{ kind: "audio" \| "event" }` |

## Filters & barge-in

```ts
stt.setMinFinalChars(3);
stt.setMinFinalWords(1);
stt.setDedupe(true);
stt.setBargeInThreshold({ words: 2, chars: 8 });

stt.addFilter((text) => /^(uh|um|hmm)\.?$/i.test(text)
  ? { ok: false, reason: "filler" }
  : { ok: true });

stt.clearFilters();

if (stt.isBargeInWorthy(partialText)) bargeIn();
```

## Inspection

| Method | Returns |
| --- | --- |
| `isRunning()` / `isPaused()` | `boolean` |
| `getLastFinal()` | last accepted final text (or `null`) |
| `getStats()` | `{ partials, finals, accepted, rejected, errors, lastEventAt, lastAudioAt }` |
| `providerName` | the wrapped vendor's `name` |

---

## Files

| File | Role | Edit? |
| --- | --- | --- |
| `SttPlugin.ts` | Public API. Tune defaults / add helpers here. | yes |
| `STTProvider.ts` | Vendor-neutral transport interface. | rarely |
| `DeepgramSTTProvider.ts` | Deepgram WSS adapter. | only for vendor params |
| `MockSTTProvider.ts` | Test stub. | yes |
