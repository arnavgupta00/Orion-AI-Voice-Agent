# Orion AI Voice Agent

Orion is a real-time AI voice agent that runs on Cloudflare Workers and Durable Objects, with streaming speech-to-text, streaming LLM output, low-latency text-to-speech, barge-in interruption, and an optional local Codex bridge for controlling a developer machine by voice.

The goal is simple: talk to an agent, get a spoken response quickly, and let the same interface switch between a cloud LLM and a local coding assistant.

<p align="center">
  <img src="./docs/images/orion-cloud-llm.png" alt="Orion in Cloud LLM mode" width="100%" />
</p>

<p align="center">
  <img src="./docs/images/orion-codex-bridge.png" alt="Orion connected to the Codex bridge" width="100%" />
</p>

## What Makes It Interesting

- Real-time voice loop: browser microphone to Cloudflare Worker over WebSocket, then streamed audio back to the browser.
- Durable Object per session: each call has isolated runtime state, transcript buffering, provider streams, and cancellation control.
- Low-latency response planning: the LLM stream is split into speakable sentence chunks so TTS can start before the full answer is complete.
- Barge-in support: when the user interrupts, active LLM and TTS streams are aborted and the session returns to listening.
- Dual execution modes: run fully in the cloud, or pair with a local bridge that proxies voice turns into Codex or Claude on the user's Mac.
- Visual voice interface: fullscreen WebGL orb, state-aware controls, live transcript history, model selection, reasoning selection, mute, end-call, and bridge pairing.

## Live Demo

- Web app: https://voice-agent-web.adv-dep-test.workers.dev
- Worker API: https://voice-agent-worker.adv-dep-test.workers.dev

The deployed demo may require configured server-side provider secrets for full speech and LLM functionality.

## Architecture

```text
Browser
  |
  | 16 kHz PCM audio over WebSocket
  v
Cloudflare Worker
  |
  v
VoiceSession Durable Object
  |-- STT provider: Deepgram nova-3
  |-- Turn state machine
  |-- LLM provider: Workers AI or OpenAI-compatible endpoint
  |-- Tool registry
  |-- Sentence planner
  |-- TTS provider: Deepgram or ElevenLabs
  |
  | streamed audio chunks
  v
Browser playback
```

Optional local agent path:

```text
Browser UI
  |
  v
Cloudflare VoiceSessionDO
  |
  v
Local bridge on ws://127.0.0.1:8585
  |
  | authenticated pairing token
  v
Codex / Claude executor on the local machine
```

## Monorepo Layout

```text
apps/
  web/             Next/Vite frontend and Cloudflare Worker web deployment
  worker/          Cloudflare Worker, Durable Object runtime, STT/LLM/TTS providers
  local-bridge/    Local WebSocket daemon for Codex/Claude execution
  mac-mcp/         macOS MCP tools for local machine control

packages/
  shared/          Shared protocol, schemas, and provider types
```

## Voice Pipeline

1. The browser captures microphone audio and sends PCM frames to the Worker.
2. Deepgram streams interim and final transcripts into the session runtime.
3. The turn state machine tracks listening, speaking, thinking, and interruption states.
4. The LLM streams deltas back as soon as tokens are available.
5. The planner flushes complete sentences into TTS while the LLM is still generating.
6. TTS audio streams back to the browser through the same session.
7. If the user speaks over the agent, active LLM and TTS work is cancelled.

## Modes

### Cloud LLM

The default mode runs entirely server-side on Cloudflare. It can use Workers AI or any OpenAI-compatible model provider configured through Worker secrets and environment variables.

### Codex Bridge

Codex mode uses Orion as a voice frontend for a local coding agent. The browser stores a pairing token, the local bridge listens only on localhost, and the bridge launches the configured executor from the user's machine.

## Quick Start

Requirements:

- Node.js 20+
- pnpm 10+
- Cloudflare Wrangler
- Provider keys for live STT/TTS/LLM usage

```bash
pnpm install
cp .env.example .env
```

Run the Worker and web app in separate terminals:

```bash
pnpm --filter @voice-agent/worker dev
pnpm --filter @voice-agent/web dev
```

Local URLs:

- Worker: http://localhost:8787
- Web: http://localhost:3000

## Local Bridge

Start the bridge when using Codex or Claude mode:

```bash
pnpm --filter @voice-agent/local-bridge dev
```

On first run, the bridge generates a pairing token. Paste that token into the web app or open the generated pairing URL. The bridge is intended to stay on `127.0.0.1`.

## Configuration

Secrets should be set through Wrangler or local ignored env files, never committed to Git.

Common Worker secrets:

```bash
wrangler secret put DEEPGRAM_API_KEY
wrangler secret put OPENAI_API_KEY
wrangler secret put ELEVENLABS_API_KEY
wrangler secret put BRAVE_SEARCH_API_KEY
```

Cloudflare-specific deploy credentials, account IDs, and API tokens should stay outside the public repository.

## Deployment

Backend Worker:

```bash
cd apps/worker
pnpm run deploy
```

Frontend Worker:

```bash
cd apps/web
pnpm run deploy
```

Set required Cloudflare account configuration in your shell, CI environment, or Wrangler profile instead of hardcoding it in the repository.

## Security Posture

- API keys are server-side only.
- Browser clients receive short-lived session data from `POST /session`.
- Deepgram, OpenAI-compatible, ElevenLabs, Cloudflare, and Brave credentials are not meant to be exposed to the browser.
- Local bridge pairing uses a shared token and localhost WebSocket binding.
- Public examples should contain placeholders only.
- Build artifacts, `.env` files, `.wrangler`, and provider secrets should remain ignored.

Before publishing changes publicly, run:

```bash
git status --short
git ls-files | grep -E '(^|/)(\\.env|\\.dev\\.vars|\\.wrangler|dist|build|\\.next|.*tsbuildinfo)'
```

The command should not show private env files, deploy output, or generated build metadata.

## Important Files

- [Worker runtime](./apps/worker/src/durable-objects/VoiceSessionDO.ts)
- [Voice brain](./apps/worker/src/runtime/Brain.ts)
- [Provider selection](./apps/worker/src/config/providers.ts)
- [Web voice panel](./apps/web/src/components/AgentPanel.tsx)
- [Browser voice client](./apps/web/src/lib/agent-client.ts)
- [Local bridge server](./apps/local-bridge/src/server.ts)
- [Annotated file tree](./tree.md)

## Status

Orion is a working prototype focused on real-time voice UX, Cloudflare-native session orchestration, and voice-driven developer workflows. The code is structured so reviewers can inspect the realtime pipeline, provider abstraction, and local agent bridge independently.
