import { packageKeyOf } from '@preventive/lockfile/pnpm.js'
import { satisfies } from '@preventive/upstream/semver.js'
import { DeptreeError, quote } from '../error.js'
import { own, readManifest } from '../manifest.js'
import { within } from '../mount.js'
import { readText, typeOf } from '../project.js'
import { extensionsOf } from './extensions.js'
import { reachable } from './nm-hoist.js'
import { localOf, selects } from './overrides.js'
import { checkManifest } from './package.js'
import { packDirectory } from './packlist.js'
import { directOf, isHashed, peerGroupsOf, prodEdgesOf } from './production.js'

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
const childrenOf = (pkg) => Object.entries({ ...pkg.dependencies, ...pkg.optionalDependencies })

// The first of `filled`, peers that directory packages fill, that some importer reaches without having that package:
// it has what it depends on, and what `gives` says a package it reaches is given. Walked up from each such package,
// as a walk down from each importer would cost importers times snapshots.
function firstUnfilled(filled, { importers, packages }, gives) {
  const isLocal = (from) => isDirectory(packages, from)
  const [into, givers] = [new Map(), new Map()]
  const add = (map, target, from) => { if (!map.get(target)?.push(from)) map.set(target, [from]) }
  for (const importer of Object.values(importers)) {
    for (const target of directOf(importer)) {
      add(into, target, importer)
      add(givers, target, importer)
    }
  }
  for (const [key, pkg] of Object.entries(packages)) {
    for (const [alias, target] of childrenOf(pkg)) {
      add(into, target, key)
      if (isLocal(target) && !isLocal(key) && gives(key, alias, target)) add(givers, target, key)
    }
  }
  const above = (starts, skip) => reachable(starts, (from) => into.get(from) ?? [], skip)
  const locals = Map.groupBy(Object.keys(packages).filter(isLocal), packageKeyOf)
  for (const [target, items] of Map.groupBy(filled, (item) => item.target)) {
    const having = above([...above(locals.get(target), (from) => !isLocal(from))].flatMap((key) => givers.get(key) ?? []))
    const reaching = above(items.map(({ key }) => key))
    const lacking = Object.values(importers).find((importer) => reaching.has(importer) && !having.has(importer))
    if (lacking === undefined) continue
    const reached = reachable(directOf(lacking), (key) => prodEdgesOf(packages[key]))
    return items.find(({ key }) => reached.has(key))
  }
  return undefined
}

// The lockfile records no version for a `file:` dependency's directory.
// pnpm 11's and 12's frozen install refuses, as from 11.29 and 12.23, a package from the registry whose
// snapshot links into the project, or takes a directory package, unless that is a project, a peer that
// the importers have it for too, or an override or a package extension names it for the package. One
// whose override has a range for the dependency, which pnpm holds to what its package.json asks, is refused.
export function checkLocalChildren(lockfile, { overrides, extensions }) {
  const { packages } = lockfile
  const projects = new Set(Object.keys(lockfile.importers))
  const peerLinks = new Set()
  // A link is read from the lockfile's directory, an importer's as a snapshot's.
  for (const importer of Object.values(lockfile.importers)) {
    for (const targets of [importer.dependencies, importer.devDependencies, importer.optionalDependencies]) {
      for (const [alias, target] of Object.entries(targets)) {
        if (target.startsWith('link:')) peerLinks.add(`${alias}\0${target.slice(5)}`)
      }
    }
  }
  const refusalOf = (key, alias, dir) => {
    const pkg = packages[key]
    const where = `snapshots[${quote(key)}]`
    const overridden = overrides.filter(({ local, target, parent }) => local?.dir === dir && selects(target, alias)
      && (parent === undefined || (selects(parent, pkg.name) && (!parent.range || parent.range === '*' || satisfies(pkg.version, parent.range)))))
    if (overridden.some(({ target }) => target.range !== undefined && target.range !== '' && target.range !== '*')) {
      return new DeptreeError(`an override with a range for ${quote(alias)} names its directory, which pnpm 11 and 12 take only as far as the package asks for it in that range, and that is not supported`, where)
    }
    if (overridden.length > 0 || extensionsOf(extensions, pkg, where).some(({ extension }) => ['dependencies', 'optionalDependencies'].some((field) => typeof extension[field]?.[alias] === 'string'
      && localOf(extension[field][alias], `${where}: packageExtensions`)?.dir === dir))) return undefined
    return new DeptreeError(`its ${quote(alias)} is the directory ${quote(dir)}, which no project, override or package extension gives it, and which pnpm 11 and 12 refuse`, where)
  }
  const filled = []
  for (const [key, pkg] of Object.entries(packages)) {
    if (isDirectory(packages, key)) continue
    const peers = peerGroupsOf(key)
    for (const [alias, target] of childrenOf(pkg)) {
      const spec = own(pkg.peerDependencies, alias)
      if (/^workspace:(?:[./]|~\/)/u.test(spec) && (isHashed(peers) || peers.some((peer) => peer.startsWith(`${alias}@`)))) {
        throw new DeptreeError(`its peer ${quote(alias)} is a path, ${quote(spec)}, which pnpm 11 and 12 refuse`, `packages[${quote(packageKeyOf(key))}]`)
      }
      const link = target.startsWith('link:') ? target.slice(5) : undefined
      const dir = link ?? packages[target].resolution.directory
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
  const unfilled = firstUnfilled(filled, lockfile, (key, alias, target) => refusalOf(key, alias, packages[target].resolution.directory) === undefined)
  if (unfilled !== undefined) throw unfilled.refusal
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
    if (nodes.has(target) || linked.has(target) || !within('.', target)) continue
    const aliased = ALIASED.exec(target)
    if (aliased !== null && (project === undefined || typeOf(project, `/${target}`) === undefined)) {
      const [, spec, name, range] = aliased
      throw new DeptreeError(`pnpm takes ${quote(spec)} for a path, for its "/", and links to ${quote(target)}${project === undefined ? '' : ', which is not there'}; ${quote(range.replace(':', `:${name}@`))} is the spec that links the workspace package`, quote(path))
    }
    if (project !== undefined) linked.set(target, manifestAt(project, target, quote(path)))
  }
  return linked
}
