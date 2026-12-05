// What each dependency leads to, found as yarn 4 finds it: the root's resolutions, then a catalog, then the
// patches of yarn's compat plugin, rewrite what is asked for, which the resolver for it then binds to what asks.
// What the lockfile alone does not say, the options do.

import { LockfileError, at, quote } from '../error.js'
import { entries, record, string, text } from '../shape.js'
import { bind, normalizeRange } from './descriptors.js'
import { checkIdent, makeRange } from './structs.js'

// plugin-compat patches these, from any range, wherever they are asked for.
const COMPAT = new Set(['fsevents', 'resolve', 'typescript'])

// @yarnpkg/parsers' parseResolution, which takes no glob.
const SPECIFIER = '((?:@[^/@]+\\/)?[^/@]+)(?:@([^/]+))?'
const PATTERN = new RegExp(`^(?:${SPECIFIER}\\/)?${SPECIFIER}$`, 'u')

export function readRules(value, where) {
  if (value === undefined) return undefined
  return entries(record(value, where), where).map(([pattern, reference, here]) => {
    const m = PATTERN.exec(pattern)
    if (m === null || /^\*{1,2}\//u.test(pattern)) throw new LockfileError(`${quote(pattern)} is not a resolution yarn reads`, here)
    const from = m[1] === undefined ? undefined : { name: checkIdent(m[1], here), range: m[2] }
    return { pattern, from, name: checkIdent(m[3], here), range: m[4], reference: text(reference, here), where: here }
  })
}

function readCatalog(value, where) {
  record(value, where)
  for (const [name, range, here] of entries(value, where)) {
    checkIdent(name, here)
    text(range, here)
  }
  return value
}

export function readCatalogs(catalog, catalogs) {
  const named = catalogs === undefined ? undefined : Object.fromEntries(entries(record(catalogs, 'catalogs'), 'catalogs').map(([name, value, here]) => [name, readCatalog(value, here)]))
  return { catalog: catalog === undefined ? undefined : readCatalog(catalog, 'catalog'), named }
}

// The core plugin's reduceDependency: the first rule whose names and ranges,
// normalized, match the dependency and what asks for it.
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
  return bind(normalizeRange(string(catalog[dependency.name], where), semver), root, where)
}

function targetOf(dependency, parent, context, where) {
  let { range } = dependency
  if (context.rules !== undefined) range = applyRules(context.rules, dependency, parent, context)
  if (range.startsWith('catalog:')) range = applyCatalog({ ...dependency, range }, context, where)
  if (COMPAT.has(dependency.name)) range = makeRange({ protocol: 'patch:', source: `${dependency.name}@${range}`, selector: `optional!builtin<compat/${dependency.name}>`, params: null })
  const target = `${dependency.name}@${bind(range, parent.resolution, where)}`
  if (target in context.packages) return target
  const hint = context.rules === undefined ? ': the root\'s resolutions may rewrite it, as only they would say' : ''
  throw new LockfileError(`${quote(`${dependency.name}@${dependency.range}`)} leads to ${quote(target)}, which is no key of the lockfile${hint}`, where)
}

// Each package's dependencies, by alias, from the range it asks for to the
// key of what that leads to.
export function linkDependencies(packages, context) {
  for (const pkg of new Set(Object.values(packages))) {
    const where = at(at('', pkg.descriptors[0]), 'dependencies')
    for (const [name, range] of Object.entries(pkg.dependencies)) pkg.dependencies[name] = targetOf({ name, range }, pkg, { ...context, packages }, at(where, name))
  }
}
