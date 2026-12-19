// pnpm's next_format/read: the snapshot each reference and peer leads to, by
// the scope a walk from the importers reaches it in. pnpm's orders break ties.

import { compareCodePoints } from '../order.js'
import { refToKey, splitName } from './key.js'
import { sameWith } from './next-packages.js'

// pnpm's order of names.
const partsOf = (name) => (name.startsWith('@') ? [name.slice(1, name.indexOf('/')), name.slice(name.indexOf('/') + 1)] : ['', name])
function compareNames(a, b) {
  const [[scopeA, bareA], [scopeB, bareB]] = [partsOf(a), partsOf(b)]
  return compareCodePoints(scopeA, scopeB) || compareCodePoints(bareA, bareB)
}

const resolveKey = (version, alias) => (version.startsWith('link:') ? undefined : refToKey(version, alias))
const bindingsOf = (entry) => [...entry.own, ...entry.below]

const namesBinding = (wanted, binding) => wanted.version === binding.version
  && (wanted.with === undefined || (binding.with === undefined ? wanted.with.size === 0 : sameWith(binding.with, wanted.with)))

const sameTarget = (name, a, b) => a.version === b.version
  || (!a.version.startsWith('link:') && !b.version.startsWith('link:') && refToKey(a.version, name) === refToKey(b.version, name))

function createGraph(packages, importers) {
  const graph = { keys: [], names: [], infos: [], entries: [], byPackage: new Map(), importers }
  for (const [key, { info, snapshots }] of packages) {
    graph.byPackage.set(key, [graph.keys.length, snapshots.length])
    for (const entry of snapshots) {
      graph.keys.push(key)
      graph.names.push(splitName(key)[0])
      graph.infos.push(info)
      graph.entries.push(entry)
    }
  }
  return graph
}

// 1 agrees, 0 absent, -1 disagrees. A package is in the scope of its own
// dependencies.
function bindingInScope(graph, { importer, snapshot: sid }, name, ref) {
  const entry = graph.entries[sid]
  const scoped = importer === undefined
    ? entry.dependencies.get(name) ?? entry.optionalDependencies.get(name) ?? entry.own.get(name) ?? entry.below.get(name)
    : graph.importers.get(importer).byAlias.get(name)
  if (scoped !== undefined) return sameTarget(name, scoped, ref) ? 1 : -1
  return importer === undefined && graph.names[sid] === name && resolveKey(ref.version, name) === graph.keys[sid] ? 1 : 0
}

// The highest `score`, then the fewest bindings; undefined rules a snapshot out.
function bestOf(graph, start, count, score) {
  let best
  for (let sid = start; sid < start + count; sid++) {
    const entry = graph.entries[sid]
    const [value, size] = [score(entry), entry.own.size + entry.below.size]
    if (value !== undefined && (best === undefined || value > best.value || (value === best.value && size < best.size))) best = { sid, value, size }
  }
  return best?.sid
}

function snapshotInScope(graph, start, count, referrer) {
  return bestOf(graph, start, count, (entry) => {
    const stands = bindingsOf(entry).map(([name, ref]) => bindingInScope(graph, referrer, name, ref))
    return stands.includes(-1) ? undefined : stands.filter((stand) => stand === 1).length
  }) ?? start
}

const snapshotWithBindings = (graph, start, count, peers) => peers && bestOf(graph, start, count, ({ own, below }) => {
  const binds = peers.entries().every(([name, wanted]) => {
    const bound = own.get(name) ?? below.get(name)
    return bound !== undefined && namesBinding(wanted, bound)
  })
  return binds ? 0 : undefined
})

function snapshotOf(graph, key, peers, otherwise) {
  const range = graph.byPackage.get(key)
  if (range === undefined) return undefined
  const [start, count] = range
  if (count === 1) return start
  return snapshotWithBindings(graph, start, count, peers) ?? otherwise(start, count)
}

function childrenOf(graph, refs, referrer) {
  const list = []
  for (const [alias, ref] of refs) {
    const key = resolveKey(ref.version, alias)
    const sid = snapshotOf(graph, key, ref.with, (start, count) => snapshotInScope(graph, start, count, referrer))
    if (sid !== undefined) list.push([alias, sid])
  }
  return new Map(list.sort(([a], [b]) => compareNames(a, b)))
}

function parentsOf(graph) {
  const count = graph.keys.length
  const parent = Array.from({ length: count })
  const visited = new Uint8Array(count)
  const queue = []
  const reach = (sid, referrer) => {
    parent[sid] ??= referrer
    queue.push(sid)
  }
  const drain = () => {
    while (queue.length > 0) {
      const sid = queue.pop()
      if (visited[sid]) continue
      visited[sid] = 1
      for (const child of graph.children[sid].values()) if (!visited[child]) reach(child, { snapshot: sid })
    }
  }
  for (const id of [...graph.importerChildren.keys()].sort(compareCodePoints)) {
    for (const child of graph.importerChildren.get(id).values()) reach(child, { importer: id })
    drain()
  }
  const unreached = parent.keys().filter((sid) => parent[sid] === undefined).toArray()
  unreached.sort((a, b) => compareCodePoints(graph.keys[a], graph.keys[b]))
  for (const sid of unreached) {
    queue.push(sid)
    drain()
  }
  return parent
}

// A parent is reached before its child, so this ends.
function linkedAbove(graph, sid, name, start, count) {
  let referrer = graph.parent[sid]
  while (referrer !== undefined) {
    const linked = referrer.importer === undefined
      ? graph.children[referrer.snapshot].get(name) ?? (graph.names[referrer.snapshot] === name ? referrer.snapshot : undefined)
      : graph.importerChildren.get(referrer.importer).get(name)
    if (linked !== undefined && linked >= start && linked < start + count) return linked
    referrer = referrer.importer === undefined ? graph.parent[referrer.snapshot] : undefined
  }
  return undefined
}

function providerOf(graph, sid, name, ref) {
  if (ref.version.startsWith('link:')) return { link: ref.version.slice(5) }
  const key = resolveKey(ref.version, name)
  const snapshot = snapshotOf(graph, key, ref.with, (start, count) => linkedAbove(graph, sid, name, start, count) ?? snapshotInScope(graph, start, count, { snapshot: sid }))
  return snapshot === undefined ? { missing: key } : { snapshot }
}

export function buildGraph(packages, importers) {
  const graph = createGraph(packages, importers)
  graph.children = graph.entries.map((entry, sid) => childrenOf(graph, [...entry.dependencies, ...entry.optionalDependencies], { snapshot: sid }))
  graph.importerChildren = new Map(importers.entries().map(([id, importer]) => [id, childrenOf(graph, importer.byAlias, { importer: id })]))
  graph.parent = parentsOf(graph)
  graph.providers = graph.entries.map((entry, sid) => bindingsOf(entry).map(([name, ref]) => [name, providerOf(graph, sid, name, ref)]))
  return graph
}
