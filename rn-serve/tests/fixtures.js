import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { zstdDecompressSync } from 'node:zlib'

import { babelWorkers } from '@preventive/rn/src/babel-worker.js'

// A tree maps paths to files -- text, bytes, or an object written as JSON --
// and to { link }, a symlink to that target.
const isLink = (content) => content !== null && typeof content === 'object' && 'link' in content
const dataOf = (content) => (typeof content === 'string' || content instanceof Uint8Array ? content : JSON.stringify(content))

// -> { root, cleanup }, `root` a real path.
export function writeTree(tree) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rn-serve-test-')))
  for (const [rel, content] of Object.entries(tree)) {
    const path = join(root, rel)
    mkdirSync(dirname(path), { recursive: true })
    if (isLink(content)) symlinkSync(content.link, path)
    else writeFileSync(path, dataOf(content))
  }
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

// A tree's node_modules of these packages, each a link to rn-serve's own.
export const linked = (...names) => Object.fromEntries(names.map((name) => [`node_modules/${name}`, { link: realpathSync(fileURLToPath(new URL(`../node_modules/${name}`, import.meta.url))) }]))

const { resolve } = createRequire(import.meta.url)
// metro-runtime's require, as react-native 0.88 has it, and as 0.78 (metro-runtime 0.81).
export const RUNTIME = resolve('metro-runtime/src/polyfills/require.js')
export const OLD_RUNTIME = resolve('metro-runtime-0.81/src/polyfills/require.js')

// React Native's asset registry, as much of it as a bundle uses.
export const ASSET_REGISTRY = 'const assets = []\nexports.registerAsset = (asset) => assets.push(asset)\nexports.getAssetByID = (id) => assets[id - 1]\n'

// rn's Babel, of no config but the plugin that makes a module CommonJS, and these.
export const commonJsBabel = (...plugins) => babelWorkers(fileURLToPath(import.meta.resolve('@babel/core')), { babelrc: false, configFile: false, compact: false, plugins: [fileURLToPath(import.meta.resolve('@babel/plugin-transform-modules-commonjs')), ...plugins] })

// What createDevBundler() takes of a Metro config that sets nothing.
export const METRO = { assetExts: ['png'], resolver: {}, blockList: null, polyfills: () => [], minifyRefusal: null, transformRefusal: () => null, inlineRequires: () => null }

// What a promise is rejected with, or null.
export const failureOf = (promise) => promise.then(() => null, (error) => error)

// As JSON has it: of this realm's own objects, for deepEqual().
const plain = (value) => JSON.parse(JSON.stringify({ value })).value

// The bundle run in a context of its own, of these globals. -> its globalThis.result.
export const run = (code, globals = {}) => {
  const context = { console: { log: () => {} }, ...globals }
  runInNewContext(code, context)
  return plain(context.result)
}

// The bundle run as an app runs it, with metro-runtime's require. -> { context,
// result, inject(update) }: its global object, its globalThis.result, and an
// update injected as metro-runtime's HMRClient does.
export const runApp = (code) => {
  const warnings = []
  const context = { console: { log: () => {}, warn: (...args) => warnings.push(args.join(' ')), error: () => {} }, setTimeout, clearTimeout, warnings }
  runInNewContext(code, context)
  return { context, result: plain(context.result), inject: ({ added, modified }) => [...added, ...modified].forEach(({ module: [, text] }) => runInNewContext(text, context)) }
}

// A PNG's first bytes, enough for its size.
export const png = (width, height) => {
  const bytes = Buffer.alloc(33)
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(bytes)
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}

// The records of a pack's segment (load-pack.js's), its frames unpacked,
// each [key, its JSON], of those whole.
export function packedRecords(buffer) {
  const records = []
  for (let at = 0; at + 8 <= buffer.length; at += 8 + buffer.readUInt32LE(at)) {
    const frame = zstdDecompressSync(buffer.subarray(at + 8, at + 8 + buffer.readUInt32LE(at)))
    for (let start = 0; start + 68 <= frame.length; start += 68 + frame.readUInt32LE(start + 64)) records.push([frame.toString('latin1', start, start + 64), frame.toString('utf8', start + 68, start + 68 + frame.readUInt32LE(start + 64))])
  }
  return records
}
