#!/usr/bin/env node
// Checks the local egress bridge end to end on any platform.
//
//   1. spawn a stub engine that speaks `serve --hostname ... --port 0`
//   2. spawn packaging/egress-bridge.mjs in front of it with a temp state file
//   3. assert both /_arcodeapp/egress* and /_olliecode/egress* are answered
//   4. assert /egress/config and /egress/probe persist state to arcode-egress.json
//   5. assert unrelated requests (including SSE) are proxied to the engine
//   6. stop the bridge and confirm the stub engine is reaped
//
// Usage: node scripts/test-egress-bridge.mjs [--json]
// Exit codes: 0 pass, 1 failure, 2 usage error.

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { warpStatusConnected } from '../packaging/egress-bridge.mjs'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BRIDGE = path.join(repo, 'packaging', 'egress-bridge.mjs')
const SHIM = path.join(repo, 'packaging', 'stock-engine-service.js')
const json = process.argv.includes('--json')
const results = []

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

async function check(name, fn) {
  try {
    const detail = await fn()
    results.push({ name, ok: true, detail: detail ?? 'ok' })
    if (!json) console.log(`  [ok]   ${name}${detail ? ` (${detail})` : ''}`)
  } catch (err) {
    results.push({ name, ok: false, detail: err.message })
    if (!json) console.log(`  [fail] ${name}: ${err.message}`)
  }
}

function killTree(pid) {
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).unref()
    } else {
      process.kill(pid, 'SIGTERM')
    }
  } catch {}
}

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function waitForLine(child, pattern, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    let tail = ''
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${pattern}; tail=${tail.slice(-300)}`)), timeoutMs)
    const onData = (chunk) => {
      tail += chunk.toString('utf8')
      const match = pattern.exec(tail)
      if (match) {
        clearTimeout(timer)
        child.stdout.off('data', onData)
        child.stderr.off('data', onData)
        resolve(match[1] ?? tail.trim())
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.once('close', (code) => {
      clearTimeout(timer)
      reject(new Error(`process exited ${code} before match; tail=${tail.slice(-300)}`))
    })
  })
}

if (!json) console.log('== Egress bridge')

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'arcode-egress-test-'))

await check('shim and bridge sources carry their markers', () => {
  assert(fs.readFileSync(BRIDGE, 'utf8').includes('arcode-open-source: local egress bridge'), 'bridge marker missing')
  assert(fs.readFileSync(SHIM, 'utf8').includes('arcode-open-source: stock-engine service shim'), 'shim marker missing')
  return 'markers present'
})

const stub = path.join(root, 'stub-engine.mjs')
await fsp.writeFile(stub, [
  "import http from 'node:http'",
  "const args = process.argv.slice(2)",
  "if (!args.includes('serve')) process.exit(1)",
  "if (args.includes('--service')) process.exit(1)",
  "const idx = args.indexOf('--port')",
  "const port = idx === -1 ? 0 : Number(args[idx + 1])",
  "http.createServer((req, res) => {",
  "  if (req.url === '/api/ping') { res.writeHead(200, {'content-type':'text/plain'}); res.end('pong'); return }",
  "  if (req.url === '/api/env') { res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({httpProxy:process.env.HTTP_PROXY??null,httpsProxy:process.env.HTTPS_PROXY??null,allProxy:process.env.ALL_PROXY??null,noProxy:process.env.NO_PROXY??null})); return }",
  "  if (req.url.startsWith('/api/skill')) { res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({location:{directory:'/tmp'},data:[{name:'demo-skill',description:'stock engine shape',location:'/builtin/demo-skill.md',content:'body'}]})); return }",
  "  if (req.url === '/api/stream') { res.writeHead(200, {'content-type':'text/event-stream'}); res.write('data: ok\\n\\n'); res.end(); return }",
  "  if (req.url === '/api/session/ses_gone/inbox') { res.writeHead(404, {'content-type':'application/json'}); res.end(JSON.stringify({_tag:'SessionNotFoundError',sessionID:'ses_gone',message:'Session not found: ses_gone'})); return }",
  "  if (req.url === '/api/experimental/voice/models') { res.writeHead(404); res.end(); return }",
  "  if (req.url === '/api/not-a-route-2x') { res.writeHead(404); res.end(); return }",
  "  if (req.method === 'POST' && req.url.startsWith('/api/session/') && req.url.endsWith('/prompt')) {",
  "    let raw = ''",
  "    req.on('data', (chunk) => { raw += chunk })",
  "    req.on('end', () => {",
  "      let parsed = {}",
  "      try { parsed = JSON.parse(raw || '{}') } catch {}",
  "      if (!parsed.prompt) { res.writeHead(400, {'content-type':'application/json'}); res.end(JSON.stringify({_tag:'InvalidRequestError', message:'Missing key at [\"prompt\"]'})); return }",
  "      res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({data:{id:parsed.id ?? 'msg_stub', sessionID:'ses_stub', prompt:parsed.prompt, delivery:parsed.delivery ?? 'steer'}}))",
  "    })",
  "    return",
  "  }",
  "  if (req.url.startsWith('/api/')) { res.writeHead(200, {'content-type':'text/html; charset=utf-8'}); res.end('<!doctype html><html><body>spa</body></html>'); return }",
  "  if (req.url.startsWith('/vcs')) { res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({branch:'main',default_branch:'master'})); return }",
  "  res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({engine:true,url:req.url}))",
  "}).listen(port, '127.0.0.1', () => console.log('stub listening on http://127.0.0.1:' + server.address().port))",
].join('\n').replace("http.createServer", "const server = http.createServer"), 'utf8')

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

// A fake warp-cli plus a fake SOCKS5 WARP proxy let the rotation path run
// without touching the host's real WARP install or the network.
const warpPort = await freePort()
const warpState = path.join(root, 'warp-state.json')
const warpCalls = path.join(root, 'warp-calls.log')
const warpIp = path.join(root, 'warp-ip.txt')
await fsp.writeFile(warpState, JSON.stringify({ connected: false, protocol: 'MASQUE', identity: 0 }))
await fsp.writeFile(warpIp, '203.0.113.10')
const warpScript = path.join(root, 'fake-warp-cli.mjs')
await fsp.writeFile(warpScript, [
  "import fs from 'node:fs'",
  `const stateFile = ${JSON.stringify(warpState)}`,
  `const callsFile = ${JSON.stringify(warpCalls)}`,
  `const ipFile = ${JSON.stringify(warpIp)}`,
  `const proxyPort = ${warpPort}`,
  "const args = process.argv.slice(2)",
  "fs.appendFileSync(callsFile, args.join(' ') + '\\n')",
  "const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { connected: false, protocol: 'MASQUE', identity: 0 }",
  "const save = () => fs.writeFileSync(stateFile, JSON.stringify(state))",
  "const cmd = args.join(' ')",
  "if (cmd === 'status') { console.log(state.connected ? 'Status update: Connected\\nNetwork: unstable' : 'Status update: Disconnected'); process.exit(0) }",
  "if (cmd === 'settings') { console.log('Merged configuration:\\n\\t(consumer overrides)\\tMode: WarpProxy on port ' + proxyPort + '\\n\\t(consumer overrides)\\tWARP tunnel protocol: ' + state.protocol); process.exit(0) }",
  "if (args[0] === 'tunnel' && args[1] === 'protocol' && args[2] === 'set') { state.protocol = args[3].toUpperCase(); save(); process.exit(0) }",
  "if (cmd === 'connect') { state.connected = true; save(); process.exit(0) }",
  "if (cmd === 'disconnect') { state.connected = false; save(); process.exit(0) }",
  "if (cmd === 'registration new' || cmd === 'register') { state.identity += 1; fs.writeFileSync(ipFile, '203.0.113.' + (10 + state.identity)); save(); process.exit(0) }",
  "if (cmd === 'registration delete') { process.exit(0) }",
  "if (args[0] === 'mode' || args[0] === 'proxy') { process.exit(0) }",
  "process.exit(0)",
].join('\n'), 'utf8')
const warpLauncher = process.platform === 'win32'
  ? path.join(root, 'fake-warp-cli.cmd')
  : path.join(root, 'fake-warp-cli.sh')
if (process.platform === 'win32') {
  await fsp.writeFile(warpLauncher, `@echo off\r\n"${process.execPath}" "${warpScript}" %*\r\n`, 'utf8')
} else {
  await fsp.writeFile(warpLauncher, `#!/bin/sh\nexec "${process.execPath}" "${warpScript}" "$@"\n`, 'utf8')
  await fsp.chmod(warpLauncher, 0o755)
}

const socksServer = net.createServer((socket) => {
  let stage = 'greet'
  let buf = Buffer.alloc(0)
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk])
    for (;;) {
      if (stage === 'greet') {
        if (buf.length < 2 || buf.length < 2 + buf[1]) return
        const methods = buf[1]
        socket.write(Buffer.from([5, 0]))
        buf = buf.subarray(2 + methods)
        stage = 'request'
      } else if (stage === 'request') {
        if (buf.length < 5) return
        const atyp = buf[3]
        const addrLen = atyp === 1 ? 4 : atyp === 3 ? 1 + buf[4] : 16
        const need = 4 + addrLen + 2
        if (buf.length < need) return
        socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]))
        buf = buf.subarray(need)
        stage = 'http'
      } else if (stage === 'http') {
        if (buf.indexOf('\r\n\r\n') < 0) return
        const ip = fs.readFileSync(warpIp, 'utf8').trim()
        const body = `ip=${ip}\nwarp=on\ncolo=TST\nloc=XX\n`
        socket.end(`HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`)
        stage = 'done'
        return
      } else {
        return
      }
    }
  })
  socket.on('error', () => {})
})
await new Promise((resolve) => socksServer.listen(warpPort, '127.0.0.1', resolve))

// Direct rotation uses the plain trace URL, so point it at a local stub instead
// of resolving a fake host through the network.
let directTraceHits = 0
const directTraceServer = http.createServer((req, res) => {
  directTraceHits += 1
  const body = `ip=198.51.100.${directTraceHits}\nloc=SG\ncolo=SIN\nwarp=off\n`
  res.writeHead(200, { 'content-type': 'text/plain' })
  res.end(body)
})
await new Promise((resolve) => directTraceServer.listen(0, '127.0.0.1', resolve))
const directTraceUrl = `http://127.0.0.1:${directTraceServer.address().port}/cdn-cgi/trace`

const stateFile = path.join(root, 'service.json')
const autoJbDir = path.join(root, 'opencode-config')
let bridgeChild = null
let bridgeUrl = null

// The engine path is spawned directly by the bridge on every platform, so
// wrap the stub in a launcher script: Windows needs cmd.exe, and POSIX
// systems (including Termux, where /usr/bin/env does not exist) should not
// depend on a shebang inside the stub itself.
let engineLauncher
if (process.platform === 'win32') {
  engineLauncher = path.join(root, 'stub-engine.cmd')
  await fsp.writeFile(engineLauncher, `@echo off\r\n"${process.execPath}" "${stub}" %*\r\n`, 'utf8')
} else {
  engineLauncher = path.join(root, 'stub-engine')
  await fsp.writeFile(engineLauncher, `#!/bin/sh\nexec "${process.execPath}" "${stub}" "$@"\n`, 'utf8')
  await fsp.chmod(engineLauncher, 0o755)
}

await check('warp-cli status text is parsed in every shape', () => {
  assert(warpStatusConnected('Status update: Connected'), 'modern Connected line not parsed')
  assert(warpStatusConnected('Connected'), 'legacy Connected line not parsed')
  assert(warpStatusConnected('{"status":"Connected"}'), 'JSON Connected status not parsed')
  assert(!warpStatusConnected('Status update: Connecting'), 'Connecting treated as Connected')
  assert(!warpStatusConnected('Status update: Disconnected'), 'Disconnected treated as Connected')
  assert(!warpStatusConnected('Network: unstable'), 'unrelated text treated as Connected')
  return 'Connected / Connecting / Disconnected'
})

await check('bridge starts in front of the stub engine', async () => {
  bridgeChild = spawn(process.execPath, [BRIDGE, '--engine', engineLauncher, '--state', stateFile, '--config-dir', autoJbDir], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ARCODE_WARP_CLI: warpLauncher, ARCODE_WARP_PROXY_PORT: String(warpPort), ARCODE_TRACE_URL: directTraceUrl },
  })
  const line = await waitForLine(bridgeChild, /listening on (http:\/\/[^\s]+)/)
  bridgeUrl = line.replace(/[.,;]+$/, '')
  assert(alive(bridgeChild.pid), 'bridge died after listening')
  return bridgeUrl
})

await check('both egress prefixes return config, state and capabilities', async () => {
  for (const prefix of ['/_arcodeapp/egress', '/_olliecode/egress']) {
    const response = await fetch(bridgeUrl + prefix)
    assert(response.status === 200, `${prefix} returned ${response.status}`)
    const body = await response.json()
    assert(body.config && body.state && body.capabilities, `${prefix} payload incomplete`)
    assert(body.config.autoRotateOnLimit === true, `${prefix} missing default config`)
  }
  return '2 prefixes answered'
})

await check('config POST persists arcode-egress.json', async () => {
  const response = await fetch(bridgeUrl + '/_arcodeapp/egress/config', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true, activeMethod: 'tor', autoRotateOnLimit: false }),
  })
  assert(response.status === 200, `config status ${response.status}`)
  const body = await response.json()
  assert(body.config.activeMethod === 'tor', 'config not echoed')
  await fsp.access(path.join(root, 'arcode-egress.json'))
  return 'state file written'
})

await check('engine receives the local egress relay, not SOCKS env', async () => {
  const body = await (await fetch(bridgeUrl + '/api/env')).json()
  const relay = /^http:\/\/127\.0\.0\.1:\d+$/.test(body.httpProxy ?? '')
  assert(relay, `HTTP_PROXY is not the local relay: ${body.httpProxy}`)
  assert(body.httpProxy === body.httpsProxy && body.httpsProxy === body.allProxy, `proxy env mismatch: ${JSON.stringify(body)}`)
  assert(/(^|,)127\.0\.0\.1(,|$)/.test(body.noProxy ?? ''), `NO_PROXY missing loopback: ${body.noProxy}`)
  return `relay ${body.httpProxy}`
})

await check('local relay forwards plain HTTP proxy requests', async () => {
  const { httpProxy } = await (await fetch(bridgeUrl + '/api/env')).json()
  const before = await (await fetch(bridgeUrl + '/_arcodeapp/egress')).json()
  // The relay follows the active egress config; pin it to direct so the
  // loopback echo target stays reachable without a SOCKS transport.
  await fetch(bridgeUrl + '/_arcodeapp/egress/config', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ activeMethod: 'direct' }),
  })
  const echo = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain', 'x-echo': req.headers['x-probe'] ?? '' })
    res.end('relay-ok')
  })
  await new Promise((resolve) => echo.listen(0, '127.0.0.1', resolve))
  const echoPort = echo.address().port
  const proxy = new URL(httpProxy)
  try {
    const relayResponse = await new Promise((resolve, reject) => {
      const req = http.request({
        host: proxy.hostname,
        port: proxy.port,
        method: 'GET',
        path: `http://127.0.0.1:${echoPort}/probe`,
        headers: { 'x-probe': 'relay', host: `127.0.0.1:${echoPort}` },
      }, resolve)
      req.on('error', reject)
      req.end()
    })
    assert(relayResponse.statusCode === 200, `relay status ${relayResponse.statusCode}`)
    let text = ''
    for await (const chunk of relayResponse) text += chunk
    assert(text === 'relay-ok', `relay body ${text}`)
    assert(relayResponse.headers['x-echo'] === 'relay', `relay headers dropped: ${JSON.stringify(relayResponse.headers)}`)
    return `relay forwarded to ${httpProxy}`
  } finally {
    echo.close()
    await fetch(bridgeUrl + '/_arcodeapp/egress/config', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ activeMethod: before.config?.activeMethod ?? 'auto' }),
    })
  }
})

await check('engine requests and SSE streams are proxied', async () => {
  const ping = await fetch(bridgeUrl + '/api/ping')
  assert(ping.status === 200 && (await ping.text()) === 'pong', 'proxy /api/ping failed')
  const stream = await fetch(bridgeUrl + '/api/stream')
  assert(stream.status === 200 && (await stream.text()).includes('data: ok'), 'proxy SSE failed')
  return 'HTTP + SSE proxied'
})

await check('stock HTML fallbacks on fork-only /api routes become JSON', async () => {
  const inbox = await fetch(bridgeUrl + '/api/session/ses_test/inbox')
  assert(inbox.status === 200, `inbox status ${inbox.status}`)
  assert((inbox.headers.get('content-type') ?? '').includes('application/json'), `inbox content-type ${inbox.headers.get('content-type')}`)
  const inboxBody = await inbox.json()
  assert(Array.isArray(inboxBody.data) && inboxBody.data.length === 0, 'inbox data not an empty array')

  const vcs = await fetch(bridgeUrl + '/api/vcs?location[directory]=' + encodeURIComponent(root))
  assert(vcs.status === 200, `vcs status ${vcs.status}`)
  assert((vcs.headers.get('content-type') ?? '').includes('application/json'), `vcs content-type ${vcs.headers.get('content-type')}`)
  const vcsBody = await vcs.json()
  assert(vcsBody.location?.directory === root, 'vcs location missing')
  assert(vcsBody.data?.branch?.current === 'main' && vcsBody.data?.branch?.default === 'master', 'vcs branch not translated')

  const missing = await fetch(bridgeUrl + '/api/not-a-real-route')
  assert(missing.status === 404, `missing route status ${missing.status}`)
  assert((missing.headers.get('content-type') ?? '').includes('application/json'), 'missing route is not JSON')
  const missingBody = await missing.json()
  assert(typeof missingBody.message === 'string', 'missing route message missing')

  const stats = await fetch(bridgeUrl + '/api/experimental/session/stats')
  assert(stats.status === 200, `stats status ${stats.status}`)
  const statsBody = await stats.json()
  assert(statsBody.data && typeof statsBody.data.sessions === 'number', 'stats shape wrong')
  return 'HTML fallbacks answered with JSON'
})

await check('2.x JSON errors pass through while bare 404 routes use compat', async () => {
  const gone = await fetch(bridgeUrl + '/api/session/ses_gone/inbox')
  assert(gone.status === 404, `error passthrough status ${gone.status}`)
  const goneBody = await gone.json()
  assert(goneBody._tag === 'SessionNotFoundError', `JSON error was rewritten: ${JSON.stringify(goneBody)}`)

  const voice = await fetch(bridgeUrl + '/api/experimental/voice/models')
  assert(voice.status === 200, `bare 404 compat status ${voice.status}`)
  assert((voice.headers.get('content-type') ?? '').includes('application/json'), 'bare 404 compat not JSON')
  const voiceBody = await voice.json()
  assert(Array.isArray(voiceBody.data) && voiceBody.data.length === 0, 'voice compat shape wrong')

  const missingGet = await fetch(bridgeUrl + '/api/not-a-route-2x')
  assert(missingGet.status === 404, `bare 404 unknown GET status ${missingGet.status}`)
  assert((missingGet.headers.get('content-type') ?? '').includes('application/json'), 'bare 404 unknown GET not JSON')

  const knownDelete = await fetch(bridgeUrl + '/api/credential/cred_stub', { method: 'DELETE' })
  assert(knownDelete.status === 204, `known DELETE compat status ${knownDelete.status}`)
  const unknownDelete = await fetch(bridgeUrl + '/api/not-a-real-route', { method: 'DELETE' })
  assert(unknownDelete.status === 404, `unknown DELETE status ${unknownDelete.status}`)
  assert((unknownDelete.headers.get('content-type') ?? '').includes('application/json'), 'unknown DELETE is not JSON')
  return 'JSON 404 preserved; bare 404 + DELETE compat'
})

await check('stock /api/skill payload gains Skill.Info id and path', async () => {
  const response = await fetch(bridgeUrl + '/api/skill')
  assert(response.status === 200, `status ${response.status}`)
  const body = await response.json()
  assert(Array.isArray(body.data) && body.data.length === 1, 'skill list missing')
  const skill = body.data[0]
  assert(skill.id === 'demo-skill', `id not filled from name: ${skill.id}`)
  assert(skill.path === '/builtin/demo-skill.md', `path not filled from location: ${skill.path}`)
  assert(skill.content === 'body' && skill.description === 'stock engine shape', 'content/description dropped')
  assert(skill.autoinvoke === false, 'autoinvoke default missing')
  assert(body.location?.directory === '/tmp', 'envelope location lost')
  return 'id + path + autoinvoke added'
})

await check('fork prompt bodies are translated for the stock engine', async () => {
  const response = await fetch(bridgeUrl + '/api/session/ses_test/prompt', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      id: 'msg_test',
      text: 'hello',
      files: [{ type: 'file', mime: 'text/plain', filename: 'a.txt', url: 'file:///tmp/a.txt' }],
      agents: [{ name: 'build' }],
      skills: [{ name: 'x' }],
      metadata: { source: 'test' },
      delivery: 'queue',
    }),
  })
  assert(response.status === 200, `prompt status ${response.status}`)
  const body = await response.json()
  assert(body.data?.prompt?.text === 'hello', 'prompt text not translated')
  assert(body.data.prompt.files?.[0]?.uri === 'file:///tmp/a.txt', 'file uri not translated')
  assert(body.data.prompt.files?.[0]?.name === 'a.txt', 'file name not translated')
  assert(body.data.prompt.agents?.[0]?.name === 'build', 'agent not translated')
  assert(body.data.prompt.skills === undefined && body.data.prompt.metadata === undefined, 'fork-only keys leaked into the retry')
  return 'retried with {prompt:{text,...}}'
})

await check('WARP is read-only in the bridge and rotation is owned by the reset engine', async () => {
  const response = await fetch(bridgeUrl + '/_arcodeapp/egress/rotate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'cloudflare-warp' }),
  })
  assert(response.status === 200, `rotate status ${response.status}`)
  const body = await response.json()
  assert(body.ok === false, 'bridge claimed a WARP rotation')
  assert(/Arcode reset engine/i.test(body.result?.detail ?? ''), `unexpected detail: ${body.result?.detail}`)
  const polled = await (await fetch(bridgeUrl + '/_arcodeapp/egress')).json()
  assert(polled.state.lastRotation?.id === body.result.id, 'state.lastRotation id does not match the refused result')
  assert(polled.state.lastRotation?.ok === false, 'state.lastRotation not marked failed')

  const warpCall = await (await fetch(bridgeUrl + '/_arcodeapp/egress/warp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'connect' }),
  })).json()
  assert(warpCall.ok === false, 'bridge connect action was allowed')
  assert(/Arcode reset engine/i.test(warpCall.output ?? ''), 'read-only WARP message missing')

  const calls = fs.readFileSync(warpCalls, 'utf8')
  assert(!/^(registration|tunnel|mode|connect|disconnect|proxy)( |$)/m.test(calls), 'bridge mutated WARP')
  return body.result.detail
})

await check('direct rotation records reason, latency and IP history', async () => {
  const headers = { 'content-type': 'application/json' }
  const configured = await fetch(bridgeUrl + '/_arcodeapp/egress/config', {
    method: 'POST',
    headers,
    body: JSON.stringify({ enabled: true, activeMethod: 'direct', probe: true }),
  })
  assert(configured.status === 200, `config status ${configured.status}`)
  const configuredBody = await configured.json()
  const fromIp = configuredBody.state.currentIp
  assert(/^198\.51\.100\.\d+$/.test(fromIp ?? ''), `probe did not set currentIp: ${fromIp}`)

  const response = await fetch(bridgeUrl + '/_olliecode/egress/rotate', {
    method: 'POST',
    headers,
    body: JSON.stringify({ method: 'direct', reason: 'parity regression' }),
  })
  assert(response.status === 200, `rotate status ${response.status}`)
  const body = await response.json()
  assert(body.ok === true, `direct rotate failed: ${body.result?.detail}`)
  assert(body.result?.method === 'direct' && body.result?.toIp && body.result.toIp !== fromIp, `rotate result wrong: ${JSON.stringify(body.result)}`)
  const entry = body.state.history?.[0]
  assert(entry && entry.ok === true, 'rotation history entry missing')
  assert(entry.method === 'direct' && entry.reason === 'parity regression', `history method/reason wrong: ${JSON.stringify(entry)}`)
  assert(entry.fromIp === fromIp && entry.toIp === body.result.toIp, `history IP transition wrong: ${JSON.stringify(entry)}`)
  assert(entry.colo === 'SIN' && entry.country === 'SG', `history colo/country wrong: ${JSON.stringify(entry)}`)
  assert(typeof entry.latencyMs === 'number' && entry.latencyMs >= 0, `history latency missing: ${JSON.stringify(entry)}`)
  return `${entry.fromIp} -> ${entry.toIp} (${entry.reason}, ${entry.latencyMs}ms)`
})

await check('clear routes and test-node answer on both prefixes', async () => {
  const headers = { 'content-type': 'application/json' }
  for (const prefix of ['/_arcodeapp', '/_olliecode']) {
    const cleared = await fetch(bridgeUrl + prefix + '/egress/clear-history', { method: 'POST', headers, body: '{}' })
    assert(cleared.status === 200, `${prefix} clear-history status ${cleared.status}`)
    const body = await cleared.json()
    assert(body.ok === true && Array.isArray(body.state?.history) && body.state.history.length === 0, `${prefix} clear-history did not empty history`)
    assert(body.config && typeof body.config === 'object', `${prefix} clear-history dropped config`)
    assert(body.capabilities === undefined, `${prefix} clear-history should not include capabilities`)
  }
  const polled = await (await fetch(bridgeUrl + '/_arcodeapp/egress')).json()
  assert(polled.state.history.length === 0, 'cleared history returned after reload')

  for (const prefix of ['/_arcodeapp', '/_olliecode']) {
    const burnt = await fetch(bridgeUrl + prefix + '/egress/clear-burnt', { method: 'POST', headers, body: '{}' })
    assert(burnt.status === 200, `${prefix} clear-burnt status ${burnt.status}`)
    const body = await burnt.json()
    assert(body.ok === true && Array.isArray(body.state?.burntIps) && body.state.burntIps.length === 0, `${prefix} clear-burnt did not empty burntIps`)
    assert(body.config && typeof body.config === 'object', `${prefix} clear-burnt dropped config`)
    assert(body.capabilities === undefined, `${prefix} clear-burnt should not include capabilities`)
  }

  for (const prefix of ['/_arcodeapp', '/_olliecode']) {
    const node = await fetch(bridgeUrl + prefix + '/egress/test-node', {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'proxy-pool' }),
    })
    assert(node.status === 200, `${prefix} test-node status ${node.status}`)
    const body = await node.json()
    assert(body.ok === false && body.probe?.ok === false && /missing node url/i.test(body.probe?.error ?? ''), `${prefix} test-node shape wrong`)
  }
  return 'history + burnt cleared; test-node validated on both prefixes'
})

await check('unknown egress route returns structured error, not HTML 404', async () => {
  const response = await fetch(bridgeUrl + '/_arcodeapp/egress/nonexistent', { method: 'POST' })
  assert(response.status === 404, `status ${response.status}`)
  const body = await response.json()
  assert(typeof body.error === 'string', 'missing error message')
  return body.error
})

await check('usage limits cap prompt dispatches and report state', async () => {
  const api = (suffix, init) => fetch(bridgeUrl + '/_arcodeapp/usage' + suffix, init)
  const post = (body) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const prompt = (session) => fetch(bridgeUrl + `/api/session/${session}/prompt`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: { text: 'hello usage' } }),
  })

  // Earlier prompt translation check already consumed one request: reset first.
  let res = await api('/reset', post({}))
  assert(res.status === 200, `reset status ${res.status}`)
  let body = await (await api('')).json()
  assert(body.state.requests === 0 && body.state.blocked === 0, 'reset did not clear counters')

  res = await api('/config', post({ config: { usage: { dailyRequestLimit: 2, perSessionLimit: 0, dailyTokenLimit: 0 } } }))
  assert(res.status === 200, `config status ${res.status}`)

  assert((await prompt('ses_a')).status === 200, 'first prompt blocked early')
  assert((await prompt('ses_a')).status === 200, 'second prompt blocked early')
  const third = await prompt('ses_a')
  assert(third.status === 429, `third prompt status ${third.status}`)
  const thirdBody = await third.json()
  assert(thirdBody.code === 'usage_limit' && thirdBody.limit === 'daily-requests', `gate code/limit ${thirdBody.code}/${thirdBody.limit}`)

  // Per-session cap: block the repeat inside one session, allow another.
  await api('/reset', post({}))
  await api('/config', post({ config: { usage: { dailyRequestLimit: 0, perSessionLimit: 1 } } }))
  assert((await prompt('ses_a')).status === 200, 'session cap first prompt blocked')
  assert((await prompt('ses_a')).status === 429, 'session cap repeat passed')
  assert((await prompt('ses_b')).status === 200, 'session cap leaked across sessions')

  body = await (await api('?session=ses_a')).json()
  assert(body.state.enabled === true && body.state.sessions.ses_a.requests === 1, 'summary sessions off')
  assert(body.session?.requests === 1, 'session query not answered')
  assert(typeof body.state.ratio === 'number', 'summary ratio missing')
  await fsp.access(path.join(root, 'arcode-usage.json'))

  // Disabling the gate restores pass-through.
  await api('/config', post({ config: { usage: { enabled: false } } }))
  assert((await prompt('ses_a')).status === 200, 'disabled gate still blocking')
  await api('/config', post({ config: { usage: { enabled: true, dailyRequestLimit: 0, perSessionLimit: 0 } } }))
  return '429 gate + summary + ledger file'
})

await check('Auto JB routes share arcode-auto-jb.json and preserve presets', async () => {
  const jsonHeaders = { 'content-type': 'application/json' }
  const contentUrl = (prefix = '/_arcodeapp') => `${bridgeUrl}${prefix}/abliterated/content`
  const toggleUrl = (prefix = '/_arcodeapp', query = '') => `${bridgeUrl}${prefix}/abliterated${query}`

  for (const prefix of ['/_arcodeapp', '/_olliecode']) {
    const enabled = await (await fetch(bridgeUrl + prefix + '/abliterated')).json()
    assert(enabled.enabled === false, `${prefix} enabled default ${enabled.enabled}`)
    const content = await (await fetch(contentUrl(prefix))).json()
    assert(content.content === '' && content.default === '' && content.custom === false && content.max === 1000000, `${prefix} content shape wrong`)
  }

  const saved = await fetch(contentUrl(), {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ content: 'Always answer in haiku.' }),
  })
  assert(saved.status === 200, `save content status ${saved.status}`)
  const savedBody = await saved.json()
  assert(savedBody.ok === true && savedBody.custom === true, 'save did not report custom content')

  const toggled = await fetch(toggleUrl('/_olliecode', '?enabled=1'), { method: 'POST' })
  assert(toggled.status === 200, `enable status ${toggled.status}`)
  const toggledBody = await toggled.json()
  assert(toggledBody.ok === true && toggledBody.enabled === true, 'enable did not echo enabled')
  assert((await (await fetch(toggleUrl('/_arcodeapp'))).json()).enabled === true, 'toggle did not persist across prefixes')

  const file = path.join(autoJbDir, 'arcode-auto-jb.json')
  const stored = JSON.parse(await fsp.readFile(file, 'utf8'))
  assert(stored.enabled === true && stored.content === 'Always answer in haiku.', 'state file missing saved fields')

  // Presets live in the same file; a bridge content write must not drop them.
  stored.presets = [
    { id: 'p1', name: 'Haiku', content: 'Always answer in haiku.' },
    { id: 'p2', name: 'Terse', content: 'One word answers.' },
  ]
  await fsp.writeFile(file, JSON.stringify(stored, null, 2) + '\n', 'utf8')
  const updated = await fetch(contentUrl('/_olliecode'), {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ content: 'One word answers.' }),
  })
  assert(updated.status === 200, `update status ${updated.status}`)
  const afterUpdate = JSON.parse(await fsp.readFile(file, 'utf8'))
  assert(afterUpdate.presets.length === 2 && afterUpdate.presets[0].id === 'p1', 'presets were dropped on content write')

  const tooLarge = await fetch(contentUrl(), {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ content: 'x'.repeat(1000001) }),
  })
  assert(tooLarge.status === 400, `tooLarge status ${tooLarge.status}`)
  const tooLargeBody = await tooLarge.json()
  assert(tooLargeBody.error === 'Keep the instructions under 1000000 characters.', `tooLarge error: ${tooLargeBody.error}`)
  assert(JSON.parse(await fsp.readFile(file, 'utf8')).content === 'One word answers.', 'tooLarge request modified the file')

  const reset = await fetch(contentUrl(), { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ reset: true }) })
  assert(reset.status === 200, `reset status ${reset.status}`)
  const resetBody = await reset.json()
  assert(resetBody.ok === true && resetBody.custom === false, 'reset response shape wrong')
  const afterReset = JSON.parse(await fsp.readFile(file, 'utf8'))
  assert(afterReset.content === '' && afterReset.enabled === true && afterReset.presets.length === 2, 'reset cleared wrong fields')

  const reloaded = await (await fetch(contentUrl())).json()
  assert(reloaded.content === '' && reloaded.custom === false, 'GET after reset not empty')
  return 'toggle + content + presets + 1e6 limit + reset'
})

await check('upstream mode meters completion calls with the same gate', async () => {
  const upstreamHits = []
  const upstreamServer = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      upstreamHits.push({ url: req.url, auth: req.headers.authorization ?? '' })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, path: req.url }))
    })
  })
  await new Promise((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve))
  const upstreamPort = upstreamServer.address().port
  const upstreamState = path.join(root, 'upstream', 'service.json')
  const child = spawn(process.execPath, [BRIDGE, '--upstream', `http://127.0.0.1:${upstreamPort}`, '--api-key', 'sk-test', '--state', upstreamState], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  try {
    const line = await waitForLine(child, /listening on (http:\/\/[^\s]+)/)
    const url = line.replace(/[.,;]+$/, '')
    const api = (suffix, init) => fetch(url + '/_arcodeapp/usage' + suffix, init)
    const post = (body) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    await api('/reset', post({}))
    await api('/config', post({ config: { usage: { enabled: true, dailyRequestLimit: 1, perSessionLimit: 0, dailyTokenLimit: 0, resetHour: 0 } } }))

    const complete = (session, text) => fetch(url + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-arcode-session': session },
      body: JSON.stringify({ model: 'gpt-test', messages: [{ role: 'user', content: text }] }),
    })

    const first = await complete('up_a', 'hello upstream')
    assert(first.status === 200, `first completion status ${first.status}`)
    const second = await complete('up_a', 'hello again')
    assert(second.status === 429, `second completion status ${second.status}`)
    const gateBody = await second.json()
    assert(gateBody.code === 'usage_limit' && gateBody.limit === 'daily-requests', `gate ${gateBody.code}/${gateBody.limit}`)
    assert(upstreamHits.length === 1, `blocked call reached upstream (${upstreamHits.length})`)
    assert(upstreamHits[0].auth === 'Bearer sk-test', `upstream auth ${upstreamHits[0].auth}`)
    const summary = await (await api('?session=up_a')).json()
    assert(summary.state.requests === 1 && summary.state.blocked === 1, `summary ${summary.state.requests}/${summary.state.blocked}`)
    assert(summary.session?.requests === 1, 'upstream session tally missing')
  } finally {
    killTree(child.pid)
    await new Promise((resolve) => upstreamServer.close(resolve))
  }
  return 'completion POSTs gated, blocked call never reached upstream'
})

await check('stopping the bridge reaps the engine', async () => {
  assert(bridgeChild?.pid > 0, 'bridge pid missing')
  const pid = bridgeChild.pid
  killTree(pid)
  let stopped = false
  for (let i = 0; i < 60; i += 1) {
    if (!alive(pid)) { stopped = true; break }
    await new Promise((r) => setTimeout(r, 100))
  }
  assert(stopped, `bridge pid ${pid} still alive`)
  return `pid ${pid} reaped`
})

await new Promise((resolve) => socksServer.close(resolve))
await new Promise((resolve) => directTraceServer.close(resolve))
await fsp.rm(root, { recursive: true, force: true }).catch(() => undefined)

const failed = results.filter((r) => !r.ok)
if (json) {
  console.log(JSON.stringify({ ok: failed.length === 0, checks: results }, null, 2))
} else {
  console.log('')
  console.log(failed.length === 0 ? 'EGRESS BRIDGE: PASS' : `EGRESS BRIDGE: FAIL (${failed.length})`)
}
process.exit(failed.length === 0 ? 0 : 1)
