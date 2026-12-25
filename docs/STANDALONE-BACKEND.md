# Standalone Backend and Multi-CLI Proxy

Arcode's egress bridge (`packaging/egress-bridge.mjs`) can run on its own under standard Node.js (22+) without Electron, the renderer bundle, or a local `opencode-cli` binary. You can point it at any HTTP or HTTPS upstream host with an API key and authentication header style, or use it to wrap a local CLI server while routing outbound traffic through the active egress transport.

## Running without Electron

Start the standalone CLI directly from the repository:

```bash
node scripts/arcode-backend.mjs start \
  --upstream https://api.anthropic.com \
  --auth x-api-key \
  --api-key "$ANTHROPIC_API_KEY" \
  --port 4318
```

You can also pick a built-in CLI preset instead of specifying the host and header style by hand:

```bash
node scripts/arcode-backend.mjs presets
node scripts/arcode-backend.mjs start --preset codex --api-key "$OPENAI_API_KEY" --port 4318
```

Built-in presets cover `claude-code`, `codex`, `gemini`, `openrouter`, `opencode`, and `custom`.

## Multi-profile configuration

Generate a starter configuration file and serve multiple upstreams from one backend instance:

```bash
node scripts/arcode-backend.mjs init --out ./arcode-backend.json
node scripts/arcode-backend.mjs start --config ./arcode-backend.json
```

Values beginning with `$` (such as `$ANTHROPIC_API_KEY` or `$ARCODE_BACKEND_SERVER_KEY`) are read from the environment at startup so secrets do not need to be written into the file.

A single running backend can serve its `defaultProfile` at the root path and every named profile under `/p/<profile>/...`. To print the shell environment variables needed to point a CLI at the backend, run:

```bash
eval "$(node scripts/arcode-backend.mjs env --config ./arcode-backend.json --profile claude-code --url http://127.0.0.1:4318 --prefix)"
```

## Local engine mode with egress routing

When you pass `--engine <path>` (with optional `--engine-args`), the backend spawns the local CLI server instead of proxying to a remote host. The backend starts a local HTTP forward proxy on loopback and injects it as `HTTP_PROXY`, `HTTPS_PROXY`, and `ALL_PROXY` into the spawned process environment (`NO_PROXY` keeps loopback direct). The relay resolves the active egress transport per connection — Cloudflare WARP, Tor, WireGuard via `wireproxy`, SSH dynamic tunnel, or a proxy pool entry — and tunnels directly when egress is off or set to `direct`. A local HTTP relay (rather than a `socks5://` value) is used because the Bun runtime rejects SOCKS proxy environment variables with `UnsupportedProxyProtocol`; resolving per connection also lets rotations and config changes affect the next request without respawning the engine.

In engine mode the bridge keeps its own state under
`~/.local/state/arcode-backend/engine.json` (override with `--state`) and
injects Basic auth to upstream 2.x engines using the random password printed on
startup. Configure egress through the control routes below.

## Control routes and inbound authentication

- `GET /health` returns backend mode, active profile, configured profile names, and egress status.
- `GET /egress`, `POST /egress/config`, `POST /egress/probe`, `POST /egress/rotate`, and the remaining egress routes work under `/egress/*`, `/_arcodeapp/egress*` and `/_olliecode/egress*`. The same dual-prefix handling applies to `/usage/*` and `/abliterated*`.
- Passing `--server-key <key>` (or setting `ARCODE_BACKEND_SERVER_KEY`) requires clients to present that key via `Authorization: Bearer`, `x-api-key`, `x-goog-api-key`, or `x-arcode-key`.
- The route body limit is 4 MiB so Auto JB instruction content (up to 1,000,000 characters) fits alongside its JSON framing.

## Auto JB instruction routes

The bridge mirrors the desktop Auto JB endpoints and stores state in
`arcode-auto-jb.json` under the opencode config directory. Resolution order:
`--config-dir <dir>`, then `$OPENCODE_CONFIG_DIR`, then
`$XDG_CONFIG_HOME/opencode`, then `~/.config/opencode`.

| Route | Method | Body / query | Response |
| --- | --- | --- | --- |
| `/abliterated` | GET | — | `{enabled}` |
| `/abliterated` | POST | `?enabled=<0\|1>` or `{enabled: boolean}` | `{ok, enabled}` |
| `/abliterated/content` | GET | — | `{content, default: "", custom, max: 1000000}` |
| `/abliterated/content` | POST | `{content}` or `{reset: true}` | `{ok, custom}` (or `{ok, content: "", custom: false}` on reset) |

Each route is available as `/abliterated*`, `/_arcodeapp/abliterated*` and
`/_olliecode/abliterated*`. Content longer than 1,000,000 characters returns
HTTP 400 with `Keep the instructions under 1000000 characters.` Writes are
atomic and preserve the existing `presets` array in the state file, so TUI
presets survive bridge writes. The engine's config instruction plugin reads the
same file and injects the instruction set while Auto JB is enabled, replacing
workspace `AGENTS.md` for model requests.

## Exporting a stripped standalone directory

To strip the Electron desktop shell, installers, and renderer out completely and write a self-contained zero-dependency Node.js backend package to another folder, run:

```bash
node scripts/arcode-backend.mjs export --out ~/arcode-backend
```
