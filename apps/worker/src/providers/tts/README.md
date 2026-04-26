# TTS — Plugin API

`TtsPlugin` is the queue-backed, interruptible voice function the agent calls.
One `speakStream()` per LLM turn; `speak()`/`stop()` ad-hoc from tools.

## Files

| File | Role |
| --- | --- |
| `TTSProvider.ts` | Vendor-agnostic interface. |
| `TtsPlugin.ts` | Queue, lifecycle, audio-sink, typed callbacks. |
| `DeepgramTTSProvider.ts` | Default — Aura over **persistent WebSocket** (low jitter). |
| `ElevenLabsTTSProvider.ts` | High-quality alt. |
| `BrowserTTSProvider.ts` | Day-zero fallback (Web Speech API in browser). |

## Usage

```ts
const tts = new TtsPlugin({
  provider: new DeepgramTTSProvider(KEY),
  audioSink: (chunk, mime) => publishToWebRTC(chunk),  // optional
});

await tts.speak("Hello, how can I help?");        // single utterance
await tts.speakStream(asyncIterableOfChunks);     // streamed (LLM → planner)
tts.stop();                                        // hard interrupt
tts.isSpeaking();                                  // → boolean
```

## Options

| Option | Default | Effect |
| --- | --- | --- |
| `provider` | required | Vendor adapter. |
| `audioSink` | none | Where audio bytes get written (e.g. WebRTC publish, WS binary). |

## Events

| Event | Payload |
| --- | --- |
| `audioStart` | `{ id, mimeType, sampleRate? }` |
| `audioChunk` | `{ id, rms }` |
| `speakEnd` | `{ id, durationMs, chunks }` |
| `speakCancelled` | `{ id }` |
| `textForBrowser` | `{ id, text }` (for `BrowserTTSProvider`) |
| `queueDrained` | `{}` |
| `error` | `{ id, error }` |

## Latency notes

- The `Brain.SentencePlanner` flushes after **3 words + comma** for the first
  chunk → first-audio latency typically 200–400 ms after the first LLM token.
- `DeepgramTTSProvider` uses a persistent WebSocket and pipelines
  `Speak`/`Flush` frames; consecutive sentences synthesise without TLS RTT.
- The plugin emits 20 ms (960 byte) PCM frames so the SFU pacer stays smooth.
