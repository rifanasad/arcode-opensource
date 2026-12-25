#!/usr/bin/env bash
# Arcode Termux build.
#
# Builds the upstream opencode engine (anomalyco/opencode) from source for
# Android arm64 with Bun, then stages a terminal-only tree under
# build/termux/arcode. Nothing is installed into $PREFIX, so the live
# `opencode` command keeps running untouched.
#
# No Rust or Zig toolchain is needed: the engine is a Bun standalone executable
# built for `android-arm64`, and the TUI's Android native library comes prebuilt
# from the @androidtui npm fork. Every patch in packaging/patches/*.patch is
# applied in sorted order: opencode-termux.patch adds the android target to the
# upstream build script, stubs the native parcel watcher, and marks the iroh
# binding unavailable on Android; opencode-arcode-parity.patch adds the Auto JB
# instruction override, the lazy instruction-discovery bypass, the local-server
# bootstrap flag and the Arcode TUI parity plugin (/autojb, /shield, /reset-limit,
# /rotate-ip). scripts/termux-opentui-alias.mjs then rewrites the root @opentui/*
# workspace catalog to npm:@androidtui/* so bun install fetches
# @androidtui/core-android-arm64 (libopentui.so).
#
# Layout produced:
#
#   <out>/bin/arcode                     launcher (isolated XDG state by default)
#   <out>/bin/opencode                   upstream engine (ELF aarch64 Android)
#   <out>/scripts/arcode-backend.mjs     standalone egress backend entry point
#   <out>/packaging/egress-bridge.mjs    local bridge used by the backend
#   <out>/packaging/stock-engine-service.js
#   <out>/VERSION                        engine version string
#   <out>/BUILDINFO.json                 ref, commit, bun version, engine sha256
#
# Usage:
#   scripts/build-termux.sh
#   scripts/build-termux.sh --ref v2.6.7
#   scripts/build-termux.sh --skip-build
#   scripts/build-termux.sh --from path/to/opencode
#
# Options:
#   --ref <tag>       upstream ref to build (default: v2.6.7)
#   --src <dir>       source checkout cache (default: build/cache/opencode-src)
#   --out <dir>       staged tree (default: build/termux/arcode)
#   --channel <name>  embedded engine channel (default: latest)
#   --from <binary>   stage an already-built android-arm64 engine
#   --skip-build      reuse packages/cli/dist/cli-android-arm64/bin/opencode
#   --refresh-src     fetch --ref and reset the cached checkout
#   --refresh-deps    re-run bun install --ignore-scripts
#   --skip-verify     skip scripts/verify-termux.sh after staging
#
# Environment:
#   ARCODE_OPENCODE_REF       opencode ref/tag to build (default: v2.6.7)
#   ARCODE_OPENCODE_SRC       source checkout cache (default: build/cache/opencode-src)
#   ARCODE_OPENCODE_URL       git remote (default: https://github.com/anomalyco/opencode.git)
#   ARCODE_ANDROIDTUI_VERSION @androidtui/* version pin (default: 0.9.17)
set -euo pipefail

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd -- "$repo"

ref=${ARCODE_OPENCODE_REF:-v2.6.7}
src=${ARCODE_OPENCODE_SRC:-$repo/build/cache/opencode-src}
url=${ARCODE_OPENCODE_URL:-https://github.com/anomalyco/opencode.git}
out=$repo/build/termux/arcode
channel=latest
androidtui_version=${ARCODE_ANDROIDTUI_VERSION:-0.9.17}
from_bin=
skip_build=0
skip_verify=0
refresh_src=0
refresh_deps=0
alias_changed=0

while [ $# -gt 0 ]; do
    case $1 in
        --ref) ref=${2:?--ref needs a tag or branch}; shift 2 ;;
        --src) src=${2:?--src needs a path}; shift 2 ;;
        --out) out=${2:?--out needs a path}; shift 2 ;;
        --channel) channel=${2:?--channel needs a value}; shift 2 ;;
        --from) from_bin=${2:?--from needs a binary path}; shift 2 ;;
        --skip-build) skip_build=1; shift ;;
        --skip-verify) skip_verify=1; shift ;;
        --refresh-src) refresh_src=1; shift ;;
        --refresh-deps) refresh_deps=1; shift ;;
        -h|--help) sed -n '2,49p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) printf 'build-termux: unknown argument: %s\n' "$1" >&2; exit 2 ;;
    esac
done

step() {
    if [ $# -ge 2 ]; then printf '\n[%s] %s\n' "$1" "$2"; else printf '\n== %s\n' "$1"; fi
}
note() { printf '  %s\n' "$*"; }
die() { printf 'build-termux: %s\n' "$*" >&2; exit 1; }

[ "$(uname -s)" = "Linux" ] || die "this script targets Termux/Android (or Linux hosts cross-building with Bun); uname -s is $(uname -s)"
command -v node >/dev/null 2>&1 || die 'node not found (needed for version metadata and verification)'
command -v git >/dev/null 2>&1 || die 'git not found'

shopt -s nullglob
patches=("$repo"/packaging/patches/*.patch)
shopt -u nullglob
[ "${#patches[@]}" -gt 0 ] || die "missing patches under $repo/packaging/patches"
[ -f "$repo/packaging/patches/opencode-termux.patch" ] || die "missing patch: $repo/packaging/patches/opencode-termux.patch"
alias_script=$repo/scripts/termux-opentui-alias.mjs
[ -f "$alias_script" ] || die "missing OpenTUI alias helper: $alias_script"
launcher=$repo/launcher/termux/arcode
[ -f "$launcher" ] || die "missing launcher: $launcher"

engine=$from_bin
if [ -z "$engine" ]; then
    command -v bun >/dev/null 2>&1 || die 'bun not found (needed to build the android-arm64 engine)'
    bun_version=$(bun --revision 2>/dev/null || bun --version)
    note "bun: $bun_version"

    src_version=$(node -e 'const fs=require("fs");const p=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(String(p.version||""))' "$src/packages/cli/package.json" 2>/dev/null || true)

    if [ -d "$src/.git" ]; then
        if [ "$refresh_src" -eq 1 ]; then
            step 1/4 "Refreshing upstream checkout ($ref)"
            git -C "$src" fetch --depth 1 origin "$ref"
            # The cached tree is build input, not a workspace; drop the previous
            # patch and any other edits so the checkout matches the requested ref.
            git -C "$src" checkout --force --detach FETCH_HEAD
        else
            step 1/4 "Reusing upstream checkout"
            note "src: $src (use --refresh-src to fetch $ref)"
        fi
    elif [ -e "$src" ] && [ -n "$(ls -A "$src" 2>/dev/null || true)" ]; then
        die "$src exists but is not a git checkout; remove it or pass --src"
    else
        step 1/4 "Cloning upstream opencode ($ref)"
        mkdir -p -- "$(dirname -- "$src")"
        git clone --depth 1 --branch "$ref" "$url" "$src"
    fi
    note "commit: $(git -C "$src" rev-parse --short HEAD 2>/dev/null || echo unknown)"

    step 2/4 "Applying Arcode patches"
    for patch_file in "${patches[@]}"; do
        patch_name=$(basename -- "$patch_file")
        if git -C "$src" apply --reverse --check "$patch_file" >/dev/null 2>&1; then
            note "already applied: $patch_name"
        elif git -C "$src" apply --check "$patch_file" >/dev/null 2>&1; then
            git -C "$src" apply "$patch_file"
            note "applied $patch_name"
        else
            die "patch $patch_name does not apply to $src at $(git -C "$src" rev-parse --short HEAD 2>/dev/null || echo unknown); pass --refresh-src for $ref"
        fi
    done

    alias_status=$(node "$alias_script" "$src")
    case $alias_status in
        changed)
            alias_changed=1
            note "OpenTUI Android alias: rewritten to npm:@androidtui/*@$androidtui_version"
            ;;
        unchanged)
            note "OpenTUI Android alias: already @androidtui/*@$androidtui_version"
            ;;
        *)
            die "unexpected termux-opentui-alias output: $alias_status"
            ;;
    esac

    deps_ready=0
    if [ "$alias_changed" -eq 0 ] && [ -d "$src/node_modules" ] && [ "$refresh_deps" -eq 0 ]; then
        if node -e 'const fs=require("fs");const path=require("path");const [src,version]=process.argv.slice(1);try{const p=JSON.parse(fs.readFileSync(path.join(src,"packages/cli/node_modules/@opentui/core/package.json"),"utf8"));process.exit(p.name==="@androidtui/core"&&p.version===version?0:1)}catch{process.exit(1)}' "$src" "$androidtui_version"; then
            deps_ready=1
        fi
    fi
    if [ "$deps_ready" -eq 1 ]; then
        step 3/4 'Reusing workspace node_modules'
        note "use --refresh-deps to reinstall"
    else
        step 3/4 'Installing workspace dependencies (bun install --ignore-scripts)'
        ( cd -- "$src" && bun install --ignore-scripts )
    fi

    if [ "$skip_build" -eq 1 ]; then
        step 4/4 'Reusing existing android-arm64 build'
        engine=$src/packages/cli/dist/cli-android-arm64/bin/opencode
        [ -x "$engine" ] || die "no built engine at $engine; drop --skip-build"
    else
        step 4/4 "Building opencode for android-arm64 (version ${src_version:-unknown}, channel $channel)"
        (
            cd -- "$src/packages/cli"
            OPENCODE_TARGET=android-arm64 \
            OPENCODE_VERSION="$src_version" \
            OPENCODE_CHANNEL="$channel" \
                bun run script/build.ts --single --skip-web-ui --skip-ripgrep --skip-install
        )
        engine=$src/packages/cli/dist/cli-android-arm64/bin/opencode
        [ -f "$engine" ] || die "build finished without $engine"
    fi
fi

[ -f "$engine" ] || die "engine binary not found: $engine"
step 'Staging terminal-only tree'
mkdir -p -- "$out/bin" "$out/scripts" "$out/packaging"
# Copy the engine through a temp file so a running staged binary is not
# truncated while it is being replaced.
tmp_engine=$out/bin/.opencode.new
cp -- "$engine" "$tmp_engine"
chmod 755 -- "$tmp_engine"
mv -f -- "$tmp_engine" "$out/bin/opencode"
cp -- "$launcher" "$out/bin/arcode"
chmod 755 -- "$out/bin/arcode"
cp -- "$repo/scripts/arcode-backend.mjs" "$out/scripts/arcode-backend.mjs"
chmod 755 -- "$out/scripts/arcode-backend.mjs"
cp -- "$repo/packaging/egress-bridge.mjs" "$out/packaging/egress-bridge.mjs"
cp -- "$repo/packaging/stock-engine-service.js" "$out/packaging/stock-engine-service.js"
chmod 644 -- "$out/packaging/egress-bridge.mjs" "$out/packaging/stock-engine-service.js"

staged_version=$("$out/bin/opencode" --version 2>/dev/null | head -n1 | tr -d '\r')
[ -n "$staged_version" ] || die "staged engine failed to run: $out/bin/opencode --version"
printf '%s\n' "$staged_version" > "$out/VERSION"

commit=
if [ -d "$src/.git" ] && [ -z "$from_bin" ]; then
    commit=$(git -C "$src" rev-parse HEAD 2>/dev/null || true)
fi
node -e '
const fs = require("fs")
const crypto = require("crypto")
const [outDir, ref, commit, channel, bunVersion, version] = process.argv.slice(1)
const binary = fs.readFileSync(`${outDir}/bin/opencode`)
const info = {
  product: "arcode-termux",
  version,
  ref,
  commit: commit || null,
  channel,
  bun: bunVersion || null,
  platform: "android-arm64",
  engineBytes: binary.length,
  engineSha256: crypto.createHash("sha256").update(binary).digest("hex"),
  builtAt: new Date().toISOString(),
}
fs.writeFileSync(`${outDir}/BUILDINFO.json`, JSON.stringify(info, null, 2) + "\n")
' "$out" "$ref" "$commit" "$channel" "${bun_version:-}" "$staged_version"
note "staged $out ($staged_version)"

if [ "$skip_verify" -eq 0 ]; then
    step 'Verifying staged tree'
    bash "$repo/scripts/verify-termux.sh" --app "$out"
fi

printf '\nTermux build ready: %s\n' "$out"
printf 'Run it with: %s/bin/arcode\n' "$out"
