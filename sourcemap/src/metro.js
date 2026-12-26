import { edgeList, indexFiles, languageOf, resolveSpecifier } from './files.js'
import { fileWithin, lineStarts, positionOf, segmentsOf } from './map.js'
import { scanSpecifiers } from './scan.js'

// A Metro bundle, read with no parser: Metro writes each module on lines of its own, starting `__d(` (behind the
// bundle's global prefix, if any), and appends the define call's params as JSON, `},id[,dependencies[,name]])`: the
// dependencies the ids its resolver picked, or, to carry lazy imports' `paths`, an object keyed by position.

const START = /^[\w$]*__d\(/gmu

const isParams = ([id, dependencies, name, ...rest]) => (typeof id === 'number' || typeof id === 'string')
  && (dependencies === undefined || typeof dependencies === 'object') && (name === undefined || typeof name === 'string') && rest.length === 0

// The longest run of JSON params the line ends with, back to the factory's
// closing brace. Each run starts with an id, so code before it is passed by
// at a glance rather than by a parse that throws.
function paramsOf(line) {
  const end = /\);?\s*$/u.exec(line)?.index
  let found = null
  let at = end === undefined ? -1 : line.lastIndexOf('},', end)
  while (at >= 0 && /[\d"]/u.test(line[at + 2])) {
    let params
    try {
      params = JSON.parse(`[${line.slice(at + 2, end)}]`)
    } catch {
      break
    }
    if (!isParams(params)) break
    found = params
    at = at > 0 ? line.lastIndexOf('},', at - 1) : -1
  }
  return found
}

// With unstable_inlineDependencyMap, each id stands in the factory's code
// instead, padded to the width of what it replaced, as the argument to its
// require-shaped parameters: called, or spread, `...r(5  )`, but no method
// `x.r(5)` or `this.#r(5)`; or to the loader an import() calls, along with
// the last parameter's paths, `r(6  )(5  ,d.paths)`.
function inlinedIds(text) {
  const names = /^[^(]*\(\s*(?:function\s*[\w$]*\s*)?\(([^)]*)\)/u.exec(text)?.[1].split(',').slice(1).map((name) => name.trim().replaceAll('$', '\\$'))
  if (!names?.length) return []
  const id = '(\\d+|"(?:[^"\\\\]|\\\\.)*")\\s*'
  const calls = text.matchAll(new RegExp(`(?<=[^\\w$.#]|\\.\\.\\.)(?:${names.slice(0, 3).join('|')})\\(${id}[,)]|\\(${id},\\s*${names.at(-1)}\\.paths\\b`, 'gu'))
  return [...new Set([...calls].map((call) => JSON.parse(call[1] ?? call[2])))]
}

function dependencyIds(list, text) {
  if (Array.isArray(list)) return list
  const ids = Object.entries(list ?? {}).filter(([key]) => /^\d+$/u.test(key)).map(([, id]) => id)
  return ids.length > 0 ? ids : inlinedIds(text)
}

// A module with no code mapped to its file (JSON, a bare re-export) has
// the file between its neighbours': Metro lists a file a module, in order.
function fillGaps(list, map) {
  const index = new Map(map.files.map((file, i) => [file, i]))
  const known = list.flatMap((module, k) => (module.file ? [{ k, at: index.get(module.file) }] : []))
  for (let i = 0; i < (known[0]?.k ?? 0); i++) list[i].file = map.files[known[0].at - known[0].k + i] ?? null
  for (const [n, { k, at }] of known.entries()) {
    const next = known[n + 1]
    if (next && next.at - at !== next.k - k) continue
    for (let i = k + 1; i < (next?.k ?? list.length); i++) list[i].file = map.files[at + i - k] ?? null
  }
}

function fromBundle(code, map) {
  const begins = [...code.matchAll(START)].map((match) => match.index)
  if (begins.length === 0) return null
  const starts = lineStarts(code)
  const lineAt = (line) => code.slice(starts[line], starts[line + 1])
  const list = []
  for (const [k, begin] of begins.entries()) {
    // Back from the next module's start, past the run statements after the
    // last one.
    const [first] = positionOf(starts, begin)
    let [line] = positionOf(starts, (begins[k + 1] ?? code.length) - 1)
    let params = paramsOf(lineAt(line))
    while (!params && line > first) params = paramsOf(lineAt(--line))
    if (!params) throw new Error(`bundleEdges: the Metro module at line ${first + 1} ends in no define params`)
    const end = starts[line + 1] ?? code.length
    list.push({ id: params[0], file: fileWithin(map, starts, begin, end), dependencies: dependencyIds(params[1], code.slice(begin, end)) })
  }
  fillGaps(list, map)
  const modules = new Map(list.map((module) => [module.id, module]))
  const { edges, link } = edgeList()
  for (const { file: from, dependencies } of list) {
    for (const id of dependencies) link(from, modules.get(id)?.file, 'dependency')
  }
  return edges
}

const isScript = (file) => file.path !== null && !['json', null].includes(languageOf(file.path))
const isAsset = (file) => file.path !== null && languageOf(file.path) === null

// What React Native's and Expo's configurations of Metro have an asset require to register itself.
const REGISTRIES = new Set(['react-native/src/asset-registry.js', '@react-native/assets-registry/registry.js', 'react-native/Libraries/Image/AssetRegistry.js'])

// Where other code required it before any asset, the walk reached it then; else right after the first asset, where
// one of any other name is looked for.
function registryOf(files) {
  const next = files[files.findIndex(isAsset) + 1]
  const known = files.filter((file) => file.package && REGISTRIES.has(`${file.package.name}/${file.package.path}`))
  return known.length === 0 || known.includes(next) ? next : known[0]
}

const JSX_MODULES = new Map([['jsxRuntime', 'react/jsx-runtime'], ['jsxDevRuntime', 'react/jsx-dev-runtime']])

// The modules Babel's binding `name` stands for: `_classCallCheck2` a helper an ES module imports, `_classCallCheck`
// one a CommonJS module requires, or Babel's module transform; the `_callSuper` it writes in place, along with
// `_isNativeReflectConstruct`, calls two it imports. `bundled`: the helpers the map has; React's `_currentValue2` is none.
function helpersOf(name, bundled) {
  const [, helper, digits] = /^_([A-Za-z]+)(\d*)$/u.exec(name) ?? []
  if (JSX_MODULES.has(helper)) return [helper]
  if (helper === 'callSuper' && digits === '') return ['getPrototypeOf', 'possibleConstructorReturn']
  if (!bundled.has(helper) || helper === 'isNativeReflectConstruct') return []
  return digits === '' ? [helper] : [helper, 'interopRequireDefault']
}

// Not one a prebuilt file declares for itself, or names at all: a method of its own, `this._get()`.
function helperRequests(map) {
  const { sources, names, nameList } = segmentsOf(map)
  const bundled = new Set(map.files.flatMap(({ package: of }) => (of?.name === '@babel/runtime' ? /^helpers\/(\w+)\.js$/u.exec(of.path)?.[1] ?? [] : [])))
  const helpers = new Map()
  const shapes = new Map()
  const bindings = map.files.map(() => new Set())
  for (let k = 0; k < names.length; k++) {
    if (names[k] < 0 || sources[k] < 0) continue
    if (!shapes.has(names[k])) shapes.set(names[k], helpersOf(nameList[names[k]], bundled).length > 0)
    if (shapes.get(names[k])) bindings[sources[k]].add(nameList[names[k]])
  }
  for (const [i, named] of bindings.entries()) {
    if (named.size === 0) continue
    const file = map.files[i]
    const content = file.content ?? ''
    const declared = new Set(content.matchAll(/(?:function|var|let|const)\s+(_[A-Za-z]+)\b/gu).map((match) => match[1]))
    const isOwn = (name) => declared.has(name.replace(/\d+$/u, '')) || new RegExp(`(?<![\\w$])${name}(?![\\w$])`, 'u').test(content)
    const modules = [...named].filter((name) => !isOwn(name)).flatMap((name) => helpersOf(name, bundled))
    if (modules.length > 0) helpers.set(file, modules.map((module) => JSX_MODULES.get(module) ?? `@babel/runtime/helpers/${module}`))
  }
  return helpers
}

// Where no index file is, a package's entry is the first of its files, in the walk's order, that no request names
// outright: lodash, reached after lodash/debounce and the files that one requires. So a request is resolved first with
// no entry guessed, and again with one only where that found no file.
function resolverFor(requests, index) {
  const first = new Map()
  for (const [from, specifiers] of requests) {
    const targets = first.get(from) ?? first.set(from, new Map()).get(from)
    for (const specifier of specifiers) targets.set(specifier, resolveSpecifier(index, from, specifier, () => null))
  }
  const reached = new Set(first.values().flatMap((targets) => targets.values().map((target) => target.to)))
  const entry = (_, root) => index.byRoot.get(root).find((file) => !reached.has(file)) ?? index.byRoot.get(root)[0]
  return (from, specifier) => {
    const target = first.get(from)?.get(specifier)
    return target?.to ? target : resolveSpecifier(index, from, specifier, entry)
  }
}

const isPrelude = (file) => /(?:^|\/)__prelude__$/u.test(file.source ?? '')
const isRuntime = (file, path) => file?.package?.name === 'metro-runtime' && file.package.path === path
const isModuleSystem = (file) => isRuntime(file, 'src/polyfills/require.js')

function fromMap(map) {
  // Metro's prelude; in a map composed with Hermes', which compiles the
  // prelude to nothing, its module system, written right after it.
  if (!map.files.some(isPrelude) && !isModuleSystem(map.files[0])) return null
  // Sources carried empty are sources still; Metro's own alone say nothing.
  if (!map.files.some((file) => file.content !== null && !isPrelude(file) && !isModuleSystem(file))) throw new Error('bundleEdges: the Metro map carries no sourcesContent, which its edges are read from; pass the bundle as `code`')
  const index = indexFiles(map.files)
  // An import() also imports Metro's asyncRequire.
  const registry = registryOf(map.files)
  const asyncRequire = map.files.find((file) => isRuntime(file, 'src/modules/asyncRequire.js'))
  const scanned = new Map(map.files.filter((file) => file.content !== null && isScript(file)).map((from) => [from, scanSpecifiers(from.content)]))
  const helpers = helperRequests(map)
  const named = [...scanned].map(([from, found]) => [from, found.flatMap(({ specifier }) => (specifier === null ? [] : [specifier]))])
  const resolve = resolverFor([...named, ...helpers], index)
  const { edges, add, link } = edgeList()
  for (const from of map.files) {
    if (isAsset(from)) link(from, registry, 'dependency')
    for (const { kind, specifier } of scanned.get(from) ?? []) {
      const target = specifier === null ? { to: null } : resolve(from, specifier)
      if (target.to !== from) add(from, `${kind}\0${JSON.stringify(specifier)}`, { from, kind, specifier, ...target })
      if (kind === 'dynamic-import') link(from, asyncRequire, 'dependency')
    }
    for (const specifier of helpers.get(from) ?? []) link(from, resolve(from, specifier).to, 'dependency')
  }
  return edges
}

// Null for a map or bundle not Metro's.
export const metroEdges = (map, code) => (code == null ? fromMap(map) : fromBundle(code, map))

export function bundleEdges(map, code) {
  const edges = metroEdges(map, code)
  if (!edges) throw new Error(`bundleEdges: not a Metro ${code == null ? 'map' : 'bundle'}; edges-lite.js reads only those, edges.js reads others`)
  return { edges }
}
