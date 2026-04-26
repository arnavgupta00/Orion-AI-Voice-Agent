# STT — Plugin API

`SttPlugin` is the typed-callback wrapper around any `STTProvider`. The runtime
(`Brain`) is the only consumer.

## Files

| File | Role |
| --- | --- |
| `STTProvider.ts` | Vendor-agnostic interface. |
| `SttPlugin.ts` | Lifecycle + dedupe + barge-in helpers + typed callbacks. |
| `DeepgramSTTProvider.ts` | Default vendor (Nova-3 over WSS). |
| `MockSTTProvider.ts` | For tests. |

## Usage

```ts
const stt = new SttPlugin({ provider: new DeepgramSTTProvider(KEY) });
await stt.start();
stt.onAcceptedFinal(({ text }) => console.log("user said:", text));
stt.onPartial(({ text }) => updatePartialUI(text));
stt.feed(pcmChunk);              // 16-bit LE @ 16 kHz mono
await stt.stop();
```

## Options

| Option | Default | Effect |
| --- | --- | --- |
| `provider` | required | Vendor adapter. |
| `dedupeConsecutiveFinals` | `true` | Drop a final equal to the previous accepted one. |
| `bargeInThreshold` | `{words:2,chars:6}` | Threshold used by `isBargeInWorthy()`. |

## Events

| Event | Payload |
| --- | --- |
| `speechStart` | `{ timestampMs }` |
| `partial` | `{ text, words }` |
| `utteranceEnd` | `{ timestampMs }` |
| `acceptedFinal` | `{ text }` |
| `error` | `{ error }` |

## Adding a vendor

1. Implement `STTProvider` in `providers/stt/<Name>STTProvider.ts`.
2. Wire it in `config/providers.ts` behind an env feature flag.
