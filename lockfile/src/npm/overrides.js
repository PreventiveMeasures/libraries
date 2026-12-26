// The flat overrides of the project's package.json, as npm 11.6.4 and later apply them (Arborist's OverrideSet and
// Edge#spec). Nested ones are not read.

import { LockfileError, attempt, placed, quote } from '../error.js'
import { isName } from '../names.js'
import { isMapping } from '../shape.js'
import { bundlerIn } from './bundles.js'
import { readSpec } from './spec.js'
import { edgeAt, fromPath } from './tree.js'

const where = (key) => `overrides[${quote(key)}]`
const release = (npm) => npm.split('.').reduce((sum, part) => sum * 1000 + Number(part), 0)

// The rules in order; whether a link may pass them on, as npm 11.14 and later do at times; and whether what the
// project bundles is held to its own spec, as npm 11 holds it and npm 12 does not: either, where no npm is given.
export function readOverrides(value, semver, npm) {
  if (value === undefined) return { rules: [] }
  if (!isMapping(value)) throw new TypeError('overrides: expected the project\'s package.json overrides, a mapping')
  const rules = []
  for (const [key, spec] of Object.entries(value)) {
    if (key === '.') continue
    if (typeof spec !== 'string') throw new TypeError(`${where(key)}: expected a spec; nested overrides, which npm's releases apply otherwise, are not read`)
    const at = key.indexOf('@', 1)
    const name = at > 0 ? key.slice(0, at) : key
    if (!isName(name)) throw new TypeError(`${where(key)}: expected a package name, and a range after an "@"`)
    rules.push({ key, name, keySpec: (at > 0 ? key.slice(at + 1).trim() : '') || '*', value: spec || '*' })
  }
  if (rules.length === 0) return { rules }
  if (semver === undefined) throw new TypeError('overrides: npm tells which apply by versions, so they need checkVersions')
  if (typeof semver.intersects !== 'function') throw new TypeError('semver: expected the semver package, with intersects, which overrides need')
  if (npm !== undefined && release(npm) < 11006004) throw new TypeError(`overrides: npm ${npm} applies them otherwise than npm 11.6.4 and later, as read here`)
  // npm reads a range not loose, and fails on one it cannot.
  const bad = rules.find(({ keySpec }) => keySpec !== '*' && semver.validRange(keySpec, false) === null)
  if (bad !== undefined) throw new TypeError(`${where(bad.key)}: expected a range or a version after the name`)
  return { rules, forwards: npm === undefined || release(npm) >= 11014000, bundled: npm === undefined ? [false, true] : [release(npm) < 12000000] }
}

const intersects = (range, keySpec, semver) => attempt(() => semver.intersects(range, keySpec), () => {
  throw new LockfileError(`${quote(range)} is a range npm cannot compare with the override's ${quote(keySpec)}, and it fails`)
})

// By the edge's own spec; one with no range, such as a tag or a path, always meets the rule's.
function applies(rule, edge, semver) {
  if (rule.name !== edge.name) return false
  if (rule.keySpec === '*') return true
  const asked = readSpec(edge.name, edge.spec, fromPath(edge.from), semver)
  const requested = asked.type === 'alias' ? asked.sub : asked
  if (requested.type === 'git') return requested.range !== null && intersects(requested.range, rule.keySpec, semver)
  if (requested.type === 'registry' && requested.kind !== 'tag') return intersects(requested.fetchSpec, rule.keySpec, semver)
  return true
}

const LISTS = ['devDependencies', 'optionalDependencies', 'dependencies', 'peerDependencies']
const referenced = (node, name) => LISTS.map((list) => node[list]?.[name]).find(Boolean)

// `$name` is the root's spec of that name, else the asker's; undefined where neither has one, which npm fails on.
function overriddenSpec(edge, rule, root) {
  if (rule.value === '*') return edge.spec
  if (!rule.value.startsWith('$')) return rule.value
  const name = rule.value.slice(1)
  return referenced(root, name) ?? referenced(edge.from, name)
}

// The spec npm holds the edge to by one of its `overrides`, undefined for none.
export function overrideOf(edge, candidate) {
  if (candidate === undefined) return { spec: edge.spec }
  if (candidate.spec === undefined) throw new LockfileError(`the override ${quote(candidate.key)} asks for the spec of ${quote(candidate.value.slice(1))}, which neither the project nor what asks has, and npm fails on it`)
  return candidate
}

const ROOT = Symbol('the root\'s overrides')

// OverrideSet#getEdgeRule: the set's own rule, then the root's in order, and else the set itself.
function ruleOf(context, edge, rules, semver) {
  for (const rule of context === ROOT ? rules : [context, ...rules.filter((other) => other !== context)]) {
    if (applies(rule, edge, semver)) return rule
  }
  return context
}

// Each set npm may give each node; given two, npm 11.21 and later take the root's. `reached`: reached through no link.
function contextsOf(nodes, ruleFor, forwards) {
  const root = nodes.get('')
  const contexts = new Map([[root, new Set([ROOT])]])
  const queue = [root]
  const into = (node, added) => {
    if (node === root) return
    const set = contexts.get(node) ?? new Set()
    const size = set.size
    for (const context of added) set.add(context)
    if (set.size > 1) set.add(ROOT)
    if (set.size === size) return
    contexts.set(node, set)
    queue.push(node)
  }
  while (queue.length > 0) {
    const node = queue.pop()
    const own = [...contexts.get(node)]
    if (node.kind === 'link') {
      if (forwards) into(node.target, own)
      continue
    }
    for (const edge of node.edges.values()) if (edge.to !== undefined) into(edge.to, own.map((context) => ruleFor(context, edge)))
  }
  const reached = new Set([root])
  for (const node of reached) for (const edge of node.edges.values()) if (edge.to !== undefined && edge.to.kind !== 'link') reached.add(edge.to)
  return { contexts, reached }
}

// Gives each edge an override may apply to `overrides`: each rule npm may hold it to, with its spec, `bundled` where
// it is held to its own spec all the same, as what a dependency bundles is, and undefined where npm may hold it to
// its own. Sets of flat overrides never conflict (doOverrideSetsConflict).
export function applyOverrides(nodes, { rules, forwards, bundled }, semver) {
  if (rules.length === 0) return
  const root = nodes.get('')
  const bundlers = new Map()
  const waysOf = (to) => {
    if (!bundlers.has(to)) bundlers.set(to, to && bundlerIn(to))
    const bundler = bundlers.get(to)
    return bundler === root ? bundled : [bundler !== undefined]
  }
  const ruleFor = (context, edge) => placed(() => ruleOf(context, edge, rules, semver), edgeAt(edge))
  const { contexts, reached } = contextsOf(nodes, ruleFor, forwards)
  for (const node of nodes.values()) {
    if (node.kind === 'link') continue
    for (const edge of node.edges.values()) {
      const taken = new Set([...contexts.get(node) ?? []].map((context) => ruleFor(context, edge)))
      const held = rules.filter((rule) => taken.has(rule) && rule.name === edge.name)
      if (held.length === 0) continue
      edge.overrides = held.flatMap((rule) => waysOf(edge.to).map((way) => ({ ...rule, spec: overriddenSpec(edge, rule, root), bundled: way })))
      if (held.length < taken.size || !reached.has(node)) edge.overrides.push(undefined)
      if (node !== root) continue
      // Node#assertRootOverrides.
      const { spec, key } = placed(() => overrideOf(edge, edge.overrides[0]), edgeAt(edge))
      if (spec !== edge.spec && !spec.startsWith('$')) {
        throw new LockfileError(`${quote(edge.spec)} is overridden by ${quote(key)} as ${quote(spec)}, and npm refuses to override what the project asks for itself`, edgeAt(edge))
      }
    }
  }
}

// The spec npm writes for the edge in the tree for npm 6.
export function askedOf(edge) {
  if (edge.overrides === undefined) return edge.spec
  const specs = new Set(edge.overrides.map((candidate) => overrideOf(edge, candidate).spec))
  if (specs.size > 1) throw new LockfileError(`${quote(edge.spec)} is overridden as any of ${[...specs].map(quote).join(', ')}, by where npm reaches it from or by its release, which is not followed here`)
  return [...specs][0]
}
