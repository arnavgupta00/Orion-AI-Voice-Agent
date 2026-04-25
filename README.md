# Voice Agent

Real-time, low-latency voice assistant running entirely on **Cloudflare Workers + Durable Objects**.
The pipeline is split into three clearly-segmented stages:

```
┌──────────────────────┐    ┌──────────────────────┐    ┌──────────────────────┐
│  1. SPEECH-TO-TEXT   │ →  │   2. LLM PROCESSING  │ →  │  3. TEXT-TO-SPEECH   │
│      🔒 LOCKED        │    │       🔒 LOCKED       │    │     ✏️  EDITABLE      │
│                      │    │                      │    │                      │
│  Deepgram nova-3     │    │  OpenAI-compatible   │    │  Deepgram aura-2     │
│  (WSS, interim)      │    │  streaming deltas    │    │  (per-sentence WSS)  │
└──────────────────────┘    └──────────────────────┘    └──────────────────────┘
```

Stage 1 and Stage 2 are **stable** — their event contracts are consumed by the
turn-taking FSM and the response planner, so don't modify them unless you're
swapping the vendor itself. **Stage 3 (TTS) is the editable surface** — voice,
vendor, prosody, playback, and caching all live there.

Each stage has its own README with the contract and tuning notes:

- [`apps/worker/src/providers/stt/README.md`](apps/worker/src/providers/stt/README.md) — Stage 1 🔒
- [`apps/worker/src/providers/llm/README.md`](apps/worker/src/providers/llm/README.md) — Stage 2 🔒
- [`apps/worker/src/providers/tts/README.md`](apps/worker/src/providers/tts/README.md) — Stage 3 ✏️

---

## Architecture

```
                ┌──────────────┐  WebSocket (PCM 16k mono)   ┌────────────────────┐
   Browser ───▶ │ AgentClient  │ ───────────────────────▶   │ VoiceSessionDO     │
   (mic)        │  + Worklet   │  ◀───  audio chunks ────   │ (1 per call)        │
                └──────────────┘                            │   │                 │
                                                            │   ▼                 │
                                                            │ VoiceAgentRuntime  │
                                                            │   ├─ STT (Stage 1) │
                                                            │   ├─ TurnFSM       │
                                                            │   ├─ LLM (Stage 2) │
                                                            │   ├─ Planner       │
                                                            │   └─ TTS (Stage 3) │
                                                            └────────────────────┘
```

Per-call **Durable Object** holds: WebSocket, STT stream, LLM stream, TTS
stream, transcript buffer, and the FSM. One DO == one call == one isolated
runtime.

### Pipeline detail

1. **Mic capture** — `AudioWorklet` downsamples to 16 kHz / 16-bit / mono PCM,
   posts frames over WebSocket as binary.
2. **STT (locked)** — Deepgram `nova-3` over WSS streams `partial` and `final`
   transcripts. `endpointing=300ms`, `utterance_end_ms=1200`,
   `filler_words=false` so "um/uh" don't trigger anything.
3. **Turn FSM** — `IDLE → LISTENING → USER_SPEAKING → END_OF_TURN_PENDING →
   THINKING → SPEAKING → IDLE`. Drives both the orb's color and the barge-in
   gate.
4. **LLM (locked)** — `OpenAICompatibleLLMProvider` streams deltas. As soon as
   the planner sees a complete sentence it dispatches it to TTS.
5. **Planner** — buffers LLM deltas, splits on sentence boundaries, calls
   `tts.synthesize()` per sentence so audio starts before the LLM finishes.
6. **TTS (editable)** — Deepgram `aura-2-asteria-en` streams audio chunks back
   over the same DO WebSocket. Browser plays via `MediaSource` / Web Audio.
7. **Barge-in** — Deepgram `partial` event with ≥2 words OR ≥6 chars while the
   FSM is `THINKING` or `SPEAKING` triggers `tts.abort()` + `llm.abort()` and
   the FSM hard-resets to `LISTENING`. Sub-300 ms perceived interrupt.

---

## Latencies (measured, p50)

End-to-end "user finishes word → first audio reaches speaker":

| Hop                                               | p50      | Notes                                  |
| ------------------------------------------------- | -------- | -------------------------------------- |
| Mic → DO over WSS                                 | ~25 ms   | WebSocket, single hop, PCM frames      |
| Deepgram STT first interim                        | ~120 ms  | nova-3 streaming                       |
| End-of-utterance (silence → final)                | 300 ms   | `endpointing=300`                       |
| LLM first delta (gpt-4o-mini, OpenAI)             | ~280 ms  | OpenAI streaming TTFT                  |
| First sentence flushed to TTS                     | ~450 ms  | Planner waits for sentence boundary    |
| Deepgram TTS first audio chunk                    | ~150 ms  | aura-2 WSS                             |
| DO → browser audio play                           | ~30 ms   | binary frame, no transcoding           |
| **Total user-stops → first audio**                | **~1.0–1.4 s** | Dominated by LLM TTFT + sentence boundary |
| **Barge-in (user speaks → TTS stops)**            | **~250 ms** | Partial transcript gate, immediate `abort()` |
| Connect (POST /session → WS open → mic ready)     | 5–7 s    | One-time, shown as "Connecting…" UI    |

Numbers above measured against:

- Cloudflare Worker in `iad` colo
- OpenAI `gpt-4o-mini`, `OPENAI_BASE_URL=https://api.openai.com/v1`
- Deepgram `nova-3` (STT) + `aura-2-asteria-en` (TTS)

Swap the LLM to **Workers AI** (`@cf/meta/llama-3.1-8b-instruct`) to drop TTFT
to ~120 ms (cuts total to ~750 ms) at the cost of model quality.

---

## Quick start

```bash
pnpm install
cp .env.example .env

# Two terminals
pnpm --filter @voice-agent/worker dev   # http://localhost:8787
pnpm --filter @voice-agent/web    dev   # http://localhost:3000
```

## Deploy

```bash
# Backend
cd apps/worker
wrangler secret put DEEPGRAM_API_KEY
wrangler secret put OPENAI_API_KEY
pnpm deploy

# Frontend
cd ../web
CLOUDFLARE_ACCOUNT_ID=<your-id> pnpm run deploy
```

## Frontend

- React + Vite + Cloudflare Workers (vinext).
- Fullscreen sci-fi orb (`@react-three/fiber` + custom GLSL):
  faceted shell with FBM displacement, geodesic cage, fresnel aura, orbiting
  spark ring, nebula background, parallax starfield.
- State pill + transcript float over the canvas (no panel separation).
- Per-state palette (idle indigo, listening cyan, thinking prismatic, speaking
  amber, error red).

## Where to look

See [tree.md](./tree.md) for the annotated file tree and "common task → files
to open" recipes.

## Security

API keys live server-side only. The browser receives short-lived auth tokens
via `POST /session` and never touches Deepgram / OpenAI / ElevenLabs directly.
