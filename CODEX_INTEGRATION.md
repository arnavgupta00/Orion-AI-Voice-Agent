# Codex / Claude Code Voice Control

Voice → Codex/Claude → your machine, with the existing voice agent as the
front-end. Designed so the user can speak a task into the call and have an AI
coding agent execute it locally on this Mac.

## Architecture (hybrid)

```
                 ┌────────────────────┐
   mic ──audio──▶│  Cloudflare Worker │  ── Deepgram STT
                 │   + VoiceSessionDO │  ── Brain orchestrator
                 │                    │  ── Deepgram / ElevenLabs TTS
                 └────────┬───────────┘
                          │ control WebSocket
                          ▼
                 ┌────────────────────┐
                 │   Browser (web)    │
                 │  agent-client.ts   │
                 │  bridge-client.ts ─┼──▶  ws://127.0.0.1:8585
                 └────────────────────┘             │
                                                    ▼
                                         ┌────────────────────┐
                                         │ apps/local-bridge  │
                                         │   (this Mac)       │
                                         │  • Codex SDK       │
                                         │  • Claude Code SDK │
                                         │  • safety.ts gate  │
                                         └────────────────────┘
```

### Why hybrid

The Codex/Claude SDKs are Node subprocess wrappers around the local CLI. They
**cannot** run inside Cloudflare Workers (no `child_process`). Audio,
turn-taking, STT, TTS, and SFU all stay in the Worker. Only the agent
*execution* is local, and the browser is the relay.

## Components

| Path | Role |
| --- | --- |
| `apps/local-bridge/` | Node 20 daemon. WS server on `ws://127.0.0.1:8585`. Hosts Codex / Claude executors. Localhost-only, shared-secret auth. |
| `apps/worker/src/providers/llm/RemoteAgentLLMProvider.ts` | LLM-shaped adapter. Instead of calling an LLM API, emits `bridge.request` server events and consumes the daemon's `bridge.event` client events (relayed by the browser), mapping them to `text_delta` so the existing planner + TTS work unchanged. |
| `apps/web/src/lib/bridge-client.ts` | Browser ↔ daemon WebSocket. Forwards `bridge.request` from Worker to daemon and `bridge.event` from daemon back to Worker. |
| `packages/shared/src/protocol.ts` | Adds `bridge.request` (server→client) and `bridge.event` (client→server). |
| `apps/worker/src/config/providers.ts` | New `VOICE_AGENT_EXECUTOR=codex\|claude\|llm` env. Default `llm` → no regression. |

## Safety

1. **Codex sandbox**: `workspace-write` + `--ask-for-approval on-request` by default.
2. **Daemon hard-deny**: paths outside `allowedRoots`, `rm -rf /`, fork bombs,
   `sudo`, mutations to `~/.ssh`, `~/.aws`, `~/.codex`, `~/.config/gh` — see
   `apps/local-bridge/src/safety.ts`.
3. **Localhost-only socket** with shared secret loaded from
   `~/.voice-agent-bridge.toml`.
4. **Checkpoint branch**: `checkpoint/pre-codex-integration` — anchored at
   `954a541` (the last green commit before this integration). `git switch
   checkpoint/pre-codex-integration` to roll back wholesale.

## Default config

- Sandbox: `workspace-write`
- Approval policy: `on-request`
- Working directory: `~/programming/projects` (configurable per session)
- Auth: `codex login` (uses your ChatGPT Plus/Pro entitlement) and `claude
  login`. The daemon never holds API keys directly.

## Running it

```bash
# 1. Authenticate the CLIs once
codex login
claude login   # if you also want Claude Code

# 2. Start the daemon (this Mac)
pnpm -C apps/local-bridge dev

# 3. Set the worker to route to it
#    wrangler.jsonc: VOICE_AGENT_EXECUTOR = "codex"

# 4. Open the web app and start a call
```

## Roadmap

- v1 (this PR): Worker + daemon plumbing, Codex executor, no UI panel.
- v2: `CodexPanel` with live activity + diff viewer.
- v3: UI approval modal + voice "yes/no" approval (gated regex).
- v4: Tailscale/cloudflared tunnel so the daemon is reachable from anywhere.
