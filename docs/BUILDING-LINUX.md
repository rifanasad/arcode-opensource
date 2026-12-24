# Building on Linux

Arcode ships as a portable Electron tree on Linux, same shape as the Windows
portable build: a directory with the launcher, the Electron runtime, and the
app (`desktop-pkg`). Nothing needs root to build or run.

## Prerequisites

| Tool | Version | Needed for |
| --- | --- | --- |
| Linux | x64 or arm64, glibc distro | runtime + build |
| Node.js | 22 or newer | staging, patch, checks, deps |
| npm | bundled with Node | production `node_modules` |
| `tar`, `gzip` | any | staging and packaging |
| `curl`, `unzip` (or `python3`) | any | fetching Electron |
| `sha256sum` | coreutils | checksums |
| build tools (`gcc`, `make`, `python3`) | distro packages | `node-pty` native build |
| `dpkg-deb` | optional | `--deb` artifact |
| `appimagetool` | optional | `--appimage` artifact |
| `appstreamcli` | optional | AppStream validation in verify |

On Debian/Ubuntu:

```bash
sudo apt-get install -y build-essential python3 curl unzip tar gzip coreutils dpkg-dev appstream
```

On Fedora:

```bash
sudo dnf install -y gcc gcc-c++ make python3 curl unzip tar gzip coreutils dpkg appstream
```

## Commands

Run from the repository root.

### 1. Stage, patch, verify

```bash
bash scripts/build-linux.sh
```

This does, in order:

1. stages `src/desktop` into `build/linux/arcode/desktop-pkg` (keeps an existing
   `node_modules`);
2. unpacks Electron 44.9.1 (`electron-v44.9.1-linux-<arch>.zip`) into
   `build/linux/arcode/electron`, cached in `vendor/electron/`;
3. installs production dependencies (`npm install --omit=dev`) and fetches the
   optional helper binaries (WireProxy, curl-impersonate) into `deps/`;
4. copies a Linux engine binary from `vendor/opencode-cli` when present and
   writes `opencode-cli.hash`;
5. drops the launcher at `build/linux/arcode/arcode`;
6. applies the open-source patch and runs `scripts/verify-linux.sh`.

Useful flags:

```bash
bash scripts/build-linux.sh --arch arm64           # cross-stage for arm64
bash scripts/build-linux.sh --skip-electron        # no runtime download
bash scripts/build-linux.sh --skip-deps            # reuse node_modules
bash scripts/build-linux.sh --skip-helpers         # no WireProxy/curl download
bash scripts/build-linux.sh --skip-patch --skip-verify
bash scripts/build-linux.sh --out build/linux/dev  # alternate output
```

Environment:

| Variable | Effect |
| --- | --- |
| `ARCODE_ELECTRON_CACHE` | directory holding the Electron zip (default `vendor/electron`) |
| `ARCODE_ELECTRON_MIRROR` | base URL for the Electron release download |
| `ARCODE_SKIP_DOWNLOAD=1` | fail instead of downloading when the zip is not cached |

### 2. Run the staged tree

```bash
./build/linux/arcode/arcode
```

The launcher picks a sandbox mode, Wayland when `XDG_SESSION_TYPE=wayland`,
and `--disable-dev-shm-usage` when `/dev/shm` is small. Overrides:

| Variable | Effect |
| --- | --- |
| `ARCODE_NO_SANDBOX=1` | always pass `--no-sandbox` |
| `ARCODE_DISABLE_GPU=1` | pass `--disable-gpu` |
| `ARCODE_OZONE_PLATFORM=wayland\|x11\|auto` | pin the display backend |
| `ARCODE_ELECTRON=/path/to/electron` | use another Electron binary |

### 3. Install without root

```bash
bash installer/linux/install.sh --from build/linux/arcode
```

Installs under `~/.local`:

```
~/.local/lib/arcode/                  portable tree
~/.local/bin/arcode -> ../lib/arcode/arcode
~/.local/share/applications/ai.arcode.desktop
~/.local/share/metainfo/ai.arcode.desktop.metainfo.xml
~/.local/share/icons/hicolor/{32,64,128,256}x.../apps/ai.arcode.desktop.png
```

`--system` targets `/usr/local` (run with `sudo`), `--no-desktop` skips menu
entries and icons, `--uninstall` removes what was installed while keeping
user state in `~/.config/arcode-electron`.

### 4. Package release artifacts

```bash
bash scripts/package-release-linux.sh
bash scripts/package-release-linux.sh --deb --appimage
```

Output in `release/`:

```
arcode-opensource-2027.2.21.21-v2-beta-linux-x64.tar.gz
arcode-opensource-2027.2.21.21-v2-beta-linux-x64.deb        (with --deb)
arcode-opensource-2027.2.21.21-v2-beta-linux-x64.AppImage   (with --appimage)
SHA256SUMS.txt                                              (merged)
```

### 5. Verify only

```bash
bash scripts/verify-linux.sh
bash scripts/verify-linux.sh --app build/linux/arcode
```

Checks: gate-free bundles, `node --check`, no keys or license material,
required files, executable bits, launcher `sh -n`, engine hash match,
staged/source bundle parity, desktop entry keys, AppStream id + launchable
(and `appstreamcli validate` when installed).

## The engine binary

The Electron shell spawns `<app>/resources/opencode-cli` and crashes the session
with `ENOENT` when it is absent, so the build resolves it as a required step:

```bash
node scripts/fetch-engine.mjs --target build/linux/arcode/desktop-pkg/resources
```

Resolution order:

1. `--engine-from <file>` (or `--from` to the script directly)
2. `vendor/opencode-cli-linux-<arch>`, then `vendor/opencode-cli`
3. the [`anomalyco/opencode`](https://github.com/anomalyco/opencode) GitHub release asset `opencode-linux-<arch>[-baseline][-musl].tar.gz` (current v2.x, checksummed against `SHA256SUMS`)
4. the npm package `opencode-linux-<arch>` (legacy fallback; registry stopped at 1.19.6)

Writes `opencode-cli`, `opencode-cli.version` (read by the shell to discover
the engine) and `opencode-cli.hash` (checked by `verify-linux.sh`).

```bash
bash scripts/build-linux.sh --skip-engine            # opt out, app will not run sessions
bash scripts/build-linux.sh --engine-from /usr/local/bin/opencode
bash scripts/build-linux.sh --engine-version v2.6.7  # pin a GitHub release tag
bash scripts/build-linux.sh --engine-source npm --engine-version 1.19.6  # legacy npm package
```

Offline machines: drop a Linux build at `vendor/opencode-cli-linux-x64` (or
`-arm64`) before building, or copy one from a machine that has it. The launcher
also seeds the binary from an `opencode` already on `PATH`, and
`installer/linux/install.sh` resolves it into an installed tree.

### Engine CLI contract

The shell starts its backend with `opencode serve --service` and waits for a
`service.json` registration. The fork CLI implements that contract, and so does
upstream 2.x, but the Linux tree keeps the service shim installed so the local
egress bridge owns the advertised URL. The legacy npm build
(`opencode-linux-<arch>`, 1.19.6) has plain `serve` only: handed `--service` it
prints its help text and exits 1, and the window reports `Server process exited
with code 1` / `Desktop IPC handler failed`.

`scripts/apply-opensource-patch.mjs` inspects the CLI in
`desktop-pkg/resources/` and swaps the service chunk for
`packaging/stock-engine-service.js` when needed. Upstream 2.x prints a random
`server password` next to the listening URL; the shim and bridge capture it and
inject Basic auth upstream.

| Engine in `resources/` | Result |
| --- | --- |
| accepts `--service` (fork CLI on Windows) | fork client kept untouched |
| Linux tree (npm 1.19 or upstream 2.x) | shim installed: plain `serve --hostname 127.0.0.1 --port 0`, URL + password read from stdout, recorded in `service.json` |
| absent | shim state reported as `no-engine`; run `scripts/fetch-engine.mjs` |

The shim keeps the module surface the shell imports (`Service`, `discover`,
`ensure`, `stop`, `headers`, `fallback`) and drops three fork-only features:
service takeover between versions, persistent PTY handoff, and the
`/api/info` health probe. Reuse is by pid + reachability instead.

```bash
node scripts/apply-opensource-patch.mjs build/linux/arcode            # detect + install
node scripts/apply-opensource-patch.mjs build/linux/arcode --check    # report only
node scripts/test-service-shim.mjs                                    # detection + spawn/stop
```

`verify-linux.sh` asserts the pairing: a stock engine must carry the shim, and
a fork engine must keep the fork client. A mismatch fails the build instead of
shipping a window that cannot start a session.

## Helper binaries

`scripts/fetch-deps.mjs` downloads the optional helpers into the staged tree,
using the same `deps/` layout as the Windows runtime:

```
build/linux/arcode/deps/wireproxy/wireproxy
build/linux/arcode/deps/impersonate/curl-impersonate
```

| Helper | Source | Used for |
| --- | --- | --- |
| WireProxy | `pufferffish/wireproxy` release | WireGuard IP method |
| curl-impersonate | `lexiforest/curl-impersonate` release | TLS-fingerprint-preserving egress probes |
| Tor | distro package (`tor` on `PATH`) | Tor IP method |

Tor has no static Linux build from the Tor Project, so the build does not
download it. Install it with the package manager (`sudo apt install tor`) or
copy a binary in:

```bash
node scripts/fetch-deps.mjs --target build/linux/arcode
node scripts/fetch-deps.mjs --target build/linux/arcode --arch arm64 --force
node scripts/fetch-deps.mjs --target build/linux/arcode --tor /usr/bin/tor
node scripts/fetch-deps.mjs --target build/linux/arcode --skip-wireproxy --json
```

Missing helpers are not fatal: `packaging/egress-bridge.mjs` falls back to the
same names on `PATH`, and the Shield reports which ones are bundled.

## Native modules

`@lydell/node-pty` and `ffi-rs` are native. They are compiled against the
Electron ABI by the install step; a later Electron upgrade needs a rebuild:

```bash
rm -rf build/linux/arcode/desktop-pkg/node_modules
bash scripts/build-linux.sh --skip-electron
```

If `node-pty` fails to build, install `make`, `g++`, and `python3` and re-run.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `Electron archive not cached` | unset `ARCODE_SKIP_DOWNLOAD` or drop the zip in `vendor/electron/` |
| `curl: (22) 404` | check `--electron-version` or set `ARCODE_ELECTRON_MIRROR` |
| `unzip: command not found` | install `unzip` (or `python3`, used as fallback) |
| `The SUID sandbox helper binary was found, but is not configured correctly` | run `sudo chown root:root electron/chrome-sandbox && sudo chmod 4755 electron/chrome-sandbox`, or `ARCODE_NO_SANDBOX=1` |
| Blank window on NVIDIA / older drivers | `ARCODE_DISABLE_GPU=1 ./arcode` |
| Window has no title bar (Wayland) | `ARCODE_OZONE_PLATFORM=x11 ./arcode` |
| `libfuse.so.2` missing (AppImage) | install `libfuse2t64` (Ubuntu 24.04) or `fuse2`, or use the tar.gz |
| `node-pty` build error | install `build-essential` / `gcc-c++`, clear `node_modules`, rebuild |
| `Server process exited with code 1` + CLI help text | engine is the npm build without `--service`; re-run `node scripts/apply-opensource-patch.mjs build/linux/arcode`, then `bash scripts/verify-linux.sh --app build/linux/arcode` |
| `Desktop IPC handler failed` on a tree built before the shim | same repair as above, or rebuild with `scripts/build-linux.sh` |
| Launcher prints `application directory not found` | run the staged `build/linux/arcode/arcode`, not a copied launcher |
