#!/usr/bin/env bash
# Arcode Termux verification.
#
# Checks a staged terminal-only tree produced by scripts/build-termux.sh:
# required files, executable bits, launcher syntax and state isolation,
# an ELF aarch64 engine, and that the engine and launcher report the same
# version. Exits 0 when the tree is clean, 1 on any failed check.
#
# Usage:
#   scripts/verify-termux.sh                              # default staged tree
#   scripts/verify-termux.sh --app build/termux/arcode    # explicit tree
set -uo pipefail

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
app=
while [ $# -gt 0 ]; do
    case $1 in
        --app) app=${2:?--app needs a path}; shift 2 ;;
        -h|--help) sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) printf 'verify-termux: unknown argument: %s\n' "$1" >&2; exit 2 ;;
    esac
done
[ -n "$app" ] || app=$repo/build/termux/arcode

failures=0
section() { printf '\n== %s\n' "$1"; }
pass() { printf '  [ok]   %s\n' "$1"; }
fail() { failures=$((failures + 1)); printf '  [FAIL] %s\n' "$1"; }
skip() { printf '  [skip] %s\n' "$1"; }

section 'Staged tree'
if [ -d "$app" ]; then
    pass "present: $app"
else
    fail "missing staged tree: $app (run scripts/build-termux.sh)"
    printf '\nTERMUX VERIFY: FAIL (%s)\n' "$failures"
    exit 1
fi

for rel in \
    'bin/opencode' \
    'bin/arcode' \
    'scripts/arcode-backend.mjs' \
    'packaging/egress-bridge.mjs' \
    'packaging/stock-engine-service.js' \
    'VERSION' \
    'BUILDINFO.json'; do
    if [ -f "$app/$rel" ]; then pass "present: $rel"; else fail "missing: $rel"; fi
done

section 'Executable bits'
for rel in 'bin/opencode' 'bin/arcode' 'scripts/arcode-backend.mjs'; do
    if [ -x "$app/$rel" ]; then pass "executable: $rel"
    elif [ -e "$app/$rel" ]; then fail "not executable: $rel"
    else skip "absent: $rel"; fi
done

section 'No desktop payload'
desktop_hits=$(find "$app" -maxdepth 3 \( -iname '*electron*' -o -name 'desktop-pkg' \) -print 2>/dev/null)
if [ -n "$desktop_hits" ]; then
    while IFS= read -r h; do
        [ -n "$h" ] && fail "desktop artifact staged: ${h#"$app"/}"
    done <<< "$desktop_hits"
else
    pass 'terminal-only tree (no Electron or desktop-pkg entries)'
fi

section 'Launcher syntax and isolation'
if command -v sh >/dev/null 2>&1; then
    if sh -n "$app/bin/arcode" >/dev/null 2>&1; then pass 'sh -n bin/arcode'; else fail 'sh -n bin/arcode'; fi
else
    skip 'sh not found; syntax check skipped'
fi
launcher_text=$(cat -- "$app/bin/arcode" 2>/dev/null || true)
case $launcher_text in
    *ARCODE_TERMUX_ROOT*) pass 'launcher supports ARCODE_TERMUX_ROOT' ;;
    *) fail 'launcher missing ARCODE_TERMUX_ROOT isolation' ;;
esac
case $launcher_text in
    *XDG_STATE_HOME*) pass 'launcher overrides XDG_STATE_HOME' ;;
    *) fail 'launcher does not isolate XDG_STATE_HOME' ;;
esac
case $launcher_text in
    *OPENCODE_DISABLE_AUTOUPDATE*) pass 'launcher disables self-update by default' ;;
    *) fail 'launcher does not disable background autoupdate' ;;
esac
case $launcher_text in
    *ARCODE_BRIDGE_URL*) pass 'launcher wires the local egress bridge URL' ;;
    *) fail 'launcher does not wire ARCODE_BRIDGE_URL' ;;
esac
case $launcher_text in
    *ARCODE_TERMUX_LOCAL_SERVER*) pass 'launcher marks bridge --server as local' ;;
    *) fail 'launcher does not export ARCODE_TERMUX_LOCAL_SERVER' ;;
esac

section 'Engine binary'
if command -v node >/dev/null 2>&1; then
    if node -e 'const fs=require("fs");const b=Buffer.alloc(20);const fd=fs.openSync(process.argv[1],"r");fs.readSync(fd,b,0,20,0);fs.closeSync(fd);process.exit(b[0]===0x7f&&b[1]===0x45&&b[2]===0x4c&&b[3]===0x46&&b.readUInt16LE(18)===183?0:1)' "$app/bin/opencode" 2>/dev/null; then
        pass 'ELF aarch64 (Android) header'
    else
        fail 'bin/opencode is not an ELF aarch64 binary'
    fi
    if node -e 'const fs=require("fs");const b=fs.readFileSync(process.argv[1]);process.exit(b.includes(Buffer.from("@androidtui/core-android"))&&b.includes(Buffer.from("libopentui-"))?0:1)' "$app/bin/opencode" 2>/dev/null; then
        pass 'engine embeds Android OpenTUI native asset'
    else
        fail 'engine lacks Android OpenTUI native asset'
    fi
    if node -e 'const fs=require("fs");const b=fs.readFileSync(process.argv[1]);process.exit(b.includes(Buffer.from("quick pill rotation"))&&b.includes(Buffer.from("Usage Shield & Auto-Reset"))&&b.includes(Buffer.from("arcode-auto-jb.json"))?0:1)' "$app/bin/opencode" 2>/dev/null; then
        pass 'engine embeds Auto JB and Usage Shield TUI plugin'
    else
        fail 'engine lacks Auto JB / Usage Shield TUI plugin'
    fi
    for file in "$app/scripts/arcode-backend.mjs" "$app/packaging/egress-bridge.mjs" "$app/packaging/stock-engine-service.js"; do
        if [ -f "$file" ]; then
            if node --check "$file" >/dev/null 2>&1; then pass "node --check ${file#"$app"/}"
            else fail "node --check ${file#"$app"/}"; fi
        fi
    done
else
    skip 'node not found; binary and syntax checks skipped'
fi

expected=$(tr -d '\r\n' < "$app/VERSION" 2>/dev/null || true)
if [ -n "$expected" ]; then pass "VERSION recorded: $expected"; else fail 'VERSION is empty'; fi

engine_out=$("$app/bin/opencode" --version 2>/dev/null | head -n1 | tr -d '\r' || true)
if [ -n "$engine_out" ]; then pass "engine reports: $engine_out"; else fail 'engine --version failed'; fi
case $engine_out in
    *"$expected"*) pass 'engine version matches VERSION' ;;
    *) fail "engine version '$engine_out' does not match VERSION '$expected'" ;;
esac

if [ -d "$app/packaging" ] && [ -f "$app/packaging/egress-bridge.mjs" ]; then
    if grep -q '/_arcodeapp/egress' "$app/packaging/egress-bridge.mjs" && grep -q '/_olliecode/egress' "$app/packaging/egress-bridge.mjs"; then
        pass 'egress bridge answers both fork prefixes'
    else
        fail 'egress bridge prefixes missing'
    fi
    if grep -q 'abliterated' "$app/packaging/egress-bridge.mjs" && grep -q 'arcode-auto-jb.json' "$app/packaging/egress-bridge.mjs"; then
        pass 'egress bridge answers Auto JB routes on the shared state file'
    else
        fail 'egress bridge Auto JB routes missing'
    fi
    if grep -q '/egress/test-node' "$app/packaging/egress-bridge.mjs" \
        && grep -q '/egress/clear-history' "$app/packaging/egress-bridge.mjs" \
        && grep -q '/egress/clear-burnt' "$app/packaging/egress-bridge.mjs" \
        && grep -q '/egress/harvest' "$app/packaging/egress-bridge.mjs" \
        && grep -q 'recordRotation' "$app/packaging/egress-bridge.mjs"; then
        pass 'egress bridge answers parity routes and records rotation reason/latency'
    else
        fail 'egress bridge parity routes or rotation history missing'
    fi
    if grep -q 'startLocalEgressProxy' "$app/packaging/egress-bridge.mjs" \
        && grep -q 'Connection Established' "$app/packaging/egress-bridge.mjs"; then
        pass 'egress bridge routes engine traffic through a local HTTP relay (Bun-safe)'
    else
        fail 'egress bridge local HTTP relay missing'
    fi
fi

tmp_root=$(mktemp -d "${TMPDIR:-/tmp}/arcode-termux-XXXXXX" 2>/dev/null || true)
if [ -n "$tmp_root" ]; then
    if launcher_out=$(ARCODE_TERMUX_ROOT="$tmp_root" "$app/bin/arcode" --version 2>/dev/null | head -n1 | tr -d '\r') && [ -n "$launcher_out" ]; then
        pass "launcher runs isolated engine: $launcher_out"
    else
        fail 'launcher failed to run the staged engine'
    fi
    if [ -d "$tmp_root" ]; then
        pass 'isolated state root accepted'
    else
        fail 'isolated state root missing'
    fi
    rm -rf -- "$tmp_root"
else
    skip 'mktemp unavailable; launcher smoke test skipped'
fi

if [ "$failures" -eq 0 ]; then
    printf '\nTERMUX VERIFY: PASS\n'
    exit 0
fi
printf '\nTERMUX VERIFY: FAIL (%s)\n' "$failures"
exit 1
