import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'

import { createAliases } from './babel-aliases.js'
import { FORCED, switchesOf } from './babel-switches.js'
import { babelWorkers, isOwnEnv, newProfile } from './babel-worker.js'
import { babelrcFinder } from './babelrc.js'
import { memo } from './resolve.js'

export const failer = (name) => (message) => {
  process.stderr.write(`${name}: ${message}\n`)
  process.exit(1)
}

export const tryResolve = (from, name) => {
  try {
    return from.resolve(name)
  } catch {
    return null
  }
}

export function peers(cwd, fail) {
  const fromProject = createRequire(resolve(cwd, 'package.json'))
  const fromHere = createRequire(import.meta.url)
  const locate = (name) => tryResolve(fromProject, name) ?? tryResolve(fromHere, name)
  const peer = (name, why) => {
    const path = locate(name)
    return path === null ? fail(`${why} needs ${name}: npm i -D ${name}`) : fromHere(path)
  }
  return { fromProject, locate, load: fromHere, peer }
}

export function nodeEnvOf(dev, define) {
  try {
    const defined = JSON.parse(define?.['process.env.NODE_ENV'])
    if (typeof defined === 'string') return defined
  } catch {
    // Defined as other than a string literal: the build's own.
  }
  return dev ? 'development' : 'production'
}

// BABEL_ENV as Metro's transformer has Babel's envName. The shell's is given, not read: rn-serve, which sets its
// own to a dev build's, still has it for release builds.
export function buildEnvOf(dev, define, shellBabelEnv) {
  return { NODE_ENV: nodeEnvOf(dev, define), BABEL_ENV: dev ? 'development' : shellBabelEnv || 'production' }
}

// __DEV__ and process.env.NODE_ENV as Metro's prelude sets them.
export function defines(dev, pairs, fail) {
  const define = { __DEV__: String(dev), 'process.env.NODE_ENV': JSON.stringify(dev ? 'development' : 'production') }
  for (const pair of pairs) {
    const at = pair.indexOf('=')
    if (at < 1) fail(`--define takes K=V, not ${pair}`)
    define[pair.slice(0, at)] = pair.slice(at + 1)
  }
  return define
}

// Without flow-remove-types, Babel's config strips Flow where Babel runs, as with Metro.
export function flowStripper({ locate, load }, babel) {
  const flowRemoveTypes = locate('flow-remove-types')
  if (flowRemoveTypes !== null) return (source) => load(flowRemoveTypes)(source, { all: true, removeEmptyImports: true }).toString()
  if (babel) return null
  return () => {
    throw new Error('it needs flow-remove-types: npm i -D flow-remove-types')
  }
}

export function babelAliases(cwd, file, fail) {
  let alias
  try {
    alias = JSON.parse(readFileSync(resolve(cwd, file), 'utf8'))
  } catch {
    return fail(`--babel-aliases: can't read ${file} as JSON`)
  }
  try {
    return createAliases(alias, cwd)
  } catch (error) {
    return fail(`--babel-aliases: ${file}: ${error.message}`)
  }
}

function ofTransformer(project, name) {
  const transformer = locateThrough(project, '@react-native/metro-babel-transformer', ['@react-native/metro-config'])
  return (transformer === null ? null : tryResolve(createRequire(transformer), name)) ?? tryResolve(project.fromProject, name)
}

const firstIn = (cwd, names) => names.map((name) => resolve(cwd, name)).find((file) => existsSync(file))

// As @react-native/metro-babel-transformer's getBabelRC has it: it extends the first it finds of three, or gives React
// Native's preset. Babel itself loads the project's babel.config.* beside either.
const PRESET = '@react-native/babel-preset'
function babelConfigOf(cwd, project) {
  const configFile = firstIn(cwd, ['babel.config.js', 'babel.config.cjs', 'babel.config.mjs', 'babel.config.json']) ?? false
  const extended = firstIn(cwd, ['.babelrc', '.babelrc.js', 'babel.config.js'])
  if (extended !== undefined) return { options: { configFile, ...(extended !== configFile && { extends: extended }) }, what: extended }
  const preset = ofTransformer(project, PRESET)
  if (preset !== null) return { options: { configFile }, what: configFile || PRESET, preset }
  return configFile === false ? null : { options: { configFile }, what: configFile }
}

// Metro's transform profiles, as `react-native bundle --unstable-transform-profile` takes them.
export const TRANSFORM_PROFILES = ['default', 'hermes-stable', 'hermes-canary']

// ownPlugins(dev) run after the config's on the project's own files (Fast Refresh). envFor(dev): the NODE_ENV
// and BABEL_ENV a target's Babel runs with.
export function projectBabel(cwd, project, fail, { sourceMaps = false, profile = false, ownPlugins = () => [], transformProfile = 'default', babelRCLookup = true, babelRuntime = true, keepPlugins = false, maxWorkers = null, fingerprinter = null, oneBuild = false, warm = false, eager = false, switches = () => [], envFor = null } = {}) {
  const config = babelConfigOf(cwd, project)
  if (config === null) return null
  const corePath = ofTransformer(project, '@babel/core')
  if (corePath === null) return config.what === PRESET ? null : fail(`${config.what} needs @babel/core installed in the project`)
  // Loaded here only when first needed, after the workers load their own.
  let core = null
  const loadCore = () => (core ??= project.load(corePath))
  // One-off builds without maps use the synchronous config path of their transforms too, while
  // still resolving each filename's overrides and .babelrc independently.
  const loadOptions = (options) => (oneBuild && !sourceMaps ? loadCore().loadOptionsSync(options) : loadCore().loadOptionsAsync(options))
  // In one build files don't change, so .babelrc lookups that find nothing can be skipped.
  const finds = oneBuild && babelRCLookup ? babelrcFinder() : null
  const targetOf = (platform, dev, inlineRequires) => {
    // Metro's caller. The profile is always named: @react-native/babel-preset 0.87+ takes none
    // as Hermes V1's, which leaves classes.
    const caller = { name: 'metro', bundler: 'metro', platform, inlinePlatform: true, unstable_transformProfile: transformProfile }
    // Plugins read it for release builds: react-native-worklets omits worklets' locations and maps.
    const processEnv = envFor?.(dev) ?? null
    const envName = processEnv?.BABEL_ENV ?? (dev ? 'development' : process.env.BABEL_ENV || 'production')
    // Where this process's env isn't the target's (rn-serve's release bundles), the config's plugins (which
    // module-resolver's aliases, mapped outside Babel, are of) are read under the target's, at once, so that no
    // other build's code runs meanwhile; a config with top-level await, which only loads asynchronously, under ours.
    const ownEnv = isOwnEnv(processEnv)
    const underEnv = (read) => {
      if (ownEnv) return read()
      const before = Object.fromEntries(Object.keys(processEnv).map((name) => [name, process.env[name]]))
      Object.assign(process.env, processEnv)
      try {
        return read()
      } finally {
        for (const [name, value] of Object.entries(before)) {
          if (value === undefined) delete process.env[name]
          else process.env[name] = value
        }
      }
    }
    const targetOptions = (given) => {
      if (ownEnv) return loadOptions(given)
      try {
        return Promise.resolve(underEnv(() => loadCore().loadOptionsSync(given)))
      } catch (error) {
        if (!/top-level await/u.test(error?.message ?? '')) throw error
        return loadOptions(given)
      }
    }
    // What Metro's transformer gives the preset: 0.78's reads the profile from these, not the caller.
    const presetOptions = { projectRoot: cwd, dev, platform, inlinePlatform: true, unstable_transformProfile: transformProfile, customTransformOptions: {}, disableImportExportTransform: false, enableBabelRuntime: babelRuntime }
    // sourceType unambiguous: a file without import or export is a script, as in Metro's transformer.
    const options = { cwd, root: cwd, ...config.options, ...(config.preset !== undefined && { presets: [[config.preset, presetOptions]] }), babelrc: babelRCLookup, caller, envName, sourceType: 'unambiguous' }
    const timed = profile ? newProfile() : null
    // Inline maps for esbuild, with no sourceRoot, which Metro ignores and esbuild would prefix
    // to every source. Without maps, Babel needn't read input maps.
    const maps = sourceMaps ? { sourceMaps: 'inline', sourceRoot: '' } : { inputSourceMap: false }
    const switched = switches(dev)
    const workerOptions = { ...options, compact: false, ...maps, ownPlugins: ownPlugins(dev), keepPlugins, inlineRequires, switches: switched, ...(processEnv !== null && { processEnv }) }
    const babel = babelWorkers(corePath, { ...workerOptions, fingerprinter, oneBuild }, timed, maxWorkers, { warm, eager })
    let switchedKeys = null
    return {
      profile: timed,
      babel,
      // The workers run Metro's inline-requires last.
      babelPlugins: async (filename) => {
        const plugins = pluginsByKey((await targetOptions({ ...options, filename, ...(finds?.(filename) === false && { babelrc: false }) }))?.plugins ?? [])
        if (switched.length > 0) {
          switchedKeys ??= underEnv(() => switchesOf(loadCore(), switched, { cwd, root: cwd, caller, envName }, { ...options, filename: join(cwd, 'index.js') }))
          for (const key of switchedKeys.off) plugins.delete(key)
          for (const { key, plugin } of switchedKeys.added) {
            if (plugins.has(key) || plugin !== null) plugins.set(key, { ...(plugins.get(key) ?? plugin.options), [FORCED]: true })
          }
        }
        return inlineRequires === null || inlineRequires.blockList.includes(filename) ? plugins : plugins.set('inline-requires', inlineRequires.options)
      },
      // For a cache of the workers' output (rn-serve's load-cache.js), which keys each file by these.
      ...(fingerprinter !== null && { workerOptions, fingerprint: babel.fingerprint, core: loadCore, configOptions: options }),
    }
  }
  // A target per inlineRequires too, as Metro caches a file's transform per transform options.
  const targets = new Map()
  return ({ platform, dev, inlineRequires = null }) => memo(targets, JSON.stringify([platform, dev, inlineRequires]), () => targetOf(platform, dev, inlineRequires))
}

// Whether to warm Babel's workers up front: react-native's Libraries has dozens of
// directories, a test fixture's stub one or two.
export function bigBuild({ locate }) {
  const manifest = locate('react-native/package.json')
  if (manifest === null) return false
  try {
    return readdirSync(join(dirname(manifest), 'Libraries')).length >= 20
  } catch {
    return false
  }
}

function pluginsByKey(plugins) {
  return new Map([...Map.groupBy(plugins, (plugin) => plugin.key)].map(([key, group]) => [key, group.length === 1 ? group[0].options : { instances: group.map((each) => each.options) }]))
}

export function locateThrough({ fromProject }, name, through = []) {
  let from = fromProject
  for (const step of through) {
    const found = tryResolve(from, name)
    if (found !== null) return found
    const path = tryResolve(from, step)
    if (path === null) return null
    from = createRequire(path)
  }
  return tryResolve(from, name)
}
