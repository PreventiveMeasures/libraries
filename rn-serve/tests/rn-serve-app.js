import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { request } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { connect as connectTcp } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { ASSET_REGISTRY, linked, png, writeTree } from './fixtures.js'

// The apps and helpers of rn-serve's tests, which their files share.
const BIN = fileURLToPath(new URL('../bin/rn-serve.js', import.meta.url))
// The OS's temporary directory of each rn-serve, which keeps Babel's output
// there: the tests' own.
const TMP = mkdtempSync(join(tmpdir(), 'rn-serve-tmp-'))
after(() => rmSync(TMP, { recursive: true, force: true }))
// Node's compile cache is one for them all, whatever their temporary
// directory: of a fresh one, a run compiled Babel anew, 0.3 s.
export const envOf = (dir) => ({ ...process.env, TMPDIR: dir, TMP: dir, TEMP: dir, NODE_COMPILE_CACHE: join(TMP, 'node-compile-cache') })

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
export async function serve(cwd, args = [], { tmp = TMP, warm = false, env = {}, port = 0 } = {}) {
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

// rn-serve on the project of `tree` (that in its directory `dir`), of `args`,
// for the tests of the describe() this is called in. -> { root, server }: the
// tree's root, and what serve() gives, there once they run.
export function serving(tree, { dir = '', args = [] } = {}) {
  const { root, cleanup } = writeTree(tree)
  const server = {}
  before(async () => {
    Object.assign(server, await serve(join(root, dir), args))
  })
  after(async () => {
    await server.stop?.()
    cleanup()
  })
  return { root, server }
}

// rn-serve run in `cwd` to its end, of `env` over the environment. -> { status, stdout, stderr }
export const ended = (cwd, args, env = {}) => spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', env: { ...envOf(TMP), ...env } })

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

// A response's body alone, as text.
export const fetchText = async (url, options) => String((await fetchRaw(url, options)).body)

// The frames of `stack` asked of the server's /symbolicate. -> its response
export const symbolicated = (server, stack) => fetchRaw(`${server.url}/symbolicate`, { method: 'POST', body: JSON.stringify({ stack }) })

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

// An app's /hot socket, once the server has registered its bundle.
export const hotOf = async (server, bundleUrl, platform = 'ios') => {
  const hot = await socket(`${server.url}/hot?bundleEntry=index.bundle&platform=${platform}`)
  hot.ws.send(JSON.stringify({ type: 'register-entrypoints', entryPoints: [bundleUrl] }))
  await until(() => hot.messages.length === 3, `bundle-registered of ${platform}`)
  return hot
}

// Where a token is in generated code: 1-based line, 0-based column.
export const positionOf = (code, token) => {
  const lines = code.split('\n')
  const line = lines.findIndex((text) => text.includes(token))
  assert.notEqual(line, -1, `no ${token} in the bundle`)
  return { lineNumber: line + 1, column: lines[line].indexOf(token) }
}

const POLYFILLS = 'node_modules/@react-native/metro-config/node_modules/@react-native/js-polyfills'
export const POLYFILL = `${POLYFILLS}/polyfill.js`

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
  'node_modules/react-native/src/asset-registry.js': ASSET_REGISTRY,
  'node_modules/react-native/src/setup-env.js': '(globalThis.order ??= []).push("setup-env")\n',
  // The polyfills, as a dependency of @react-native/metro-config's has them.
  'node_modules/@react-native/metro-config/package.json': { name: '@react-native/metro-config', main: 'index.js' },
  'node_modules/@react-native/metro-config/index.js': "throw new Error('never run')\n",
  [`${POLYFILLS}/package.json`]: { name: '@react-native/js-polyfills', main: 'index.js' },
  [`${POLYFILLS}/index.js`]: "module.exports = () => [require.resolve('./polyfill.js')]\n",
  [POLYFILL]: "'use strict'\n;(global.order ??= []).push('polyfill')\n",
}

// A project's Babel config that makes its modules CommonJS, and what it runs of.
export const COMMON_JS = {
  ...linked('metro-runtime', '@babel/core', '@babel/plugin-transform-modules-commonjs'),
  'babel.config.js': "module.exports = { plugins: ['@babel/plugin-transform-modules-commonjs'] }\n",
}

// A Babel config of `plugin`, which writes the name of each file it transforms,
// a line each, to transformed.log beside it.
export const loggingConfig = (plugin) => [
  "const { appendFileSync } = require('node:fs')",
  "const { basename, join } = require('node:path')",
  'module.exports = (api) => {',
  '  api.cache(true)',
  "  const logged = () => ({ pre(file) { appendFileSync(join(__dirname, 'transformed.log'), `${basename(file.opts.filename)}\\n`) } })",
  `  return { plugins: ['${plugin}', logged] }`,
  '}',
  '',
].join('\n')
