# Usage Limits

The egress bridge counts every prompt the renderer sends to the engine and
can refuse prompts once a local budget runs out. State lives in
`arcode-usage.json` next to `arcode-egress.json`; configuration lives under
`usage` inside `arcode-egress.json`. Everything is local — no network calls,
no account state.

## Routes

Both `/_arcodeapp/usage*` and `/_olliecode/usage*` resolve to the same
handlers.

| Route | Method | Purpose |
| --- | --- | --- |
| `/usage` | GET | Current summary, limits, per-session usage. `?session=<id>` adds that session's counters. |
| `/usage/config` | POST | Patch `usage` config keys; body is `{config:{usage:{...}}}` or `{usage:{...}}`. |
| `/usage/reset` | POST | Clear today's counters and per-session tallies. |

`GET /_arcodeapp/usage` answers:

```json
{
  "ok": true,
  "config": { "usage": { "enabled": true, "dailyRequestLimit": 100, "dailyTokenLimit": 0, "perSessionLimit": 0, "resetHour": 0, "warnRatio": 0.8 } },
  "state": {
    "enabled": true, "day": "2026-12-24",
    "requests": 12, "tokens": 480, "blocked": 1,
    "remaining": { "requests": 88, "tokens": null },
    "ratio": 0.12, "warn": false, "exceeded": false,
    "sessions": { "ses_a": { "requests": 3, "tokens": 120 } },
    "recent": [ { "ts": 1790000000000, "session": "ses_a", "model": "unknown", "tokens": 4, "chars": 13, "outcome": "allowed" } ]
  },
  "session": null,
  "sessionLimit": null
}
```

## Config keys

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Gate on/off. Off = count nothing, block nothing. |
| `dailyRequestLimit` | `0` | Max prompt POSTs per day; `0` = unlimited. |
| `dailyTokenLimit` | `0` | Max estimated tokens per day; `0` = unlimited. |
| `perSessionLimit` | `0` | Max prompt POSTs per session per day; `0` = unlimited. |
| `resetHour` | `0` | Local hour (0–23) when the day key rolls over. |
| `warnRatio` | `0.8` | Fraction of the tightest limit that flips `state.warn` on. |

Tokens are estimated locally from the prompt text: `ceil(text.length / 4)`,
minimum 1. The estimate drives the daily token budget and the ledger only; it
is not billing.

## Gate

In engine mode the gate covers `POST /api/session/<id>/prompt`. In standalone
upstream mode (`--upstream` or `/p/<profile>`) it covers the provider calls
themselves: `POST …/chat/completions`, `…/completions`, `…/responses`,
`…/messages`, `:generateContent` and `:streamGenerateContent`. The gate runs
before the request is proxied:

- allowed → counters increment, request is proxied unchanged
- blocked → HTTP 429 with `{ "error": "usage limit reached", "code": "usage_limit", "limit": "daily-requests" | "daily-tokens" | "session-requests", "session": "<id>", "usage": { ...summary } }`

Upstream prompts take the session id from the `x-arcode-session` header or a
`session_id` / `conversation_id` body field, falling back to `upstream`. The
model is the body's `model` field when present. The token estimate reads the
`messages`, `input`, `system`, `prompt` or `contents` text. Bodies over 16 MB
are refused with HTTP 413 `usage_body_limit` before the ledger is touched.

`blocked` counts refused prompts. `recent` keeps the last 50 decisions.
A new local day at `resetHour` replaces the ledger with fresh counters on the
next request or route call.

## TUI controls (Termux)

The Termux TUI plugin exposes the desktop Usage Shield and Auto-Reset controls:

- **Footer pills** in both the composer and home footers: `Auto JB ○/● [✎]`
  (toggle + edit dialog), the Shield pill (`Auto-Reset` when armed,
  `Shield (Auto)`, `Shield (CF Proxy)`, `Shield (Proxy Pool)`, or `Shield Off`),
  the masked exit IP with colo (`•••••••• · <colo>`), an eye toggle
  (`[◌]/[◉]`) local to each footer, and `[↻]` for a quick rotation. A quick
  rotation posts `/_arcodeapp/egress/rotate {reason:"quick pill rotation"}`,
  records `reason`/`latencyMs`/`fromIp`/`toIp` history, and shows
  `IP Switched (<method>)` or `IP Switch Failed`.
- `/shield` opens the dialog with a `Simple` / `Advanced` switch. Simple has the
  hero probe stats, `Automatic (Recommended)` / `Turn Shield Off` cards,
  Egress Routing / Auto-Rotate on Limit / Auto-Resume Chat switches, and a
  `Custom Proxies:` editor with `[Add Proxies]`. Advanced has five tabs:
  `Overview & Chain`, `VPN & SSH (n)`, `Cloudflare Proxy (n)`,
  `Proxy Pool & Tor (n)` and `Activity Log (n)`, including `Test Connection`,
  `Reset Limit Now`, `Rotate IP`, worker template copy and add/Use, WireGuard
  config textarea, SSH tunnel input, free-proxy/Tor actions, and `Clear Log`.
- `/reset-limit` clears the local usage ledger (`POST /_arcodeapp/usage/reset`)
  and then rotates the egress identity.
- `/rotate-ip` calls `POST /_arcodeapp/egress/rotate` with
  `{reason: "manual trigger"}`.
- When a session fails with a provider limit error (`provider.free-limit`,
  `provider.go-limit`, `provider.go-access`, or a quota message) the plugin
  checks the bridge's `/egress` config. If Auto-Rotate on Limit is on it
  rotates; if rotation succeeds and Auto-Resume Chat is on it resends the last
  user message (files, agents and skills included) after a short delay. This
  runs silently — the footer pill is the only feedback, so a 429 never
  interrupts you with a popup. A sliding window (at most 4 rotations per 10
  minutes per session) prevents rotation loops; once exhausted the plugin
  pauses and shows one `Auto-rotate paused` notice suggesting mobile data or
  a proxy in `/shield`.

The TUI talks to the bridge started by `launcher/termux/arcode` (see
[`BUILDING-TERMUX.md`](BUILDING-TERMUX.md#local-egress-bridge-lifecycle)). When
no bridge is reachable the dialogs report `bridge not running`.

## Testing

`node scripts/test-egress-bridge.mjs` covers the gate end to end: daily cap
returning 429, per-session cap isolation, summary shape, ledger file,
pass-through when disabled, direct rotation history (`reason`, `latencyMs`,
`fromIp`/`toIp`), clear-history/clear-burnt/test-node routes on both prefixes,
and the Auto JB routes (toggle, content save, preset preservation,
1,000,000-char cap, reset).

`TMPDIR=$PWD/build/cache/tmp python3 scripts/test-termux-limit-bypass.py` runs
the staged engine under a PTY for the real limit-bypass/auto-resume flow and
Auto JB workspace-instruction replacement.
`TMPDIR=$PWD/build/cache/tmp python3 scripts/test-termux-parity-tui.py` drives
the desktop-matched TUI pills, dialogs and Advanced tabs against the staged
build and a local egress bridge.
