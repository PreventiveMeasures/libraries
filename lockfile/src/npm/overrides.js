// The overrides of the project's package.json, which npm does not write into the lockfile, as npm 11.6.4 and later
// apply them (Arborist's OverrideSet and Edge): each rule a name, or a name and a range, and the spec npm asks for
// in place of a dependency of that name whose own spec meets the range. Nested ones are not read.

import { LockfileError, attempt, placed, quote } from '../error.js'
import { isName } from '../names.js'
import { isMapping } from '../shape.js'
import { readSpec } from './spec.js'
import { edgeAt, fromPath } from './tree.js'

// npm before 11.6.4 matches a rule by what an override made of the spec,
// and holds an edge to the override's spec alone; before 11.14 a link
// passes no overrides on.
const SINCE = [11, 6, 4]
const FORWARDS = [11, 14, 0]

const where = (key) => `overrides[${quote(key)}]`

const before = (npm, bound) => {
  const version = npm.split('.').map(Number)
  const index = version.findIndex((part, i) => part !== bound[i])
  return index !== -1 && version[index] < bound[index]
}

// Whether a link may pass the overrides on, of the npm given, if any.
export function checkOverridesNpm(npm) {
  if (npm === undefined) return true
  if (before(npm, SINCE)) throw new TypeError(`overrides: npm ${npm} applies them otherwise than npm ${SINCE.join('.')} and later, as read here`)
  return !before(npm, FORWARDS)
}

// The rules, in order; `.` at the top npm passes over.
export function readOverrides(value) {
  if (value === undefined) return []
  if (!isMapping(value)) throw new TypeError('overrides: expected the project\'s package.json overrides, a mapping')
  const rules = []
  for (const [key, spec] of Object.entries(value)) {
    if (key === '.') continue
    if (typeof spec !== 'string') throw new TypeError(`${where(key)}: expected a spec; nested overrides, which npm's releases apply otherwise, are not read`)
    // npm-package-arg's reading of the key, the range trimmed, `*` where none.
    const at = key.indexOf('@', 1)
    const name = at > 0 ? key.slice(0, at) : key
    if (!isName(name)) throw new TypeError(`${where(key)}: expected a package name, and a range after an "@"`)
    rules.push({ key, name, keySpec: (at > 0 ? key.slice(at + 1).trim() : '') || '*', value: spec || '*' })
  }
  return rules
}

// semver.intersects as npm calls it, not loose, which throws on a range it does not read so.
const intersects = (range, keySpec, semver) => attempt(() => semver.intersects(range, keySpec), () => {
  throw new LockfileError(`${quote(range)} is a range npm cannot compare with the override's ${quote(keySpec)}, and it fails`)
})

export function checkRules(rules, semver) {
  for (const { key, keySpec } of rules) {
    if (keySpec === '*') continue
    if (semver.validRange(keySpec, true) === null) throw new TypeError(`${where(key)}: expected a range or a version after the name`)
    attempt(() => semver.intersects(keySpec, '*'), () => {
      throw new TypeError(`${where(key)}: ${quote(keySpec)} is a range npm compares nothing with, and fails`)
    })
  }
}

// OverrideSet#getEdgeRule: by the spec as the manifest has it, any tag, path,
// tarball or repository without a range is met.
function applies(rule, edge, semver) {
  if (rule.name !== edge.name) return false
  if (rule.keySpec === '*') return true
  const asked = readSpec(edge.name, edge.spec, fromPath(edge.from), semver)
  const requested = asked.type === 'alias' ? asked.sub : asked
  if (requested.type === 'git') return requested.range !== null && intersects(requested.range, rule.keySpec, semver)
  if (requested.type === 'registry' && requested.kind !== 'tag') return intersects(requested.fetchSpec, rule.keySpec, semver)
  return true
}

// Of the root's lists, and else of what asks, the first to have it, as npm reads one, `''` passed over.
function referenced(node, name) {
  for (const list of ['devDependencies', 'optionalDependencies', 'dependencies', 'peerDependencies']) {
    const spec = node[list] !== undefined && Object.hasOwn(node[list], name) ? node[list][name] : undefined
    if (spec) return spec
  }
  return undefined
}

// Edge#spec: what an override asks for, a `$name` the root's own spec of that
// name, or else of what asks; `*` leaves the spec as it is. Undefined where
// neither has it, as npm fails as it reads the spec.
function overriddenSpec(edge, rule, root) {
  if (rule.value === '*') return edge.spec
  if (!rule.value.startsWith('$')) return rule.value
  const name = rule.value.slice(1)
  return referenced(root, name) ?? referenced(edge.from, name)
}

// What npm holds the edge to by one of its `overrides`: a spec, and the
// range it is the override of, if any.
export function overrideOf(edge, candidate) {
  if (candidate === undefined) return { spec: edge.spec, keySpec: undefined, key: undefined }
  const { key, keySpec, spec } = candidate
  if (spec === undefined) throw new LockfileError(`the override ${quote(key)} asks for the spec of ${quote(candidate.value.slice(1))}, which neither the project nor what asks has, and npm fails on it`)
  return { spec, keySpec, key }
}

// The project's set of overrides, which npm gives a node it reaches by no rule.
const ROOT = Symbol('the root\'s overrides')

// OverrideSet#getEdgeRule of a node's set, by `appliesTo` of a rule and an edge: its own rule first, then the root's in
// order, the first that applies, and else the set itself. npm compares the edge with no rule after, nor fails on one.
function ruleOf(context, edge, rules, appliesTo) {
  for (const rule of context === ROOT ? rules : [context, ...rules.filter((other) => other !== context)]) {
    if (appliesTo(rule, edge)) return rule
  }
  return context
}

// Every set npm may give each node, as it goes down edges from the root, an edge passing on the rule that applies
// to it or else its node's set, and of two sets npm 11.21 on takes the root's. From npm 11.14, a link passes its set
// on to what it leads to, at times. `reached` is what npm reaches through no link, which it gives a set whatever
// its release.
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
    for (const edge of node.edges.values()) {
      if (edge.to === undefined) continue
      into(edge.to, own.map((context) => ruleFor(context, edge)))
    }
  }
  const reached = new Set([root])
  for (const node of reached) for (const edge of node.edges.values()) if (edge.to !== undefined && edge.to.kind !== 'link') reached.add(edge.to)
  return { contexts, reached }
}

// Each edge a rule may apply to gets `overrides`, what npm may hold it to: a rule and the spec it gives, of each set
// npm may give its node, or undefined for the edge's own, of a set that gives none or a node npm may give none. Edge#spec
// applies the rule getEdgeRule gives where it is of the edge's name, the set's own among them, whose range the edge's
// spec need not meet. npm refuses an override of what the project asks for itself. `forwards`: whether a link may
// pass the overrides on.
//
// Edge#error holds an edge invalid too where its set and its target's conflict (doOverrideSetsConflict), which of
// flat overrides none do: each set is the root's or one of its rules, whose ruleset has the root's very rules, so
// haveConflictingRules finds none, from npm 11.6.4 to 11.21.0 alike.
export function applyOverrides(nodes, rules, semver, forwards) {
  if (rules.length === 0) return
  const root = nodes.get('')
  const known = new Map()
  const appliesTo = (rule, edge) => {
    if (!known.has(edge)) known.set(edge, new Map())
    const of = known.get(edge)
    if (!of.has(rule)) of.set(rule, applies(rule, edge, semver))
    return of.get(rule)
  }
  const ruleFor = (context, edge) => placed(() => ruleOf(context, edge, rules, appliesTo), edgeAt(edge))
  const { contexts, reached } = contextsOf(nodes, ruleFor, forwards)
  for (const node of nodes.values()) {
    if (node.kind === 'link') continue
    for (const edge of node.edges.values()) {
      const taken = new Set([...contexts.get(node) ?? []].map((context) => ruleFor(context, edge)))
      const held = rules.filter((rule) => taken.has(rule) && rule.name === edge.name)
      if (held.length === 0) continue
      edge.overrides = held.map((rule) => ({ ...rule, spec: overriddenSpec(edge, rule, root) }))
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

// What npm writes the edge asks for: its spec as an override makes it.
export function askedOf(edge) {
  if (edge.overrides === undefined) return edge.spec
  const specs = new Set(edge.overrides.map((candidate) => overrideOf(edge, candidate).spec))
  if (specs.size > 1) throw new LockfileError(`${quote(edge.spec)} is overridden as any of ${[...specs].map(quote).join(', ')}, by where npm reaches it from or by its release, which is not followed here`)
  return [...specs][0]
}
