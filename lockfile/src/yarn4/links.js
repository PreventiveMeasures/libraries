// yarn 4 rewrites a dependency before lookup: root resolutions, catalogs, plugin-compat's patches, then binding
// to its parent. Resolutions and catalogs are not in the lockfile, so they come as options.

import { LockfileError, at, quote } from '../error.js'
import { entries, mapping, optional, text } from '../shape.js'
import { bind, bindToRoot, normalizeRange } from './descriptors.js'
import { checkIdent, encode } from './structs.js'

// plugin-compat patches these whatever the range.
const COMPAT = new Set(['fsevents', 'resolve', 'typescript'])

// @yarnpkg/parsers' parseResolution, which takes no glob.
const SPECIFIER = '((?:@[^/@]+\\/)?[^/@]+)(?:@([^/]+))?'
const PATTERN = new RegExp(`^(?:${SPECIFIER}\\/)?${SPECIFIER}$`, 'u')

export const readRules = optional((value, where) => entries(value, where).map(([pattern, reference, here]) => {
  const m = PATTERN.exec(pattern)
  if (m === null || /^\*{1,2}\//u.test(pattern)) throw new LockfileError(`${quote(pattern)} is not a resolution yarn reads`, here)
  const from = m[1] === undefined ? undefined : { name: checkIdent(m[1], here), range: m[2] }
  return { from, name: checkIdent(m[3], here), range: m[4], reference: text(reference, here), where: here }
}))

const readCatalog = optional((value, where) => mapping(value, where, (range, here, name) => {
  checkIdent(name, here)
  return text(range, here)
}))

export const readCatalogs = (catalog, catalogs) => ({
  catalog: readCatalog(catalog, 'catalog'),
  named: catalogs === undefined ? undefined : mapping(catalogs, 'catalogs', readCatalog),
})

// The core plugin's reduceDependency: the first rule whose normalized names and ranges match.
function applyRules(name, range, parent, context) {
  if (context.rules === undefined) return range
  const reference = parent.resolution.slice(parent.name.length + 1)
  for (const rule of context.rules) {
    if (rule.from !== undefined && (rule.from.name !== parent.name || normalizeRange(rule.from.range ?? reference, context.semver) !== reference)) continue
    if (rule.name !== name || normalizeRange(rule.range ?? range, context.semver) !== range) continue
    return bindToRoot(rule.reference, context, rule.where)
  }
  return range
}

function applyCatalog(name, range, context, where) {
  const { catalogs } = context
  const named = range.slice('catalog:'.length) || undefined
  const which = named === undefined ? 'the default catalog' : `the catalog ${quote(named)}`
  if (catalogs.catalog === undefined && catalogs.named === undefined) throw new LockfileError(`${quote(range)} asks for ${which}, which only the catalogs may say`, where)
  const catalog = named === undefined ? catalogs.catalog : catalogs.named?.[named]
  if (catalog === undefined || !Object.hasOwn(catalog, name)) throw new LockfileError(`${quote(name)} is not in ${which}`, where)
  return bindToRoot(catalog[name], context, where)
}

function targetOf(name, asked, parent, context, where) {
  let range = applyRules(name, asked, parent, context)
  if (range.startsWith('catalog:')) range = applyCatalog(name, range, context, where)
  if (COMPAT.has(name)) range = `patch:${encode(`${name}@${range}`)}#optional!builtin<compat/${name}>`
  const target = `${name}@${bind(range, parent.resolution, where)}`
  if (target in context.packages) return target
  const hint = context.rules === undefined ? ': the root\'s resolutions may rewrite it, as only they would say' : ''
  throw new LockfileError(`${quote(`${name}@${asked}`)} leads to ${quote(target)}, which is no key of the lockfile${hint}`, where)
}

// Replaces each dependency's range with the key it leads to.
export function linkDependencies(list, context) {
  for (const { pkg, where } of list) {
    const here = at(where, 'dependencies')
    for (const [name, range] of Object.entries(pkg.dependencies)) pkg.dependencies[name] = targetOf(name, range, pkg, context, at(here, name))
  }
}
