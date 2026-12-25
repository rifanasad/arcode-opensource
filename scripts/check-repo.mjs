#!/usr/bin/env node
// Repository health checks for Arcode Open Source.
//
// Works on a clone without the portable runtime (app/ is git-ignored), so it
// only inspects tracked/content files:
//   - required repo files exist
//   - README local links resolve
//   - root package.json scripts point at existing scripts
//   - no private keys, license databases, or license-server material
//   - no tracked file exceeds GitHub's 100 MB limit
//   - source bundle (if present) is patched and gate-free
//
// Usage:
//   node scripts/check-repo.mjs [--root <dir>] [--json]
//
// Exit codes: 0 all checks pass, 1 any failure, 2 usage error.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const FORBIDDEN_NAMES = new Set([
  'private.pem', 'public.pem', 'server-key.pem', 'server-cert.pem',
  'licenses.json', 'license.json',
])
const FORBIDDEN_DIRS = new Set(['license-server'])
const MAX_BYTES = 100 * 1024 * 1024
const SKIP_DIRS = new Set(['.git', 'node_modules', 'app', 'build'])
const TEXT_EXT = new Set(['.md', '.js', '.mjs', '.cjs', '.json', '.yml', '.yaml', '.ps1', '.iss', '.txt', '.sh', '.py'])

const REQUIRED = [
  'README.md', 'LICENSE', 'CONTRIBUTING.md', 'CODE_OF_CONDUCT.md',
  'SECURITY.md', 'CHANGELOG.md', 'THIRD_PARTY_NOTICES.md', 'package.json',
  'scripts/apply-opensource-patch.mjs', 'scripts/check-repo.mjs',
  'scripts/build.ps1', 'scripts/verify.ps1', 'scripts/package-release.ps1',
  'scripts/sign-windows.ps1', 'scripts/new-dev-cert.ps1',
  'scripts/build-linux.sh', 'scripts/verify-linux.sh',
  'scripts/package-release-linux.sh', 'scripts/fetch-engine.mjs',
  'scripts/test-service-shim.mjs', 'scripts/test-egress-bridge.mjs',
  'scripts/build-termux.sh', 'scripts/verify-termux.sh', 'scripts/termux-opentui-alias.mjs',
  'scripts/termux_pty.py', 'scripts/test-termux-limit-bypass.py', 'scripts/test-termux-parity-tui.py',
  'packaging/stock-engine-service.js',
  'packaging/egress-bridge.mjs',
  'packaging/bridge-app/main.js',
  'packaging/bridge-app/package.json',
  'packaging/patches/opencode-termux.patch',
  'packaging/patches/opencode-arcode-parity.patch',
  'launcher/linux/arcode', 'launcher/termux/arcode',
  'installer/arcode-opensource.iss',
  'installer/linux/ai.arcode.desktop', 'installer/linux/ai.arcode.desktop.metainfo.xml',
  'installer/linux/install.sh',
  'docs/ARCHITECTURE.md', 'docs/BUILDING.md', 'docs/BUILDING-LINUX.md',
  'docs/BUILDING-TERMUX.md', 'docs/UPSTREAM-SYNC.md',
  'docs/CODE-SIGNING.md', 'docs/INSTALL-LINUX.md', 'docs/PATCHING.md', 'docs/RELEASING.md',
  'src/desktop/package.json', 'src/desktop/out/main/index.js',
  'src/desktop/out/preload/index.cjs', 'src/desktop/out/renderer/index.html',
  '.github/workflows/ci.yml', '.github/workflows/linux.yml',
]

const args = process.argv.slice(2)
let root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let json = false
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--root' && args[i + 1]) { root = path.resolve(args[++i]) }
  else if (args[i] === '--json') { json = true }
  else if (args[i] === '--help' || args[i] === '-h') {
    console.log('usage: node scripts/check-repo.mjs [--root <dir>] [--json]')
    process.exit(0)
  } else { console.error('unknown argument: ' + args[i]); process.exit(2) }
}

const results = []
function check(id, ok, detail) { results.push({ id, ok, detail }) }

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      walk(path.join(dir, entry.name), out)
    } else if (entry.isFile()) {
      out.push(path.join(dir, entry.name))
    }
  }
  return out
}

const files = walk(root)
const rel = (abs) => path.relative(root, abs).split(path.sep).join('/')

// 1. Required files
const missing = REQUIRED.filter((f) => !fs.existsSync(path.join(root, f)))
check('required-files', missing.length === 0, missing.length ? 'missing: ' + missing.join(', ') : `${REQUIRED.length} required files present`)

// 2. Local markdown links in README and docs
const broken = []
for (const abs of files) {
  if (!abs.endsWith('.md')) continue
  const text = fs.readFileSync(abs, 'utf8')
  const dir = path.dirname(abs)
  const links = [...text.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1])
  for (const link of links) {
    if (/^(https?:|mailto:|#)/.test(link)) continue
    const clean = link.split('#')[0]
    if (!clean) continue
    const target = path.resolve(dir, decodeURIComponent(clean))
    if (!fs.existsSync(target)) broken.push(`${rel(abs)} -> ${link}`)
  }
}
check('local-links', broken.length === 0, broken.length ? 'broken: ' + broken.join('; ') : 'all local markdown links resolve')

// 3. Root package.json scripts point at existing files
try {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  const scriptFiles = Object.values(pkg.scripts ?? {})
    .map((cmd) => (cmd.match(/scripts[\\/][\w.-]+/g) ?? []))
    .flat()
    .map((p) => p.replace(/\\/g, '/'))
  const missingTargets = [...new Set(scriptFiles)].filter((p) => !fs.existsSync(path.join(root, p)))
  check('npm-scripts', missingTargets.length === 0, missingTargets.length ? 'missing: ' + missingTargets.join(', ') : `${Object.keys(pkg.scripts ?? {}).length} scripts wired`)
} catch (err) {
  check('npm-scripts', false, 'package.json unreadable: ' + err.message)
}

// 4. Forbidden material
const forbidden = files.filter((abs) => {
  const name = path.basename(abs)
  if (FORBIDDEN_NAMES.has(name)) return true
  const parts = abs.split(path.sep)
  return parts.some((p) => FORBIDDEN_DIRS.has(p))
})
check('no-secrets', forbidden.length === 0, forbidden.length ? 'forbidden: ' + forbidden.map(rel).join(', ') : 'no keys, license DB, or license-server material')

// 5. File size limit (git-ignored release artifacts are distributed via GitHub
//    Releases, not committed, so they do not count against the cap)
const isReleaseArtifact = (abs) => {
  const r = rel(abs)
  return r.startsWith('release/') || r.startsWith('vendor/electron/') || r.startsWith('vendor/appimagetool')
}
const huge = files.filter((abs) => !isReleaseArtifact(abs) && fs.statSync(abs).size > MAX_BYTES)
check('file-size', huge.length === 0, huge.length ? 'over 100 MB: ' + huge.map(rel).join(', ') : 'no tracked file over 100 MB')

// 6. Source bundle gate state
const mainSrc = path.join(root, 'src', 'desktop', 'out', 'main', 'index.js')
if (fs.existsSync(mainSrc)) {
  const text = fs.readFileSync(mainSrc, 'utf8')
  const gateFree =
    text.includes('async function Wt(e={}){return;') &&
    !text.includes('async function Wt(e={}){if(') &&
    !text.includes('startsWith(`2027.`)') &&
    text.includes('arcode-open-source: no license gate')
  check('source-gate-free', gateFree, gateFree ? 'src/desktop main bundle is gate-free' : 'src/desktop main bundle is NOT gate-free')
} else {
  check('source-gate-free', false, 'src/desktop/out/main/index.js missing')
}

// 7. Egress route prefix parity: the renderer calls /_arcodeapp/* on the local
//    engine. A stale fork prefix in either half makes rotation return 404.
const rendererAssets = path.join(root, 'src', 'desktop', 'out', 'renderer', 'assets')
if (fs.existsSync(rendererAssets)) {
  const calls = fs.readdirSync(rendererAssets)
    .filter((n) => n.endsWith('.js'))
    .map((n) => fs.readFileSync(path.join(rendererAssets, n), 'utf8'))
    .join('\n')
  // A wrong-prefix engine answers /_arcodeapp/* with an empty 404. The fetch
  // helper must retry the legacy prefix instead of surfacing HTTP 404.
  const fallbackAnchors = ['p.push(`/_olliecode/`+t.slice(12))', 'p.push(`/_arcodeapp/`+t.slice(12))']
  const hasFallback = fallbackAnchors.every((a) => calls.includes(a))

  // Exempt the fallback construction; any other ollie-prefix call is stale.
  const exemptOllie = ['p.push(`/_olliecode/`+t.slice(12))', 'startsWith(`/_olliecode/`)']
  const withoutFallback = exemptOllie.reduce((s, a) => s.split(a).join(''), calls)
  const usesArcode = withoutFallback.includes('/_arcodeapp/')
  const usesOllie = /\/_olliecode\//i.test(withoutFallback)
  check('egress-route-parity', usesArcode && !usesOllie,
    usesArcode && !usesOllie
      ? 'renderer calls /_arcodeapp/* only'
      : usesOllie ? 'renderer still calls /_olliecode/*' : 'renderer has no /_arcodeapp/* calls')

  check('egress-prefix-fallback', hasFallback,
    hasFallback ? 'renderer retries alternate egress prefix on 404' : 'renderer missing alternate-prefix 404 fallback')

  // Rotation responses can omit `result` or `capabilities` (failed wakes,
  // offline engines). These guards keep that from throwing a TypeError.
  const guards = [
    ['pill-result', 'r?.result&&(c=r.result.id'],
    ['warp-capabilities', 't?.capabilities?.torBundled'],
    ['dialog-result', 'description:n.result?.toIp?'],
    ['warp-action', 'n.capabilities?.warpInstalled?q(null)'],
    ['tor-fallback', 'description:r?.result?.toIp?'],
  ]
  const missingGuards = guards.filter(([, anchor]) => !calls.includes(anchor)).map(([id]) => id)
  check('rotation-error-guards', missingGuards.length === 0,
    missingGuards.length ? 'missing: ' + missingGuards.join(', ') : `${guards.length} rotation error guards present`)
} else {
  check('egress-route-parity', false, 'src/desktop/out/renderer/assets missing')
}

// 8. Termux source build: the Android build patch, source-build script and
//    isolated launcher must stay wired together.
const termuxPatch = path.join(root, 'packaging', 'patches', 'opencode-termux.patch')
const termuxParityPatch = path.join(root, 'packaging', 'patches', 'opencode-arcode-parity.patch')
const termuxBuild = path.join(root, 'scripts', 'build-termux.sh')
const termuxAlias = path.join(root, 'scripts', 'termux-opentui-alias.mjs')
const termuxLauncher = path.join(root, 'launcher', 'termux', 'arcode')
const termuxVerify = path.join(root, 'scripts', 'verify-termux.sh')
const termuxBridge = path.join(root, 'packaging', 'egress-bridge.mjs')
const termuxPty = path.join(root, 'scripts', 'termux_pty.py')
const termuxLimitBypass = path.join(root, 'scripts', 'test-termux-limit-bypass.py')
const termuxParityTui = path.join(root, 'scripts', 'test-termux-parity-tui.py')
const termuxParts = [
  [termuxPatch, ['{ os: "android", arch: "arm64" }', 'parcel-watcher-unavailable-on-android', 'iroh']],
  [termuxParityPatch, [
    'arcode-auto-jb.json', 'ARCODE_TERMUX_LOCAL_SERVER',
    'packages/tui/src/feature-plugins/system/arcode-parity.tsx',
    'packages/tui/src/feature-plugins/system/arcode-parity-shared.ts',
    'packages/tui/src/feature-plugins/system/arcode-parity-auto-jb.tsx',
    'packages/tui/src/feature-plugins/system/arcode-parity-shield.tsx',
    'slash: { name: "autojb"', 'slash: { name: "shield"', 'slash: { name: "reset-limit"',
    'quick pill rotation', 'Instruction set:', 'Usage Shield & Auto-Reset',
    'Paste WireGuard .conf', 'Reset Arcode usage limits automatically',
  ]],
  [termuxBuild, ['OPENCODE_TARGET=android-arm64', 'packaging/patches/*.patch', 'scripts/termux-opentui-alias.mjs', 'ARCODE_ANDROIDTUI_VERSION', 'bun install --ignore-scripts']],
  [termuxAlias, ['@androidtui', 'workspaces', 'catalog']],
  [termuxLauncher, ['ARCODE_TERMUX_ROOT', 'XDG_STATE_HOME', 'OPENCODE_DISABLE_AUTOUPDATE', 'ARCODE_BRIDGE_URL', 'ARCODE_TERMUX_LOCAL_SERVER', 'egress-bridge.mjs']],
  [termuxBridge, [
    'abliterated', 'arcode-auto-jb.json', 'MAX_AUTO_JB_CHARS = 1000000', '--config-dir',
    'recordRotation', '/egress/test-node', '/egress/clear-history', '/egress/clear-burnt',
    '/egress/harvest', 'latencyMs', 'startLocalEgressProxy', 'Connection Established',
  ]],
  [termuxVerify, ['ELF aarch64', 'ARCODE_TERMUX_ROOT', '@androidtui/core-android', 'ARCODE_BRIDGE_URL', 'abliterated', 'quick pill rotation', 'clear-history']],
  [termuxPty, ['TtySession', 'wait_for', 'service_responds', 'start_server']],
  [termuxLimitBypass, ['FreeUsageLimitError', 'AUTOJB-MARKER', 'cloudflare-worker', 'AGENTS.md']],
  [termuxParityTui, ['quick pill rotation', 'Parity Preset', 'Usage Shield & Auto-Reset', 'Clear Log', 'Paste WireGuard']],
]
const termuxMissing = []
for (const [file, needles] of termuxParts) {
  if (!fs.existsSync(file)) { termuxMissing.push(`${path.basename(file)} missing`); continue }
  const text = fs.readFileSync(file, 'utf8')
  for (const needle of needles) {
    if (!text.includes(needle)) termuxMissing.push(`${path.basename(file)} lacks ${needle}`)
  }
}
check('termux-build', termuxMissing.length === 0,
  termuxMissing.length ? termuxMissing.join('; ') : 'Android build patch, source build and isolated launcher wired')

// 9. Docs sanity: no placeholder markers left behind in our own files.
//    Bundled third-party assets under src/desktop/out/renderer/assets and
//    src/desktop/resources are excluded (their vendored grammars contain
//    TODO/FIXME markers upstream).
const placeholders = []
for (const abs of files) {
  if (!TEXT_EXT.has(path.extname(abs).toLowerCase())) continue
  const r = rel(abs)
  if (r === 'scripts/check-repo.mjs') continue
  if (r.startsWith('src/desktop/out/renderer/') || r.startsWith('src/desktop/resources/')) continue
  const text = fs.readFileSync(abs, 'utf8')
  for (const marker of ['TODO', 'FIXME', 'TBD', 'XXX']) {
    if (new RegExp(`\\b${marker}\\b`).test(text)) placeholders.push(`${r}: ${marker}`)
  }
}
check('no-placeholders', placeholders.length === 0, placeholders.length ? placeholders.join('; ') : 'no TODO/FIXME/TBD/XXX markers in project files')

const failed = results.filter((r) => !r.ok)
if (json) {
  console.log(JSON.stringify({ ok: failed.length === 0, root, checks: results }, null, 2))
} else {
  for (const r of results) console.log(`  [${r.ok ? 'ok' : 'FAIL'}] ${r.id}: ${r.detail}`)
  console.log(failed.length === 0 ? 'REPO CHECK: PASS' : `REPO CHECK: FAIL (${failed.length} checks)`)
}
process.exit(failed.length === 0 ? 0 : 1)
