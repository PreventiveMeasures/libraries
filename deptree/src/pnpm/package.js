// A registry package as pnpm installs it, its tarball read as @pnpm/store.cafs reads it and held to what npm
// packs, more than pnpm holds it to: a dependency the lockfile left out would be found wherever it is hoisted

import { packageKeyOf } from '@preventive/lockfile/pnpm.js'
import { compareVersions, satisfies, valid, validRange } from '@preventive/upstream/semver.js'
import { normalize } from '@preventive/vfs/path.js'
import { DeptreeError, quote } from '../error.js'
import { checkNesting, isMapping } from '../manifest.js'
import { isInside } from '../mount.js'
import { fetchTarball, isPublishedAs, sameFile } from '../tarball.js'
import { parseSpec, specPath } from './frozen.js'
import { platformList } from './install.js'
import { BARE_PATH, localOf } from './overrides.js'

function nameOf(stored) {
  const slash = stored.indexOf('/')
  let name = slash === -1 ? stored : stored.slice(slash + 1)
  if (name.includes('./')) name = normalize(`/${name}`).slice(1)
  return name.replaceAll('//', '/')
}

// A `\` is refused: pnpm 10 and 11 drop a name's first segment at one as at a `/` and, in a name with a `.\`,
// turn each into a `/`; pnpm 12 takes every one for a separator, and fails on a `..` that makes. pnpm 12
// fails on a file whose path in the package has a `:`.
function filesOf(entries, where, major) {
  const files = new Map()
  const tops = new Set()
  for (const entry of entries) {
    if (entry.storedName.includes('\\')) throw new DeptreeError(`${quote(entry.storedName)} has a backslash, which pnpm may take for a separator, and that is not supported`, where)
    if (entry.type === 'directory') continue
    if (entry.type !== 'file') throw new DeptreeError(`${quote(entry.name)} is a ${entry.type}, which is not supported`, where)
    tops.add(entry.storedName.slice(0, Math.max(entry.storedName.indexOf('/'), 0)))
    if (tops.size > 1 || tops.has('')) throw new DeptreeError('the tarball has files under more than one directory, or at its top', where)
    const name = nameOf(entry.storedName)
    // pnpm 10 and 11 file `package//x` by `/x` and `a///b` by `a//b`, what folding `//` leaves, and write each
    // where it resolves; pnpm 12 drops the first
    if (name.split('/').includes('')) throw new DeptreeError(`${quote(entry.storedName)} has an empty segment pnpm's releases read otherwise, which is not supported`, where)
    if (!isInside(name)) throw new DeptreeError(`${quote(entry.storedName)} names no file in the package`, where)
    if (major >= 12 && name.includes(':')) throw new DeptreeError(`${quote(entry.storedName)} has a colon, which pnpm 12 fails on`, where)
    const file = { data: entry.data, mode: (entry.mode & 0o111) === 0 ? 0o644 : 0o755 }
    const earlier = files.get(name)
    if (earlier !== undefined && !sameFile(earlier, file)) throw new DeptreeError(`${quote(name)} is in the tarball twice`, where)
    files.set(name, file)
  }
  return files
}

const decoder = new TextDecoder('utf-8', { fatal: true })
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const names = (value) => Object.keys(value ?? {})

// Undefined where `bin` names none beside a directories.bin: pnpm resolves that
// as having no bins and pnpm 11 rewrites a snapshot as having some, so bins are
// linked as the lockfile has it.
function hasBin({ bin, directories }, major) {
  if (major >= 12) {
    const named = typeof bin === 'string' ? bin !== '' : isMapping(bin) && Object.keys(bin).length > 0
    return named || (isMapping(directories) && typeof directories.bin === 'string' && directories.bin !== '')
  }
  if (bin == null) return Boolean(directories?.bin)
  if (bin && Object.keys(bin).length > 0) return true
  return directories?.bin ? undefined : false
}

// As pnpm holds a package in its store to the lockfile, a leading `v` is
// taken: redlock@5.0.0-beta.2's package.json says `v5.0.0-beta.2`; and so is
// an old version as published: express@3.0.0-rc5's says `3.0.0rc5`. pnpm 10's
// and 11's equalOrSemverEqual takes `=1.0.0` and ` 1.0.0 ` too, which pnpm 12
// refuses, and `1.0.0+build`, which is not supported.
const sameVersion = (version, wanted) => typeof version === 'string' && isPublishedAs(version.replace(/^v/u, ''), wanted)

function readManifest(files, pkg, where) {
  const file = files.get('package.json')
  if (file === undefined) throw new DeptreeError('the tarball has no package.json', where)
  let manifest
  try {
    manifest = JSON.parse(decoder.decode(file.data))
  } catch {
    throw new DeptreeError('package.json is not JSON', where)
  }
  if (!isMapping(manifest)) throw new DeptreeError('package.json is not an object', where)
  checkNesting(manifest, `${where}: package.json`)
  if (manifest.name !== pkg.name || !sameVersion(manifest.version, pkg.version)) throw new DeptreeError(`package.json is for ${quote(`${manifest.name}@${manifest.version}`)}`, where)
  return manifest
}

// npm's abbreviated metadata, which pnpm resolves from unless a setting like supportedArchitectures.libc asks
// for the full document, has no libc, so a registry package's snapshot may lack one; one it names is held
export function checkManifest(manifest, pkg, where, major, registry = false) {
  for (const field of ['os', 'cpu', 'libc']) {
    if (registry && field === 'libc' && pkg.libc === undefined) continue
    if (!same(platformList(manifest[field], `${where}: package.json: ${field}`), pkg[field])) throw new DeptreeError(`package.json's ${field} is not the lockfile's`, where)
  }
  const has = hasBin(manifest, major)
  if (has !== undefined && has !== pkg.hasBin) throw new DeptreeError(`package.json ${pkg.hasBin ? 'has no bins, and the lockfile says it has' : 'has bins, and the lockfile says it has none'}`, where)
  if (!same(listed(bundledOf(manifest)), listed(pkg.bundledDependencies))) throw new DeptreeError('package.json bundles other than the lockfile says', where)
}

const bundledOf = (manifest) => manifest.bundleDependencies ?? manifest.bundledDependencies

// pnpm 10 writes an empty list of bundled dependencies, pnpm 11 none; for a
// `false`, as react@16.14.0's package.json has, pnpm 10, 11 and 12 write none,
// and npm publishes none.
const listed = (bundled) => (bundled === false || (Array.isArray(bundled) && bundled.length === 0) ? undefined : bundled)

// Whether pnpm may leave a dependency out of a snapshot: one its package.json
// also has as an optional peer, before 11.28.0 where it installs peers by
// itself, and until 11.28.6 and 12.14.0 in some graphs.
export function createPeerDrop({ pnpm, major }, autoInstallPeers) {
  const since = (version) => compareVersions(pnpm, version) >= 0
  const drops = major >= 12 ? !since('12.14.0') : !since('11.28.6') && (autoInstallPeers || since('11.28.0'))
  return (read, name) => drops && Object.hasOwn(read.peerDependencies ?? {}, name) && read.peerDependenciesMeta?.[name]?.optional === true
}

// Whether a dependency of `pkg` is on the very version or directory of it, as one of a fork may be that an override
// puts in place of what the fork wraps: pnpm leaves it out of the snapshot.
function isItself(pkg, name, spec, where) {
  const local = localOf(spec, where)
  if (local !== undefined) return local.protocol === 'file:' && pkg.resolution.type === 'directory' && pkg.resolution.directory === local.dir
  const { name: wanted, range } = parseSpec(spec, name)
  return wanted === pkg.name && valid(pkg.version ?? '') !== null && validRange(range) !== null && satisfies(pkg.version, range)
}

// Where a path leads from the lockfile's directory. One of a directory's own, as no override gives it, pnpm's releases
// read from there or from that directory, and directories.js holds it to the one pnpm takes.
function leadsTo(name, spec, manifest, pkg, where) {
  const isOwn = pkg.resolution.type === 'directory' && [manifest.dependencies, manifest.optionalDependencies].some((deps) => deps?.[name] === spec)
  const path = isOwn ? BARE_PATH.test(spec) ? spec : /^(?:file|link):(.*)$/su.exec(spec)?.[1] : undefined
  if (path !== undefined) return ['.', pkg.resolution.directory].map((base) => specPath(base, path, where))
  const local = localOf(spec, where)
  return local && [local.dir]
}

// `read` is the package.json as hook.js's hook has it, and `packages` the
// lockfile's, by which a `file:` target is the directory it resolves to.
function checkDependencies(manifest, read, pkg, packages, where, drops) {
  const bundled = bundledOf(manifest)
  const given = new Set([...names(pkg.dependencies), ...names(pkg.optionalDependencies)])
  // pnpm leaves an optional one it cannot resolve, as one never published, out of the snapshot.
  for (const name of names(read.dependencies).filter((dependency) => !drops(read, dependency) && !Object.hasOwn(read.optionalDependencies ?? {}, dependency))) {
    if (bundled === true || (Array.isArray(bundled) && bundled.includes(name)) || given.has(name)) continue
    if (isItself(pkg, name, read.dependencies[name], `${where}: package.json`)) continue
    throw new DeptreeError(`package.json asks for ${quote(name)}, which the lockfile does not give it`, where)
  }
  for (const [name, spec] of [...Object.entries(read.dependencies ?? {}), ...Object.entries(read.optionalDependencies ?? {})]) {
    const target = pkg.dependencies[name] ?? pkg.optionalDependencies[name]
    // One that is a peer too may be what fills the peer.
    if (target === undefined || Object.hasOwn(read.peerDependencies ?? {}, name)) continue
    const dirs = leadsTo(name, spec, manifest, pkg, `${where}: package.json`)
    if (dirs === undefined || dirs.some((dir) => target === `link:${dir}` || (spec.startsWith('file:') && packages[target]?.resolution.directory === dir))) continue
    throw new DeptreeError(`the lockfile gives it ${quote(name)} as ${quote(target)}, and its package.json, overridden, names ${quote(dirs.at(-1))}`, where)
  }
  // A resolved optional peer is filed as optional, and pnpm's compatibility
  // database adds peers to a few packages that their package.json lacks.
  const optional = new Set([...names(read.optionalDependencies), ...names(manifest.peerDependencies), ...names(manifest.peerDependenciesMeta), ...names(pkg.peerDependencies), ...names(pkg.peerDependenciesMeta)])
  for (const name of names(pkg.optionalDependencies)) {
    if (!optional.has(name)) throw new DeptreeError(`the lockfile gives it ${quote(name)} as optional, which its package.json does not`, where)
  }
}

// What is held of a package's files once fetched, for one of its snapshots:
// its package.json, as the hook has it, asks for what the snapshot gives it,
// as `lockfile` has it, though the tree has fewer of its edges.
export function checkFetched(node, got, { lockfile, hook, fresh, drops, unsure }) {
  if (got.manifest === undefined) return
  got.read ??= hook(got.manifest, `${quote(packageKeyOf(node.key))}: package.json`)
  checkDependencies(got.manifest, got.read, lockfile.packages[node.key], lockfile.packages, quote(node.key), drops)
  fresh?.(node, got.read)
  const own = unsure?.get(node.key)?.find((alias) => Object.hasOwn(got.read.dependencies ?? {}, alias))
  if (own !== undefined) throw new DeptreeError(`not supported: ${quote(own)} is a dependency of its own and an optional peer, which pnpm 12 installs with devDependencies left out by what the hash in its key stands for`, quote(node.key))
}

export async function fetchPackage(pkg, where, major, fetching) {
  const { entries, about } = await fetchTarball(pkg.name, pkg.version, pkg.resolution.integrity, where, fetching, pkg.resolution.tarball)
  const files = filesOf(entries, where, major)
  const manifest = readManifest(files, pkg, where)
  checkManifest(manifest, pkg, where, major, true)
  return { files, manifest, about }
}
