import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { request } from 'node:http'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { connect as connectTcp } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'

import { png } from './fixtures.js'

// The apps and helpers of rn-serve's tests, which their files share.
export const BIN = fileURLToPath(new URL('../bin/rn-serve.js', import.meta.url))
// The OS's temporary directory of each rn-serve, which keeps Babel's output
// there: the tests' own.
export const TMP = mkdtempSync(join(tmpdir(), 'rn-serve-tmp-'))
after(() => rmSync(TMP, { recursive: true, force: true }))
// Node's compile cache is one for them all, whatever their temporary
// directory: of a fresh one, a run compiled Babel anew, 0.3 s.
export const envOf = (dir) => ({ ...process.env, TMPDIR: dir, TMP: dir, TEMP: dir, NODE_COMPILE_CACHE: join(TMP, 'node-compile-cache') })
export const linked = (name) => ({ link: realpathSync(fileURLToPath(new URL(`../node_modules/${name}`, import.meta.url))) })
export const under = (dir, tree) => Object.fromEntries(Object.entries(tree).map(([path, content]) => [`${dir}/${path}`, content]))

export const until = async (get, what, ms = 15_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) {
    const value = await get()
    if (value) return value
  }
  throw new Error(`timed out waiting for ${what}`)
}

// rn-serve on a free port, in `cwd`, of the temporary directory `tmp`, of
// no bundle built ahead of the app but where `warm`, of `env` over the
// environment, of no --port where `port` is null. -> { url, output(), stop() }
export async function serve(cwd, args = [], tmp = TMP, { warm = false, env = {}, port = 0 } = {}) {
  const child = spawn(process.execPath, [BIN, ...(port === null ? [] : [`--port=${port}`]), ...(warm ? [] : ['--no-warm']), ...args], { cwd, env: { ...envOf(tmp), ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  const collect = (data) => {
    out += data
  }
  child.stdout.on('data', collect)
  child.stderr.on('data', collect)
  const url = await until(() => /rn-serve: (http:\/\/\S+) for/u.exec(out)?.[1] ?? (child.exitCode === null ? null : assert.fail(out)), 'rn-serve to listen')
  return {
    url,
    output: () => out,
    stop: async () => {
      if (child.exitCode !== null) return
      child.kill()
      await once(child, 'exit')
      // Read on, but not waited for: esbuild's service has its stderr, and
      // outlives it by a second.
      child.stderr.unref()
    },
  }
}

// A request as a client sends it, any headers given. -> { status, headers, body }
export const fetchRaw = (url, { method = 'GET', headers = {}, body, path } = {}) => new Promise((done, fail) => {
  const target = new URL(url)
  const req = request({ host: target.hostname, port: target.port, path: path ?? `${target.pathname}${target.search}`, method, headers })
  req.on('response', async (res) => {
    const chunks = []
    for await (const chunk of res) chunks.push(chunk)
    done({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })
  })
  req.on('error', fail)
  req.end(body)
})

// An upgrade to a WebSocket. -> its status: 101 where accepted.
export const upgradeStatus = (url, headers = {}) => new Promise((done) => {
  const target = new URL(url)
  const req = request({ host: target.hostname, port: target.port, path: target.pathname, headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': Buffer.alloc(16, 7).toString('base64'), ...headers } })
  req.on('upgrade', (res, socket) => {
    socket.destroy()
    done(res.statusCode)
  })
  req.on('response', (res) => done(res.statusCode))
  req.on('error', (error) => done(error.code))
  req.end()
})

// Whether a TCP connection to `address`:`port` is refused.
export const refusedAt = (address, port) => new Promise((done) => {
  const sock = connectTcp({ host: address, port })
  sock.on('connect', () => {
    sock.destroy()
    done(false)
  })
  sock.on('error', (error) => done(error.code === 'ECONNREFUSED'))
})

export const socket = async (url) => {
  const ws = new WebSocket(url.replace(/^http/u, 'ws'))
  const messages = []
  ws.addEventListener('message', ({ data }) => messages.push(JSON.parse(String(data))))
  await once(ws, 'open')
  return { ws, messages }
}

// The bundle run in a context of its own. -> its globalThis.result, as JSON has it.
export const run = (code, globals = {}) => {
  const context = { console: { log: () => {} }, ...globals }
  context.globalThis = context
  runInNewContext(code, context)
  return JSON.parse(JSON.stringify({ result: context.result }))
}

// Where a token is in generated code: 1-based line, 0-based column.
export const positionOf = (code, token) => {
  const lines = code.split('\n')
  const line = lines.findIndex((text) => text.includes(token))
  assert.notEqual(line, -1, `no ${token} in the bundle`)
  return { lineNumber: line + 1, column: lines[line].indexOf(token) }
}

export const APP = {
  'package.json': { name: 'app' },
  'index.js': [
    "import { where } from './lib/where'",
    "import { getAssetByID } from 'react-native/asset-registry'",
    "const logo = require('./img/logo.png')",
    'globalThis.result = { where, dev: __DEV__, env: process.env.NODE_ENV, order: globalThis.order, logo: getAssetByID(logo), started: typeof __BUNDLE_START_TIME__ }',
    'globalThis.boom = () => {',
    "  throw new Error('boom')",
    '}',
    '',
  ].join('\n'),
  'lib/where.ios.js': "export const where = 'ios'\n",
  'lib/where.android.js': "export const where = 'android'\n",
  'img/logo.png': png(20, 10),
  'img/logo@2x.png': png(40, 20),
  // Of an asset type, in the project, but in no bundle.
  'secret.yml': 'token: 1\n',
  'linked.js': { link: '/etc/hostname' },
  'node_modules/react-native/package.json': { name: 'react-native', version: '0.88.1', exports: { './asset-registry': './src/asset-registry.js', './setup-env': './src/setup-env.js' } },
  // Its setup in the app's graph, as its renderer has it: Metro runs before the entry only what is there.
  'node_modules/react-native/src/asset-registry.js': 'require("./setup-env")\nconst assets = []\nexports.registerAsset = (asset) => assets.push(asset)\nexports.getAssetByID = (id) => assets[id - 1]\n',
  'node_modules/react-native/src/setup-env.js': '(globalThis.order ??= []).push("setup-env")\n',
  // The polyfills, as a dependency of @react-native/metro-config's has them.
  'node_modules/@react-native/metro-config/package.json': { name: '@react-native/metro-config', main: 'index.js' },
  'node_modules/@react-native/metro-config/index.js': "throw new Error('never run')\n",
  'node_modules/@react-native/metro-config/node_modules/@react-native/js-polyfills/package.json': { name: '@react-native/js-polyfills', main: 'index.js' },
  'node_modules/@react-native/metro-config/node_modules/@react-native/js-polyfills/index.js': "module.exports = () => [require.resolve('./polyfill.js')]\n",
  'node_modules/@react-native/metro-config/node_modules/@react-native/js-polyfills/polyfill.js': "'use strict'\n;(global.order ??= []).push('polyfill')\n",
}

// The bundle run as an app runs it, with metro-runtime's require. -> {
// context, inject(update) }: its global object, and an update injected as
// metro-runtime's HMRClient does.
export const runApp = (code) => {
  const warnings = []
  const context = { console: { log: () => {}, warn: (...args) => warnings.push(args.join(' ')), error: () => {} }, setTimeout, clearTimeout, warnings }
  context.globalThis = context
  runInNewContext(code, context)
  return { context, inject: ({ added, modified }) => [...added, ...modified].forEach(({ module: [, text] }) => runInNewContext(text, context)) }
}
