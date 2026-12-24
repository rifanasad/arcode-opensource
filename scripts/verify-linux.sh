#!/usr/bin/env bash
# Arcode Linux verification.
#
# Mirrors scripts/verify.ps1 for the Linux layout, and adds Linux-only checks
# (launcher syntax, exec bits, desktop entry, AppStream id). Exits 0 when the
# tree is clean, 1 on any failed check.
#
# Usage:
#   scripts/verify-linux.sh                          # source tree only
#   scripts/verify-linux.sh --app build/linux/arcode # source + staged runtime
#   scripts/verify-linux.sh --root /path/to/repo --app /path/to/tree
set -uo pipefail

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
app=
while [ $# -gt 0 ]; do
    case $1 in
        --root) repo=$(cd -- "${2:?--root needs a path}" && pwd); shift 2 ;;
        --app) app=${2:?--app needs a path}; shift 2 ;;
        -h|--help) sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) printf 'verify-linux: unknown argument: %s\n' "$1" >&2; exit 2 ;;
    esac
done

failures=0
section() { printf '\n== %s\n' "$1"; }
pass() { printf '  [ok]   %s\n' "$1"; }
fail() { failures=$((failures + 1)); printf '  [FAIL] %s\n' "$1"; }
skip() { printf '  [skip] %s\n' "$1"; }

sha() {
    if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
    else shasum -a 256 "$1" | awk '{print $1}'; fi
}

check_bundle() {
    local label=$1 file=$2
    if [ ! -f "$file" ]; then fail "$label missing: $file"; return; fi
    local text
    text=$(cat -- "$file")

    case $text in
        *'async function Wt(e={}){return;'*) pass "$label: startup gate returns immediately" ;;
        *) fail "$label: startup gate not disabled" ;;
    esac
    case $text in
        *'arcode-open-source: no license gate'*) pass "$label: open-source marker present" ;;
        *) fail "$label: open-source marker missing" ;;
    esac
    case $text in
        *'startsWith(`2027.`)'*) fail "$label: version-locked 2027.x checks remain" ;;
        *) pass "$label: no version-locked 2027.x checks" ;;
    esac
    case $text in
        *'async function Wt(e={}){if('*) fail "$label: gate body still reachable" ;;
        *) pass "$label: gate body unreachable" ;;
    esac
    case $text in
        *'no license gate */}let'*) fail "$label: gate replacement closed Wt() early" ;;
        *) pass "$label: Wt() body remains scoped" ;;
    esac
    if command -v node >/dev/null 2>&1; then
        local tmp
        tmp=$(mktemp "${TMPDIR:-/tmp}/arcode-syntax-XXXXXX.mjs")
        cp -- "$file" "$tmp"
        if node --check "$tmp" >/dev/null 2>&1; then pass "$label: node --check passed"
        else fail "$label: node --check failed"; fi
        rm -f -- "$tmp"
    else
        skip 'node not found; syntax check skipped'
    fi
}

# --- bundles -----------------------------------------------------------------
section 'Bundle gate state'
src_main=$repo/src/desktop/out/main/index.js
check_bundle 'src bundle' "$src_main"
if [ -n "$app" ]; then
    app_main=$app/desktop-pkg/out/main/index.js
    check_bundle 'app bundle' "$app_main"
fi

# --- secrets -----------------------------------------------------------------
section 'No secrets or license-server material'
hits=$(find "$repo" \( -name .git -o -name node_modules -o -path "$repo/build" \) -prune -o -type f \
    \( -name private.pem -o -name public.pem -o -name licenses.json -o -name license.json \
       -o -name server-key.pem -o -name server-cert.pem \) -print 2>/dev/null)
if [ -n "$hits" ]; then
    while IFS= read -r h; do
        [ -n "$h" ] && fail "forbidden file present: ${h#"$repo"/}"
    done <<< "$hits"
else pass 'no private keys, issued licenses, or license caches in tree'; fi
if [ -d "$repo/license-server" ]; then fail 'license-server directory must not ship'
else pass 'no license-server directory'; fi

# --- source payload ----------------------------------------------------------
section 'Source payload'
for rel in \
    'src/desktop/package.json' \
    'src/desktop/out/main/index.js' \
    'src/desktop/out/preload/index.cjs' \
    'src/desktop/out/renderer/index.html' \
    'launcher/linux/arcode' \
    'installer/linux/ai.arcode.desktop' \
    'installer/linux/ai.arcode.desktop.metainfo.xml' \
    'installer/linux/install.sh' \
    'scripts/build-linux.sh' \
    'scripts/verify-linux.sh' \
    'scripts/package-release-linux.sh'; do
    if [ -e "$repo/$rel" ]; then pass "present: $rel"; else fail "missing: $rel"; fi
done

# --- staged runtime ----------------------------------------------------------
if [ -n "$app" ]; then
    section 'Runtime payload'
    for rel in \
        'arcode' \
        'VERSION' \
        'desktop-pkg/package.json' \
        'desktop-pkg/out/main/index.js' \
        'desktop-pkg/out/preload/index.cjs' \
        'desktop-pkg/out/renderer/index.html' \
        'desktop-pkg/resources/opencode-cli.version'; do
        if [ -e "$app/$rel" ]; then pass "present: $rel"; else fail "missing: $rel"; fi
    done

    section 'Executable bits'
    for rel in 'arcode' 'electron/electron'; do
        if [ -x "$app/$rel" ]; then pass "executable: $rel"
        elif [ -e "$app/$rel" ]; then fail "not executable: $rel"
        else skip "absent: $rel"; fi
    done

    section 'Launcher syntax'
    if command -v sh >/dev/null 2>&1; then
        if sh -n "$app/arcode" 2>/dev/null; then pass 'launcher parses under sh'
        else fail 'launcher does not parse under sh'; fi
    else
        skip 'sh not found'
    fi

    section 'Engine integrity'
    engine=$app/desktop-pkg/resources/opencode-cli
    hash_file=$app/desktop-pkg/resources/opencode-cli.hash
    if [ ! -f "$engine" ]; then
        fail "engine binary missing: desktop-pkg/resources/opencode-cli (the app crashes with ENOENT)"
    elif [ ! -x "$engine" ]; then
        fail "engine binary not executable: desktop-pkg/resources/opencode-cli"
    elif [ -f "$hash_file" ]; then
        expected=$(tr -d '[:space:]' < "$hash_file" | tr 'A-Z' 'a-z')
        actual=$(sha "$engine")
        if [ "$expected" = "$actual" ]; then pass "opencode-cli sha256 matches .hash (${actual:0:16}...)"
        else fail "opencode-cli sha256 mismatch: expected $expected got $actual"; fi
    else
        skip 'engine present without .hash'
    fi
    if [ -f "$app/desktop-pkg/resources/opencode-cli.version" ]; then
        pass "engine version recorded: $(tr -d '[:space:]' < "$app/desktop-pkg/resources/opencode-cli.version")"
    else
        fail 'engine version file missing: desktop-pkg/resources/opencode-cli.version'
    fi

    section 'Engine service contract'
    if [ ! -f "$engine" ]; then
        skip 'engine missing; service contract check skipped'
    else
        shim_source=$repo/packaging/stock-engine-service.js
        if [ -f "$shim_source" ] && grep -q 'stock-engine service shim' "$shim_source"; then
            pass 'service shim source present'
        else
            fail 'missing packaging/stock-engine-service.js'
        fi
        service_chunk=$(find "$app/desktop-pkg/out/main" -maxdepth 1 -name 'service-*.js' -type f 2>/dev/null | head -n 1)
        if [ -z "$service_chunk" ]; then
            fail 'service chunk missing: desktop-pkg/out/main/service-*.js'
        elif grep -aq -- '--service' "$engine"; then
            if grep -q 'stock-engine service shim' "$service_chunk"; then
                pass 'engine accepts --service; shim fronts it with the egress bridge'
            elif grep -q 'serve`,`--service`' "$service_chunk"; then
                pass 'engine accepts --service; fork service client kept'
            else
                fail 'engine accepts --service but the service chunk is neither the fork client nor the shim'
            fi
        else
            if grep -q 'stock-engine service shim' "$service_chunk"; then
                pass 'stock engine; service chunk carries the shim'
            else
                fail 'stock engine without the service shim; sessions fail with "Server process exited with code 1"'
            fi
        fi
    fi

    section 'Source parity'
    if [ -f "$app_main" ] && [ -f "$src_main" ]; then
        app_sha=$(sha "$app_main")
        src_sha=$(sha "$src_main")
        if [ "$app_sha" = "$src_sha" ]; then
            pass "staged and source main bundles are identical (${app_sha:0:16}...)"
        else
            fail 'staged and source main bundles differ; re-run scripts/build-linux.sh'
        fi
    else
        fail 'cannot compare main bundles (file missing)'
    fi
fi

# --- desktop integration -----------------------------------------------------
section 'Desktop integration'
desktop_file=$repo/installer/linux/ai.arcode.desktop
metainfo_file=$repo/installer/linux/ai.arcode.desktop.metainfo.xml
if [ -f "$desktop_file" ]; then
    for key in 'Type=Application' 'Name=Arcode' 'Icon=ai.arcode.desktop'; do
        if grep -qxF "$key" "$desktop_file"; then pass "desktop entry: $key"
        else fail "desktop entry missing: $key"; fi
    done
    if grep -qE '^Exec=arcode( |$)' "$desktop_file"; then pass 'desktop entry: Exec=arcode'
    else fail 'desktop entry missing: Exec=arcode'; fi
    if grep -q '^Categories=' "$desktop_file"; then pass 'desktop entry declares categories'
    else fail 'desktop entry missing Categories'; fi
else
    fail "missing: installer/linux/ai.arcode.desktop"
fi
if [ -f "$metainfo_file" ]; then
    if grep -q '<id>ai.arcode.desktop</id>' "$metainfo_file"; then pass 'AppStream id matches desktop file'
    else fail 'AppStream id does not match ai.arcode.desktop'; fi
    if grep -q '<launchable type="desktop-id">ai.arcode.desktop</launchable>' "$metainfo_file"; then
        pass 'AppStream launchable points at the desktop entry'
    else
        fail 'AppStream launchable missing or mismatched'
    fi
    if command -v appstreamcli >/dev/null 2>&1; then
        if appstreamcli validate --no-net "$metainfo_file" >/dev/null 2>&1; then
            pass 'appstreamcli validate passed'
        else
            fail 'appstreamcli validate failed'
        fi
    else
        skip 'appstreamcli not installed'
    fi
else
    fail 'missing: installer/linux/ai.arcode.desktop.metainfo.xml'
fi

printf '\n'
if [ "$failures" -eq 0 ]; then
    printf 'LINUX VERIFY: PASS\n'
    exit 0
fi
printf 'LINUX VERIFY: FAIL (%s checks)\n' "$failures"
exit 1
