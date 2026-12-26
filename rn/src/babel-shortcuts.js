// Work of Babel's own a build of many files needn't do, left out of the app's copy of it.

import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

// Memoizes File#availableHelper(name, versionRange), which transform-runtime calls for each helper a
// file uses, parsing both semver ranges anew each time (~1% of Babel's work).
export function memoizeHelpers(core) {
  const proto = core.File?.prototype
  const available = proto?.availableHelper
  if (typeof available !== 'function' || MEMOIZED.has(proto)) return
  MEMOIZED.add(proto)
  const known = new Map()
  proto.availableHelper = function (name, versionRange) {
    if (versionRange !== undefined && typeof versionRange !== 'string') return available.call(this, name, versionRange)
    const key = `${name}\0${versionRange}`
    if (!known.has(key)) known.set(key, available.call(this, name, versionRange))
    return known.get(key)
  }
}
const MEMOIZED = new WeakSet()

// NodePath#debug(), which Babel calls for each node each visitor enters or exits, only to ask the `debug` package
// whether it logs (~2% of Babel's work): left out unless DEBUG may have it log.
export function quietPaths(corePath) {
  if (process.env.DEBUG) return
  const proto = attempt(() => createRequire(corePath)('@babel/traverse').NodePath?.prototype)
  if (typeof proto?.debug === 'function') proto.debug = () => {}
}

// transformSync() of options loadOptionsSync() gave, which it would load once more (~2% of Babel's work): by Babel
// 7's own run(config, code), which it calls with what it loaded. Null where Babel has no such module.
export function resolvedTransform(corePath) {
  const ofCore = createRequire(corePath)
  const run = attempt(() => ofCore(join(dirname(corePath), 'transformation', 'index.js')).run)
  const sync = run?.constructor?.name === 'GeneratorFunction' ? attempt(() => ofCore('gensync')(run).sync) : null
  if (typeof sync !== 'function') return null
  const { transformSync } = ofCore(corePath)
  return (source, options) => {
    // Presets left in loaded options are passes of their own.
    if (options.presets?.length !== 0) return transformSync(source, options)
    return sync({ options, passes: [options.plugins], externalDependencies: options.plugins.map((plugin) => plugin.externalDependencies ?? []) }, source)
  }
}

// loadOptionsSync(), by the loadFullConfig() of Babel 7 it calls: its options leave out the files a preset names by
// addExternalDependency(), where a plugin has its own. Those of such a preset are added to `external`. Null where Babel
// has no such module.
export function optionsLoader(corePath, external) {
  const load = attempt(() => createRequire(corePath)(join(dirname(corePath), 'config', 'full.js')).default.sync)
  if (typeof load !== 'function') return null
  return (given) => {
    const loaded = load(given)
    if (loaded === null) return null
    const ofPlugins = new Set(loaded.passes.flat().map((plugin) => plugin.externalDependencies))
    if (loaded.externalDependencies.some((named) => named.length > 0 && !ofPlugins.has(named))) external.add(loaded.options)
    return loaded.options
  }
}

const attempt = (get) => {
  try {
    return get() ?? null
  } catch {
    return null
  }
}
