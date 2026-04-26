# @voice-agent/local-bridge

Localhost daemon that hosts the Codex SDK (and Claude Code SDK) on your Mac
and exposes them to the voice-agent browser app over a WebSocket.

```
   browser  ──ws──▶  127.0.0.1:8585  ──spawn──▶  codex CLI / claude CLI
```

## Quick start

```bash
# from repo root
pnpm install
pnpm -C apps/local-bridge dev
```

First run prints a pairing token. Paste it into the web app (or set
`localStorage.voiceAgentBridgeToken`).

The daemon binds to `127.0.0.1` only. It will refuse non-loopback
connections.

## Config — `~/.voice-agent-bridge.toml`

```toml
port = 8585
token = "auto-generated on first run"
allowedRoots = ["~/programming/projects"]
defaultExecutor = "codex"
defaultSandbox = "workspace-write"
defaultApprovalPolicy = "on-request"
```

If the file is missing, defaults are used and a token is generated and
written back.

## Authentication for the underlying CLIs

The daemon does *not* hold API keys. Run these once:

```bash
codex login          # uses your ChatGPT Plus/Pro entitlement
claude login         # if using Claude Code
```

## Wire protocol

See `src/protocol.ts`. Messages are JSON, validated with zod.

- `bridge.request` (browser → daemon): start a Codex/Claude turn.
- `bridge.event` (daemon → browser): streamed text/tool/file events.
- `bridge.cancel`, `bridge.heartbeat`.

## Safety

`src/safety.ts` is a hard-deny layer that runs *before* anything is sent to
the agent. The agent's own sandbox (`workspace-write`) is the soft layer.
