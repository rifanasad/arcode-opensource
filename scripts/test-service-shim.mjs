#!/usr/bin/env node
// Checks the stock-engine service shim end to end.
//
//   1. patcher installs the service shim and local egress bridge for both
//      stock and fork engines (the bridge answers /_arcodeapp/egress*)
//   2. discover — a live pid with a reachable URL is reused, a dead pid is not
//   3. ensure/stop — a stub engine is spawned behind the bridge, its listening
//      URL recorded in service.json, and the pid is reaped on stop (POSIX only;
//      the stub needs an exec bit and a shebang)
//
// Usage: node scripts/test-service-shim.mjs [--json]
// Exit codes: 0 pass, 1 failure, 2 usage error.

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PATCHER = path.join(repo, 'scripts', 'apply-opensource-patch.mjs')
const SHIM = path.join(repo, 'packaging', 'stock-engine-service.js')
const BRIDGE = path.join(repo, 'packaging', 'egress-bridge.mjs')
const json = process.argv.includes('--json')

const results = []
function check(name, fn) {
  try {
    const detail = fn()
    results.push({ name, ok: true, detail })
    if (!json) console.log(`  [ok]   ${name}${detail ? ` (${detail})` : ''}`)
  } catch (err) {
    results.push({ name, ok: false, detail: err.message })
    if (!json) console.log(`  [fail] ${name}: ${err.message}`)
  }
}

async function checkAsync(name, fn) {
  try {
    const detail = await fn()
    results.push({ name, ok: true, detail })
    if (!json) console.log(`  [ok]   ${name}${detail ? ` (${detail})` : ''}`)
  } catch (err) {
    results.push({ name, ok: false, detail: err.message })
    if (!json) console.log(`  [fail] ${name}: ${err.message}`)
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'arcode-shim-'))
const mainSource = fs.readFileSync(path.join(repo, 'src', 'desktop', 'out', 'main', 'index.js'), 'utf8')

function makeTree(name, engineContents) {
  const pkg = path.join(root, name)
  fs.mkdirSync(path.join(pkg, 'out', 'main'), { recursive: true })
  fs.mkdirSync(path.join(pkg, 'resources'), { recursive: true })
  fs.writeFileSync(path.join(pkg, 'out', 'main', 'index.js'), mainSource, 'utf8')
  fs.writeFileSync(path.join(pkg, 'out', 'main', 'service-TESTCHUNK.js'), '// stock service chunk\n', 'utf8')
  fs.writeFileSync(path.join(pkg, 'resources', 'opencode-cli'), engineContents, 'latin1')
  return pkg
}

function runPatcher(pkg) {
  const out = spawnSync(process.execPath, [PATCHER, pkg, '--json'], { encoding: 'utf8' })
  let payload = null
  try {
    payload = JSON.parse(out.stdout)
  } catch {
    throw new Error(`patcher produced no JSON (exit ${out.status}): ${(out.stderr || '').trim()}`)
  }
  return { status: out.status, payload }
}

const chunkText = (pkg) => fs.readFileSync(path.join(pkg, 'out', 'main', 'service-TESTCHUNK.js'), 'utf8')

if (!json) console.log('== Service shim')

check('stock engine (no --service) gets the shim', () => {
  const pkg = makeTree('stock', 'binary bytes without the fork flag')
  const { status, payload } = runPatcher(pkg)
  assert(status === 0, `patcher exit ${status}`)
  assert(payload.serviceShim?.state === 'needed', `state=${payload.serviceShim?.state}`)
  const text = chunkText(pkg)
  assert(text.includes('stock-engine service shim'), 'chunk not replaced')
  assert(!text.includes('serve`,`--service`'), 'fork command left in chunk')
  assert(payload.egressBridge?.state === 'installed', `bridge state=${payload.egressBridge?.state}`)
  assert(fs.existsSync(path.join(pkg, 'resources', 'egress-bridge.mjs')), 'bridge not staged')
  return 'chunk + bridge installed'
})

check('fork engine also gets the shim and egress bridge', () => {
  const pkg = makeTree('fork', 'binary bytes with --service inside')
  const { status, payload } = runPatcher(pkg)
  assert(status === 0, `patcher exit ${status}`)
  assert(payload.serviceShim?.state === 'needed', `state=${payload.serviceShim?.state}`)
  assert(payload.egressBridge?.state === 'installed', `bridge state=${payload.egressBridge?.state}`)
  assert(chunkText(pkg).includes('stock-engine service shim'), 'chunk not replaced')
  return 'shim + bridge installed'
})

check('re-running the patcher is idempotent', () => {
  const pkg = makeTree('again', 'binary bytes without the fork flag')
  const first = runPatcher(pkg)
  assert(first.payload.serviceShim?.state === 'needed', 'first run did not install')
  const second = runPatcher(pkg)
  assert(second.status === 0, `second exit ${second.status}`)
  assert(second.payload.serviceShim?.state === 'present', `second state=${second.payload.serviceShim?.state}`)
  assert(second.payload.serviceShim?.applied === false, 'second run rewrote the chunk')
  assert(second.payload.egressBridge?.applied === false, 'second run rewrote the bridge')
  return 'present, not rewritten'
})

const shim = await import(pathToFileURL(SHIM).href)

await checkAsync('discover ignores a dead pid', async () => {
  const file = path.join(root, 'dead.json')
  await fsp.writeFile(file, JSON.stringify({ id: 'x', pid: 999999999, url: 'http://127.0.0.1:1', version: '1' }))
  const endpoint = await shim.discover({ file })
  assert(endpoint === undefined, 'dead pid was reused')
  return 'undefined'
})

await checkAsync('discover ignores an unreachable url', async () => {
  const file = path.join(root, 'unreachable.json')
  await fsp.writeFile(file, JSON.stringify({ id: 'x', pid: process.pid, url: 'http://127.0.0.1:1', version: '1' }))
  const endpoint = await shim.discover({ file })
  assert(endpoint === undefined, 'unreachable url was reused')
  return 'undefined'
})

await checkAsync('discover reuses a live, reachable service', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('ok')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const file = path.join(root, 'live.json')
  await fsp.writeFile(file, JSON.stringify({ id: 'x', pid: process.pid, url: `http://127.0.0.1:${port}`, version: '1' }))
  try {
    const endpoint = await shim.discover({ file })
    assert(endpoint?.url === `http://127.0.0.1:${port}`, `endpoint=${JSON.stringify(endpoint)}`)
    assert(endpoint.auth?.type === 'basic', 'auth is not basic')
    return endpoint.url
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

if (process.platform === 'win32') {
  results.push({ name: 'ensure/stop against a stub engine', ok: true, detail: 'skipped on win32' })
  if (!json) console.log('  [skip] ensure/stop against a stub engine (win32)')
} else {
  await checkAsync('ensure/stop against a stub engine', async () => {
    const dir = path.join(root, 'stub')
    fs.mkdirSync(dir, { recursive: true })
    const stub = path.join(dir, 'opencode-cli')
    const script = [
      '#!/usr/bin/env node',
      "const http = require('node:http')",
      'const args = process.argv.slice(2)',
      "if (!args.includes('serve')) { console.error('expected serve, got ' + args.join(' ')); process.exit(1) }",
      "if (args.includes('--service')) { console.error('stock engine rejects --service'); process.exit(1) }",
      "const idx = args.indexOf('--hostname')",
      "const host = idx === -1 ? '127.0.0.1' : args[idx + 1]",
      "const pidx = args.indexOf('--port')",
      "const port = pidx === -1 ? 0 : Number(args[pidx + 1])",
      'const server = http.createServer((req, res) => { res.writeHead(200); res.end("ok") })',
      "server.listen(port, host, () => {",
      "  console.log(`opencode server listening on http://${host}:${server.address().port}`)",
      "  console.log('server password shim-test-password')",
      '})',
      '',
    ].join('\n')
    fs.writeFileSync(stub, script, { mode: 0o755 })
    fs.chmodSync(stub, 0o755)

    const file = path.join(root, 'state', 'service.json')
    fs.mkdirSync(path.dirname(file), { recursive: true })

    const endpoint = await shim.ensure({
      file,
      version: '9.9.9',
      command: [stub, 'serve', '--service'],
      bridge: BRIDGE,
    })
    assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint.url), `url=${endpoint.url}`)
    assert(endpoint.auth?.type === 'basic', 'auth is not basic')

    const egress = await fetch(endpoint.url + '/_arcodeapp/egress')
    assert(egress.status === 200, `egress status ${egress.status}`)
    const body = await egress.json()
    assert(body.config && body.state && body.capabilities, 'egress payload incomplete')

    const alt = await fetch(endpoint.url + '/_olliecode/egress')
    assert(alt.status === 200, `alternate prefix status ${alt.status}`)

    const proxied = await fetch(endpoint.url + '/api/ping')
    assert(proxied.status === 200 && (await proxied.text()) === 'ok', 'engine proxy failed')

    const state = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert(state.url === endpoint.url, 'state url mismatch')
    assert(state.version === '9.9.9', `state version=${state.version}`)
    assert(typeof state.pid === 'number' && state.pid > 0, 'state pid missing')

    const reuse = await shim.discover({ file })
    assert(reuse?.url === endpoint.url, 'discover did not reuse the recorded service')

    await shim.stop({ file })
    assert(!fs.existsSync(file), 'state file survived stop')
    let alive = true
    try {
      process.kill(state.pid, 0)
    } catch {
      alive = false
    }
    assert(!alive, `stub engine ${state.pid} still running`)
    return `pid ${state.pid} reaped`
  })

  await checkAsync('direct 2.x-style engine start captures the server password', async () => {
    const file = path.join(root, 'direct-state', 'service.json')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    // Reuse the stub above, but bypass the bridge so the shim itself has to
    // read the password line printed by the 2.x engine.
    const endpoint = await shim.ensure({
      file,
      version: '2.6.7',
      command: [path.join(root, 'stub', 'opencode-cli')],
      bridge: false,
    })
    assert(endpoint.auth?.password === 'shim-test-password', `password=${JSON.stringify(endpoint.auth)}`)
    const recorded = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert(recorded.password === 'shim-test-password', 'state password missing')
    const headers = shim.headers(endpoint.auth)
    assert(typeof headers?.authorization === 'string' && headers.authorization.startsWith('Basic '), 'basic auth header missing')
    const found = await shim.discover({ file })
    assert(found?.auth?.password === 'shim-test-password', 'discover did not return recorded password')
    await shim.stop({ file })
    return 'password captured + stored'
  })
}

await fsp.rm(root, { recursive: true, force: true })

const failed = results.filter((r) => !r.ok)
if (json) {
  console.log(JSON.stringify({ ok: failed.length === 0, checks: results }, null, 2))
} else {
  console.log('')
  console.log(failed.length === 0 ? 'SERVICE SHIM: PASS' : `SERVICE SHIM: FAIL (${failed.length})`)
}
process.exit(failed.length === 0 ? 0 : 1)
