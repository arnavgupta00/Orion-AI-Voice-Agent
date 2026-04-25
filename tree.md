# Repo map

> Navigation guide. Every file has a one-line purpose. Below the tree,
> "Common tasks → files to look at" tells you exactly which files to open
> when you want to change a specific behavior.

## Pipeline stages (segmented + locked)

The runtime is split into three folders, one per pipeline stage:

| Stage | Folder                                  | Status        | When to edit                                  |
| ----- | --------------------------------------- | ------------- | --------------------------------------------- |
| 1     | `apps/worker/src/providers/stt/`        | 🔒 LOCKED     | Only when swapping the STT vendor itself      |
| 2     | `apps/worker/src/providers/llm/`        | 🔒 LOCKED     | Only when swapping the LLM vendor itself      |
| 3     | `apps/worker/src/providers/tts/`        | ✏️ EDITABLE   | **Primary surface for voice/playback edits**  |

Each folder has a `README.md` documenting its event contract and tuning surface.
Files in locked stages carry a `STAGE N — 🔒 LOCKED` banner at the top.

## Annotated tree

```
voice-agent/
├── package.json                       — pnpm workspace root
├── pnpm-workspace.yaml                — workspace globs (apps/*, packages/*)
├── tsconfig.base.json                 — strict TS config inherited by all packages
├── .env.example                       — every env var the system reads
├── README.md                          — quick start + stack overview
├── tree.md                            — this file
│
├── packages/
│   └── shared/                        — types/schemas shared by web + worker
│       └── src/
│           ├── index.ts               — barrel export
│           ├── protocol.ts            — ClientEvent / ServerEvent / AgentState
│           ├── schemas.ts             — zod validators for HTTP boundaries
│           └── providers.ts           — VoiceAgentProviderConfig type
│
├── apps/
│   ├── worker/                        — Cloudflare Worker backend (Hono + DO)
│   │   ├── wrangler.jsonc             — Worker config: DO bindings, vars
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── index.ts               — Hono entry; mounts routes; routes /session/:id/ws to DO
│   │       ├── env.ts                 — typed Env interface (vars + secrets)
│   │       │
│   │       ├── routes/
│   │       │   ├── health.ts          — GET /health
│   │       │   └── session.ts         — POST /session: issues controlWsUrl + RTK creds
│   │       │
│   │       ├── durable-objects/
│   │       │   └── VoiceSessionDO.ts  — one DO per call: hosts WS + runtime
│   │       │
│   │       ├── runtime/               — provider-agnostic agent core
│   │       │   ├── VoiceAgentRuntime.ts   — orchestrates STT→LLM→TTS pipeline
│   │       │   ├── TurnStateMachine.ts    — IDLE→LISTENING→…→SPEAKING FSM
│   │       │   ├── BargeInController.ts   — abort + restart on user interrupt
│   │       │   ├── ResponsePlanner.ts     — buffers LLM deltas into TTS chunks
│   │       │   ├── TranscriptBuffer.ts    — bounded conversation history
│   │       │   └── TraceLogger.ts         — per-turn timing/cost trace
│   │       │
│   │       ├── providers/             — vendor adapters (segmented per pipeline stage)
│   │       │   ├── stt/                            — 🔒 STAGE 1 LOCKED
│   │       │   │   ├── README.md                   — contract + tuning notes
│   │       │   │   ├── STTProvider.ts              — interface
│   │       │   │   ├── DeepgramSTTProvider.ts      — Deepgram nova-3 live WS
│   │       │   │   └── MockSTTProvider.ts          — tests / dev
│   │       │   ├── llm/                            — 🔒 STAGE 2 LOCKED
│   │       │   │   ├── README.md                          — contract + tuning notes
│   │       │   │   ├── LLMProvider.ts                     — interface
│   │       │   │   ├── MockLLMProvider.ts                 — echoes user text
│   │       │   │   ├── OpenAICompatibleLLMProvider.ts     — OpenAI / Groq / OpenRouter
│   │       │   │   └── WorkersAILLMProvider.ts            — Cloudflare Workers AI (llama-3.1-8b)
│   │       │   └── tts/                            — ✏️ STAGE 3 EDITABLE (primary edit surface)
│   │       │       ├── README.md                   — contract + common edits
│   │       │       ├── TTSProvider.ts              — interface (keep stable)
│   │       │       ├── BrowserTTSProvider.ts       — Web Speech (client-side fallback)
│   │       │       ├── DeepgramTTSProvider.ts      — Deepgram aura-2 stream
│   │       │       └── ElevenLabsTTSProvider.ts    — ElevenLabs stream
│   │       │
│   │       ├── tools/                 — tool-use system
│   │       │   ├── Tool.ts            — Tool / ToolDefinition types
│   │       │   ├── ToolRegistry.ts    — name→Tool map; per-session
│   │       │   └── examples/
│   │       │       ├── weather.ts        — READ-risk demo tool
│   │       │       └── createTicket.ts   — WRITE-risk demo tool (confirm)
│   │       │
│   │       └── config/
│   │           ├── agent.ts            — system prompt + default tool set
│   │           ├── providers.ts        — resolveProviderConfig(env, preset)
│   │           └── quality-presets.ts  — dev/balanced/premium/ultra labels
│   │
│   └── web/                           — vinext (Next.js on Vite) frontend
│       ├── next.config.js
│       ├── tailwind.config.js
│       ├── postcss.config.js
│       ├── package.json
│       └── src/
│           ├── app/
│           │   ├── layout.tsx         — root layout (dark theme)
│           │   ├── page.tsx           — single route, renders <AgentPanel />
│           │   └── globals.css        — Tailwind + reset
│           │
│           ├── components/
│           │   ├── AgentPanel.tsx     — full-screen UI: sphere + controls + transcript
│           │   └── VoiceSphere.tsx    — R3F shader sphere (audio-reactive, dual-mode palette)
│           │
│           └── lib/
│               ├── agent-client.ts    — orchestrator: POST /session → WS → mic loop
│               ├── use-agent-session.ts — zustand store (state/transcript/amp)
│               ├── audio/
│               │   └── mic-capture.ts — getUserMedia + AudioWorklet PCM16
│               └── tts/
│                   └── web-speech.ts  — Web Speech API wrapper + amp pulse
```

---

## Common tasks → files to look at

| I want to…                                     | Open these                                                                                |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------- |
| **Change the agent's role / system prompt**    | `apps/worker/src/config/agent.ts` (`DEFAULT_SYSTEM_PROMPT`) — or pass `systemPrompt` in `POST /session` body |
| **Swap STT provider** (e.g. add OpenAI Realtime) | `apps/worker/src/providers/stt/` (add new adapter) → wire in `apps/worker/src/config/providers.ts` |
| **Swap LLM** (Anthropic, Gemini, local…)       | `apps/worker/src/providers/llm/` (new adapter) → `config/providers.ts` |
| **Swap TTS** (ElevenLabs/Cartesia)             | `apps/worker/src/providers/tts/` → set `ELEVENLABS_API_KEY` + `ELEVENLABS_VOICE_ID` |
| **Tune turn-taking / pauses**                  | `runtime/TurnStateMachine.ts` and Deepgram `utterance_end_ms` in `providers/stt/DeepgramSTTProvider.ts` |
| **Adjust barge-in latency**                    | `runtime/BargeInController.ts` (server) + `lib/agent-client.ts → interrupt()` (client)    |
| **Add a tool / function**                      | New file under `apps/worker/src/tools/examples/`, register in `config/agent.ts → defaultTools()` |
| **Make tools require/skip confirmation**       | `Tool.definition.requiresConfirmation` flag in the tool file                              |
| **Change the sphere look (colors / motion)**   | `apps/web/src/components/VoiceSphere.tsx` (palette consts + VERT/FRAG shaders)            |
| **Change the layout / controls / brand**       | `apps/web/src/components/AgentPanel.tsx`                                                  |
| **Add a new HTTP endpoint**                    | `apps/worker/src/routes/` (new file) + register in `apps/worker/src/index.ts`             |
| **Add a binding (KV, R2, AI, AE)**             | `apps/worker/wrangler.jsonc` + extend `apps/worker/src/env.ts`                            |
| **Change default quality preset**              | `wrangler.jsonc → vars.VOICE_AGENT_DEFAULT_PRESET` or pass `preset` in `POST /session`    |
| **Trace a single turn end-to-end**             | `runtime/VoiceAgentRuntime.runTurn()` — instrument via `runtime/TraceLogger.ts`           |
| **Switch from ws-dev to RealtimeKit (WebRTC)** | Set `RTK_ORG_ID` + `RTK_API_KEY` secrets; `routes/session.ts → createRtkMeeting()` will activate |
| **See what providers will run for current env**| `apps/worker/src/config/providers.ts → resolveProviderConfig()` — the auto-upgrade rules  |

---

## Provider-resolution rules (auto-upgrade)

Set in `apps/worker/src/config/providers.ts`:

| Env present                              | STT                  | LLM                     | TTS              |
| ---------------------------------------- | -------------------- | ----------------------- | ---------------- |
| (none)                                   | mock                 | mock                    | browser          |
| `DEEPGRAM_API_KEY`                       | deepgram nova-3      | mock                    | deepgram aura-2  |
| `+ OPENAI_API_KEY`                       | deepgram nova-3      | openai-compatible       | deepgram aura-2  |
| `+ ELEVENLABS_API_KEY` + `_VOICE_ID`     | deepgram nova-3      | openai-compatible       | elevenlabs       |
| `preset=premium` or `ultra`              | deepgram **flux**    | (same)                  | (same)           |

Adding a key is enough — no code edit needed.
