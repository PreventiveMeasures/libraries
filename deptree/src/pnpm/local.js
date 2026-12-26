import { packageKeyOf } from '@preventive/lockfile/pnpm.js'
import { compareVersions, satisfies, valid, validRange } from '@preventive/upstream/semver.js'
import { DeptreeError, difference, quote } from '../error.js'
import { own, readManifest } from '../manifest.js'
import { readText, typeOf } from '../project.js'
import { extensionsOf } from './extensions.js'
import { isRemoteSpec, parseSpec } from './frozen.js'
import { localOf, selects } from './overrides.js'
import { checkManifest } from './package.js'
import { packDirectory } from './packlist.js'
import { splitSuffix } from './patches.js'

export function manifestAt(project, dir, where) {
  const text = readText(project, `/${dir}/package.json`, where)
  if (text === undefined) throw new DeptreeError(`${quote(dir)} ${typeOf(project, `/${dir}`) === undefined ? 'is not in' : 'holds no package.json in'} the project given`, where)
  return readManifest(text, where)
}

// One by `workspace:` names a project mostly, and is read where it is linked (readLinked).
export function checkLocalOverrides(overrides, project) {
  const installed = new Set()
  for (const { selector, local } of overrides) {
    if (local === undefined || local.protocol === 'workspace:') continue
    const where = `overrides[${quote(selector)}]`
    if (project === undefined) throw new DeptreeError(`an override to a directory, ${quote(local.dir)}, is read only from a project given`, where)
    if (local.protocol === 'file:' && typeOf(project, `/${local.dir}`) === 'file') throw new DeptreeError(`${quote(local.dir)} is a file in the project given, and an override to a tarball is not supported`, where)
    manifestAt(project, local.dir, where)
    if (local.protocol === 'file:') installed.add(local.dir)
  }
  return installed
}

const isDirectory = (packages, key) => packages[key]?.resolution.type === 'directory'
const edgesOf = (pkg) => Object.entries({ ...pkg.dependencies, ...pkg.optionalDependencies })
const isRanged = ({ target }) => target.range !== undefined && target.range !== '' && target.range !== '*'

// The first of `filled`, peers that directory packages fill, that some importer reaches without having that package:
// it has those it depends on, those an override or a package extension gives a package it reaches, as `gives` has it,
// and those that these depend on. Walked up from each such package, as a walk down from each importer would cost
// importers times snapshots.
function firstUnfilled(filled, importers, packages, gives) {
  const locals = Map.groupBy(Object.keys(packages).filter((key) => isDirectory(packages, key)), packageKeyOf)
  const isLocal = (from) => typeof from === 'string' && isDirectory(packages, from)
  const [into, givers] = [new Map(), new Map()]
  const add = (map, target, from) => { if (!map.get(target)?.push(from)) map.set(target, [from]) }
  const directOf = (importer) => Object.values({ ...importer.dependencies, ...importer.devDependencies, ...importer.optionalDependencies }).filter((target) => !target.startsWith('link:'))
  for (const importer of importers) {
    for (const target of directOf(importer)) {
      add(into, target, importer)
      if (isLocal(target)) add(givers, target, importer)
    }
  }
  for (const [key, pkg] of Object.entries(packages)) {
    for (const [alias, target] of edgesOf(pkg)) {
      if (target.startsWith('link:')) continue
      add(into, target, key)
      if (isLocal(target) && !isLocal(key) && gives(key, alias, target)) add(givers, target, key)
    }
  }
  const above = (starts, follows = () => true) => {
    const seen = new Set(starts)
    for (const key of seen) for (const from of into.get(key) ?? []) if (follows(from)) seen.add(from)
    return seen
  }
  for (const [target, items] of Map.groupBy(filled, (item) => item.target)) {
    const having = above([...above(locals.get(target), isLocal)].flatMap((key) => givers.get(key) ?? []))
    const reaching = above(items.map(({ key }) => key))
    const lacking = importers.find((importer) => reaching.has(importer) && !having.has(importer))
    if (lacking === undefined) continue
    const reached = new Set(directOf(lacking))
    for (const key of reached) for (const [, next] of edgesOf(packages[key])) if (!next.startsWith('link:')) reached.add(next)
    return items.find(({ key }) => reached.has(key))
  }
  return undefined
}

// The lockfile records no version for a `file:` dependency's directory.
// pnpm 11's and 12's frozen install refuses, as from 11.29 and 12.23, a package from the registry whose
// snapshot links into the project, or takes a directory package, unless that is a project, a peer that
// an importer links to it too or that each importer of the package has that directory package for, or an override or
// a package extension names it for the package. One whose override has a range for the dependency, which pnpm holds
// to what its package.json asks, is refused.
export function checkLocalChildren(lockfile, { overrides, extensions }) {
  const { packages } = lockfile
  const importers = Object.values(lockfile.importers)
  const projects = new Set(Object.keys(lockfile.importers))
  const peerLinks = new Set()
  // A link is read from the lockfile's directory, an importer's as a snapshot's.
  for (const importer of importers) {
    for (const targets of [importer.dependencies, importer.devDependencies, importer.optionalDependencies]) {
      for (const [alias, target] of Object.entries(targets)) {
        if (target.startsWith('link:')) peerLinks.add(`${alias}\0${target.slice(5)}`)
      }
    }
  }
  const overriding = (pkg, alias, dir) => overrides.filter(({ local, target, parent }) => local?.dir === dir && selects(target, alias)
    && (parent === undefined || (selects(parent, pkg.name) && (!parent.range || parent.range === '*' || satisfies(pkg.version, parent.range)))))
  const extended = (pkg, alias, dir, where) => extensionsOf(extensions, pkg, where).some(({ extension }) => ['dependencies', 'optionalDependencies'].some((field) => typeof extension[field]?.[alias] === 'string'
    && localOf(extension[field][alias], `${where}: packageExtensions`)?.dir === dir))
  const whereOf = (key) => `snapshots[${quote(key)}]`
  const refusalOf = (key, alias, dir) => {
    const overridden = overriding(packages[key], alias, dir)
    if (overridden.some(isRanged)) {
      return new DeptreeError(`an override with a range for ${quote(alias)} names its directory, which pnpm 11 and 12 take only as far as the package asks for it in that range, and that is not supported`, whereOf(key))
    }
    if (overridden.length > 0 || extended(packages[key], alias, dir, whereOf(key))) return undefined
    return new DeptreeError(`its ${quote(alias)} is the directory ${quote(dir)}, which no project, override or package extension gives it, and which pnpm 11 and 12 refuse`, whereOf(key))
  }
  const filled = []
  for (const [key, pkg] of Object.entries(packages)) {
    if (pkg.resolution.type === 'directory') continue
    for (const [alias, target] of edgesOf(pkg)) {
      const link = target.startsWith('link:') ? target.slice(5) : undefined
      const dir = link ?? (isDirectory(packages, target) ? packages[target].resolution.directory : undefined)
      if (dir === undefined || (link !== undefined && projects.has(link))) continue
      const peer = Object.hasOwn(pkg.peerDependencies, alias) || Object.hasOwn(pkg.peerDependenciesMeta, alias)
      if (link !== undefined && peer && peerLinks.has(`${alias}\0${link}`)) continue
      const refusal = refusalOf(key, alias, dir)
      if (refusal === undefined) continue
      if (link !== undefined || !peer) throw refusal
      filled.push({ key, target: packageKeyOf(target), refusal })
    }
  }
  if (filled.length === 0) return
  const gives = (key, alias, target) => {
    const { directory } = packages[target].resolution
    return overriding(packages[key], alias, directory).some((override) => !isRanged(override)) || extended(packages[key], alias, directory, whereOf(key))
  }
  const unfilled = firstUnfilled(filled, importers, packages, gives)
  if (unfilled !== undefined) throw unfilled.refusal
}

// pnpm refuses from 11.29 and 12.23 a package from the registry whose peer is a `workspace:` path, as it writes one an
// override gives, where the snapshot has that peer resolved. It takes the package where a directory package has the
// same peer, but the directory is refused before this: its package.json has the path otherwise than pnpm writes it.
export function checkLocalPeers({ packages }, { pnpm, major }) {
  if (compareVersions(pnpm, major === 11 ? '11.29.0' : '12.23.0') < 0) return
  for (const [key, pkg] of Object.entries(packages)) {
    if (isDirectory(packages, key)) continue
    for (const [alias, spec] of Object.entries(pkg.peerDependencies)) {
      if (!/^workspace:(?:[./]|~\/)/u.test(spec) || !edgesOf(pkg).some(([name]) => name === alias)) continue
      // A suffix hashed names no peer, and counts for each.
      if (!splitSuffix(key)?.segments.some((peer) => peer.startsWith(`(${alias}@`) || !/[@=]/u.test(peer))) continue
      throw new DeptreeError(`its peer ${quote(alias)} is a path, ${quote(spec)}, which pnpm ${pnpm} refuses`, `packages[${quote(packageKeyOf(key))}]`)
    }
  }
}

export function readDirectoryPackage(project, pkg, where, host) {
  const { directory } = pkg.resolution
  const manifest = manifestAt(project, directory, where)
  if (manifest.name !== pkg.name) throw new DeptreeError(`its package.json is for ${quote(String(manifest.name))}`, where)
  const files = packDirectory(project, directory, manifest, host.pnpm, where)
  checkManifest(manifest, pkg, where, host.major)
  return { files, manifest, local: true }
}

// pnpm takes `npm:@scope/name@workspace:<range>` for a path, for its `/`,
// which no other resolver takes, and links to a directory of that name.
const ALIASED = /(?:^|\/)(npm:(@[^/]+\/[^/]+)@(workspace:[^/]*))$/u

// The projects' manifests, then those of the directories links lead to in the project given. pnpm links to a
// directory that is not there all the same, warning at most as it resolves: refused, from the project given, or
// without it for the spec pnpm takes for a path, unless the project holds that directory
export function readLinked(links, nodes, projects, project) {
  const linked = new Map(projects)
  for (const [path, target] of links) {
    if (nodes.has(target) || linked.has(target) || target === '..' || target.startsWith('../')) continue
    const aliased = ALIASED.exec(target)
    if (aliased !== null && (project === undefined || typeOf(project, `/${target}`) === undefined)) {
      const [, spec, name, range] = aliased
      throw new DeptreeError(`pnpm takes ${quote(spec)} for a path, for its "/", and links to ${quote(target)}${project === undefined ? '' : ', which is not there'}; ${quote(range.replace(':', `:${name}@`))} is the spec that links the workspace package`, quote(path))
    }
    if (project !== undefined) linked.set(target, manifestAt(project, target, quote(path)))
  }
  return linked
}

// Whether pnpm 12 takes `target` to be what `spec` asks for.
function resolvesTo(name, spec, target, packages) {
  if (target.startsWith('link:')) return false
  const locked = packages[target]
  const { name: wanted, range } = parseSpec(spec, name)
  if (locked.name !== wanted) return false
  const version = valid(locked.version ?? '')
  return validRange(range) === null || version === null || satisfies(version, range)
}

const partition = (items, test) => [items.filter(test), items.filter((item) => !test(item))]
const outdated = (why, where) => new DeptreeError(`the lockfile is not up to date with its package.json, which a frozen install of pnpm 12 refuses: ${why}`, where)

// Whether `spec`, the dependency `name`, may be held to the version it is locked to; one of a local path, held to
// where it is linked, may not. pnpm 12 before 12.22.0 refuses the lockfile it writes for a path alone, as an
// override gives it.
function isHeld(kind, name, spec, where, takesPaths = false) {
  if (spec.startsWith('file:') || spec.startsWith('link:')) return false
  if (spec.startsWith('workspace:')) throw new DeptreeError(`a workspace: dependency, ${quote(name)}, of a directory pnpm 12 holds to the lockfile is not supported`, where)
  // pnpm 12 holds one at a full commit or a tarball URL to the source the lockfile locks it to.
  if (isRemoteSpec(spec)) throw new DeptreeError(`a git or URL dependency, ${quote(name)}, of a directory pnpm 12 holds to the lockfile is not supported`, where)
  if (localOf(spec, where) === undefined) return true
  if (!takesPaths) throw outdated(`${kind}.${name} is not resolved as it asks`, where)
  return false
}

const optionalPeers = (meta) => Object.entries(meta ?? {}).filter(([, item]) => item?.optional === true).map(([name]) => name).sort()

// `read` is the hooked package.json. A peer only in peerDependenciesMeta is one
// at `*`, and an optional peer may be among the optional dependencies too; one
// in both lists is optional, at the dependency's range.
function checkFresh(read, pkg, { packages, autoInstallPeers }, where) {
  const optional = read.optionalDependencies ?? {}
  const [both, deps] = partition(Object.entries(read.dependencies ?? {}), ([name]) => Object.hasOwn(optional, name))
  const wanted = { dependencies: Object.fromEntries(deps), optionalDependencies: { ...optional, ...Object.fromEntries(both) } }
  const optionalNames = optionalPeers(read.peerDependenciesMeta)
  const peers = { ...Object.fromEntries(optionalNames.map((name) => [name, '*'])), ...read.peerDependencies }
  const others = { dependencies: read.peerDependencies ?? {}, optionalDependencies: Object.fromEntries(optionalNames.map((name) => [name, peers[name]])) }
  for (const kind of ['dependencies', 'optionalDependencies']) {
    for (const name of Object.keys(pkg[kind])) {
      if (!Object.hasOwn(wanted[kind], name) && !Object.hasOwn(others[kind], name)) throw outdated(`${kind}.${name} is not one it asks for`, where)
    }
    for (const [name, spec] of Object.entries(wanted[kind])) {
      const target = pkg[kind][name]
      if (target === undefined) {
        if (kind === 'optionalDependencies') continue
        throw outdated(`${kind}.${name} is not in the lockfile`, where)
      }
      if (isHeld(kind, name, spec, where) && !resolvesTo(name, spec, target, packages)) throw outdated(`${kind}.${name} is not resolved as it asks`, where)
    }
  }
  // A peer that is its own dependency too may go unrecorded, but where pnpm installs it.
  const unrecorded = (name) => !Object.hasOwn(pkg.peerDependencies, name) && Object.hasOwn(read.dependencies ?? {}, name) && !(autoInstallPeers && !optionalNames.includes(name))
  const recorded = Object.fromEntries(Object.entries(peers).filter(([name]) => !unrecorded(name)))
  const peersDiffer = difference(recorded, pkg.peerDependencies, ['its package.json', 'the lockfile'])
  if (peersDiffer !== undefined) throw outdated(`its peerDependencies are not the lockfile's: ${peersDiffer}`, where)
  if (JSON.stringify(optionalNames.filter((name) => Object.hasOwn(recorded, name))) !== JSON.stringify(optionalPeers(pkg.peerDependenciesMeta))) throw outdated('which of its peers are optional is not the lockfile\'s', where)
}

// From 12.12.0, where pnpm leaves a dependency that is a peer it installs to the peer, which is then recorded. The walk
// of directories.js holds the rest.
function checkSpecs(read, pkg, { autoInstallPeers, takesPaths }, where) {
  const isInstalled = (name) => read.peerDependenciesMeta?.[name]?.optional !== true && !Object.hasOwn(read.optionalDependencies ?? {}, name)
  const unrecorded = Object.keys(read.dependencies ?? {}).find((name) => autoInstallPeers && Object.hasOwn(read.peerDependencies ?? {}, name) && isInstalled(name) && !Object.hasOwn(pkg.peerDependencies, name))
  if (unrecorded !== undefined) throw outdated(`its peer ${quote(unrecorded)} is not in the lockfile`, where)
  for (const kind of ['dependencies', 'optionalDependencies']) {
    for (const [name, spec] of Object.entries(read[kind] ?? {})) {
      if (own(pkg.dependencies, name) !== undefined || own(pkg.optionalDependencies, name) !== undefined) isHeld(kind, name, spec, where, takesPaths)
    }
  }
}

// pnpm 12's check, before it installs, of each snapshot a project depends on by
// a `file:` specifier to a directory, made from 12.8.0. Before 12.17.0 it reads
// the package.json without its extensions, refusing the lockfile it wrote of one extended.
export function createFreshnessCheck(lockfile, { pnpm }, extensions, autoInstallPeers) {
  if (compareVersions(pnpm, '12.8.0') < 0) return undefined
  const unextended = compareVersions(pnpm, '12.17.0') < 0
  const walked = compareVersions(pnpm, '12.12.0') >= 0
  const takesPaths = compareVersions(pnpm, '12.22.0') >= 0
  const direct = new Set()
  for (const importer of Object.values(lockfile.importers)) {
    for (const [name, target] of Object.entries({ ...importer.dependencies, ...importer.devDependencies, ...importer.optionalDependencies })) {
      const spec = importer.specifiers[name]
      if (target.startsWith('link:') || !spec?.startsWith('file:') || /\.(?:tgz|tar\.gz|tar)$/u.test(spec)) continue
      if (lockfile.packages[target].resolution.type === 'directory') direct.add(target)
    }
  }
  return (node, read) => {
    if (!direct.has(node.key)) return
    const where = quote(node.key)
    if (unextended && extensionsOf(extensions, read, where).length > 0) throw new DeptreeError('a package extension names it, and pnpm 12 before 12.17.0 holds a directory to its package.json without one, which is not supported', where)
    if (walked) checkSpecs(read, lockfile.packages[node.key], { autoInstallPeers, takesPaths }, where)
    else checkFresh(read, lockfile.packages[node.key], { packages: lockfile.packages, autoInstallPeers }, where)
  }
}
