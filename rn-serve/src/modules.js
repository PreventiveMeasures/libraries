// Ported from Metro's baseJSBundle and wrapModule (MIT, Copyright (c) Meta Platforms, Inc. and affiliates).

import { dirname, resolve } from 'node:path'

import { EMPTY, TOP_LEVEL_THIS, newState, posixRelative } from '@preventive/rn/src/build-host.js'
import { ANY, TS_AS_JS, importWarnings, isOptional, loadCached, loweredOf, notResolved, supportedOf, withDefaults } from '@preventive/rn/src/bundle.js'
import { realMessage } from '@preventive/rn/src/esbuild-names.js'
import { jsval } from '@preventive/rn/src/jsval.js'
import { GLOBAL } from '@preventive/rn/src/serializer.js'
import { sourcePath, sourceUrl } from '@preventive/rn/src/source-map.js'
import { assetDataKept, keptOf } from './bundler.js'
import { memo } from './fingerprint.js'
import { concatMapsJson, indexPieces, pieceOf } from './mappings.js'
import { resolutionOf } from './resolution.js'

const FACTORY = 'function (global, _$$_REQUIRE, _$$_IMPORT_DEFAULT, _$$_IMPORT_ALL, module, exports, _dependencyMap)'
const OUTFILE = 'rn-serve.module.js'
const lineCount = (text) => text.split('\n').length - 1
const nameOf = (projectRoot, key) => (key === EMPTY ? EMPTY : posixRelative(projectRoot, key))
// A wrapped script's or module's map pieces: its code between the wrapper's first and last lines.
const wrapped = ({ lines, piece }) => [{ lines: 1, piece: null }, { lines, piece }, { lines: 1, piece: null }]

// `ids` (key => id) persist across builds. `runtime`: metro-runtime's require.js; `injected`: rn's own modules,
// run after those run first, resolved as the entry's imports.
export function createModuleBundler(options) {
  const { runtime, injected = [], ids = new Map(), builds = new Map() } = options
  const idOf = (key) => memo(ids, key, () => ids.size)
  // With `esm`, Babel leaves import and export to esbuild, which makes each module CommonJS, but `commonJs`'s.
  // `known`: what each module of the last build came to (moduleOf()).
  const run = { ...withDefaults(options), injected, builds, idOf, scriptBuilds: new Map(), known: new Map(), assetData: assetDataKept }
  const resolution = resolutionOf(run)
  // The build's resolver, the same while what it looked up holds.
  let resolver = null
  run.resolution = (...args) => (resolver = resolution(...args))
  const supported = loweredOf(run).catch(() => ({})).then((lowered) => ({ ...supportedOf(run.babel, lowered), 'dynamic-import': false }))
  return {
    // `changes`: a watcher's since the build before ({ path, event }), null for a full build. `at`: a dev
    // bundler's version of the build.
    async rebuild(onProgress = null, changes = null, at = null) {
      const read = new Set()
      try {
        const state = newState({ ...run, changes, at }, read)
        return await graphOf({ ...run, onProgress, supported: await supported, changes, at, resolver }, state, [runtime, ...run.polyfills])
      } catch (error) {
        throw Object.assign(new Error(error?.message ?? String(error)), { errors: errorsOf(error, null), files: [...read] })
      }
    },
    dispose: async () => {},
  }
}

async function graphOf(run, state, scripts) {
  const { projectRoot, entry, idOf } = run
  const entryPath = resolve(projectRoot, entry)
  state.read.add(entryPath)
  let entryKey
  try {
    entryKey = run.host.realpath(entryPath)
  } catch {
    throw Object.assign(new Error('no entry'), { errors: [{ text: `Could not resolve "${entry}"`, location: null }] })
  }
  const pending = new Map()
  let queued = []
  const errors = []
  let done = 0
  state.esModules = new Map()
  // Located in the module where they have no location.
  const fail = (key) => (error) => {
    errors.push(...errorsOf(error, key === EMPTY ? null : { file: nameOf(projectRoot, key), line: 1, column: 0, lineText: '' }))
    return null
  }
  // Progress as Metro tells it: those built of those found.
  const build = (found) => {
    const building = moduleOf(run, state, found, visit).catch(fail(found.key)).finally(() => run.onProgress?.(++done, pending.size))
    pending.set(found.key, building)
    queued.push(building)
  }
  const visit = (first) => {
    // Grows as it is iterated, by the imports of each module as the last build had it.
    const reached = [first]
    for (const found of reached) {
      if (pending.has(found.key)) continue
      const known = found.key === entryKey ? null : knownOf(run, state, found)
      if (known === null) {
        build(found)
        continue
      }
      done++
      pending.set(found.key, known.record)
      for (const each of known.found) reached.push(each)
    }
  }
  // Await each newly found module once, not the entire graph again at each depth.
  const visited = async (found) => {
    for (const each of found) visit(each)
    while (queued.length > 0) {
      const batch = queued
      queued = []
      await Promise.all(batch)
    }
  }
  const scriptsBuilt = Promise.all(scripts.map((path) => scriptOf(run, state, path).catch(fail(path))))
  await visited([{ key: entryKey, kind: 'file' }])
  const fromEntry = (specifiers) => specifiers.map((specifier) => state.resolveBefore(entryKey, specifier)).filter((found) => found !== null)
  // Those the entry's graph has, as Metro runs no others.
  const runFirst = fromEntry(state.before).filter(({ key }) => pending.has(key))
  const injected = fromEntry(run.injected).map((found) => ({ ...found, importer: entryKey }))
  await visited(injected)
  const before = [...runFirst, ...injected]
  // rn.config.json's restrictions, each other module's told where it is imported; not of rn's own (runtime, injected).
  const taken = [{ kind: 'file', key: entryKey }, ...run.polyfills.map((path) => state.fileOf(path))]
  errors.push(...taken.flatMap((found) => state.forbidden(found)).map((text) => ({ text, location: null })))
  const built = await scriptsBuilt
  if (errors.length > 0) throw Object.assign(new Error(`Build failed with ${errors.length} error(s)`), { errors })
  const modules = new Map((await Promise.all(pending.values())).map((record) => [record.id, record]))
  for (const key of run.known.keys()) if (!pending.has(key)) run.known.delete(key)
  const runs = [...before.map(({ key }) => key), entryKey].map(idOf)
  const bundled = serialize(run.prelude, built, modules, runs)
  // `scripts`, which no update can define anew, as they are.
  const warnings = importWarnings(run, state.esModules, state.graph, false)
  const result = { modules, entryId: idOf(entryKey), scripts: built.map(({ text }) => text).join(''), assets: state.assets(), files: [...state.read], warnings, bundled }
  return withBundled(result, bundled)
}

// Made when first asked for, not as each build is done: an edit's update has its modules alone. mapWith(options) is
// concatMapsJson()'s; index(), indexPieces()'s.
export const withBundled = (object, bundled) => Object.defineProperties(object, { js: { get: bundled.js, enumerable: true }, map: { get: bundled.map, enumerable: true }, mapWith: { value: bundled.mapWith, enumerable: true } })
const once = (make) => {
  let made = null
  return () => (made ??= make())
}
const bundledOf = (js, pieces) => ({ js: once(js), map: once(() => concatMapsJson(pieces())), mapWith: (options) => concatMapsJson(pieces(), options), index: () => indexPieces(pieces()) })

// A module alone, as an update names it.
export const moduleBundled = (record) => bundledOf(() => defineCall(record), () => wrapped(record))

// A file's module as the last build had it, of a build after a watcher's changes: where they left the file's load
// (keptOf()) and the resolver as they were, so is all it comes to. Its imports are checked again where there are
// restrictions, as the package.json files that reads are the build's too.
function knownOf(run, state, { key, kind, importer = key }) {
  if (kind !== 'file' || importer !== key) return null
  const known = run.known.get(key)
  if (known === undefined || known.resolver !== run.resolver || keptOf(run, key) !== known.source) return null
  if (run.restrict !== null && known.found.some((found) => state.forbidden(found).length > 0)) return null
  state.read.add(key)
  run.store?.note('memory')
  if (known.graph !== undefined) state.graph.set(key, known.graph)
  if (known.source.pluginData?.module !== undefined) state.esModules.set(key, known.source.pluginData.module)
  return known
}

async function loaded(run, state, path) {
  state.read.add(path)
  const kept = keptOf(run, path)
  if (kept !== undefined) run.store?.note('memory')
  const source = kept ?? (await loadCached({ ...run, sourcemap: true }, path, run.host.readFile(path)))
  if (source.errors !== undefined) throw Object.assign(new Error('load'), { errors: source.errors })
  if (source.pluginData?.module !== undefined) state.esModules?.set(path, source.pluginData.module)
  return source
}

async function moduleOf(run, state, { key, kind, importer = key }, visit) {
  const { idOf } = run
  const source = kind === 'file' ? await loaded(run, state, key) : { contents: kind === 'asset' ? state.assetSource(key) : '', loader: 'js' }
  const resolveAll = ({ imports }) => imports.map(({ specifier, kind: how }) => ({ specifier, how, found: state.resolveImport(importer, specifier, how, source.pluginData) }))
  let built = await buildOf(run, key, source)
  let resolved = resolveAll(built)
  // An import of nothing, not known to be optional: built again, esbuild telling whether it is.
  if (resolved.some(({ specifier, how, found }) => found === null && !built.optional.has(specifier) && !isOptional({ path: specifier, kind: how, pluginData: source.pluginData }))) {
    built = await buildOf(run, key, source, new Set(resolved.filter(({ found }) => found !== null).map(({ specifier }) => specifier)))
    resolved = resolveAll(built)
  }
  const restricted = resolved.flatMap(({ found }) => state.forbidden(found))
  if (restricted.length > 0) throw Object.assign(new Error('restricted'), { errors: restricted.map((text) => ({ text })) })
  const deps = []
  // By specifier, in a Map: a specifier `__proto__` set on an object would set its prototype.
  const indices = new Map()
  for (const { specifier, found } of resolved) {
    if (found === null || indices.has(specifier)) continue
    visit(found)
    indices.set(specifier, deps.length)
    deps.push(found)
  }
  const record = recordOf(run, key, built, deps.map((found) => idOf(found.key)), Object.fromEntries(indices))
  if (kind === 'file' && importer === key) run.known.set(key, { resolver: run.resolver, source, found: deps, graph: state.graph.get(key), record })
  return record
}

// The build before's record where its build, id, deps and their indices are the same, so that serialize()
// defines each module once: an edit's build has new records for its modules alone.
const RECORDS = new WeakMap()
function recordOf(run, key, built, deps, indices) {
  const id = run.idOf(key)
  const at = JSON.stringify(indices)
  const kept = RECORDS.get(built)
  if (kept !== undefined && kept.at === at && kept.record.id === id && kept.record.deps.length === deps.length && kept.record.deps.every((each, i) => each === deps[i])) return kept.record
  const record = { id, name: nameOf(run.projectRoot, key), deps, factory: factoryOf(built.code, indices), lines: built.lines, piece: built.piece }
  RECORDS.set(built, { at, record })
  return record
}

// With `resolvable`, the other imports go to esbuild, which fails on each but in a try block; those it leaves
// are `optional`.
async function buildOf(run, key, source, resolvable = null) {
  const kept = run.builds.get(key)
  if (resolvable === null && kept?.contents === source.contents && kept.loader === source.loader) return kept.built
  const anew = () => buildAnew(run, key, source, resolvable)
  const parts = [key, source.loader, run.define, run.minify, run.supported, run.projectRoot, resolvable === null ? null : [...resolvable].toSorted()]
  const made = run.store === null ? await anew() : await run.store.build(parts, source.contents, anew)
  const built = { ...made, optional: new Set(resolvable === null ? [] : made.imports.map(({ specifier }) => specifier).filter((specifier) => !resolvable.has(specifier))) }
  run.builds.set(key, { contents: source.contents, loader: source.loader, built })
  return built
}

async function buildAnew({ esbuild, projectRoot, define, minify, supported, babel }, key, source, resolvable) {
  // Absolute, as esbuild takes stdin's file from its resolveDir. Not .mjs or .mts: esbuild takes those for
  // Node's ES modules, an import of one getting the whole module.exports, not Babel's (Metro's) exports.default.
  const sourcefile = key === EMPTY ? EMPTY : key.replace(/\.m([jt])s$/u, '.m$1s.$1s')
  // A JSON file wrapped as Metro does, `module.exports =` it: esbuild would build it as an entry with no exports.
  const { contents, loader } = source.loader === 'json' ? { contents: (await esbuild.transform(source.contents, { loader: 'json', format: 'cjs', sourcefile, logLevel: 'silent' })).code, loader: 'js' } : source
  const options = { bundle: true, write: false, format: 'cjs', platform: 'neutral', absWorkingDir: projectRoot, outfile: resolve(projectRoot, OUTFILE), metafile: true, sourcemap: 'external', define: { ...TOP_LEVEL_THIS, ...define }, minify, keepNames: !minify, supported, logLevel: 'silent', ...(babel !== null && { tsconfigRaw: TS_AS_JS }) }
  const stdin = { contents, loader, sourcefile, resolveDir: key === EMPTY ? projectRoot : dirname(key) }
  // Its messages and map name the file as it is named, where esbuild named it `sourcefile` (with no map before it).
  const isSourcefile = (file) => resolve(projectRoot, file) === sourcefile
  const result = await esbuild.build({ ...options, stdin, ...(resolvable === null ? { external: ['*'] } : { plugins: [checking(resolvable, projectRoot, source.pluginData)] }) }).catch((error) => {
    for (const { location } of sourcefile === key ? [] : (error.errors ?? [])) if (location !== null && isSourcefile(location.file)) location.file = nameOf(projectRoot, key)
    if (Array.isArray(error.errors)) error.errors = error.errors.map(realMessage)
    throw error
  })
  const text = (ext) => result.outputFiles.find(({ path }) => path.endsWith(ext)).text
  const importsOf = (files) => Object.values(files).flatMap(({ imports }) => imports).filter(({ external }) => external)
  // An input lists each import TypeScript drops, of types alone, which esbuild leaves unresolved; the output, none.
  const kept = new Set(importsOf(result.metafile.outputs).map(({ path }) => path))
  const imports = importsOf(result.metafile.inputs).filter(({ path, kind }) => kind !== 'import-statement' || kept.has(path)).map(({ path, kind }) => ({ specifier: path, kind }))
  const code = text('.js')
  const map = JSON.parse(text('.map'))
  if (sourcefile !== key) map.sources = map.sources.map((each) => (isSourcefile(sourcePath(each)) ? each.slice(0, key.length - sourcefile.length) : each))
  return { code, piece: pieceOf(map), lines: lineCount(code), imports }
}

const checking = (resolvable, projectRoot, pluginData) => ({
  name: 'metro-module',
  setup(build) {
    build.onResolve({ filter: ANY }, ({ path, kind }) => (resolvable.has(path) || isOptional({ path, kind, pluginData }) ? { path, external: true } : undefined))
    build.onLoad({ filter: ANY }, ({ path }) => notResolved(projectRoot, path))
  },
})

// The factory: its first line has the module's `use strict` and a `require` taking each specifier to its
// module's id in the dependency map; then the module's code, each line and column kept: the directive
// blanked with spaces, and a hashbang, which esbuild keeps and is no JS inside a function, emptied.
const STRICT = '"use strict";'
function factoryOf(code, indices) {
  const strict = code.startsWith(STRICT)
  const body = strict ? ' '.repeat(STRICT.length) + code.slice(STRICT.length) : code.startsWith('#!') ? code.slice(code.indexOf('\n')) : code
  const require = `var _$$_AT = ${jsval(indices)}; var require = function (name) { if (!Object.prototype.hasOwnProperty.call(_$$_AT, name)) { var error = new Error("Cannot find module '" + name + "'"); error.code = "MODULE_NOT_FOUND"; throw error } return _$$_REQUIRE(_dependencyMap[_$$_AT[name]], name) };`
  return `${FACTORY} {${strict ? STRICT : ''}${require}\n${body}}`
}

// `__d(...)`, as Metro defines a module; with `inverse`, as an update does.
export const defineCall = (record, inverse) => `__d(${record.factory},${record.id},${jsval(record.deps)},${jsval(record.name)}${inverse === undefined ? '' : `,${jsval(inverse)}`});\n`

// A polyfill or metro-runtime's require: a script given the global object, as Metro wraps one.
async function scriptOf(run, state, path) {
  const source = await loaded(run, state, path)
  const kept = run.scriptBuilds.get(path)
  if (kept?.contents === source.contents && kept.loader === source.loader) return kept.built
  const sourcefile = posixRelative(run.projectRoot, path)
  const { code, map: text } = await run.esbuild.transform(source.contents, { loader: source.loader, sourcefile, sourcemap: 'external', define: run.define, minify: run.minify, supported: run.supported, logLevel: 'silent' })
  const map = JSON.parse(text)
  // Where build() writes its file's path as a URL, transform() writes it as it is.
  map.sources = map.sources.map((each) => (each === sourcefile ? sourceUrl(each) : each))
  const built = { text: `(function (global) {\n${code}})(${GLOBAL});\n`, lines: lineCount(code), piece: pieceOf(map) }
  run.scriptBuilds.set(path, { contents: source.contents, loader: source.loader, built })
  return built
}

// Once a record, as recordOf() keeps records across builds.
const DEFINED = new WeakMap()
const definedOf = (record) => memo(DEFINED, record, () => defineCall(record))

// Modules by id: the same bundle whatever order they were built in.
function serialize(prelude, scripts, modules, runs) {
  const ordered = once(() => [...modules.values()].toSorted((a, b) => a.id - b.id))
  const head = prelude === null ? [] : [`${prelude}\n`]
  return bundledOf(
    () => [...head, ...scripts.map(({ text }) => text), ...ordered().map((record) => definedOf(record)), runs.map((id) => `__r(${id});\n`).join('')].join(''),
    once(() => [...head.map((text) => ({ lines: lineCount(text), piece: null })), ...scripts.flatMap(wrapped), ...ordered().flatMap(wrapped), { lines: runs.length, piece: null }]),
  )
}

const errorsOf = (error, location) => (Array.isArray(error?.errors) ? error.errors.map((each) => ({ ...each, location: each.location ?? location })) : [{ text: error?.message ?? String(error), location }])
