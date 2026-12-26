import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { performance } from 'node:perf_hooks'

import { metroResolverOf } from '@preventive/rn/src/build-host.js'
import { utf8 } from '@preventive/rn/src/bundle.js'
import { nodeEnvOf } from '@preventive/rn/src/cli.js'
import { defaults, diskHost } from '@preventive/rn/src/defaults.js'
import { prelude } from '@preventive/rn/src/serializer.js'
import { sourcePath } from '@preventive/rn/src/source-map.js'
import { createBundler } from './bundler.js'
import { attempt, memo } from './fingerprint.js'
import { moduleName } from './hot.js'
import { indexMappings } from './mappings.js'
import { createModuleBundler, moduleBundled, withBundled } from './modules.js'
// bundle()'s namespaces (metro-polyfill:, ...).
export const NAMESPACED = /^metro-[a-z]+:/u
const NO_METRO = Object.freeze({ assetExts: defaults.assetExts, resolver: {}, blockList: null, polyfills: () => [], runBeforeMain: null, assetRegistryPath: null, watchFolders: null, minifyRefusal: null, transformRefusal: () => null, inlineRequires: () => Promise.resolve(null) })
const refused = (version, text) => ({ ok: false, version, errors: [{ text, location: null }], files: new Set() })

export const inside = (root, path) => {
  const rel = relative(root, path)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

// targetOptions({ platform, dev, inlineRequires }) gives bundle()'s options for the project's files. `metro` is
// metroOptions()'s config; `injected`, createModuleBundler()'s. onBuild()'s `behind`: a change was seen as it built.
export function createDevBundler({ projectRoot, esbuild, targetOptions, host = diskHost, metro = NO_METRO, runtime = null, injected = [], maxBuilds = 8, onBuild = () => {} }) {
  const config = { projectRoot, esbuild, targetOptions, host, metro, runtime, injected, onBuild, caches: new Map(), ids: new Map(), edits: createEdits() }
  const builds = new Map()
  let version = 0

  const outcomeOf = (build) => {
    if (build.version !== version) {
      const at = version
      build.version = at
      build.outcome = build.outcome.catch(() => {}).then(() => run(config, build, at)).finally(uncovered)
    }
    return build.outcome
  }

  // Evicts the least recently asked for at once, disposing of them after.
  const evict = (limit) => {
    const dropped = []
    while (builds.size > limit) {
      const [key, build] = builds.entries().next().value
      builds.delete(key)
      dropped.push(drop(build))
    }
    return Promise.all(dropped)
  }

  // Null where the request names no entry here. A `shallow` request is a module's, from the last good build. `served`:
  // the bundle goes to an app, to run.
  const get = async (request, { onProgress = null, served = false } = {}) => {
    if (request.shallow) return moduleOutcome(builds, request, projectRoot)
    if (request.minify && metro.minifyRefusal !== null) return refused(version, metro.minifyRefusal)
    const entryPath = entryOf(config, request)
    if (entryPath === null) return null
    // As Metro asks the config for each bundle.
    const target = { platform: request.platform, dev: request.dev }
    const [transformRefusal, inlineRequires] = await Promise.all([metro.transformRefusal(entryPath, target), metro.inlineRequires(entryPath, target)])
    if (transformRefusal !== null) return refused(version, transformRefusal)
    const key = keyOf(request, entryPath)
    // Its `changes`, a watcher's since its last build started; null, a full build: its first, or one asked for. `told`:
    // its outcomes as refresh() last told of them, where a build since replaced them. `served`: the last an app was given.
    const build = builds.get(key) ?? { request, entryPath, ...open(config, request, entryPath, inlineRequires), last: null, good: null, told: null, served: null, version: null, outcome: Promise.resolve(), waiting: new Set(), changes: null }
    builds.delete(key)
    builds.set(key, build)
    // Its build on its chain before another request may evict it.
    build.waiting.add(onProgress)
    const outcome = outcomeOf(build).finally(() => build.waiting.delete(onProgress))
    void evict(maxBuilds)
    if (served && (await outcome).ok) build.served = await outcome
    return outcome
  }

  // Those each build read, and its last good one: watched while a build fails, as its app runs those. The two are
  // one outcome after a build that didn't fail.
  const files = () => new Set(builds.values().flatMap(({ last, good }) => (good === last ? [last] : [last, good])).flatMap((outcome) => outcome?.files ?? []))
  // Source requests, code frames and the caches' pruning need one membership check, not a union of every bundle's
  // files.
  const hasFile = (path) => builds.values().some(({ last, good }) => last?.files.has(path) || good?.files.has(path))
  const uncovered = () => unwatched(config.caches, hasFile)

  return {
    get,
    // The key of the build a request names now, however it names its entry; null where it names none.
    keyOf: (request) => attempt(() => keyOf(request, entryOf(config, request))),
    // What a build of `key` has for an app that has just connected: `served`, `last` and `good`.
    stateOf: (key) => builds.get(key) ?? null,
    // `event` is fs.watch()'s. Of no path (a rebuild `b` asks for), each builds all anew, resolving and reading each
    // file again.
    changed(path = null, event = null) {
      version++
      for (const build of builds.values()) {
        if (path === null) build.changes = null
        else build.changes?.push({ path, event })
      }
      if (path === null) return
      config.edits.set(path, version)
      forget(config.caches, path)
    },
    // `before`: as the refresh before left it, whichever request had a change built since. `good`: its last build then
    // that didn't fail; null where a file added or removed (an `index.ios.js`) makes the request name another entry.
    async refresh() {
      const out = []
      for (const [key, build] of [...builds]) {
        // Its first build is under way: onBuild() is told of a change seen as it ran.
        if (build.last === null) continue
        const entryPath = entryOf(config, build.request)
        const another = entryPath !== null && entryPath !== build.entryPath
        const { last: before, good } = build.told ?? build
        if (another) {
          builds.delete(key)
          await drop(build)
        }
        const after = await (another ? get(build.request) : outcomeOf(build))
        build.told = null
        out.push({ key: another ? keyOf(build.request, entryPath) : key, before, after, good: another ? null : good })
      }
      return out
    },
    files,
    // Of its last good build too, as its app runs that while a rebuild fails.
    asset: (httpServerLocation, name, type) => builds.values().flatMap(({ last, good }) => [...(last?.ok ? last.assets : []), ...(good?.assets ?? [])]).find((data) => data.httpServerLocation === httpServerLocation && data.name === name && data.type === type) ?? null,
    // Null of one removed since, as of one no build read.
    sourceFile: (path) => (hasFile(path) ? attempt(() => host.readFile(path)) : null),
    readSource: (path) => (hasFile(path) ? attempt(() => utf8(host.readFile(path))) : null),
    dispose: () => evict(0),
  }
}

// The watcher sees no change of a file no build read, which a watcher-caused build would take unread
// (bundler.js's keptOf()).
function unwatched(caches, watched) {
  for (const { files: kept, assets } of caches.values()) {
    for (const path of kept.keys()) if (!watched(path)) kept.delete(path)
    for (const [path, { data }] of assets) if (!data.files.every(watched)) assets.delete(path)
  }
}

// The versions of the changes the watcher saw: `of` a path or a directory it is in, the last; `within` a directory, the
// last of what is right in it too.
function createEdits() {
  const paths = new Map()
  const dirs = new Map()
  // Each directory's `of`, looked up for each file of each build.
  const known = new Map()
  const ofDir = (dir) => memo(known, dir, () => Math.max(paths.get(dir) ?? 0, dirname(dir) === dir ? 0 : ofDir(dirname(dir))))
  return {
    set(path, version) {
      paths.set(path, version)
      dirs.set(dirname(path), version)
      known.clear()
    },
    of: (path) => Math.max(paths.get(path) ?? 0, ofDir(dirname(path))),
    within: (dir) => Math.max(dirs.get(dir) ?? 0, ofDir(dir)),
  }
}

function forget(caches, path) {
  const under = `${path}${sep}`
  for (const { files: kept } of caches.values()) {
    kept.delete(path)
    for (const key of kept.keys()) if (key.startsWith(under)) kept.delete(key)
  }
}

async function drop(build) {
  await build.outcome.catch(() => {})
  try {
    await (await build.bundler).dispose()
  } catch {
    // Never opened.
  }
}

const keyOf = ({ platform, dev, minify }, entryPath) => (entryPath === null ? null : [entryPath, platform, dev, minify].join('\0'))

const resolving = (metro, dev) => ({ assetExts: metro.assetExts, resolver: { ...metro.resolver, dev }, blockList: metro.blockList })

// The entry a request names, as Metro resolves it from the project root, and only there.
function entryOf({ projectRoot, host, metro }, { entryFile, platform, dev }) {
  const resolution = metroResolverOf({ host, ...resolving(metro, dev) })(`${projectRoot}${sep}.`, entryFile, { platform })
  return resolution?.type === 'sourceFile' && inside(projectRoot, resolution.filePath) ? resolution.filePath : null
}

// Its files are cached per platform, dev, minify and inline requires, which make them; with `esm`, so are
// those left CommonJS, which a file's cached build depends on.
function open({ projectRoot, esbuild, targetOptions, host, metro, runtime, injected, caches, ids, edits }, { platform, dev, minify }, entryPath, inlineRequires) {
  const target = `${platform}\0${dev}\0${minify}\0${JSON.stringify(inlineRequires)}`
  const cached = memo(caches, target, () => ({ files: new Map(), assets: new Map(), modules: new Map(), commonJs: new Set() }))
  const options = targetOptions({ platform, dev, inlineRequires })
  const common = {
    ...options,
    ...resolving(metro, dev),
    entry: entryPath,
    platform,
    esbuild,
    host,
    projectRoot,
    minify,
    cache: cached.files,
    assets: cached.assets,
    changedAt: edits.of,
    changedIn: edits.within,
    commonJs: cached.commonJs,
    polyfills: metro.polyfills(platform),
    runBeforeMain: metro.runBeforeMain?.(entryPath),
    assetRegistryPath: metro.assetRegistryPath,
    watchFolders: metro.watchFolders ?? [],
    prelude: prelude(options.define?.__DEV__ ?? String(dev), nodeEnvOf(dev, options.define)),
  }
  const bundler = dev && runtime !== null ? createModuleBundler({ ...common, runtime, injected, ids, builds: cached.modules }) : createBundler({ ...common, outfile: 'rn-serve.bundle.js', sourcemap: true })
  return { bundler, store: options.store }
}

async function run({ projectRoot, onBuild }, build, at) {
  const bundler = await build.bundler
  const start = performance.now()
  build.store?.start(build.changes === null || build.good === null)
  // Those seen since: a change seen as it builds is the next build's.
  const { changes } = build
  build.changes = []
  const was = { last: build.last, good: build.good }
  try {
    const result = await bundler.rebuild(
      (done, total) => {
        for (const onProgress of build.waiting) onProgress?.(done, total)
      },
      changes,
      at,
    )
    // Not js or map: a module bundler's are getters, each made when a client first asks for it.
    const { outputFiles, modules, entryId, scripts, assets, files, warnings = [], bundled = null } = result
    const text = (ext) => outputFiles.find(({ path }) => path.endsWith(ext)).text
    const built = modules === undefined ? { js: text('.js'), map: text('.map') } : { modules, entryId, scripts }
    build.last = withIndex({ ok: true, version: at, ...built, assets, files: new Set(files), warnings }, projectRoot, bundled)
    build.good = build.last
  } catch (error) {
    if (!Array.isArray(error?.errors)) throw error
    build.last = { ok: false, version: at, errors: error.errors, files: new Set(error.files) }
  }
  // Not of a rebuild `b` asks for, whose apps are reloaded.
  if (was.last !== null && changes !== null) build.told ??= was
  onBuild({ request: build.request, outcome: build.last, ms: Math.round(performance.now() - start), cached: build.store?.finish(build.last.ok).tally ?? null, behind: build.changes?.length !== 0 })
  return build.last
}

function moduleOutcome(builds, { entryFile, platform, dev, minify }, projectRoot) {
  const name = moduleName(entryFile)
  // Of the last good build, as an app runs that while a rebuild fails.
  for (const { request, good } of [...builds.values()].toReversed()) {
    if (request.platform !== platform || request.dev !== dev || request.minify !== minify || good?.modules === undefined) continue
    const record = good.modules.values().find((each) => each.name === name)
    if (record !== undefined) return withIndex({ ok: true, version: good.version, assets: [], files: new Set() }, projectRoot, moduleBundled(record))
  }
  return null
}

const indexOfMap = ({ mappings, sources }) => ({ ...indexMappings(mappings), sources })

function withIndex(outcome, projectRoot, bundled = null) {
  let index = null
  const indexOf = () => {
    const { originalPositionFor, sources } = bundled?.index() ?? indexOfMap(JSON.parse(made.map))
    return { originalPositionFor, sources: sources.map((source) => (NAMESPACED.test(source) ? undefined : resolve(projectRoot, sourcePath(source)))) }
  }
  const made = { ...outcome, index: () => (index ??= indexOf()) }
  return bundled === null ? made : withBundled(made, bundled)
}
