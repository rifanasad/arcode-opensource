#!/usr/bin/env node
// Point the upstream @opentui/* workspace catalog at the Android OpenTUI fork.
//
// Upstream @opentui/core has no android-arm64 native package, so the Termux
// engine fails at Tui.run with "Unsupported OpenTUI Node asset target:
// android-arm64". @androidtui/* is the OpenTUI fork that ships a prebuilt
// Bionic aarch64 libopentui.so; aliasing the catalog makes bun install
// resolve @opentui/* to it without editing every workspace package.json.
//
// Usage:
//   node scripts/termux-opentui-alias.mjs <opencode-checkout>
//
// Environment:
//   ARCODE_ANDROIDTUI_VERSION  @androidtui version to pin (default: 0.9.17)
//
// Prints "changed" or "unchanged" on stdout; details go to stderr.

import fs from 'node:fs'
import path from 'node:path'

const dir = process.argv[2]
if (!dir) {
  console.error('usage: node scripts/termux-opentui-alias.mjs <opencode-checkout>')
  process.exit(2)
}

const version = process.env.ARCODE_ANDROIDTUI_VERSION || '0.9.17'
if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
  console.error(`termux-opentui-alias: invalid ARCODE_ANDROIDTUI_VERSION: ${version}`)
  process.exit(2)
}

const pkgPath = path.join(path.resolve(dir), 'package.json')
let pkg
try {
  pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
} catch (err) {
  console.error(`termux-opentui-alias: cannot read ${pkgPath}: ${err.message}`)
  process.exit(1)
}

const catalog = pkg.workspaces?.catalog
if (!catalog || typeof catalog !== 'object') {
  console.error('termux-opentui-alias: package.json has no workspaces.catalog')
  process.exit(1)
}

let changed = false
for (const name of ['core', 'keymap', 'solid']) {
  const key = `@opentui/${name}`
  if (!(key in catalog)) {
    console.error(`termux-opentui-alias: workspaces.catalog is missing ${key}`)
    process.exit(1)
  }
  const want = `npm:@androidtui/${name}@${version}`
  if (catalog[key] !== want) {
    console.error(`${key}: ${JSON.stringify(catalog[key])} -> ${JSON.stringify(want)}`)
    catalog[key] = want
    changed = true
  }
}

if (changed) fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n')
process.stdout.write(changed ? 'changed\n' : 'unchanged\n')
