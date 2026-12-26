// yarn's resolution-map.js. yarn gives what a resolution resolves to to any
// request of that name and version: each must be one the resolution matches,
// or one that asks for that very source itself.

import { LockfileError, at, quote } from '../error.js'
import { KINDS } from '../graph.js'
import { orEmpty } from '../shape.js'
import { accepts, close, step } from '../glob.js'
import { WHERE } from './importers.js'
import { checkLists, differing, isRange } from './packages.js'

// yarn asks for a workspace's dependencies via `workspace-aggregator-<uuid>`.
const AGGREGATOR = 'workspace-aggregator-00000000-0000-0000-0000-000000000000'

// Whether yarn takes `version` for what a pattern asks for. Without semver, it
// is known of that very version alone, and of what is no range.
function takes({ range, alias }, version, semver) {
  const wanted = alias?.range ?? range
  if (wanted === '' || wanted === version || !isRange(wanted, semver)) return true
  return semver !== undefined && semver.satisfies(version, wanted)
}

function askedOf(packages, patterns, explained, semver) {
  const known = new Map(patterns.map((pattern) => [pattern.key, pattern]))
  return {
    // Whether a pattern asks for what a rule gives it too.
    alike: (key) => {
      const pattern = known.get(key)
      if (pattern === undefined || !takes(pattern, packages[key].version, semver)) return false
      const mixed = explained.get(packages[key])
      return mixed === undefined || mixed.sources.has(key)
    },
    // yarn matches a source, an alias or a tag to no package it has resolved,
    // but for a directory, and so reads its dependencies at each request.
    anew: (key) => {
      const pattern = known.get(key)
      return pattern !== undefined && pattern.source !== 'file' && !isRange(pattern.range, semver)
    },
  }
}

// yarn asks for a resolution's own pattern from the root, where no other
// rewrites it. A range may be given a source of its version there.
function checkOwn(rules, packages, explained, semver) {
  for (const { pattern, range, where } of rules) {
    const mixed = explained.get(packages[pattern])
    if (mixed === undefined || mixed.sources.has(pattern) || (!mixed.apart && isRange(range, semver))) continue
    throw new LockfileError(`${quote(pattern)} is given what the resolution ${quote(mixed.rule.path)} resolves to, which yarn applies to no resolution's own`, where)
  }
}

// yarn writes one entry for a pattern, so cannot give it one thing where a
// rule rewrites it to another pattern and another where none does. For what a
// workspace's version answers it writes none, and the range is not known here:
// two requests for a workspace may be of one pattern.
function marking(refuse, plain, alike) {
  const rewritten = new Map()
  const answers = new Map()
  return (node, kind, alias, rule) => {
    const target = node[kind][alias]
    if (target.startsWith('link:')) {
      const answer = rule?.target ?? target
      const earlier = answers.get(target) ?? answer
      if (earlier !== answer) throw refuse(node, kind, alias, `leads to both ${quote(earlier)} and ${quote(answer)}, by where resolutions apply, and yarn gives both one of them where they are asked for by one range`)
      answers.set(target, answer)
      return
    }
    const unwritten = rule === undefined || rule.pattern === target
    const other = unwritten ? rewritten.get(target) : plain.has(target) ? rule : undefined
    if (other !== undefined && !alike(target)) throw refuse(node, kind, alias, `is asked for both where the resolution ${quote(other.path)} applies and where none does, and yarn writes one entry for both`)
    if (unwritten) plain.add(target)
    else rewritten.set(target, rule)
  }
}

// Each request, on each path yarn may make it by, leads where the first rule
// to match resolves it.
function checkApplied(packages, patterns, { importers, workspaces, rules, aggregated }, explained, semver) {
  const tests = rules.map((rule) => rule.tests)
  const consume = (masks, name) => name.split('/').reduce((states, segment) => states.map((mask, i) => step(tests[i], mask, segment)), masks)
  const { alike, anew } = askedOf(packages, patterns, explained, semver)
  const refuse = (node, kind, alias, detail) => {
    const place = node.patterns === undefined ? at(WHERE, Object.keys(importers).find((dir) => importers[dir] === node)) : at('', node.patterns[0])
    return new LockfileError(`${quote(node[kind][alias])} ${detail}`, at(at(place, kind), alias))
  }
  const seen = new Map()
  const queue = []
  const plain = new Set()
  const mark = marking(refuse, plain, alike)
  // yarn reads a package's dependencies once, from the first request of it
  // it resolves, and none from a request a rule rewrites.
  let first = new Set()
  const enqueue = (target, masks) => {
    const node = target.startsWith('link:') ? importers[target.slice(5)] : packages[target]
    if (first.has(node) && !anew(target)) return
    const states = seen.get(node) ?? new Set()
    const id = masks.join()
    if (states.has(id)) return
    seen.set(node, states.add(id))
    queue.push([node, masks])
  }
  const root = importers['.']
  const initial = tests.map((item) => close(item, 1))
  const aggregator = consume(initial, AGGREGATOR)
  const own = new Map()
  const linked = []
  const gives = (rule, entry) => packages[rule.target] === entry || explained.get(entry)?.sources.has(rule.target)
  const request = (node, kind, alias, masks) => {
    const target = node[kind][alias]
    const next = consume(masks, alias)
    const entry = packages[target]
    const mixed = explained.get(entry)
    const by = mixed === undefined ? '' : `the resolution ${quote(mixed.rule.path)} resolves to`
    // A workspace root's own, but for a workspace's name, are asked for again
    // through the aggregator, where resolutions apply, and the last wins.
    const direct = node === root && (!aggregated || workspaces.has(alias))
    const path = node === root && !direct ? consume(aggregator, alias) : next
    const rule = rules.find((item, i) => item.name === alias && accepts(tests[i], path[i]))
    if (direct) {
      // yarn applies no resolution to the root's own, nor says so where one
      // would apply, and installs the two by the order it resolves them in;
      // the root may ask for what the resolution names itself.
      if (mixed !== undefined && !mixed.sources.has(target)) throw refuse(node, kind, alias, `is given what ${by}, which yarn applies to no dependency of the root's own`)
      if (rule !== undefined && !gives(rule, entry)) throw refuse(node, kind, alias, `is not given ${quote(rule.pattern)} as the resolution ${quote(rule.path)} says, which yarn ignores for the root's own dependencies`)
      mark(node, kind, alias, undefined)
      return enqueue(target, next)
    }
    // With no entry for it, the lockfile cannot say that a resolution gives a
    // workspace's own dependency something else than the workspace answering it.
    const unsaid = node.patterns === undefined && target.startsWith('link:')
    if (rule !== undefined && !unsaid && !gives(rule, entry)) throw refuse(node, kind, alias, `is not given ${quote(rule.pattern)}, which the resolution ${quote(rule.path)} resolves it to`)
    if (mixed !== undefined && !mixed.sources.has(target) && !mixed.sources.has(rule?.target)) throw refuse(node, kind, alias, `is given what ${by}, which yarn does not apply to it here`)
    mark(node, kind, alias, rule)
    if (node === root && rule !== undefined) own.set(target, rule)
    if (rule === undefined) enqueue(target, next)
    else if (unsaid || mixed?.apart) linked.push([node[kind], alias, rule.target])
  }
  const drain = () => {
    while (queue.length > 0) {
      const [node, masks] = queue.pop()
      for (const kind of KINDS) for (const alias of Object.keys(orEmpty(node[kind]))) request(node, kind, alias, masks)
    }
  }
  // yarn resolves each resolution's own pattern from the root first.
  for (const item of rules) {
    if (!(item.pattern in packages)) continue
    plain.add(item.pattern)
    enqueue(item.pattern, consume(initial, item.name))
  }
  drain()
  first = new Set(seen.keys())
  for (const kind of KINDS) for (const alias of Object.keys(root[kind])) request(root, kind, alias, initial)
  for (const [name, { dir }] of workspaces) enqueue(`link:${dir}`, consume(aggregator, name))
  drain()
  for (const [targets, alias, target] of linked) targets[alias] = target
  return { plain, own }
}

// yarn takes an entry whose version a range of it does not satisfy as
// outdated, where no resolution applies, or where it asks before one does: an
// alias it holds to no range, and writes otherwise only where one applies.
function checkRanges(packages, patterns, applied, semver, manifests) {
  for (const pattern of patterns) {
    const { key, range, source, alias } = pattern
    const rule = applied?.own.get(key)
    if (source !== 'registry' || (rule === undefined ? applied?.plain.has(key) === false : alias !== undefined)) continue
    const { version } = packages[key]
    if (takes(pattern, version, semver)) continue
    let why = manifests ? 'and no resolution gives it' : 'which only a resolution may excuse, as the manifests would say'
    if (rule !== undefined) why = `which the root asks for before the resolution ${quote(rule.path)} applies, so yarn takes it as outdated`
    throw new LockfileError(`${version} does not satisfy ${quote(alias?.range ?? range)}, ${why}`, at('', key))
  }
}

// yarn writes a request a resolution gives a workspace, or a `link:`, as an
// entry of its version and dependencies, resolving nothing, but links it. The
// `link:` itself it writes as 0.0.0 where that is not its version.
function standsIn(pkg, packages, project, where) {
  const workspace = project?.workspaces.get(pkg.name)
  if (workspace === undefined) return project?.rules.find((item) => item.name === pkg.name && item.range.startsWith('link:') && differing(pkg, packages[item.target]) === undefined)
  const rule = project.rules.find((item) => item.target === `link:${workspace.dir}`)
  if (rule === undefined) return undefined
  const of = `than the workspace ${quote(workspace.dir)}, which the resolution ${quote(rule.path)} gives it`
  if (pkg.version !== workspace.version) throw new LockfileError(`another version ${of}, ${workspace.version}`, at(where, 'version'))
  // Both read as requests are, a workspace's linked.
  checkLists(pkg, project.importers[workspace.dir], of, where)
  return rule
}

export function checkResolutions({ packages, patterns, mixed }, project, semver) {
  const explained = new Map()
  for (const { pkg, registry, sources, own = [], refusal } of mixed) {
    const where = at('', pkg.patterns[0])
    if (sources.length === 0) {
      const rule = standsIn(pkg, packages, project, where)
      if (rule === undefined) throw refusal ?? new LockfileError(`${quote(registry)} asks for the registry, and resolves to nothing, ${project === undefined ? 'which only a resolution to a workspace or a link: may, as the manifests would say' : 'as for a directory'}`, where)
      explained.set(pkg, { sources: new Set([rule.target]), rule, apart: true })
      continue
    }
    if (project === undefined) throw refusal ?? new LockfileError(`${quote(registry)} asks for the registry, and is given what ${quote(sources[0])} names, which only a resolution may, as the manifests would say`, where)
    const names = [sources, own].find((keys) => project.rules.some((item) => keys.includes(item.pattern)))
    const rule = project.rules.find((item) => names?.includes(item.pattern))
    if (rule === undefined) throw refusal ?? new LockfileError(`${quote(registry)} asks for the registry, and is given what ${quote(sources[0])} names, which no resolution does`, where)
    explained.set(pkg, { sources: new Set(names), rule })
  }
  if (project !== undefined) checkOwn(project.rules, packages, explained, semver)
  const applied = project !== undefined && project.rules.length > 0 ? checkApplied(packages, patterns, project, explained, semver) : undefined
  if (semver !== undefined) checkRanges(packages, patterns, applied, semver, project !== undefined)
  for (const [pkg, { apart }] of explained) if (apart) delete packages[pkg.patterns[0]]
}
