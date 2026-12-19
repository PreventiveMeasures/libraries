import { LockfileError, at, attempt, quote } from '../error.js'
import { readLists } from '../graph.js'
import { checkName, checkRegistryTarball, checkVersion, isVersion, joinRelative } from '../names.js'
import { entries, field, flag, mapping, orEmpty, record, text, textMap, texts } from '../shape.js'
import { fromHex } from '@exodus/bytes/hex.js'
import { fromBase32Bare, isHash, packageKeyOf, refToKey, splitPackageKey, splitSnapshotKey } from './key.js'
import { readRelative, readResolution } from './resolution.js'

const INFO = ['resolution', 'version', 'name', 'engines', 'cpu', 'os', 'libc', 'deprecated', 'hasBin', 'bundledDependencies', 'peerDependencies', 'peerDependenciesMeta']
// A lockfile of 13.0 records a directory's specifiers too.
const INFO_13 = [...INFO, 'specifiers']
const SNAPSHOT = ['dependencies', 'optionalDependencies', 'optional', 'transitivePeerDependencies']

// The prefixes pnpm keeps from naming a registry (RESERVED_VERSION_PREFIXES): after one, a key's source is a
// directory, a tarball or a repository. Any other `prefix:version` is a registry named in the settings, which
// pnpm 11 writes, and `runtime:` is a node, bun or deno binary; neither is read here.
const SOURCES = new Set(['bitbucket', 'catalog', 'custom', 'file', 'git', 'github', 'gitlab', 'http', 'https', 'jsr', 'link', 'npm', 'ssh', 'workspace'])

// pnpm 12.24 and later end a directory's path that ends in `(` or `)` in a `/`, which keeps it from reading as
// peers (file_directory); earlier versions leave it off.
const isDirectoryRef = (ref, directory) => ref === `file:${directory}` || (/[()]$/u.test(directory) && ref === `file:${directory}/`)

// A key and its resolution say one thing twice, and pnpm's reader trusts either by case, so they are held to agree
// as its writer makes them.
function readVersion(name, ref, entry, resolution, where) {
  const { type, tarball } = resolution
  const local = tarball?.startsWith('file:')
  if (isVersion(ref)) {
    if (type !== 'tarball' || resolution.integrity === undefined || local || resolution.gitHosted || resolution.path !== undefined) {
      throw new LockfileError(`expected a registry tarball with an integrity, for the version ${quote(ref)}`, at(where, 'resolution'))
    }
    if (entry.version !== undefined && entry.version !== ref) throw new LockfileError(`expected the version in the key, ${quote(ref)}`, at(where, 'version'))
    if (tarball !== undefined) checkRegistryTarball(tarball, name, ref, at(at(where, 'resolution'), 'tarball'))
    return ref
  }
  const scheme = /^([A-Za-z][\w+.-]*):/u.exec(ref)?.[1]
  if (scheme === undefined) throw new LockfileError(`${quote(ref)} is neither a version nor a source`, where)
  if (scheme === 'runtime' || (!SOURCES.has(scheme) && isVersion(ref.slice(scheme.length + 1)))) {
    throw new LockfileError(`${quote(ref)} is from a runtime or a named registry, which is not supported`, where)
  }
  const agrees = scheme === 'file'
    ? (type === 'directory' ? isDirectoryRef(ref, entry.resolution.directory) : ref === tarball)
    : type === 'git' || (type === 'tarball' && tarball !== undefined && !local)
  if (!agrees) throw new LockfileError(`${quote(ref)} is not where the resolution says the package comes from`, at(where, 'resolution'))
  if (type === 'directory') {
    if (entry.version !== undefined) throw new LockfileError('a directory has no version in the lockfile', at(where, 'version'))
    return undefined
  }
  if (entry.version === undefined) throw new LockfileError('expected a version, for a package not from the registry', where)
  return checkVersion(entry.version, at(where, 'version'))
}

const names = (value, where) => texts(value, where, checkName)

// What a directory's package.json declares, which pnpm records in 13.0 and
// holds a frozen install to.
function readSpecifiers(value, where, resolution) {
  record(value, where, ['dependencies', 'optionalDependencies', 'injected'])
  if (resolution.type !== 'directory') throw new LockfileError('a package not from a directory has no specifiers', where)
  return {
    dependencies: textMap(orEmpty(value.dependencies), at(where, 'dependencies'), checkName),
    optionalDependencies: textMap(orEmpty(value.optionalDependencies), at(where, 'optionalDependencies'), checkName),
    injected: field(value, 'injected', where, (list, here) => texts(list, here, checkName)) ?? [],
  }
}

function readInfo(key, entry, where, fields) {
  record(entry, where, fields)
  const { name, ref } = splitPackageKey(key, where)
  if (entry.name !== undefined && entry.name !== name) throw new LockfileError(`expected the name in the key, ${quote(name)}`, at(where, 'name'))
  const resolution = readResolution(entry.resolution, at(where, 'resolution'))
  const bundled = entry.bundledDependencies
  return {
    name,
    version: readVersion(name, ref, entry, resolution, where),
    resolution,
    engines: textMap(orEmpty(entry.engines), at(where, 'engines')),
    os: field(entry, 'os', where, texts),
    cpu: field(entry, 'cpu', where, texts),
    libc: field(entry, 'libc', where, texts),
    deprecated: field(entry, 'deprecated', where, text),
    hasBin: flag(entry.hasBin, at(where, 'hasBin')),
    bundledDependencies: bundled === undefined || bundled === true ? bundled : names(bundled, at(where, 'bundledDependencies')),
    peerDependencies: textMap(orEmpty(entry.peerDependencies), at(where, 'peerDependencies'), checkName),
    peerDependenciesMeta: readPeersMeta(entry.peerDependenciesMeta, at(where, 'peerDependenciesMeta')),
    specifiers: field(entry, 'specifiers', where, (value, here) => readSpecifiers(value, here, resolution)),
  }
}

export const byName = (fields, read) => (value, where) => mapping(orEmpty(value), where, (item, here, name) => {
  record(item, here, fields)
  checkName(name, here)
  return read(item, here)
})

const readPeersMeta = byName(['optional'], (item, here) => ({ optional: flag(item.optional, at(here, 'optional')) }))

// A `link:` is written relative to `base`, and handed back relative to the lockfile's directory.
export function target(ref, alias, base, snapshots, where) {
  if (ref.startsWith('link:')) return `link:${joinRelative(base, readRelative(ref.slice(5), where))}`
  const key = refToKey(ref, alias)
  if (!(key in snapshots)) throw new LockfileError(`${quote(ref)} leads to ${quote(key)}, which is not in snapshots`, where)
  return key
}

// A snapshot's links are read from the lockfile's directory, as pnpm's installer reads them, though its writer
// leaves one a directory dependency asks for as written. One into the package's own directory, `link:<root>/`, is
// refused, as no directory from the lockfile's names it; an importer's is a directory named `<root>`.
const readTargets = (value, where, snapshots) => mapping(orEmpty(value), where, (ref, here, alias) => {
  const read = text(ref, here)
  if (read === 'link:<root>' || read.startsWith('link:<root>/')) throw new LockfileError(`${quote(read)} leads into the package that asks for it, which is not supported`, here)
  return target(read, checkName(alias, here), '.', snapshots, here)
})

function readSnapshot(entry, where, snapshots) {
  record(entry, where, SNAPSHOT)
  return {
    ...readLists(entry, where, (value, here) => readTargets(value, here, snapshots)),
    optional: flag(entry.optional, at(where, 'optional')),
    transitivePeerDependencies: field(entry, 'transitivePeerDependencies', where, names) ?? [],
  }
}

// pnpm's createPeerDepGraphHash past peersSuffixMaxLength: an md5 in base32
// from pnpm 9, a sha256 in hex cut to 16 bytes from pnpm 10.
const isPeersHash = (group) => isHash(group, 16, fromBase32Bare) || isHash(group, 16, fromHex)

function nameOf(group) {
  const sep = group.indexOf('@', 1)
  return sep === -1 ? '' : group.slice(0, sep)
}

// pnpm writes no key that names a peer twice.
function variantOf(key) {
  const split = attempt(() => splitSnapshotKey(key), () => undefined)
  if (split === undefined) return undefined
  const unpeered = split.patchHash === undefined ? split.base : `${split.base}(patch_hash=${split.patchHash})`
  if (split.peers.length === 1 && isPeersHash(split.peers[0])) return { unpeered, peers: undefined }
  const peers = new Map(split.peers.map((group) => [nameOf(group), group]))
  return peers.size === split.peers.length ? { unpeered, peers } : undefined
}

// Past this deep, peers are not read as merged, which keeps the reading
// linear; pnpm nests them a few deep.
const DEEPEST = 32

// pnpm's dedupePeerDependents, on by default, merges a snapshot into another of its package and patch with every
// dependency and peer name it has, but leaves the keys it was a peer in as written. So `key` was merged `into` where
// each of its peers is `into`'s dependency of its name, or merged into it so, or else the same in `into`'s key.
function mergedInto(key, into, packages, depth = 0) {
  if (key === into) return true
  const [merged, kept] = [variantOf(key), variantOf(into)]
  if (depth > DEEPEST || merged === undefined || kept === undefined || merged.unpeered !== kept.unpeered) return false
  if (merged.peers === undefined || kept.peers === undefined) return true
  const { dependencies, optionalDependencies } = packages[into]
  return merged.peers.entries().every(([name, peer]) => {
    if (!kept.peers.has(name)) return false
    const to = dependencies[name] ?? optionalDependencies[name]
    if (to === undefined) return peer === kept.peers.get(name)
    return !to.startsWith('link:') && mergedInto(peer, to, packages, depth + 1)
  })
}

// The peers a snapshot key ends in, as pnpm's resolvePeers writes them: a dependency, by key, by name and version
// (dedupePeers, a peer cycle) or a link by alias; where it has transitivePeerDependencies, one it resolves for them;
// one hash for all; or one merged, for `merges`. Any other the lockfile does not have, but one an install left out.
function checkPeers(groups, snapshot, pkg, infos, known, merges, where, current) {
  if (groups.length === 0 || (groups.length === 1 && isPeersHash(groups[0]))) return
  const edges = { ...snapshot.dependencies, ...snapshot.optionalDependencies }
  // A dependency in a group: by its key, or name and version; by a name
  // alone, with no peers of its own, a link or a package of no version.
  const keys = new Set()
  const bare = new Set()
  for (const [alias, to] of Object.entries(edges)) {
    if (to.startsWith('link:')) {
      bare.add(alias)
      continue
    }
    keys.add(to)
    // A snapshot whose package is missing is refused where it is read.
    const info = infos.get(packageKeyOf(to))
    if (info === undefined) continue
    if (info.version === undefined) bare.add(info.name)
    else keys.add(`${info.name}@${info.version}`)
  }
  const transitive = snapshot.transitivePeerDependencies
  const leftOut = (group, name) => current && !Object.hasOwn(edges, name) && !known().has(group)
    && ((Object.hasOwn(pkg.peerDependencies, name) && pkg.peerDependenciesMeta[name]?.optional === true) || transitive.includes(name))
  for (const group of groups) {
    const name = nameOf(group)
    if (name === '') throw new LockfileError(`${quote(group)} is not a peer, as pnpm writes one in a key`, where)
    const plain = !group.includes('(')
    if (keys.has(group) || (plain && bare.has(name))) continue
    const linked = plain && transitive.includes(name) && !isVersion(group.slice(name.length + 1))
    if (transitive.length > 0 && (known().has(group) || linked)) continue
    if (plain && leftOut(group, name)) continue
    if (plain) throw unexplained(group, where)
    merges.push({ group, edges, transitive, where, leftOut: leftOut(group, name) })
  }
}

const unexplained = (group, where) => new LockfileError(`the peer ${quote(group)} is not one of its dependencies, nor a peer of theirs it resolves`, where)

// As any snapshot key may name a peer resolved for the dependencies, one in transitivePeerDependencies may be
// merged into any snapshot of its package and patch.
function checkMerges(merges, packages) {
  let byPackage
  for (const { group, edges, transitive, where, leftOut } of merges) {
    const into = Object.values(edges).filter((to) => !to.startsWith('link:'))
    const unpeered = variantOf(group)?.unpeered
    if (transitive.includes(nameOf(group)) && unpeered !== undefined) {
      byPackage ??= Map.groupBy(Object.keys(packages), (key) => variantOf(key)?.unpeered)
      into.push(...(byPackage.get(unpeered) ?? []))
    }
    if (!into.some((to) => mergedInto(group, to, packages)) && !leftOut) throw unexplained(group, where)
  }
}

// pnpm's getPatchInfo.
export function patchOf(info, patches, where) {
  if (info.version === undefined && patches.keys().some((selector) => selector.startsWith(`${info.name}@`))) {
    throw new LockfileError(`a package of no version in the lockfile, which a patch of a version of ${quote(info.name)} may be of`, where)
  }
  const exact = `${info.name}@${info.version}`
  if (info.version !== undefined && patches.has(exact)) return exact
  return patches.has(info.name) ? info.name : undefined
}

export function readPackages(doc, prefix, patches, current) {
  const fields = doc.lockfileVersion === '13.0' ? INFO_13 : INFO
  const infos = new Map()
  const versioned = new Map()
  const packagesAt = at(prefix, 'packages')
  for (const [key, entry, where] of entries(orEmpty(doc.packages), packagesAt)) {
    const info = readInfo(key, entry, where, fields)
    infos.set(key, info)
    if (entry.version !== undefined && key === `${info.name}@${info.version}`) versioned.set(key, at(where, 'version'))
  }
  const snapshotsAt = at(prefix, 'snapshots')
  const snapshots = record(orEmpty(doc.snapshots), snapshotsAt)
  // What a peer of a peer may be named by.
  let named
  const known = () => (named ??= new Set([...Object.keys(snapshots), ...infos.keys(), ...infos.values().map((info) => `${info.name}@${info.version}`)]))
  const seen = new Set()
  const used = new Set()
  const merges = []
  const packages = mapping(snapshots, snapshotsAt, (entry, where, key) => {
    const { base, patchHash, peers } = splitSnapshotKey(key, where)
    const info = infos.get(base)
    if (info === undefined) throw new LockfileError(`${quote(base)} is not in packages`, where)
    const selector = patchOf(info, patches, where)
    if (selector !== undefined) used.add(selector)
    const expected = selector === undefined ? undefined : patches.get(selector).hash
    if (expected !== patchHash) {
      const wanted = selector === undefined ? 'none, as patchedDependencies patches no such package' : `${quote(expected)}, of patchedDependencies[${quote(selector)}]`
      throw new LockfileError(`expected the patch hash ${wanted}, found ${patchHash === undefined ? 'none' : quote(patchHash)}`, where)
    }
    seen.add(base)
    if (key.includes(':')) versioned.delete(base)
    const snapshot = readSnapshot(entry, where, snapshots)
    checkPeers(peers, snapshot, info, infos, known, merges, where, current)
    return { ...info, patchHash, ...snapshot }
  })
  checkMerges(merges, packages)
  const unseen = infos.keys().find((key) => !seen.has(key))
  if (unseen !== undefined) throw new LockfileError('no snapshot is of this package', at(packagesAt, unseen))
  const unused = patches.keys().find((selector) => !used.has(selector))
  if (unused !== undefined) throw new LockfileError('patches no package in the lockfile, which pnpm refuses to install with', at(at(prefix, 'patchedDependencies'), unused))
  const [versionedAt] = versioned.values()
  if (versionedAt !== undefined) throw new LockfileError('a registry package has its version in its key, except where a snapshot of it has a source in its peers', versionedAt)
  return { packages, snapshots }
}
