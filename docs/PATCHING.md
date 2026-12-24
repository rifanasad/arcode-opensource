# Patching: from licensed build to open source

The licensed build placed its gate in `desktop-pkg/out/main/index.js`. This
document records every change the open-source patch makes and why.

Run it with:

```powershell
node scripts\apply-opensource-patch.mjs app
```

It targets either `app/`, `src/desktop`, or a direct path to
`desktop-pkg/out/main/index.js`. It is deterministic and idempotent.

Report-only checks (no files are written, including the bridge/shim resources
next to the bundle):

```bash
node scripts/apply-opensource-patch.mjs src/desktop --check --json
node scripts/apply-opensource-patch.mjs src/desktop --dry-run --json
```

The Termux build does not carry this desktop bundle: it runs the upstream
`anomalyco/opencode` engine (MIT) directly and has no Arcode license gate. See
[BUILDING-TERMUX.md](BUILDING-TERMUX.md).

## Anchors and replacements

### 1. Menu guard removed

Original anchor (occurs once):

```js
if(!v.getVersion().startsWith(`2027.`))return;
```

This sat inside `Wn()` and made the full application menu only appear on
private-build version strings. Removed so the full menu is always registered.

### 2. Startup license gate disabled

Original anchor (occurs once):

```js
async function Wt(e={}){if(v.getVersion().startsWith(`2027.`)||!Fe())return;
```

`Wt()` runs during `app.whenReady()` before the main window is served. In the
licensed build it checked the encrypted license cache, opened the activation
dialog on failure, started the heartbeat, and quit the app if the user
cancelled.

Replacement:

```js
async function Wt(e={}){return;/* arcode-open-source: no license gate */}
```

The function now returns before any status check, dialog, heartbeat, or quit
path. Its body is unreachable dead code.

### 3. Remaining `2027.x` version marks folded to constants

After steps 1 and 2, three occurrences of
`v.getVersion().startsWith(\`2027.\`)` remain:

| Location | Purpose in the licensed build | Result after patch |
| --- | --- | --- |
| `sn()` | When the version starts with `2027.`, skip registering license IPC handlers | `...,!0)return;` — always skip registration |
| update check | Private builds skip the public update feed | `if(!0||...)return` — always take the private branch |
| installer run flags | Add `/NORESTART` for private builds | `let r=!0` — always add the flags |

All three become `!0` (always true), which is the behaviour the private build
already had at runtime. The application no longer depends on its version
string for behaviour.

## Post-conditions asserted by the patcher and verifier

- `async function Wt(e={}){return;` is present.
- `async function Wt(e={}){if(` is absent (gate body unreachable).
- `v.getVersion().startsWith(\`2027.\`)` is absent.
- The patch marker comment is present.
- `app` and `src` main bundles have identical SHA-256.

## What is intentionally left alone

- **Dormant licensing class.** Its methods (`activate`, `status`,
  `ensureLicensed`, token verification, cache crypto) remain in the bundle as
  dead code. Removing them would mean rewriting large minified chunks and risk
  breaking unrelated bindings. No code path calls them once `Wt()` returns
  early and `sn()` skips handler registration.
- **Preload license bridge.** `window.electron.arcode.licenseStatus()` and
  friends still exist in `out/preload/index.cjs`; invoking them rejects because
  no handler is registered, and the renderer already treats that as "no license
  service" (the same state the private build ran in).
- **Antivirus / update paths unrelated to licensing.** Untouched.

## Engine resources installed by the patcher

Besides neutralising the gate, the patcher copies the local egress bridge
(`packaging/egress-bridge.mjs` and `packaging/bridge-app/`) into
`<bundle>/resources/` and, for stock engines, swaps the service chunk for
`packaging/stock-engine-service.js`. Upstream 2.x generates a random server
password printed after its listening URL; both the bridge and the shim capture
it and send Basic auth. `--check` reports this state without writing anything.

## Moving to a fully de-obfuscated source tree (future work)

The bundle is Rolldown output, readable but minified. A future refactor can
rebuild `src/desktop` from TypeScript sources and drop the dormant licensing
module entirely. Until then this patch is the supported, verifiable route.
