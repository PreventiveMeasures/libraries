import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

import { assetData, assetModule, assetRecord } from './assets.js'
import { aliasing } from './babel-aliases.js'
import { REQUIRED } from './metro-calls.js'
import { createMetroResolver, memo } from './resolve.js'
import { packagesOf } from './restrictions.js'
import { reactNativeOf } from './serializer.js'

export const EMPTY = 'metro-empty'
export const ASSET = 'metro-asset'
// esbuild's define: Metro calls a module's function with no `this`, so it is the global object at a module's top
// level (undefined in a 'use strict' script, not told apart here), where esbuild has a CommonJS module's `exports`, and
// undefined in an ES module.
export const TOP_LEVEL_THIS = { this: 'globalThis' }

export const posixRelative = (from, to) => relative(from, to).replaceAll('\\', '/')

// made(state) gets the state before react-native's modules are found, which may fail (a package.json of no
// JSON): the build goes on with it, as with no react-native.
export function newState(run, read = new Set(), made = () => {}) {
  const { projectRoot, watchFolders, entry, platform, restrict = null } = run
  const host = buildHost(run.host, read)
  const resolveModule = run.resolution?.(run.changes ?? null, read) ?? metroResolverOf({ ...run, host })
  const resolution = importResolution(resolveModule, run)
  const graph = new Map()
  const assets = new Map()
  let registry = run.assetRegistryPath
  let packageOf = null
  const checked = new Map()
  const state = {
    read,
    graph,
    before: run.runBeforeMain ?? [],
    // Those of `before` bundle.js's main module ran, null with none made.
    ran: null,
    resolveImport(importer, specifier, kind, pluginData) {
      const resolved = resolution(importer, specifier, kind, pluginData)
      memo(graph, importer, () => new Map()).set(specifier, resolved)
      return resolvedModule(resolved)
    },
    // One of `before`, resolved as the entry's imports, but none of them.
    resolveBefore: (entryKey, specifier) => resolvedModule(resolution(entryKey, specifier, 'import-statement')),
    // Those of `before` Metro runs: the ones the entry's graph, once built, has.
    reachedBefore(entryKey) {
      const reached = new Set([entryKey])
      for (const key of reached) {
        for (const resolved of graph.get(key)?.values() ?? []) if (resolved !== null) reached.add(resolvedModule(resolved).key)
      }
      return state.before.filter((specifier) => reached.has(state.resolveBefore(entryKey, specifier)?.key))
    },
    // The files it reads are noted even if that fails (an empty image).
    assetSource(path) {
      const make = () => assetDataOf({ projectRoot, watchFolders, platform, host }, path)
      const data = run.assetData == null ? make() : run.assetData(run, path, make, read)
      assets.set(path, data)
      return assetModule(data, registry)
    },
    assets: () => [...assets.keys()].toSorted().map((path) => assets.get(path)),
    // A polyfill, by its path from the project root.
    fileOf: (path) => ({ kind: 'file', key: resolve(projectRoot, path) }),
    // By real path, as a file from a custom resolveRequest, or a polyfill, may be a link.
    forbidden(found) {
      if (restrict === null || found === null || found.kind === 'empty') return []
      packageOf ??= packagesOf(host)
      const files = found.kind === 'asset' ? assetFilesOf(found.key, platform, host) : [found.key]
      return files.map((path) => realOf(host, path)).flatMap((path) => memo(checked, path, () => restrict(path, packageOf(path))))
    },
  }
  made(state)
  const reactNative = reactNativeOf(resolveModule, run.host, resolve(projectRoot, entry), platform)
  state.before = run.runBeforeMain ?? reactNative.runBeforeMain
  registry ??= reactNative.assetRegistryPath
  return state
}

// A require Babel made of an ES import (in pluginData.imports) resolves as one, the file's own (REQUIRED) not.
export function importResolution(resolveModule, { platform, aliases = null }) {
  return (importer, given, kind, { imports = [], aliases: mapped = null } = {}) => {
    const specifier = given.endsWith(REQUIRED) ? given.slice(0, -REQUIRED.length) : given
    const isESMImport = kind === 'import-statement' || kind === 'dynamic-import' || (kind === 'require-call' && imports.includes(given))
    const map = mapped === null ? aliases : aliasing(mapped)
    return resolveModule(importer, map?.(importer, specifier) ?? specifier, { platform, isESMImport })
  }
}

// Metro builds an asset into the module of its lowest path.
export function resolvedModule(resolution) {
  if (resolution === null) return null
  if (resolution.type === 'empty') return { kind: 'empty', key: EMPTY }
  if (resolution.type === 'assetFiles') return { kind: 'asset', key: resolution.filePaths.toSorted()[0] }
  return { kind: 'file', key: resolution.filePath }
}

// `path` alone where the asset has none, for assetSource() to fail on.
function assetFilesOf(path, platform, host) {
  try {
    return assetRecord(path, { platform, host }).files
  } catch {
    return [path]
  }
}

// The path itself where it has no real path, for its load to fail on.
export function realOf(host, path) {
  try {
    return host.realpath(path)
  } catch {
    return path
  }
}

// Metro's getAssetUrlPath: outside the project, an asset's path in the first watch folder that has it. Metro sees no
// file outside them; here it keeps its `..`. `path` is a real one, which projectRoot need not be.
function assetUrlPath(roots, path) {
  const inRoots = roots.map((root) => posixRelative(root, path))
  const at = inRoots.findIndex((each) => !each.startsWith('../') && !isAbsolute(each))
  return at < 1 ? inRoots[0] : `[metro-watchFolders]/${at - 1}/${inRoots[at]}`
}

export const assetDataOf = ({ projectRoot, watchFolders = [], platform, host }, path) => assetData(path, { urlPath: assetUrlPath([realOf(host, projectRoot), ...watchFolders], path), platform, host })

// Metro's file map has no file `blockList` matches, by its real path, nor a link (pnpm's or a workspace's, to a
// package) it matches, by the link's own.
function unblocked(blockList, host) {
  const matches = (path) => blockList.some((pattern) => pattern.test(path))
  const known = new Map()
  const throughBlocked = (path) => memo(known, path, () => {
    const dir = dirname(path)
    if (dir === path) return false
    const own = join(host.realpath(dir), basename(path))
    return throughBlocked(dir) || (host.realpath(path) !== own && matches(own))
  })
  return (path) => host.isFile(path) && !matches(host.realpath(path)) && !throughBlocked(path)
}

export function metroResolverOf({ host, assetExts, resolver = {}, blockList = null }) {
  const seen = blockList === null ? host : { ...host, isFile: unblocked(blockList, host) }
  return createMetroResolver({ ...resolver, host: seen, assetExts })
}

// Each path read or looked for is noted in `read`, so a watcher sees one made later (an import written before
// its module). As Metro's file map, it looks up each path and lists each dir once.
export function buildHost(host, read) {
  return lookups(host, read).host
}

// entry(path) is null where its directory lists none, undefined where that isn't listed. rn-serve's
// resolution.js keeps the lookups across builds.
export function lookups(host, read) {
  // The resolver tries every spelling of each import (platform, extension) and each directory up to its package.json.
  const once = (find) => {
    const known = new Map()
    return Object.assign((path) => memo(known, path, () => find(path)), { known })
  }
  // `dirents`, not @preventive/vfs's `entries` (an archive's). Null where it can't be listed (EACCES) or the host
  // lists none: each path is left to the host.
  const listing = once((dir) => {
    if (typeof host.dirents !== 'function') return null
    try {
      return new Map(host.dirents(dir).map((entry) => [entry.name, entry]))
    } catch (error) {
      return error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? new Map() : null
    }
  })
  const entry = (path) => {
    const entries = dirname(path) === path ? null : listing(dirname(path))
    return entries === null ? undefined : (entries.get(basename(path)) ?? null)
  }
  const typed = (name) => (path) => {
    read.add(path)
    const listed = entry(path)
    if (listed === null) return false
    if (listed === undefined || listed.isSymbolicLink() || !(listed.isFile() || listed.isDirectory())) return host[name](path)
    return listed[name]()
  }
  // A real path is its own, known so: the restrictions check each file the resolver gives again (newState()).
  const realpath = once((path) => {
    const real = host.realpath(path)
    if (real !== path) realpath.known.set(real, real)
    return real
  })
  const looked = { isFile: once(typed('isFile')), isDirectory: once(typed('isDirectory')), realpath }
  return {
    host: {
      ...looked,
      readdir: (path) => host.readdir(path),
      readFile: (path) => {
        read.add(path)
        return host.readFile(path)
      },
    },
    known: (name, path) => looked[name].known.get(path),
    entry,
    forget: (dir) => listing.known.delete(dir),
  }
}
