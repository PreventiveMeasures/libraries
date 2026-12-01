// pnpm's read-package hook, less a pnpmfile's readPackage (refused elsewhere) and Yarn's compatibility
// database: run on every package, and on each project's package.json before it is held to its importer

import { intersects, satisfies, validRange } from '@preventive/upstream/semver.js'
import { relative } from '@preventive/vfs/path.js'
import { DeptreeError, quote } from '../error.js'
import { checkNesting } from '../manifest.js'
import { createMatcher } from '../matcher.js'
import { extend, extensionsOf, inRange } from './extensions.js'

const KINDS = ['dependencies', 'optionalDependencies', 'devDependencies']

// pnpm's isIntersectingRange.
const meets = (range, spec) => !range || spec === range || (validRange(spec) !== null && validRange(range) !== null && intersects(spec, range))

// pnpm 10's pickMostSpecificVersionOverride, with its own comparator and sort:
// the order it leaves overrides in is the one pnpm takes the first of.
const mostSpecific10 = (overrides) => overrides.sort((a, b) => (meets(b.target.range ?? '', a.target.range ?? '') ? -1 : 1))[0]

// pnpm's selectorRangeCovers, undefined where it takes semver's arithmetic:
// two ranges that are not the same text.
function covers(broad = '', narrow = '') {
  const [wide, small] = [broad.trim(), narrow.trim()]
  if (wide === '' || wide === small) return true
  if (small === '' || validRange(wide) === null || validRange(small) === null) return false
  return undefined
}
const and = (a, b) => (a === false || b === false ? false : a === undefined || b === undefined ? undefined : true)
const selectorCovers = (broad, narrow) => and(covers(broad.parent?.range, narrow.parent?.range), covers(broad.target.range, narrow.target.range))
const narrower = (a, b) => and(selectorCovers(b, a), selectorCovers(a, b) === undefined ? undefined : !selectorCovers(a, b))

// pnpm 11's and 12's, as from 11.28.13 and 12.22: the first that no other is
// narrower than, whatever their order.
function mostSpecific(overrides, where, major) {
  if (major < 11) return mostSpecific10(overrides)
  if (overrides.length <= 1) return overrides[0]
  for (const candidate of overrides) {
    const others = new Set(overrides.filter((other) => other !== candidate).map((other) => narrower(other, candidate)))
    if (others.has(true)) continue
    if (!others.has(undefined)) return candidate
    if (new Set(overrides.map(({ spec }) => spec)).size > 1) {
      throw new DeptreeError(`which of the overrides ${overrides.map(({ selector }) => quote(selector)).join(', ')} pnpm ${major} takes turns on how their ranges nest, which is not followed here`, where)
    }
    return candidate
  }
  return undefined
}

const isPeerRange = (spec) => validRange(spec) !== null || spec.includes('workspace:') || spec.includes('catalog:')

function localSpec({ protocol, dir: to }, dir) {
  const path = relative(dir, to) || '.'
  return protocol === '' && !path.startsWith('.') ? `./${path}` : `${protocol}${path}`
}

function checkFields(manifest, where) {
  for (const kind of [...KINDS, 'peerDependencies']) {
    const deps = manifest[kind]
    if (deps === undefined) continue
    if (deps === null || typeof deps !== 'object' || Array.isArray(deps) || Object.values(deps).some((spec) => typeof spec !== 'string')) {
      throw new DeptreeError('expected a mapping of names to specifiers', `${where}.${kind}`)
    }
  }
}

// The hook's `dir` is a project's directory, which directory overrides are
// written relative to; undefined for a package.
export function createHook({ overrides, extensions = [], ignored, major = 10 }) {
  const byName = (list) => Map.groupBy(list, ({ target }) => target.name)
  const withParent = overrides.filter(({ parent }) => parent !== undefined)
  const generic = byName(overrides.filter(({ parent, converge }) => parent === undefined && !converge))
  const converging = new Map(overrides.filter(({ converge }) => converge).map(({ target, spec }) => [target.name, spec]))
  const isIgnored = createMatcher(ignored)
  return (manifest, where, { dir } = {}) => {
    checkFields(manifest, where)
    const copy = structuredClone(checkNesting(manifest, where))
    extend(copy, extensionsOf(extensions, copy, where))
    if (overrides.length > 0) {
      const scoped = byName(withParent.filter(({ parent }) => parent.name === copy.name && (!parent.range || inRange(copy.version, parent.range, where, 'an override'))))
      const pick = (list, spec) => mostSpecific((list ?? []).filter(({ target }) => meets(target.range, spec)), where, major)
      const override = (deps, peers) => {
        const given = peers ?? deps
        for (const [name, spec] of Object.entries(given)) {
          const chosen = pick(scoped.get(name), spec) ?? pick(generic.get(name), spec)
          const version = converging.get(name)
          if (chosen === undefined) {
            if (version !== undefined && validRange(spec, { loose: true }) !== null && satisfies(version, spec, { loose: true })) given[name] = version
            continue
          }
          if (chosen.spec === '-') {
            delete given[name]
            if (peers !== undefined && major >= 11) delete copy.peerDependenciesMeta?.[name]
            continue
          }
          const { local } = chosen
          const wanted = dir !== undefined && local !== undefined && (major >= 11 || local.protocol !== '') ? localSpec(local, dir) : chosen.spec
          if (peers === undefined || !isPeerRange(wanted)) deps[name] = wanted
          else peers[name] = wanted
        }
      }
      for (const kind of KINDS) if (copy[kind] !== undefined) override(copy[kind])
      if (copy.peerDependencies !== undefined) override(copy.dependencies ??= {}, copy.peerDependencies)
    }
    for (const name of Object.keys(copy.optionalDependencies ?? {})) {
      if (!isIgnored(name)) continue
      delete copy.optionalDependencies[name]
      delete copy.dependencies?.[name]
    }
    return copy
  }
}
