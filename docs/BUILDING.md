# Building

Everything is scripted for Windows PowerShell 5.1+.

Linux has its own toolchain: see [BUILDING-LINUX.md](BUILDING-LINUX.md)
(`scripts/build-linux.sh`, `scripts/verify-linux.sh`,
`scripts/package-release-linux.sh`).

Termux (Android arm64, terminal-only) builds the upstream `anomalyco/opencode`
engine from source without Electron or Rust: see
[BUILDING-TERMUX.md](BUILDING-TERMUX.md) (`scripts/build-termux.sh`,
`scripts/verify-termux.sh`).

## Prerequisites

| Tool | Version | Needed for |
| --- | --- | --- |
| Windows | 10/11 x64 | runtime + build |
| Node.js | 22 or newer | patch, verify, source checks |
| PowerShell | 5.1 or newer | build scripts |
| Inno Setup | 6.x | optional — installer only |

`tar.exe` ships with Windows 10 1803+ and is used for the portable zip.

## Commands

Run from the repository root.

### 1. Verify the current tree

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\verify.ps1
```

Checks:

- `app` and `src` main bundles are gate-free and identical;
- the open-source patch marker is present;
- no `2027.` version-locked checks remain;
- no private keys, `licenses.json`, or license-server material exist;
- every required runtime file is present;
- `opencode-cli.exe` matches its `.hash`.

### 2. Re-apply the open-source patch

```powershell
node scripts\apply-opensource-patch.mjs app
```

Idempotent. Safe to run repeatedly. Fails loudly if an anchor is missing or
appears more than once.

### 3. Stage source into the runtime

`build.ps1` copies `src\desktop` over `app\desktop-pkg` while preserving the
runtime-only pieces (`node_modules\` and `resources\opencode-cli.exe`), then
patches, verifies, optionally compiles the installer, and packages the zip.

```powershell
# full build (installer + zip)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build.ps1

# skip the installer step
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build.ps1 -SkipInstaller

# only stage + verify
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build.ps1 -SkipInstaller -SkipArchive
```

### 4. Only build the portable zip

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\package-release.ps1
```

Output: `release\arcode-opensource-2027.2.21.21-v2-beta-win-x64.zip` and
`release\SHA256SUMS.txt`.

### 5. Build the installer manually

```powershell
& "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe" installer\arcode-opensource.iss
```

Output: `release\arcode-opensource-setup.exe`.

### 6. Sign the binaries

`package-release.ps1` signs automatically when a certificate is configured:

```powershell
$env:ARCODE_SIGN_THUMBPRINT = '<cert thumbprint in CurrentUser\My>'
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build.ps1
```

or point `ARCODE_SIGN_PFX` (+ `ARCODE_SIGN_PFX_PASSWORD`) at a `.pfx`. Signing
one file by hand:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\sign-windows.ps1 `
  -Path release\arcode-opensource-setup.exe,app\arcode.exe `
  -Thumbprint <thumbprint>
```

`sign-windows.ps1` locates `signtool.exe`, or fetches it from the
`Microsoft.Windows.SDK.BuildTools` NuGet package. Certificates, CI recipes and
what should not be re-signed: [CODE-SIGNING.md](CODE-SIGNING.md).

## Output layout

```
release/
├─ arcode-opensource-setup.exe
├─ arcode-opensource-2027.2.21.21-v2-beta-win-x64.zip
└─ SHA256SUMS.txt
```

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `ISCC.exe not found` | Install Inno Setup 6 or pass `-SkipInstaller` |
| `patch aborted: ... anchor found 0x` | The main bundle changed; update anchors in `scripts/apply-opensource-patch.mjs` |
| `app and src main bundles differ` | Run `scripts\build.ps1` to re-stage `src` into `app` |
| `tar failed` | Ensure `C:\Windows\System32\tar.exe` exists (Windows 10 1803+) |
| Antivirus flags the zip | Unsigned Electron bundles score high on heuristics; sign them — see [CODE-SIGNING.md](CODE-SIGNING.md) |

## Rebuilding from scratch

`app/` is excluded from git. To reconstruct a full local tree from a clone you
need the portable release archive:

1. Download `release/arcode-opensource-2027.2.21.21-v2-beta-win-x64.zip` from GitHub
   Releases.
2. Extract it into `app/`.
3. Run `scripts\build.ps1` to re-stage `src\desktop` and verify.

`src/desktop` contains everything editable; only the three large upstream
binaries (`electron/`, `opencode-cli.exe`, `freebuff.exe`) come from the
archive.
