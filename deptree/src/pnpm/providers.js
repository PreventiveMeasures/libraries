// The peers a snapshot's key binds and the packages that give them, as pnpm 12's real-hoist reads them
// (tree/peers.rs), and pnpm 11's from 11.29.0, for the hoisted linker's tree (hoisted.js)

import { packageKeyOf } from '@preventive/lockfile/pnpm.js'
import { compareNames } from '@preventive/vfs/path.js'
import { groupsOf } from './production.js'

// pnpm 12 reads each key, the name to the first `@` past its first character, `runtime:` or nothing, then the
// version to the first `(` of a key that ends in `)`, and fails on one it cannot
export function readable(key) {
  const sep = key.indexOf('@', 1)
  const [name, suffix] = [key.slice(0, sep), key.slice(sep + 1)]
  if (sep === -1 || name === '@' || name === '@/' || (name.startsWith('@') && !name.includes('/')) || suffix === '') return false
  const body = suffix.replace(/^runtime:/u, '')
  const open = body.endsWith(')') ? body.indexOf('(') : body.length
  return !(body !== suffix && body.startsWith('file:')) && open !== -1 && !/[()]/u.test(body.slice(0, open)) && !['', 'file:'].includes(body.slice(0, open))
}

export const nameOf = (key) => key.slice(0, key.indexOf('@', 1))

// The providers a key's peers record, as pnpm 12's PeerBindings reads them: each group that is a key, but none
// where one hash stands for them all, `hashed`
function bindingsOf(key) {
  const groups = groupsOf(key).filter((group) => !group.startsWith('patch_hash='))
  const hashed = groups.length === 1 && /^[\da-f]{32}$/iu.test(groups[0])
  return { hashed, providers: hashed ? [] : groups.filter(readable) }
}

// A snapshot's dependency of a name, the optional one where it has both.
const ownKey = (pkg, name) => (Object.hasOwn(pkg.optionalDependencies, name) ? pkg.optionalDependencies[name] : pkg.dependencies[name])

// base_peer_names (tree/peers.rs), pnpm 11's resolvePeerNames from 11.29.0: the peers, by name, then the
// transitive ones, but a peer its own dependency gives, of a package its key binds none of, unless a hash stands
// for what its key binds
export function peerNamesOf(key, pkg) {
  const { hashed, providers } = bindingsOf(key)
  const bound = new Set(providers.map((provider) => packageKeyOf(provider)))
  const declared = Object.keys(pkg.peerDependencies).sort(compareNames)
  const own = new Set(declared.filter((name) => !hashed && ownKey(pkg, name) !== undefined && !bound.has(packageKeyOf(ownKey(pkg, name)))))
  return new Set([...declared, ...pkg.transitivePeerDependencies].filter((name) => !own.has(name)))
}

// claimed_by_other_peers (tree/peers.rs): whether a snapshot's other peers hold `full` as often as its key records
// it, so that a dependency that is no peer may be what gives it the peer.
function claimedByOthers(key, pkg, peers, peer, full) {
  const { hashed, providers } = bindingsOf(key)
  const others = [...peers].filter((name) => name !== peer && ownKey(pkg, name) === full).length
  return others > 0 && !hashed && providers.filter((provider) => provider === full || provider === packageKeyOf(full)).length <= others
}

// ProviderSearch (tree/peers.rs): the key the nearest dependencies taking the peer give it, a level of them at a
// time, the least of a level's: one of the package of `recorded`, or any where that is not given, one claimed by
// others only where no level has another
function boundKeyOf(packages, pkg, peer, recorded) {
  const seen = new Set()
  let fallback
  for (let level = [pkg]; level.length > 0;) {
    const [bound, claimed, carriers] = [[], [], []]
    for (const target of level.flatMap((snapshot) => [...Object.values(snapshot.dependencies), ...Object.values(snapshot.optionalDependencies)])) {
      const dependency = packages[target]
      const full = dependency === undefined ? undefined : ownKey(dependency, peer)
      const peers = full !== undefined && (recorded === undefined || packageKeyOf(full) === packageKeyOf(recorded)) ? peerNamesOf(target, dependency) : new Set()
      if (peers.has(peer)) {
        const unclaimed = recorded !== undefined || !claimedByOthers(target, dependency, peers, peer, full)
        ;(unclaimed ? bound : claimed).push(full)
        if (unclaimed) continue
      }
      if (dependency?.transitivePeerDependencies.includes(peer) && !seen.has(target)) {
        seen.add(target)
        carriers.push(target)
      }
    }
    if (bound.length > 0) return bound.sort(compareNames)[0]
    fallback ??= claimed.sort(compareNames)[0]
    level = carriers.sort(compareNames).map((target) => packages[target])
  }
  return fallback
}

// AliasedNames (tree/peers.rs): each alias a snapshot takes another package by, and that package's name.
export function aliasedNames(packages) {
  const edges = Object.values(packages).flatMap((pkg) => [...Object.entries(pkg.dependencies), ...Object.entries(pkg.optionalDependencies)])
  return new Set(edges.filter(([alias, key]) => !key.startsWith('link:') && nameOf(key) !== alias).flatMap(([alias, key]) => [alias, nameOf(key)]))
}

// choose_provider (tree/peers.rs): of the providers a key records, the one its dependencies bind the peer to, asked
// where several have the peer's name, or from 12.31.0 where that is in `aliased` too, whatever the provider's name
// is; else the first of the peer's name
function chosenOf(packages, pkg, peer, providers, aliased) {
  const named = providers.filter((provider) => nameOf(provider) === peer)
  const bound = named.length > 1 || aliased?.has(peer) ? boundKeyOf(packages, pkg, peer) : undefined
  if (bound === undefined) return named[0]
  const among = aliased === undefined ? named : providers
  return among.find((provider) => provider === bound) ?? among.find((provider) => packageKeyOf(provider) === packageKeyOf(bound)) ?? named[0]
}

// link_transitive_peer_providers (tree.rs), from 12.23.0: each provider its key records of a peer it has no
// dependency of that name for, as a dependency, by the provider's full key where the record leaves it out
// (dedupePeers); of several of one name the last wins, but from 12.30.0 (`choosing`) the chosen one is alone
export function providerEdges(packages, key, pkg, names, { choosing, aliased }) {
  const { providers } = bindingsOf(key)
  const peers = providers.length === 0 ? new Set() : peerNamesOf(key, pkg)
  const unlinked = providers.map((provider) => [nameOf(provider), provider]).filter(([name]) => peers.has(name) && !names.has(name))
  const edges = choosing ? [...new Map(unlinked).keys()].map((name) => [name, chosenOf(packages, pkg, name, providers, aliased)]) : unlinked
  return edges.map(([name, provider]) => [name, provider in packages ? provider : boundKeyOf(packages, pkg, name, provider) ?? provider])
}
