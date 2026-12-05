// yarn 4 rewrites a dependency before lookup: root resolutions, catalogs, plugin-compat's patches, then binding
// to its parent. Resolutions and catalogs are not in the lockfile, so they come as options.

import { LockfileError, at, quote } from '../error.js'
import { entries, mapping, optional, text } from '../shape.js'
import { bind, normalizeRange } from './descriptors.js'
import { checkIdent, encode } from './structs.js'

// plugin-compat patches these whatever the range.
const COMPAT = new Set(['fsevents', 'resolve', 'typescript'])

// @yarnpkg/parsers' parseResolution, which takes no glob.
const SPECIFIER = '((?:@[^/@]+\\/)?[^/@]+)(?:@([^/]+))?'
const PATTERN = new RegExp(`^(?:${SPECIFIER}\\/)?${SPECIFIER}$`, 'u')

export function readRules(value, where) {
  if (value === undefined) return undefined
  return entries(value, where).map(([pattern, reference, here]) => {
    const m = PATTERN.exec(pattern)
    if (m === null || /^\*{1,2}\//u.test(pattern)) throw new LockfileError(`${quote(pattern)} is not a resolution yarn reads`, here)
    const from = m[1] === undefined ? undefined : { name: checkIdent(m[1], here), range: m[2] }
    return { from, name: checkIdent(m[3], here), range: m[4], reference: text(reference, here), where: here }
  })
}

const readCatalog = optional((value, where) => mapping(value, where, (range, here, name) => {
  checkIdent(name, here)
  return text(range, here)
}))

export const readCatalogs = (catalog, catalogs) => ({
  catalog: readCatalog(catalog, 'catalog'),
  named: optional((value, where) => mapping(value, where, readCatalog))(catalogs, 'catalogs'),
})

// The core plugin's reduceDependency: the first rule whose normalized names and ranges match.
function applyRules(rules, dependency, parent, { root, semver }) {
  for (const rule of rules) {
    if (rule.from !== undefined) {
      if (rule.from.name !== parent.name) continue
      const reference = parent.resolution.slice(parent.name.length + 1)
      if (normalizeRange(rule.from.range ?? reference, semver) !== reference) continue
    }
    if (rule.name !== dependency.name || normalizeRange(rule.range ?? dependency.range, semver) !== dependency.range) continue
    return bind(normalizeRange(rule.reference, semver), root, rule.where)
  }
  return dependency.range
}

function applyCatalog(dependency, { catalogs, root, semver }, where) {
  const name = dependency.range.slice('catalog:'.length) || undefined
  const which = name === undefined ? 'the default catalog' : `the catalog ${quote(name)}`
  if (catalogs.catalog === undefined && catalogs.named === undefined) throw new LockfileError(`${quote(dependency.range)} asks for ${which}, which only the catalogs may say`, where)
  const catalog = name === undefined ? catalogs.catalog : catalogs.named?.[name]
  if (catalog === undefined || !Object.hasOwn(catalog, dependency.name)) throw new LockfileError(`${quote(dependency.name)} is not in ${which}`, where)
  return bind(normalizeRange(catalog[dependency.name], semver), root, where)
}

function targetOf(dependency, parent, context, where) {
  let { range } = dependency
  if (context.rules !== undefined) range = applyRules(context.rules, dependency, parent, context)
  if (range.startsWith('catalog:')) range = applyCatalog({ ...dependency, range }, context, where)
  if (COMPAT.has(dependency.name)) range = `patch:${encode(`${dependency.name}@${range}`)}#optional!builtin<compat/${dependency.name}>`
  const target = `${dependency.name}@${bind(range, parent.resolution, where)}`
  if (target in context.packages) return target
  const hint = context.rules === undefined ? ': the root\'s resolutions may rewrite it, as only they would say' : ''
  throw new LockfileError(`${quote(`${dependency.name}@${dependency.range}`)} leads to ${quote(target)}, which is no key of the lockfile${hint}`, where)
}

// Replaces each dependency's range with the key it leads to.
export function linkDependencies(list, context) {
  for (const { pkg, where } of list) {
    const here = at(where, 'dependencies')
    for (const [name, range] of Object.entries(pkg.dependencies)) pkg.dependencies[name] = targetOf({ name, range }, pkg, context, at(here, name))
  }
}
