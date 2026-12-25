# Upstream gap audit vs anomalyco/opencode

Audit date: 2026-12-25. Compared `e2sy/arcode-opensource` against
[`anomalyco/opencode`](https://github.com/anomalyco/opencode) `v2.6.7`
(commit `e78283a2217c8c7501c5b45a4687ab1781f8e8c2`, latest release at audit
time).

Arcode is a desktop shell around the OpenCode engine, so the gap is mostly in
how it resolves and talks to the engine, not in missing UI code. The fork was
still wired for the stale npm build (`opencode-linux-<arch>` 1.19.6) while
upstream had moved to 2.x (`/api/info`, generated server passwords, native
`serve --service`, 174 OpenAPI paths).

## Gaps found and patched

| Area | Before | After |
| --- | --- | --- |
| Engine source | npm registry first (`opencode-linux-<arch>`, stale at 1.19.6) | GitHub release first (`anomalyco/opencode`, currently v2.6.7), SHA-256 checked against `SHA256SUMS`; npm kept as explicit legacy fallback |
| Android/Termux | resolver tried Linux/npm artifacts and failed late | explicit Android detection with a pointer to `scripts/build-termux.sh` / `--from`; no upstream Android asset exists |
| Termux build | none (only Windows/Linux Electron builds) | `scripts/build-termux.sh` compiles upstream source with Bun for the `android-arm64` target, patches under `packaging/patches/opencode-termux.patch`, stages a terminal-only tree |
| Termux runtime | none | `launcher/termux/arcode` runs the staged engine with an isolated XDG root and autoupdate disabled; for interactive TUI launches it starts/reuses the local egress bridge and injects `--server <bridge-url>` with `ARCODE_TERMUX_LOCAL_SERVER=1`, then cleans the bridge up on exit; `scripts/verify-termux.sh` checks the tree |
| Termux desktop parity | desktop-only Auto JB editor/override and Usage Shield/Auto-Reset controls absent from the TUI | `packaging/patches/opencode-arcode-parity.patch` injects Auto JB instructions in the engine config plugin, suppresses workspace instructions while Auto JB is on, treats the launcher bridge as a local server, and registers a built-in TUI plugin with `/autojb`, `/shield`, `/reset-limit`, `/rotate-ip`, footer indicators, and rotate-and-resume on provider limit errors; the bridge answers `/_arcodeapp/abliterated*` and `/_olliecode/abliterated*` on the shared `arcode-auto-jb.json` |
| Termux TUI renderer | upstream `@opentui/core` 0.9.18 has no `android-arm64` asset; `Tui.run` failed with `Unsupported OpenTUI Node asset target: android-arm64` | `scripts/termux-opentui-alias.mjs` rewrites the root `@opentui/*` catalog to `npm:@androidtui/*@0.9.17`; the engine embeds the fork's Bionic `libopentui.so` and the TUI renders under Termux |
| 2.x server password | bridge ignored stdout password (1.19 had none) | bridge and `stock-engine-service.js` strip ANSI, parse `server password ...`, persist it, and send Basic auth upstream |
| 2.x 404 responses | compat ran only on HTML SPA fallbacks; unknown DELETE always returned 204 | compat still handles 1.19 HTML; 2.x bare 404s go through compat only for whitelisted routes; JSON errors such as `SessionNotFoundError` pass through; unknown DELETE returns 404 JSON |
| State collision | engine-mode state defaulted to `~/.local/state/opencode/service.json`, the same file native 2.x `serve --service` registers | engine-mode default moved to `~/.local/state/arcode-backend/engine.json`; usage ledger and egress config sit beside it |
| Service shim check | Linux verifier expected shim only when `--service` was absent | 2.x engines do implement `--service`, but the shim stays installed so the egress bridge owns the advertised URL; verifier accepts that pairing |
| Patcher `--check` | `--check` still wrote the bridge/shim files next to the bundle | `--check` forces report-only/dry-run mode and never writes resources |
| Termux tests | egress-bridge test used a `/usr/bin/env node` stub directly | POSIX launcher wrapper for stub engines on non-Windows; new coverage for 2.x JSON 404 passthrough, bare 404 compat, DELETE whitelist, and shim password capture |

## What is already native in upstream 2.6.7

Probed against the locally built `v2.6.7` engine (`serve --hostname 127.0.0.1
--port 0`):

- `server listening on <url>` followed by `server password <random>` on stdout;
  unauthenticated `/api/*` requests get `401` JSON; Basic auth uses
  `opencode:<password>`.
- `/openapi.json` exposes 174 paths, including `/api/info`, `/api/config`,
  `/api/skill`, `/api/vcs`, `/api/mcp`, `/api/project`, `/api/form`,
  `/api/config/shell`, `/api/model/default`, `/api/agent/build`,
  `/api/provider`, `/api/model`, `/api/command`, `/api/location`,
  `/api/worktree`, `/api/credential`, `/api/experimental/usage/limits`,
  `/api/experimental/session/stats`, `/api/experimental/artifacts`,
  `/api/experimental/automation`, `/api/experimental/job`.
- Prompt bodies are flat: `{id?, text, files?, agents?, skills?, metadata?,
  delivery?, resume?}` with `FileAttachment` requiring `data` (base64), `mime`
  and `source {type: "inline" | "uri", uri?}`. The bridge's old
  `{prompt:{...}}` translation only runs after a 400 `missing key prompt`
  response, so it stays dormant on 2.x.
- `serve --service` writes `service.json` under `$XDG_STATE_HOME/opencode` for
  standard channels, and `opencode-<channel>.db` for non-standard channels.
- Remaining 404s on the probe: `/api/permission`, `/api/config/providers`,
  `/api/question`, `/api/tool`, `/api/experimental/config`,
  `/api/session/:id/abort` (fork-era or desktop-only shapes). The bridge compat
  layer stays for those and for legacy 1.19 engines.

## What stays fork-only (intentional)

- The Electron desktop shell, Windows/Linux packaging, installers and signing.
- License-gate removal in `src/desktop/out/main/index.js`
  (`scripts/apply-opensource-patch.mjs`); upstream has no Arcode gate.
- Egress Shield (`/_arcodeapp/egress*`), Usage Shield ledger and IP rotation /
  limit reset stack.
- Auto JB instruction editing and workspace `AGENTS.md` replacement
  (`/autojb`, `/_arcodeapp/abliterated*`), plus the TUI parity plugin exposing
  Usage Shield, Auto-Rotate on Limit, Auto-Resume Chat, Reset Limit Now and
  Rotate IP in the terminal app.
- The Termux build is terminal-only: no Electron, no renderer, no browser SPA
  assets.

## Verification used

```bash
node scripts/check-repo.mjs
node scripts/apply-opensource-patch.mjs src/desktop --check --json
node scripts/test-egress-bridge.mjs
node scripts/test-service-shim.mjs
bash scripts/verify-linux.sh
bash scripts/build-termux.sh
bash scripts/verify-termux.sh --app build/termux/arcode
TMPDIR=$PWD/build/cache/tmp python3 scripts/test-termux-limit-bypass.py
TMPDIR=$PWD/build/cache/tmp python3 scripts/test-termux-parity-tui.py
```

The Termux TUI was started under a pseudo-terminal through the staged launcher
with an isolated `ARCODE_TERMUX_ROOT`: it rendered the OpenCode 2.6.7 screen
without the OpenTUI asset error and exited cleanly with the bridge and engine
reaped. `scripts/test-termux-parity-tui.py` drives the desktop-matched TUI
interactions under the same PTY harness: footer eye toggle and quick rotate
(history + toast), Auto JB toggle and edit dialog (multiline text, save preset,
picker switching), `/autojb` and `/shield`, Simple cards/switches/custom proxy,
Advanced five tabs, worker template copy/add/Use, WireGuard textarea + SSH add,
Proxy Pool & Tor controls, Activity Log + Clear Log, and footer refresh.
`scripts/test-termux-limit-bypass.py` drives a stub provider limit error
through the bridge, rotates via a stub Cloudflare Worker, and verifies the
session prompt is resumed and Auto JB on/off replaces/restores workspace
`AGENTS.md` in the system prompt, without touching live opencode config or
processes.
