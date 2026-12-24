# Frequently Asked Questions

## Licensing and the gate

**Do I need a license key?**
No. There is no key, no activation, no trial, and no phone-home. The app opens
straight into the workspace.

**Wasn't Arcode a paid app?**
An earlier build was licensed per machine with a 24-hour trial. This repository
is the open-source release of the same application; the licensed build and its
license server are not part of it.

**Will it stop working?**
No. The expiry check is unreachable. See [`PATCHING.md`](PATCHING.md) for the
exact lines that changed.

**Why is there still licensing code in the bundle?**
The dormant licensing class is left in place as unreachable dead code rather
than rewriting minified chunks. `scripts/verify.ps1` and `scripts/check-repo.mjs`
assert nothing reaches it.

## Downloading and running

**Which download should I pick?**
Installer if you want Start-menu integration and an uninstaller. Portable zip
if you want to run from a folder or USB stick.

**SmartScreen warned me. Is it safe?**
The release binaries are unsigned, so SmartScreen shows a reputation prompt for
a new publisher. Compare the file's SHA-256 with `SHA256SUMS.txt` from the
release. Signing is wired into the build scripts — see
[`CODE-SIGNING.md`](CODE-SIGNING.md).

**Does it need Node.js or any runtime installed?**
No. Electron and the engine ship inside the app folder.

**Does it work on Termux / Android?**
Yes, terminal-only: `scripts/build-termux.sh` builds upstream
`anomalyco/opencode` from source for android-arm64 and stages it under
`build/termux/arcode` without installing into `$PREFIX`; see
[BUILDING-TERMUX.md](BUILDING-TERMUX.md).

**Does it work on Linux or macOS?**
Linux is supported (x64 and arm64): portable tree, rootless installer,
`.desktop` + AppStream metadata, and a CI build. See
[`BUILDING-LINUX.md`](BUILDING-LINUX.md). macOS has no shipped build yet.

## Building and contributing

**`app/` is missing after I cloned. Why?**
`app/` holds three binaries over GitHub's 100 MB file limit, so it lives in the
Release archive. Extract the portable zip into `app/` and run
`scripts/build.ps1`. See [`BUILDING.md`](BUILDING.md#rebuilding-from-scratch).

**Can I rebuild `opencode-cli.exe`?**
Yes — it is the upstream OpenCode CLI (MIT). This repo ships the verified
prebuilt engine plus its SHA-256. Building from upstream and replacing the
binary is supported; refresh `opencode-cli.exe.hash` to match.

**The patch script says "anchor found 0x". What happened?**
The main bundle changed and the anchors moved. Update the constants at the top
of `scripts/apply-opensource-patch.mjs` and the checks in `scripts/verify.ps1`.

**How do I add a feature?**
Edit `src/desktop/...`, then run `scripts/build.ps1` (it stages `src` over
`app`, patches, verifies, and rebuilds the installer and zip).

**Can I contribute?**
Yes. Read [`../CONTRIBUTING.md`](../CONTRIBUTING.md). PRs that reintroduce
gating or telemetry will be closed.

## Privacy and network

**Does Arcode phone home for licensing?**
No. The license API calls are unreachable.

**What network calls remain?**
The normal update check and whatever the engine makes for features you use
(model providers, package registries, etc.). `docs/ARCHITECTURE.md` lists the
components.
