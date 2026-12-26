// `pnpm install --prod`, as lockfile.filtering filters: devDependencies dropped, the snapshots the rest reach.
// From 11.28 and 12.7.0 an edge to an optional peer that only the projects reaching it list is not walked;
// from 11.28.7 and 12.15.0 only one the key binds. pnpm 12 before 12.7.0 walks it: refused where that tells.

import { compareVersions } from '@preventive/upstream/semver.js'
import { packageKeyOf } from '@preventive/lockfile/pnpm.js'
import { DeptreeError, quote } from '../error.js'
import { reachable } from './nm-hoist.js'

// undefined where there is no such edge; else whether the key must bind it,
// and whether a lockfile that walking the edges installs otherwise is refused.
function ruleOf(pnpm, major) {
  const since = (version) => compareVersions(pnpm, version) >= 0
  if (major < 11 || (major === 11 && !since('11.28.0'))) return undefined
  if (major === 12 && !since('12.7.0')) return { bound: true, refused: true }
  return { bound: since(major === 11 ? '11.28.7' : '12.15.0') }
}

const edgesOf = (deps) => Object.values(deps).filter((target) => !target.startsWith('link:'))
const prodEdgesOf = ({ dependencies, optionalDependencies }) => edgesOf({ ...dependencies, ...optionalDependencies })

// The patch hash's group is first where the key has one; a key the lockfile reader takes has its
// parentheses balanced.
export function groupsOf(key) {
  const groups = []
  let open = 0
  let start = 0
  const suffix = key.slice(packageKeyOf(key).length)
  for (let i = 0; i < suffix.length; i++) {
    if (suffix[i] === '(' && open++ === 0) start = i + 1
    else if (suffix[i] === ')' && --open === 0) groups.push(suffix.slice(start, i))
  }
  return groups
}

const PATCH = 'patch_hash='

// A key without its peers, and in pnpm 12 without its patch hash too: with dedupePeers, a key has a patched
// peer's name and version alone, which pnpm 12 takes to bind it and pnpm 11 does not.
function withoutPeers(key, major) {
  if (major >= 12) return packageKeyOf(key)
  const [first] = groupsOf(key)
  return packageKeyOf(key) + (first?.startsWith(PATCH) ? `(${first})` : '')
}

// pnpm's getBoundPeerProviders: null where the key has no peers, undefined
// where it has a hash in their place, though pnpm 12 recovers them from it where it can, else each peer it binds.
function boundOf(key, major) {
  const peers = groupsOf(key).filter((group) => !group.startsWith(PATCH))
  if (peers.length === 0) return null
  if (peers.length === 1 && /^[\da-f]{32}$/u.test(peers[0])) return undefined
  return new Set(peers.filter((peer) => peer.indexOf('@', 1) !== -1).map((peer) => withoutPeers(peer, major)))
}

// `bound` holds a snapshot's edges to its optional peers to the peers its key binds.
function optionalPeerEdges(packages, bound, major) {
  const entries = []
  for (const [parent, pkg] of Object.entries(packages)) {
    const providers = bound ? boundOf(parent, major) : undefined
    if (providers === null) continue
    for (const deps of [pkg.dependencies, pkg.optionalDependencies]) {
      for (const [alias, target] of Object.entries(deps)) {
        if (target.startsWith('link:') || !Object.hasOwn(pkg.peerDependencies, alias) || pkg.peerDependenciesMeta[alias]?.optional !== true) continue
        if (providers === undefined || providers.has(withoutPeers(target, major))) entries.push({ parent, alias, target })
      }
    }
  }
  return entries
}

const directOf = ({ dependencies, devDependencies, optionalDependencies }) => edgesOf({ ...dependencies, ...devDependencies, ...optionalDependencies })

// pnpm's collectPeerSatisfactionEdges: by target, the projects that do not list it (none, where it is the
// root's devDependency under resolvePeersFromWorkspaceRoot); an edge is skipped where nothing they list
// reaches its snapshot
function satisfactionEdges(lockfile, bound, { major, resolvePeersFromWorkspaceRoot }) {
  const entries = optionalPeerEdges(lockfile.packages, bound, major)
  const edges = new Map()
  if (entries.length === 0) return edges
  const direct = Object.values(lockfile.importers).map((importer) => new Set(directOf(importer)))
  const rootDev = resolvePeersFromWorkspaceRoot && lockfile.importers['.'] !== undefined ? new Set(edgesOf(lockfile.importers['.'].devDependencies)) : new Set()
  const next = (key) => (key in lockfile.packages ? prodEdgesOf(lockfile.packages[key]) : [])
  const groups = Map.groupBy(entries, ({ target }) => (rootDev.has(target) ? '' : direct.flatMap((keys, i) => (keys.has(target) ? [] : [i])).join(',')))
  for (const [listing, group] of groups) {
    const seeds = listing === '' ? [] : listing.split(',').flatMap((i) => [...direct[Number(i)]])
    const reached = reachable(seeds, next)
    for (const { parent, alias } of group) {
      if (reached.has(parent)) continue
      if (!edges.has(parent)) edges.set(parent, new Set())
      edges.get(parent).add(alias)
    }
  }
  return edges
}

// By snapshot, the aliases --prod does not walk; pnpm 12 before 12.7.0 walks them all.
export function unwalkedEdges(lockfile, peers) {
  const rule = ruleOf(peers.pnpm, peers.major)
  return rule === undefined || rule.refused ? new Map() : satisfactionEdges(lockfile, rule.bound, peers)
}

// With no prototype, as the lockfile reader's maps have, so an alias as `constructor` reads nothing inherited.
function without(packages, edges, drop) {
  const kept = { __proto__: null, ...packages }
  for (const [parent, aliases] of edges) {
    const pkg = packages[parent]
    if (pkg === undefined) continue
    const keep = (deps) => ({ __proto__: null, ...Object.fromEntries(Object.entries(deps).filter(([alias, target]) => !aliases.has(alias) || !drop(target))) })
    kept[parent] = { ...pkg, dependencies: keep(pkg.dependencies), optionalDependencies: keep(pkg.optionalDependencies) }
  }
  return kept
}

const same = (a, b) => a.size === b.size && a.isSubsetOf(b)

function refusalOf(edges, all, fixed, packages) {
  const listed = [...edges].flatMap(([parent, aliases]) => [...aliases].map((alias) => ({ parent, alias, target: packages[parent].dependencies[alias] ?? packages[parent].optionalDependencies[alias] })))
  const reached = listed.filter((edge) => all.picked.has(edge.parent))
  const edge = reached.find(({ target }) => !fixed.picked.has(target)) ?? reached[0]
  return new DeptreeError(`pnpm 12 before 12.7.0 walks its edge to its optional peer ${quote(edge.alias)}, which pnpm 12.7.0 on does not, and installs otherwise with devDependencies left out, which is not supported`, `snapshots[${quote(edge.parent)}]`)
}

// By snapshot, the aliases left out that pnpm 12 may walk: it recovers the peers a hash stands for, and an edge
// under `dependencies` is to none of them where the package.json asks for it too (checkFetched).
function doubtful(edges, picked, packages) {
  const inDoubt = ([key, aliases]) => [key, [...aliases].filter((alias) => alias in packages[key].dependencies && !picked.has(packages[key].dependencies[alias]))]
  return new Map([...edges].filter(([key]) => picked.has(key) && boundOf(key, 12) === undefined).map(inDoubt))
}

// `installing` is the snapshots reached, each less its unwalked edges to snapshots not reached; `skippedOf`
// is given every snapshot less those edges, to leave out what the host cannot run, and what pnpm 12 looks for the
// edges that require one in: before 12.4.2 the whole lockfile, its devDependencies included, and `installing`
// since. No importer keeps its devDependencies.
export function productionLockfile(lockfile, peers, skippedOf) {
  const importers = Object.fromEntries(Object.entries(lockfile.importers).map(([id, importer]) => [id, { ...importer, devDependencies: {} }]))
  const starts = Object.values(importers).flatMap(prodEdgesOf)
  const narrows = compareVersions(peers.pnpm, '12.4.2') >= 0
  const filtered = (edges) => {
    const walked = { ...lockfile, importers, packages: without(lockfile.packages, edges, () => true) }
    const picked = reachable(starts, (key) => prodEdgesOf(walked.packages[key]))
    const packages = Object.fromEntries(Object.entries(lockfile.packages).filter(([key]) => picked.has(key)))
    const installing = { ...lockfile, importers, packages: without(packages, edges, (target) => !picked.has(target)) }
    return { picked, installing, ...skippedOf(walked, narrows ? installing : lockfile) }
  }
  const rule = ruleOf(peers.pnpm, peers.major)
  const edges = rule === undefined ? new Map() : satisfactionEdges(lockfile, rule.bound, peers)
  const fixed = filtered(edges)
  if (!rule?.refused || edges.size === 0) return peers.major >= 12 && rule.bound ? { ...fixed, unsure: doubtful(edges, fixed.picked, lockfile.packages) } : fixed
  // Where walking every edge reaches the same snapshots and leaves out the
  // same, it lays out the same tree.
  const all = filtered(new Map())
  if (!same(all.picked, fixed.picked) || !same(all.skipped, fixed.skipped) || !same(all.incompatible, fixed.incompatible)) throw refusalOf(edges, all, fixed, lockfile.packages)
  return all
}
