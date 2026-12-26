// Each Babel worker loads this module to make its fingerprint (babel-worker.js's fingerprinter).

import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import fs, { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { Module, createRequire, registerHooks, syncBuiltinESMExports } from 'node:module'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { babelrcFinder } from '@preventive/rn/src/babelrc.js'

const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb']
// node:fs sync calls (Babel loads configs sync) that read a file, and those that only check for one.
const READS = ['readFileSync', 'readdirSync']
const LOOKS = ['existsSync', 'statSync', 'lstatSync', 'accessSync']
export const digest = (data) => createHash('sha256').update(data).digest('hex')
export const memo = (map, key, make) => {
  if (!map.has(key)) map.set(key, make())
  return map.get(key)
}
export const attempt = (run) => {
  try {
    return run()
  } catch {
    return null
  }
}
export const envOf = (env = process.env) => [env.NODE_ENV ?? null, env.BABEL_ENV ?? null]
export const fileDigest = (path) => attempt(() => digest(readFileSync(path)))
const shown = (_, value) => (typeof value === 'function' || value instanceof RegExp ? String(value) : value)
function patched(object, names, wrap, run) {
  const originals = Object.fromEntries(names.map((name) => [name, object[name]]))
  for (const name of names) object[name] = wrap(originals[name], name)
  try {
    return run()
  } finally {
    Object.assign(object, originals)
  }
}

// The files each module has had Node resolve under noteImports(), by its path: require.cache has an ES module that is
// required, but not what it imports.
const IMPORTS = new Map()
function noteImports(load) {
  const pathOf = (url) => attempt(() => fileURLToPath(url))
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const found = next(specifier, context)
      const [from, to] = [pathOf(context.parentURL), pathOf(found.url)]
      if (from !== null && to !== null) memo(IMPORTS, from, () => new Set()).add(to)
      return found
    },
  })
  try {
    return load()
  } finally {
    hooks.deregister()
  }
}

// What each module had required or imported as a key first took it, not since: as a factory runs, or a transform, it may
// require more, and a key would differ by what ran before it (another target's build).
const TAKEN = new Map()

// -> Map<path, whether read> of what `load` read or only checked for. A function a config keeps from node:fs
// (`const { readFileSync } = require('node:fs')`) stops recording once `load` is done.
function readsOf(load) {
  const reads = new Map()
  let reading = true
  const note = (given, read) => {
    const path = given instanceof URL && given.protocol === 'file:' ? fileURLToPath(given) : given
    // Not a file descriptor, nor a URL of another scheme.
    if (typeof path !== 'string' && !Buffer.isBuffer(path)) return
    const full = resolve(String(path))
    reads.set(full, read || reads.get(full) === true)
  }
  const wrap = (original, name) => (path, ...rest) => {
    if (reading) note(path, READS.includes(name))
    return original(path, ...rest)
  }
  // An ES module's named imports of node:fs are as last synced.
  patched(fs, [...READS, ...LOOKS], wrap, () => {
    syncBuiltinESMExports()
    return load()
  })
  syncBuiltinESMExports()
  reading = false
  return reads
}

const manifestOf = (path) => {
  const parts = path.split(sep)
  const at = parts.lastIndexOf('node_modules')
  if (at === -1) return null
  return [...parts.slice(0, parts[at + 1]?.startsWith('@') ? at + 3 : at + 2), 'package.json'].join(sep)
}
const dependencyOf = (dir, name) => {
  for (let at = dir; ; at = dirname(at)) {
    const path = join(at, 'node_modules', name, 'package.json')
    if (existsSync(path)) return path
    if (dirname(at) === at) return null
  }
}

// Dependencies' package.json too, transitively (optional and peer too), as Babel and plugins may load them
// lazily (@babel/helpers); each by the path found and its real path (pnpm).
export function withDependencies(modules, from = null) {
  const found = new Set()
  // Each manifest to read, by its real path: whether it is a module's own package's.
  const manifests = new Map()
  const add = (path, own = false) => {
    if (path === null || found.has(path)) return
    found.add(path)
    const real = attempt(() => realpathSync(path))
    if (real === null || manifests.has(real)) return
    found.add(real)
    manifests.set(real, own)
  }
  for (const path of modules) add(manifestOf(path), true)
  for (const [path, own] of manifests) {
    const manifest = attempt(() => JSON.parse(readFileSync(path, 'utf8')))
    if (own && from !== null && typeof manifest?.name === 'string') add(dependencyOf(from, manifest.name))
    for (const name of Object.keys({ ...manifest?.dependencies, ...manifest?.optionalDependencies, ...manifest?.peerDependencies })) add(dependencyOf(dirname(path), name))
  }
  return [...new Set([...modules, ...found])]
}

// `load` is babel-transformer.js's loadConfig(). The inputs are given back for a later run to check (load-cache.js).
export function workerFingerprint({ load, corePath, cwd, options }) {
  const reads = [...readsOf(() => noteImports(load))]
  const loaded = new Set([...Object.keys(createRequire(corePath).cache), ...[...IMPORTS.values()].flatMap((paths) => [...paths])])
  const modules = withDependencies([...loaded], cwd)
  return { fingerprint: fingerprintOf(modules, options, reads), options, modules, reads }
}

// Where a module can't be read (a Yarn Plug'n'Play zip's), the lockfiles stand for it.
export const fingerprintOf = (modules, options, reads = []) => digest(JSON.stringify(inputsOf(modules, options, reads, fileDigest)))

// A module's inode, size, mtime and ctime: while all match, a kept fingerprint holds without reading the
// code. Size and mtime alone aren't enough: package managers write the tarball's mtime (npm's is 1985),
// but a rewritten file gets a new inode and ctime.
const statOf = (path) =>
  attempt(() => {
    const { ino, size, mtimeMs, ctimeMs } = statSync(path)
    return [ino, size, mtimeMs, ctimeMs]
  })
export const signatureOf = ({ modules, options, reads }) => JSON.stringify(inputsOf(modules, options, reads, statOf))

// A path only looked for, just its type: Babel and browserslist look for their configs up to the root.
const stateOf = (path, read) =>
  attempt(() => {
    const directory = statSync(path).isDirectory()
    if (!read) return directory ? 'directory' : 'file'
    return directory ? readdirSync(path).toSorted() : digest(readFileSync(path))
  })

function inputsOf(modules, options, reads, look) {
  const own = new Set(modules)
  const looked = [...own].toSorted().map((path) => [path, look(path)])
  const others = [...reads].filter(([path]) => !own.has(path)).map(([path, read]) => [path, stateOf(path, read)])
  const fallback = looked.some(([, value]) => value === null) ? lockfilesOf(options.cwd ?? process.cwd()) : null
  return [options, envOf(options.processEnv), looked, others.toSorted(([a], [b]) => (a < b ? -1 : 1)), fallback]
}

function lockfilesOf(dir) {
  for (let at = dir; ; at = dirname(at)) {
    const found = LOCKFILES.map((name) => join(at, name)).filter((path) => existsSync(path))
    if (found.length > 0 || dirname(at) === at) return found.map((path) => [path, fileDigest(path)])
  }
}

// Through Module's require, as a plugin's factory does; loaded or not.
function requiresOf(run) {
  const required = new Set()
  const wrap = (require) =>
    function (id) {
      // Not found, the require fails as it would.
      const path = attempt(() => Module._resolveFilename(id, this))
      if (path !== null && isAbsolute(path)) required.add(path)
      return require.call(this, id)
    }
  patched(Module.prototype, ['require'], wrap, run)
  return [...required].toSorted()
}

// Babel looks for each config file (and package.json) of each directory again for each file, by
// existsSync then statSync: 60k syscalls for an app of 10k files. Runs `load` with each answered once a
// build, from `looked`; a stat that throws is asked again.
function lookingOnce(looked, load) {
  const wrap = (original, name) => (path, statOptions) => (statOptions === undefined ? memo(looked, `${name}\0${path}`, () => original(path)) : original(path, statOptions))
  return patched(fs, ['existsSync', 'statSync'], wrap, load)
}

// -> (filename, covered) => a key of the file's Babel config, `covered` code left out; null if Babel ignores the
// file or fails. Call start() as each build starts.
export function configKeyOf(core, options, modules) {
  const { cwd = process.cwd(), root, caller, envName } = options
  // What the module at `path` requires or imports, per `modules` (require.cache) and IMPORTS.
  const takenBy = (path) => memo(TAKEN, path, () => [...(modules[path]?.children ?? []).flatMap(({ filename }) => filename ?? []), ...(IMPORTS.get(path) ?? [])])
  const coveredBy = (covered) => (path) => covered.has(path) || covered.has(manifestOf(path))
  // A digest of the code of the modules at `paths`, of those they come to, transitively, but `covered` packages', and of
  // their packages' package.json (withDependencies()), as a package may load others lazily.
  const read = new Map()
  const codeOf = (paths, covered) => {
    const isCovered = coveredBy(covered)
    const reached = new Set(paths)
    for (const each of reached) for (const child of takenBy(each)) if (!isCovered(child)) reached.add(child)
    return digest(JSON.stringify(withDependencies([...reached]).toSorted().map((each) => [each, memo(read, each, () => fileDigest(each))])))
  }
  const codes = new Map()
  const code = (path, covered) => memo(codes, path, () => codeOf([path], covered))
  // Each item of a config's, with its id: its type, name, file and options, digested once a run, as Babel
  // reuses them across files: a big alias map took 1 ms a key.
  const digests = new WeakMap()
  // One given as a function or an object has no file: `own` tells those apart, by a number that is no part of a key.
  // Their code is that of the files which make them.
  const values = new WeakMap()
  let count = 0
  const itemsOf = (config) =>
    ['plugin', 'preset'].flatMap((type) =>
      config[`${type}s`].map((item) => {
        const given = typeof item.options === 'object' && item.options !== null ? memo(digests, item.options, () => digest(JSON.stringify(item.options, shown))) : item.options
        const id = JSON.stringify([type, item.name, item.file?.resolved, given])
        return { item, type, id, own: item.file === undefined ? `${id}${memo(values, item.value, () => ++count)}` : id }
      }),
    )
  // The root config's items: the workers' fingerprint covers what their factories require.
  const rooted = new Set(attempt(() => itemsOf(core.loadPartialConfigSync({ ...options, filename: join(cwd, 'index.js') }).options).map(({ own }) => own)))
  // loadPartialConfig() runs no factories, so each other item is built alone, once a run, to see what it requires: not of
  // a package the workers' fingerprint has, some of which Babel itself loads as it first runs. Its factory is a function
  // of its own, as Babel doesn't run one again of the same options, which another target's keys may have had it run for.
  const createItem = core.createConfigItemSync ?? core.createConfigItem
  const required = new Map()
  const requiredOf = ({ item, type, own }, covered) =>
    memo(required, own, () => {
      const { value, options: given, dirname: from } = item
      const factory = typeof value === 'function' ? (...args) => value(...args) : value
      const alone = createItem(given === undefined ? factory : [factory, given], { dirname: from, type })
      const paths = requiresOf(() => noteImports(() => core.loadOptionsSync({ cwd, root, caller, envName, babelrc: false, configFile: false, [`${type}s`]: [alone] })))
      return codeOf(paths.filter((path) => !coveredBy(covered)(path)), covered)
    })
  const looked = new Map()
  // Most files have no .babelrc, which Babel would look for in each directory up to its package's for each.
  let finds = null
  const keyOf = (filename, covered = new Set()) =>
    attempt(() => {
      finds ??= options.babelrc === false ? () => false : babelrcFinder()
      const partial = noteImports(() => lookingOnce(looked, () => core.loadPartialConfigSync({ ...options, filename, ...(!finds(filename) && { babelrc: false }) })))
      if (partial === null) return null
      const items = itemsOf(partial.options)
      // Digest the code before any factory runs here.
      const files = [...partial.files, ...items.map(({ item }) => item.file?.resolved)].filter((path) => path !== undefined && !covered.has(path)).map((path) => [path, code(path, covered)])
      const factories = items.filter(({ own }) => !rooted.has(own)).map((each) => requiredOf(each, covered))
      return digest(JSON.stringify([files, factories, items.map(({ id }) => id), { ...partial.options, plugins: undefined, presets: undefined }], shown))
    })
  const start = () => {
    looked.clear()
    finds = null
  }
  return Object.assign(keyOf, { start })
}
