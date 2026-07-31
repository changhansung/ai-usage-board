# AI Usage Board

A tiny local web dashboard for your AI coding subscription usage — Claude (Claude Code)
and Codex today, more providers welcome. Zero npm dependencies, runs anywhere Node 20+
or Docker runs (Linux, WSL2, macOS).

It reads the credentials your CLIs already saved on disk (read-only), calls the same
official usage endpoints the vendors' own tools use, and renders session/weekly meters,
credits, and plan info in one page. No tokens ever leave your machine except to the
provider's own API.

> Provider protocol logic is ported from [OpenUsage](https://github.com/robinebers/openusage)
> (MIT, © Robin Ebers) — a native macOS menu-bar app. This project is an independent
> Linux/Docker-friendly web port, **not affiliated with or endorsed by OpenUsage**.

## Quick start

### Docker (recommended)

```sh
docker compose up -d --build
# open http://localhost:5089
```

`docker-compose.yml` mounts `~/.claude` and `~/.codex` **read-only** into the container.
The port is bound to `127.0.0.1` only — the dashboard has no auth, keep it local.

### Plain Node (no Docker)

```sh
node server.js
# open http://localhost:5089
```

## Supported providers

| Provider | Credentials read (read-only) | Metrics |
|---|---|---|
| **Claude** | `~/.claude/.credentials.json` (Claude Code CLI login) | Session %, Weekly %, per-model weekly %, extra usage $ , plan |
| **Codex** | `~/.codex/auth.json` (Codex CLI login) | Session %, Weekly %, model-specific limits, credits, rate-limit resets, plan |
| **Grok** | `~/.grok/auth.json` (Grok CLI login) | Weekly shared-pool %, pay-as-you-go cap, plan |
| **Kiro** | `~/.local/share/kiro-cli/data.sqlite3` (Kiro CLI / Amazon Q login) | Monthly credits, bonus/gift credits (promo codes), overages, plan |

If a card says the token expired, just run `claude` or `codex` once — the CLI refreshes
its own credential file and the dashboard picks it up on the next refresh.

**Token refresh policy.** Claude/Codex: never refreshed (deliberate — those vendors
rotate refresh tokens, and refreshing behind the CLI's back could invalidate its login;
their tokens also stay fresh as long as you use the CLI). Grok is the exception: its
access tokens expire within hours, so the board refreshes them exactly like the Grok CLI
does and writes the rotated tokens back to `auth.json` — and it refuses to refresh at
all when it can't persist (read-only mount), rather than risk your CLI login.

## Configuration

| Env var | Default | Meaning |
|---|---|---|
| `PORT` | `5089` | Listen port |
| `HOST` | `127.0.0.1` (`0.0.0.0` in Docker) | Bind address |
| `CLAUDE_HOME` | `~/.claude` | Claude Code config dir |
| `CODEX_HOME` | `~/.codex` | Codex config dir |
| `GROK_HOME` | `~/.grok` | Grok config dir |
| `KIRO_CLI_HOME` | `~/.local/share/kiro-cli` | Kiro CLI data dir (needs Node 22.5+ for `node:sqlite`) |
| `CACHE_MS` | `300000` | Usage cache TTL (providers rate-limit aggressively — don't lower this much) |

## API

`GET /api/usage` returns normalized JSON (`?force=1` bypasses the 5-minute cache):

```json
{
  "fetchedAt": "…",
  "providers": [
    { "id": "claude", "name": "Claude", "status": "ok", "plan": "Max 20x",
      "metrics": [ { "label": "Session", "type": "percent", "used": 12, "resetsAt": "…" } ] }
  ]
}
```

## Adding a provider

Create `providers/<name>.js` exporting `{ id, name, fetchUsage() }` and register it in
`providers/index.js` — see the comment there for the metric shapes. The upstream
[OpenUsage provider sources](https://github.com/robinebers/openusage/tree/main/Sources/OpenUsage/Providers)
and [docs](https://github.com/robinebers/openusage/tree/main/docs/providers) are the
best reference for each vendor's endpoints.

## License

MIT — see [LICENSE](LICENSE). Includes attribution to OpenUsage for the ported provider
protocol logic.
