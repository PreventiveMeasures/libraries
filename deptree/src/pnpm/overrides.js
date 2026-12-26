// Overrides as pnpm's parseOverrides reads them, held by a frozen install only to the lockfile's. pnpm 11 reads
// `name@` and an exact version as converging: a dependency whose range takes it gets it, where none is chosen.

import { compareVersions, valid } from '@preventive/upstream/semver.js'
import { join } from '@preventive/vfs/path.js'
import { DeptreeError, quote } from '../error.js'
import { own } from '../manifest.js'
import { wildcard } from '../matcher.js'

// From validate-npm-package-name 5, by which pnpm reads a selector's name.
const SCOPED = /^(?:@([^/]+?)\/)?([^/]+?)$/u
export function validForOldPackages(name) {
  if (name === '' || name.startsWith('.') || name.startsWith('_') || name.trim() !== name) return false
  if (['node_modules', 'favicon.ico'].includes(name.toLowerCase())) return false
  if (encodeURIComponent(name) === name) return true
  const m = SCOPED.exec(name)
  return m !== null && encodeURIComponent(m[1]) === m[1] && encodeURIComponent(m[2]) === m[2]
}

// @pnpm/parse-wanted-dependency.
export function parseWanted(raw) {
  const at = raw.indexOf('@', 1)
  const name = at === -1 ? raw : raw.slice(0, at)
  return validForOldPackages(name) ? { name, range: at === -1 ? undefined : raw.slice(at + 1) } : undefined
}

// pnpm's DELIMITER_REGEX: `foo@>1` is one package, `bar@2>foo@1` two.
const DELIMITER = /[^ @|]>/u

// One side of a selector as pnpm 12 reads it from 12.17: a `*` in its name is any text, and a kind at
// its end, but after an `@`, is the one the dependency is of.
const KIND = /^(.*[^@]):(prod|optional|peer)$/su
const KINDS = { prod: 'dependencies', optional: 'optionalDependencies', peer: 'peerDependencies' }
function parsePattern(raw) {
  const [, selector, kind] = KIND.exec(raw) ?? [undefined, raw]
  const parsed = parseWanted(selector)
  if (parsed === undefined || parsed.range?.includes(':')) return undefined
  return { ...parsed, ...(kind === undefined ? {} : { kind: KINDS[kind] }), ...(parsed.name.includes('*') ? { matches: wildcard(parsed.name) } : {}) }
}

export function parseSelector(selector, where, patterns = false, trims = false) {
  const split = selector.search(DELIMITER)
  const parsed = selector.isWellFormed() ? (split === -1 ? [selector] : [selector.slice(0, split + 1), selector.slice(split + 2)]).map((raw) => (trims ? raw.trim() : raw)).map((side) => (patterns ? parsePattern(side) : parseWanted(side))) : [undefined]
  if (parsed.includes(undefined) || (parsed.length === 2 && parsed[0].kind !== undefined)) throw new DeptreeError(`pnpm cannot parse the selector ${quote(selector)}`, where)
  return parsed.length === 1 ? { target: parsed[0] } : { parent: parsed[0], target: parsed[1] }
}

// Whether one side of a selector is for the package `name`.
export const selects = ({ name, matches }, given) => (matches === undefined ? given === name : typeof given === 'string' && matches(given))

export function replaceReferences(overrides, manifest, where) {
  const deps = { ...manifest.devDependencies, ...manifest.dependencies, ...manifest.optionalDependencies }
  const replaced = Object.create(null)
  for (const [selector, spec] of Object.entries(overrides)) {
    if (typeof spec !== 'string') throw new DeptreeError(`expected a string for ${quote(selector)}`, where)
    if (!spec.startsWith('$')) { replaced[selector] = spec; continue }
    const found = own(deps, spec.slice(1))
    if (typeof found !== 'string' || found === '') throw new DeptreeError(`${quote(spec)} names no dependency of the root package.json`, where)
    replaced[selector] = found
  }
  return replaced
}

const CATALOG = 'catalog:'

export const catalogOf = (spec) => (spec.startsWith(CATALOG) ? spec.slice(CATALOG.length).trim() || 'default' : undefined)

export const catalogEntry = (catalogs, catalog, name) => own(own(catalogs, catalog), name)

// @pnpm/catalogs.resolver's resolveFromCatalog.
function fromCatalog(catalogs, spec, name, where, major) {
  const catalog = catalogOf(spec)
  if (catalog === undefined) return spec
  const found = catalogEntry(catalogs, catalog, name)
  const refused = found === undefined ? `catalog ${quote(catalog)} has no entry for ${quote(name)}`
    : found.startsWith(CATALOG) ? `the entry for ${quote(name)} in catalog ${quote(catalog)} is itself a catalog reference`
    : ['link', 'file', ...(major >= 11 ? [] : ['workspace'])].includes(found.split(':')[0]) ? `the entry for ${quote(name)} in catalog ${quote(catalog)} uses a protocol pnpm refuses in a catalog`
    : undefined
  if (refused !== undefined) throw new DeptreeError(`pnpm cannot resolve a catalog in the overrides: ${refused}`, where)
  return found
}

export const BARE_PATH = /^(?:[./]|~\/)/u

// As pnpm's local resolver reads a specifier.
export function localOf(spec, where) {
  const protocol = ['file:', 'link:'].find((prefix) => spec.startsWith(prefix)) ?? (BARE_PATH.test(spec) ? '' : undefined)
  if (protocol === undefined) return undefined
  const path = spec.slice(protocol.length).replace(/\/+$/u, '')
  const dir = /^(?:[/\\]|~[/\\]|[A-Za-z]:)/u.test(path) || path.includes('\\') ? '..' : join('.', path)
  if (dir === '..' || dir.startsWith('../')) throw new DeptreeError(`${quote(spec)} is not a directory under the lockfile's, which is not supported`, where)
  return { protocol, dir }
}

// A `workspace:` path to a directory under the lockfile's, which pnpm from 11.28.7 and 12.15 reads from there as it
// does a `link:` one, and before from the project it is written into.
function workspacePathOf(spec) {
  if (!spec.startsWith('workspace:.') || spec.includes('\\')) return undefined
  const dir = join('.', spec.slice('workspace:'.length).replace(/\/+$/u, ''))
  return dir === '..' || dir.startsWith('../') ? undefined : { protocol: 'workspace:', dir }
}

export function listOverrides(overrides, catalogs, major = 10, pnpm = `${major}.0.0`) {
  const readsWorkspace = compareVersions(pnpm, major === 11 ? '11.28.7' : '12.15.0') >= 0
  const patterns = compareVersions(pnpm, '12.17.0') >= 0
  // Each side of the `>` too; the lockfile has the selector as trimmed at its ends alone.
  const trims = compareVersions(pnpm, major === 11 ? '11.28.0' : '12.7.0') >= 0
  const seen = new Set()
  return Object.entries(overrides ?? {}).map(([raw, given]) => {
    const where = `overrides[${quote(raw)}]`
    const selector = trims ? raw.trim() : raw
    if (seen.has(selector)) throw new DeptreeError(`${quote(selector)} is another selector's too, once pnpm trims them`, where)
    seen.add(selector)
    const { parent, target } = parseSelector(selector, where, patterns, trims)
    // pnpm 12 has since made one override of each entry of the catalog the name takes.
    if (target.matches !== undefined && catalogOf(given) !== undefined) throw new DeptreeError('an override of a wildcard to a catalog is not supported', where)
    const spec = fromCatalog(catalogs, given, target.name, where, major)
    if (major < 11 || (target.range !== '' && parent?.range !== '')) return { selector, parent, target, spec, local: localOf(spec, where) ?? (readsWorkspace ? workspacePathOf(spec) : undefined) }
    if (parent !== undefined) throw new DeptreeError('an empty range with a parent is refused by pnpm 11', where)
    if (target.matches !== undefined || target.kind !== undefined) throw new DeptreeError('an empty range with a wildcard or a kind of dependency is refused by pnpm 12', where)
    if (valid(spec) === null) throw new DeptreeError(`${quote(spec)} is not the exact version pnpm 11 holds a converging override to`, where)
    return { selector, target, spec, converge: true }
  })
}
