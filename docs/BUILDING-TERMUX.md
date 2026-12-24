# Building on Termux (Android arm64, terminal-only)

This build is for using Arcode in the Termux terminal, not the Electron
desktop. It compiles the upstream [opencode](https://github.com/anomalyco/opencode)
engine (default `v2.6.7`) from source into a native Android arm64 binary and
stages a terminal tree under `build/termux/arcode`.

Nothing is installed into `$PREFIX`. The live `opencode` command, its config,
state and database stay untouched.

No Rust toolchain is required. The engine is a Bun standalone executable built
for the `android-arm64` target; the desktop shell, Electron runtime and renderer
are skipped.

## Prerequisites

Already present in a working Termux setup:

| Tool | Version | Needed for |
| --- | --- | --- |
| Termux | Android arm64 (`aarch64`) | runtime + build |
| Node.js | 22 or newer | metadata, verification, backend |
| Bun | 1.4.x (`bun --version`) | compiling the standalone engine |
| Git | any | fetching `anomalyco/opencode` |
| `clang`, `make`, `python3` | any | Bun link step for the Android target |

Disk use is roughly 2.5 GB during the first build (source checkout, workspace
`node_modules`, and the ~200 MB engine).

## Quick start

Run from the repository root:

```bash
bash scripts/build-termux.sh
./build/termux/arcode/bin/arcode
```

The first run clones `anomalyco/opencode` at the pinned tag into
`build/cache/opencode-src` (gitignored), applies
`packaging/patches/opencode-termux.patch`, runs `bun install --ignore-scripts`,
builds the android-arm64 engine, stages the tree, and verifies it.

Useful flags:

```bash
bash scripts/build-termux.sh --ref v2.6.7            # pin another upstream tag
bash scripts/build-termux.sh --skip-build            # reuse an existing dist/cli-android-arm64 binary
bash scripts/build-termux.sh --from path/to/opencode # stage an already-built android engine
bash scripts/build-termux.sh --refresh-src           # fetch --ref into the cached checkout
bash scripts/build-termux.sh --refresh-deps          # re-run bun install --ignore-scripts
bash scripts/build-termux.sh --out build/termux/dev  # alternate output tree
bash scripts/build-termux.sh --skip-verify           # skip the staged-tree checks
```

Environment overrides: `ARCODE_OPENCODE_REF` (default `v2.6.7`),
`ARCODE_OPENCODE_SRC` (default `build/cache/opencode-src`) and
`ARCODE_OPENCODE_URL` (default `https://github.com/anomalyco/opencode.git`).

## What the Android patch changes

`packaging/patches/opencode-termux.patch` edits only
`packages/cli/script/build.ts` in the upstream checkout:

| Change | Reason |
| --- | --- |
| Adds `{ os: "android", arch: "arm64" }` to the build targets | lets `OPENCODE_TARGET=android-arm64` select the `opencode-android-arm64` target |
| Replaces the parcel watcher binding loader with a throwing stub on Android | `@parcel/watcher` has no Android native build; the watcher catches the failed load and falls back |
| Marks `@number0/iroh-android-arm64` as unavailable | no Android iroh binding exists; the machine link reports Iroh unavailable |

The build then runs:

```bash
OPENCODE_TARGET=android-arm64 \
OPENCODE_VERSION=<packages/cli version> \
OPENCODE_CHANNEL=latest \
bun run script/build.ts --single --skip-web-ui --skip-ripgrep --skip-install
```

`--skip-web-ui` skips the browser SPA embed, `--skip-ripgrep` skips the bundled
ripgrep download (Termux already has `rg`/`grep`), and `--skip-install` avoids
the libc-specific native package install step after the workspace dependencies
are already in place.

## Staged tree

```text
build/termux/arcode/
├─ bin/
│  ├─ arcode                    launcher (POSIX sh, isolated XDG state)
│  └─ opencode                  upstream engine (ELF aarch64 Android)
├─ packaging/
│  ├─ egress-bridge.mjs         local egress bridge
│  └─ stock-engine-service.js   stock-engine service shim
├─ scripts/
│  └─ arcode-backend.mjs        standalone backend / multi-CLI proxy entry
├─ VERSION                      engine version string
└─ BUILDINFO.json               ref, commit, bun version, engine sha256
```

There is no `electron/`, `desktop-pkg/`, installer, `.desktop` entry or icon in
this tree. `scripts/verify-termux.sh` fails if any desktop payload is staged.

## Running

Use the staged launcher, not the raw binary, so the build stays isolated:

```bash
./build/termux/arcode/bin/arcode          # TUI
./build/termux/arcode/bin/arcode --help
./build/termux/arcode/bin/arcode serve --hostname 127.0.0.1 --port 0
```

By default the launcher points all XDG directories at
`~/.local/share/arcode-termux`:

```text
~/.local/share/arcode-termux/config     XDG_CONFIG_HOME (agent/opencode config)
~/.local/share/arcode-termux/data       XDG_DATA_HOME (database, storage)
~/.local/share/arcode-termux/state      XDG_STATE_HOME (service-latest.json)
~/.local/share/arcode-termux/cache      XDG_CACHE_HOME
```

The launcher also sets `OPENCODE_DISABLE_AUTOUPDATE=1` so a source build does
not try to replace itself with a release download. Overrides:

| Variable | Effect |
| --- | --- |
| `ARCODE_TERMUX_ROOT=/path` | use another private state root |
| `ARCODE_TERMUX_SHARE_OPENCODE=1` | use the normal `~/.config/opencode`, `~/.local/share/opencode` and `~/.local/state/opencode` dirs |
| `ARCODE_TERMUX_ENGINE=/path` | run another engine binary |
| `ARCODE_TERMUX_AUTOUPDATE=1` | keep background update checks enabled |
| `OPENCODE_DISABLE_MODELS_FETCH=1` | skip the remote model catalog fetch |

To reuse your existing opencode login, skills and sessions, either copy the
files you need into the private root, or run with
`ARCODE_TERMUX_SHARE_OPENCODE=1`. Sharing writes the v2.6.7 database next to
the live v2.5.x database, so back it up first and stop the live service before
mixing versions.

The engine itself still supports `--standalone` (private foreground server) and
`--server <url>` (explicit server); those flags pass straight through the
launcher.

## Standalone egress backend

The terminal backend can wrap the staged engine:

```bash
node build/termux/arcode/scripts/arcode-backend.mjs start \
  --engine build/termux/arcode/bin/opencode \
  --state build/cache/tmp/arcode-backend-state.json \
  --port 4318
```

The bridge captures the engine's generated server password and injects Basic
auth upstream. Its default engine-mode state file is
`~/.local/state/arcode-backend/engine.json` (not
`~/.local/state/opencode/service.json`), so it cannot collide with a native
`opencode serve --service` registration.

## Verify

```bash
bash scripts/verify-termux.sh --app build/termux/arcode
```

Checks: required files, executable bits, no desktop payload, launcher `sh -n`
plus isolation markers, ELF aarch64 header, `node --check` on the bridge/backend
sources, engine version vs `VERSION`, both egress prefixes, and a launcher smoke
run against a temporary isolated root.

## License-gate bypass check

The Termux engine comes straight from upstream `anomalyco/opencode` (MIT) and
has no Arcode license gate to bypass. The gate lives only in the desktop
bundle; verify its removal with the usual patcher checks:

```bash
node scripts/apply-opensource-patch.mjs src/desktop --check --json  # report-only, exit 0 when patched
node scripts/apply-opensource-patch.mjs src/desktop --dry-run --json
```

`--check` never writes recorder/bridge files next to the bundle; it only reports
whether the gate anchors are already neutralised.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `bun not found` | install Bun for Termux before building; `--from <binary>` skips the build |
| `patch does not apply` | cached checkout is on another ref or edited; run with `--refresh-src --ref v2.6.7` |
| build fails in `bun install` | rerun with `--refresh-deps`; the workspace uses `--ignore-scripts` |
| `engine missing or not executable` | rebuild with `scripts/build-termux.sh`; check `chmod 755 build/termux/arcode/bin/opencode` |
| live opencode changed | run the launcher, not `build/termux/arcode/bin/opencode` directly; the launcher sets the isolated XDG root |
| `serve` port conflict | pass `--port 0` and read the printed URL |
