// `pnpm install --prod`, as lockfile.filtering filters: devDependencies dropped, the snapshots the rest reach.
// From 11.28 an edge to an optional peer that only the projects reaching it list is not walked; from 11.28.7,
// and in pnpm 12, only one the key binds.

import { compareVersions } from '@preventive/upstream/semver.js'
import { packageKeyOf } from '@preventive/lockfile/pnpm.js'
import { reachable } from './nm-hoist.js'

// undefined where there is no such edge; else, where the key must bind it, what of a peer's key the two are
// compared by: with dedupePeers a key has no patch hash of a peer, which pnpm 12 passes over and pnpm 11 does not.
function ruleOf(pnpm, major) {
  const since = (version) => compareVersions(pnpm, version) >= 0
  if (major < 11 || (major === 11 && !since('11.28.0'))) return undefined
  return { bound: major >= 12 ? packageKeyOf : since('11.28.7') ? withoutPeers : undefined }
}

export const edgesOf = (deps) => Object.values(deps).filter((target) => !target.startsWith('link:'))
export const prodEdgesOf = ({ dependencies, optionalDependencies }) => edgesOf({ ...dependencies, ...optionalDependencies })

// The patch hash's group is first where the key has one; a key the lockfile reader takes has its
// parentheses balanced.
function groupsOf(key) {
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

export const peerGroupsOf = (key) => groupsOf(key).filter((group) => !group.startsWith(PATCH))

// pnpm's removePeersSuffix: a key with its patch hash and without its peers.
function withoutPeers(key) {
  const [first] = groupsOf(key)
  return packageKeyOf(key) + (first?.startsWith(PATCH) ? `(${first})` : '')
}

export const isHashed = (peers) => peers.length === 1 && /^[\da-f]{32}$/u.test(peers[0])

// pnpm's getBoundPeerProviders: null where the key has no peers, undefined
// where it has a hash in their place, else each peer it binds.
function boundOf(key, bound) {
  const peers = peerGroupsOf(key)
  if (peers.length === 0) return null
  if (isHashed(peers)) return undefined
  return new Set(peers.filter((peer) => peer.indexOf('@', 1) !== -1).map((peer) => bound(peer)))
}

// `bound` holds a snapshot's edges to its optional peers to the peers its key binds.
function optionalPeerEdges(packages, bound) {
  const entries = []
  for (const [parent, pkg] of Object.entries(packages)) {
    const providers = bound ? boundOf(parent, bound) : undefined
    if (providers === null) continue
    for (const deps of [pkg.dependencies, pkg.optionalDependencies]) {
      for (const [alias, target] of Object.entries(deps)) {
        if (target.startsWith('link:') || !Object.hasOwn(pkg.peerDependencies, alias) || pkg.peerDependenciesMeta[alias]?.optional !== true) continue
        if (providers === undefined || providers.has(bound(target))) entries.push({ parent, alias, target })
      }
    }
  }
  return entries
}

export const directOf = ({ dependencies, devDependencies, optionalDependencies }) => edgesOf({ ...dependencies, ...devDependencies, ...optionalDependencies })

// pnpm's collectPeerSatisfactionEdges: by target, the projects that do not list it (none, where it is the
// root's devDependency under resolvePeersFromWorkspaceRoot); an edge is skipped where nothing they list
// reaches its snapshot
function satisfactionEdges(lockfile, rule, fromRoot) {
  const entries = optionalPeerEdges(lockfile.packages, rule.bound)
  const edges = new Map()
  if (entries.length === 0) return edges
  const direct = Object.values(lockfile.importers).map((importer) => new Set(directOf(importer)))
  const rootDev = fromRoot && lockfile.importers['.'] !== undefined ? new Set(edgesOf(lockfile.importers['.'].devDependencies)) : new Set()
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

// By snapshot, the aliases --prod does not walk.
export function unwalkedEdges(lockfile, { pnpm, major, resolvePeersFromWorkspaceRoot }) {
  const rule = ruleOf(pnpm, major)
  return rule === undefined ? new Map() : satisfactionEdges(lockfile, rule, resolvePeersFromWorkspaceRoot)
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

// The snapshots `--prod` would install by the edges it walks, all but those of `unwalked`, less those of
// `skipped` and what only they reach: any other is dev-only.
export function reachedInProd({ importers, packages }, skipped, unwalked) {
  const walked = without(packages, unwalked, () => true)
  return reachable(Object.values(importers).flatMap(prodEdgesOf), (key) => prodEdgesOf(walked[key]), (key) => skipped.has(key))
}

// `installing` is the snapshots reached, each less its unwalked edges to snapshots not reached; `skippedOf`
// is given every snapshot less those edges, and `installing`, to leave out what the host cannot run. No importer
// keeps its devDependencies.
export function productionLockfile(lockfile, peers, skippedOf) {
  const importers = Object.fromEntries(Object.entries(lockfile.importers).map(([id, importer]) => [id, { ...importer, devDependencies: {} }]))
  const edges = unwalkedEdges(lockfile, peers)
  const walked = { ...lockfile, importers, packages: without(lockfile.packages, edges, () => true) }
  const picked = reachable(Object.values(importers).flatMap(prodEdgesOf), (key) => prodEdgesOf(walked.packages[key]))
  const packages = Object.fromEntries(Object.entries(lockfile.packages).filter(([key]) => picked.has(key)))
  const installing = { ...lockfile, importers, packages: without(packages, edges, (target) => !picked.has(target)) }
  return { installing, ...skippedOf(walked, installing) }
}
