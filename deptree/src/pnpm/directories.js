// pnpm 11's check, from 11.28.7, and 12's of each directory snapshot a project reaches
// against the directory's package.json (localDirectoryDepIsUpToDate), and a
// stricter walk of every path for any pnpm, which each lockfile pnpm writes passes.

import { packageKeyOf } from '@preventive/lockfile/pnpm.js'
import { compareVersions, satisfies, valid, validRange } from '@preventive/upstream/semver.js'
import { DeptreeError, quote } from '../error.js'
import { own } from '../manifest.js'
import { KINDS, isPicked, isRemoteSpec, isTag, parseSpec, projectsByDir, specPath } from './frozen.js'
import { manifestAt } from './local.js'
import { reachable } from './nm-hoist.js'
import { BARE_PATH, catalogEntry, catalogOf } from './overrides.js'

const TARBALL = /\.(?:tgz|tar\.gz|tar|tar\.bz2|tbz2|tbz)$/u
const RUNTIMES = new Set(['node', 'deno', 'bun'])
const keysOf = (deps) => Object.keys(deps ?? {})

function filePathOf(key) {
  const at = packageKeyOf(key).indexOf('@file:', 1)
  return at === -1 ? undefined : packageKeyOf(key).slice(at + '@file:'.length)
}
const isDirectoryPath = (path) => path !== undefined && !TARBALL.test(path.toLowerCase())

// Undefined where pnpm finds the catalog misconfigured.
function fromCatalog(catalogs, alias, spec) {
  const catalog = catalogOf(spec)
  if (catalog === undefined) return spec
  const found = catalogEntry(catalogs, catalog, alias)
  if (found === undefined || catalogOf(found) !== undefined || ['link', 'file'].includes(found.split(':')[0])) return undefined
  return found
}

// getPeerSet, leaving out `others` too: an optional peer only in
// peerDependenciesMeta is one at `*`.
function peersOf(read, others = []) {
  const peers = new Map()
  const ownDeps = new Set([...(read.name == null ? [] : [read.name]), ...others, ...keysOf(read.optionalDependencies)])
  for (const [name, range] of Object.entries(read.peerDependencies ?? {})) if (!ownDeps.has(name)) peers.set(name, { range, optional: false })
  for (const [name, meta] of Object.entries(read.peerDependenciesMeta ?? {})) {
    if (!ownDeps.has(name) && meta?.optional === true) peers.set(name, { range: peers.get(name)?.range ?? '*', optional: true })
  }
  return peers
}

// The peers a dependency of the same name is left to: those pnpm installs or one above provides.
const providedPeers = (ctx, read, scope) => new Set(keysOf(read.peerDependencies).filter((peer) => (ctx.autoInstallPeers && read.peerDependenciesMeta?.[peer]?.optional !== true) || scope.has(peer)))

// recordedPeersMatch. pnpm 12 records a peer a dependency is left to too.
function peersDiffer(ctx, read, pkg, scope) {
  const declared = peersOf(read)
  const provided = ctx.major >= 12 ? providedPeers(ctx, read, scope) : new Set()
  const unrecorded = [...peersOf(read, keysOf(read.dependencies).filter((name) => !provided.has(name))).keys()].find((name) => !Object.hasOwn(pkg.peerDependencies, name))
  if (unrecorded !== undefined) return `its peer ${quote(unrecorded)} is not in the lockfile`
  for (const [name, recorded] of Object.entries(pkg.peerDependencies)) {
    const peer = declared.get(name)
    if (peer === undefined) return `the lockfile's peer ${quote(name)} is not one of its peers`
    if (recorded !== peer.range && recorded !== fromCatalog(ctx.catalogs, name, peer.range)) return `its peer ${quote(name)} is ${quote(peer.range)}, and ${quote(recorded)} in the lockfile`
    const optional = own(pkg.peerDependenciesMeta, name)?.optional === true
    if (peer.optional !== optional) return `its peer ${quote(name)} is ${peer.optional ? '' : 'not '}optional, and ${optional ? '' : 'not '}optional in the lockfile`
  }
  return undefined
}

// getNonDevWantedDependencies of prepareDependencyManifest.
function childrenOf(ctx, read, scope, where) {
  let deps = read.dependencies
  if (deps && read.peerDependencies) {
    const shadowed = providedPeers(ctx, read, scope)
    deps = Object.fromEntries(Object.entries(deps).filter(([name]) => !shadowed.has(name)))
  }
  const runtime = [read.engines?.runtime ?? []].flat().find((item) => RUNTIMES.has(item?.name) && item.onFail === 'download' && typeof item.version === 'string' && !own(deps, item.name))
  if (!ctx.strict && runtime !== undefined) throw new DeptreeError(`a ${runtime.name} runtime pnpm ${ctx.major} would hold it to is not supported`, where)
  const optional = read.optionalDependencies ?? {}
  let bundled = read.bundledDependencies ?? read.bundleDependencies
  if (bundled === true) bundled = keysOf(deps)
  const left = new Set(Array.isArray(bundled) ? bundled : [])
  return Object.entries({ ...optional, ...deps }).filter(([alias]) => !left.has(alias)).map(([alias, spec]) => ({ alias, spec, optional: ctx.major === 11 && !ctx.strict ? Boolean(own(optional, alias)) : own(optional, alias) !== undefined }))
}

// pnpm 10 reads a path from the lockfile's directory too, but for a `file:` one.
const leadsTo = (ctx, dir, spec, to, where) => (ctx.major < 11 && !spec.startsWith('file:') ? [dir, '.'] : [dir]).some((base) => specPath(base, spec.replace(/^(?:file|link):/u, ''), where) === specPath('.', to, where))

// lockedVersionSatisfies, which checks only a range strict semver reads; the
// strict walk checks a loose one too. A link is to a project linkWorkspacePackages: deep picks.
function registryChild(ctx, { kind, alias }, spec, to, { where }) {
  if (to.startsWith('link:')) {
    const { name, range } = parseSpec(spec, alias)
    return isPicked(ctx.projects.get(to.slice(5)), { name, range: isTag(range) ? '*' : range }) ? undefined : `${kind}.${alias} is linked to ${quote(to.slice(5))}, which is no project that ${quote(spec)} takes`
  }
  let wanted = { name: alias, range: spec }
  if (spec.startsWith('npm:')) {
    const raw = spec.slice('npm:'.length)
    const at = raw.lastIndexOf('@')
    wanted = at <= 0 ? { name: raw, range: '*' } : { name: raw.slice(0, at), range: raw.slice(at + 1) }
  } else if (valid(spec, { loose: true }) === null && validRange(spec, { loose: true }) === null && encodeURIComponent(spec) !== spec) {
    if (ctx.strict || (ctx.major >= 12 && !isRemoteSpec(spec))) return undefined
    throw new DeptreeError(`${kind}.${alias} is ${quote(spec)}, which is no version, range or tag, and a directory's dependency of another sort that pnpm ${ctx.major} holds to the lockfile is not supported`, where)
  }
  const locked = ctx.packages[to]
  if (locked.name !== wanted.name) return `${kind}.${alias} resolved to ${quote(to)}, which is not ${quote(wanted.name)}`
  if (validRange(wanted.range, { loose: ctx.strict === true }) === null) return undefined
  return typeof locked.version === 'string' && satisfies(locked.version, wanted.range, { loose: true }) ? undefined : `${kind}.${alias} resolved to ${quote(to)}, which is not in ${quote(wanted.range)}`
}

// localSpecIsUpToDate: the specifier's path is read from the directory.
function localChild(ctx, { kind, alias }, spec, to, { dir, where }) {
  if (spec.startsWith('workspace:')) {
    if (ctx.strict) return undefined
    throw new DeptreeError(`a workspace: dependency, ${quote(alias)}, of a directory pnpm ${ctx.major} holds to the lockfile is not supported`, where)
  }
  const path = to.startsWith('link:') ? to.slice(5) : spec.startsWith('file:') ? filePathOf(to) : undefined
  if (path === undefined || !leadsTo(ctx, dir, spec, path, where)) return `${kind}.${alias} is ${quote(to)} in the lockfile, which is not where ${quote(spec)} leads`
  return undefined
}

// A frozen install lets an optional one go unresolved, but for pnpm 12, and `ctx.drops` says
// where pnpm leaves out one that is an optional peer too (package.js).
function missing(ctx, { kind, alias, optional }, pkg, read) {
  if (optional ? ctx.major < 12 && own(pkg.dependencies, alias) === undefined : ctx.drops(read, alias)) return undefined
  // Resolved as the optional peer it is too, which another path to the directory provides.
  if (ctx.strict && !optional && own(pkg.optionalDependencies, alias) !== undefined && own(pkg.peerDependenciesMeta, alias)?.optional === true) return undefined
  const other = optional ? 'dependencies' : 'optionalDependencies'
  return own(pkg[other], alias) === undefined ? `${kind}.${alias} is not in the lockfile` : `${kind}.${alias} is among the lockfile's ${other}`
}

function outdated(why, { pnpm, strict }, where) {
  if (strict) return new DeptreeError(`the lockfile is not up to date with its package.json, as no lockfile pnpm writes is, though a frozen install of pnpm ${pnpm} may take it: ${why}`, where)
  return new DeptreeError(`the lockfile is not up to date with its package.json, which a frozen install of pnpm ${pnpm} refuses: ${why}`, where)
}

function walkChildren(ctx, { key, pkg, dir, read }, scope, visited) {
  const where = quote(key)
  const children = childrenOf(ctx, read, scope, where)
  const expected = new Set([...children.map(({ alias }) => alias), ...peersOf(read).keys(), ...keysOf(read.peerDependencies)])
  for (const kind of ['dependencies', 'optionalDependencies']) {
    const unasked = keysOf(pkg[kind]).find((name) => !expected.has(name))
    if (unasked !== undefined) throw outdated(`${kind}.${unasked} is not one it asks for`, ctx, where)
  }
  const inner = new Set([...scope, ...keysOf(pkg.dependencies), ...keysOf(pkg.optionalDependencies)])
  for (const child of children) {
    const dep = { ...child, kind: child.optional ? 'optionalDependencies' : 'dependencies' }
    const to = own(pkg[dep.kind], child.alias)
    // pnpm 10 leaves out a directory's dependency on itself.
    if (to === undefined && ctx.major < 11 && child.spec.startsWith('file:') && specPath(dir, child.spec.slice(5), where) === specPath('.', dir, where)) continue
    const spec = to === undefined ? undefined : fromCatalog(ctx.catalogs, child.alias, child.spec)
    const local = spec !== undefined && (/^(?:link|file|workspace):/u.test(spec) || BARE_PATH.test(spec))
    const why = to === undefined ? missing(ctx, dep, pkg, read)
      : spec === undefined ? `${dep.kind}.${child.alias}, ${quote(child.spec)}, names no catalog entry pnpm takes`
      : (local ? localChild : registryChild)(ctx, dep, spec, to, { dir, where })
    if (why !== undefined) throw outdated(why, ctx, where)
    if (local && !to.startsWith('link:')) walk(ctx, to, inner, visited)
  }
}

// Hooked with the directory as `dir`, so a path an override gives is read
// from it.
function readOf(ctx, key, dir) {
  if (!ctx.reads.has(dir)) ctx.reads.set(dir, ctx.hook(manifestAt(ctx.project, dir, quote(key)), `${quote(packageKeyOf(key))}: package.json`, { dir }))
  return ctx.reads.get(dir)
}

// `scope` is the aliases above the snapshot; it is passed when reached again
// with the same `ctx.keyOf` of them.
function walk(ctx, key, scope, visited) {
  const pkg = ctx.packages[key]
  if (pkg.resolution.type !== 'directory') return
  const dir = pkg.resolution.directory
  if (!ctx.installed.has(dir)) throw new DeptreeError('a dependency on a local directory is supported only where a file: override names it', quote(key))
  const read = readOf(ctx, key, dir)
  const taken = ctx.keyOf(read, scope)
  const scopes = visited.get(key) ?? new Set()
  if (scopes.has(taken)) return
  visited.set(key, scopes.add(taken))
  const why = peersDiffer(ctx, read, pkg, scope)
  if (why !== undefined) throw outdated(why, ctx, quote(key))
  walkChildren(ctx, { key, pkg, dir, read }, scope, visited)
}

// pnpm keys a visit by the aliases above that are its peers or any recorded;
// keying by those that are any directory's peers holds every path it may take.
const among = (scope, names) => [...new Set(names)].filter((name) => scope.has(name)).sort().join('\0')

const targetsOf = (importer) => KINDS.flatMap((kind) => Object.values(importer[kind]))

// findNestedDirectoryPackages: each directory a package not from a directory
// depends on, with the packages above it, the aliases they depend by, and the first project that reaches it.
function nestedOf({ packages, importers }) {
  const isDirectory = (key) => packages[key].resolution.type === 'directory'
  const edges = (pkg) => [...Object.entries(pkg.dependencies), ...Object.entries(pkg.optionalDependencies)].filter(([, to]) => !to.startsWith('link:'))
  const nested = new Set()
  const parents = new Map()
  for (const [key, pkg] of Object.entries(packages)) {
    for (const [, to] of edges(pkg)) {
      if (!isDirectory(key) && isDirectory(to)) nested.add(to)
      if (!parents.has(to)) parents.set(to, [])
      parents.get(to).push(key)
    }
  }
  const parentsOf = (key) => parents.get(key) ?? []
  return [...nested].map((key) => {
    const above = reachable(parentsOf(key), parentsOf, (parent) => parent === key)
    const lowest = Object.keys(importers).sort().find((id) => targetsOf(importers[id]).some((to) => to === key || above.has(to)))
    return { key, above, lowest: importers[lowest], aliases: [...above].flatMap((parent) => edges(packages[parent]).map(([alias]) => alias)) }
  })
}

// Each directory a project depends on by `file:`, then each a dependency
// reaches through a package not from a directory.
function startsOf(manifest, importer, nested) {
  const scope = new Set(KINDS.flatMap((kind) => keysOf(manifest[kind])))
  const starts = []
  for (const kind of KINDS) {
    for (const [alias, to] of Object.entries(importer[kind])) {
      const spec = importer.specifiers[alias] ?? ''
      const direct = (spec.startsWith('file:') && isDirectoryPath(spec)) || isDirectoryPath(filePathOf(to))
      if (own(manifest[kind], alias) && !to.startsWith('link:') && direct) starts.push({ key: to, scope, direct: true })
    }
  }
  const reached = new Set(targetsOf(importer))
  for (const { key, above, lowest, aliases } of nested) {
    if (reached.has(key) || [...above].some((parent) => reached.has(parent))) starts.push({ key, scope: new Set([...aliases, ...scope]), direct: false, isLowest: lowest === importer })
  }
  return starts
}

// Gives no check where no package is from a directory, as only those are held to one.
export function createDirectoryCheck(lockfile, { host, hook, project, projects, installed, settings, drops }) {
  const since = (version) => compareVersions(host.pnpm, version) >= 0
  const { packages } = lockfile
  if (!Object.values(packages).some((pkg) => pkg.resolution.type === 'directory')) return undefined
  const ctx = { packages, hook, project, projects: projectsByDir(projects), installed, drops, ...host, autoInstallPeers: settings.autoInstallPeers, catalogs: settings.catalogs, reads: new Map() }
  const recorded = [...new Set(Object.values(packages).flatMap((pkg) => keysOf(pkg.peerDependencies)))]
  const directories = Object.entries(packages).filter(([, pkg]) => pkg.resolution.type === 'directory' && installed.has(pkg.resolution.directory))
  let everyPeer, nested
  const everyPeerOf = () => (everyPeer ??= [...recorded, ...directories.flatMap(([key, pkg]) => keysOf(readOf(ctx, key, pkg.resolution.directory).peerDependencies))])
  const pnpmWalk = { ...ctx, keyOf: (read, scope) => among(scope, [...keysOf(read.peerDependencies), ...recorded]) }
  const strictWalk = { ...ctx, strict: true, keyOf: (read, scope) => among(scope, everyPeerOf()) }
  // pnpm 12 walks from the first project that reaches it a directory a package not from one depends on.
  const isHeld = ({ direct, isLowest }) => (host.major >= 12 ? direct || isLowest : host.major === 11 && since(direct ? '11.28.7' : '11.28.10'))
  return (manifest, importer) => {
    nested ??= nestedOf(lockfile)
    const starts = startsOf(manifest, importer, nested)
    // Before 11.28.9 each dependency of a project has a walk of its own.
    const shared = new Map()
    for (const { key, scope, direct } of starts.filter(isHeld)) walk(pnpmWalk, key, scope, direct && !since('11.28.9') ? new Map() : shared)
    const every = new Map()
    for (const { key, scope } of starts) walk(strictWalk, key, scope, every)
  }
}
