// pnpm 11's check, from 11.28.7, of each directory snapshot a project reaches
// against the directory's package.json (localDirectoryDepIsUpToDate), and a
// stricter walk of every path for any pnpm, which each lockfile pnpm writes passes.

import { packageKeyOf } from '@preventive/lockfile/pnpm.js'
import { compareVersions, satisfies, valid, validRange } from '@preventive/upstream/semver.js'
import { DeptreeError, quote } from '../error.js'
import { own } from '../manifest.js'
import { KINDS, isPicked, isTag, parseSpec, projectsByDir, specPath } from './frozen.js'
import { manifestAt } from './local.js'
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

// recordedPeersMatch. pnpm 12 holds the lockfile to have, from 12.15.0, a peer a dependency is left to.
function peersDiffer(ctx, read, pkg, scope) {
  const { catalogs } = ctx
  const declared = peersOf(read)
  const provided = ctx.recordsProvided ? providedPeers(ctx, read, scope) : new Set()
  const unrecorded = [...peersOf(read, keysOf(read.dependencies).filter((name) => !provided.has(name))).keys()].find((name) => !Object.hasOwn(pkg.peerDependencies, name))
  if (unrecorded !== undefined) return `its peer ${quote(unrecorded)} is not in the lockfile`
  for (const [name, recorded] of Object.entries(pkg.peerDependencies)) {
    const peer = declared.get(name)
    if (peer === undefined) return `the lockfile's peer ${quote(name)} is not one of its peers`
    if (recorded !== peer.range && recorded !== fromCatalog(catalogs, name, peer.range)) return `its peer ${quote(name)} is ${quote(peer.range)}, and ${quote(recorded)} in the lockfile`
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
  if (!ctx.strict && runtime !== undefined) throw new DeptreeError(`a ${runtime.name} runtime pnpm 11 would hold it to is not supported`, where)
  const optional = read.optionalDependencies ?? {}
  let bundled = read.bundledDependencies ?? read.bundleDependencies
  if (bundled === true) bundled = keysOf(deps)
  const left = new Set(Array.isArray(bundled) ? bundled : [])
  return Object.entries({ ...optional, ...deps }).filter(([alias]) => !left.has(alias)).map(([alias, spec]) => ({ alias, spec, optional: ctx.strict ? own(optional, alias) !== undefined : Boolean(own(optional, alias)) }))
}

// A path alone an override gives, which pnpm 10 reads from the lockfile's
// directory, as pnpm 12 before 12.22.0 may one of the directory's own, or a
// project linkWorkspacePackages: deep links a range to.
function linkedChild(ctx, { kind, alias }, spec, to, { dir, where }) {
  const target = to.slice('link:'.length)
  const linked = `${kind}.${alias} is linked to ${quote(target)}`
  const isPath = BARE_PATH.test(spec)
  if (!(isPath ? ctx.takesPaths : ctx.takesProjects)) throw outdated(`${linked}, and pnpm ${ctx.major} holds ${quote(spec)}, which is neither link: nor file:, to a package the lockfile resolves, refusing even the lockfile it writes`, { pnpm: ctx.pnpm }, where)
  if (isPath) return (ctx.strict && compareVersions(ctx.pnpm, '12.22.0') < 0 ? [dir, '.'] : [dir]).some((base) => specPath(base, spec, where) === target) ? undefined : `${linked}, which is not where ${quote(spec)} leads`
  const project = ctx.projects.get(target)
  if (project === undefined) return `${linked}, which is no project`
  const { name, range } = parseSpec(spec, alias)
  return isPicked(project, { name, range: isTag(range) ? '*' : range }) ? undefined : `${linked}, which is ${quote(`${project.name ?? ''}@${project.version ?? ''}`)}, not ${quote(spec)}`
}

// lockedVersionSatisfies, which checks only a range strict semver reads; the
// strict walk checks a loose one too.
function registryChild(ctx, { kind, alias }, spec, to, { where }) {
  let wanted = { name: alias, range: spec }
  if (spec.startsWith('npm:')) {
    const raw = spec.slice('npm:'.length)
    const at = raw.lastIndexOf('@')
    wanted = at <= 0 ? { name: raw, range: '*' } : { name: raw.slice(0, at), range: raw.slice(at + 1) }
  } else if (valid(spec, { loose: true }) === null && validRange(spec, { loose: true }) === null && encodeURIComponent(spec) !== spec) {
    if (ctx.strict) return undefined
    throw new DeptreeError(`${kind}.${alias} is ${quote(spec)}, which is no version, range or tag, and a directory's dependency of another sort that pnpm 11 holds to the lockfile is not supported`, where)
  }
  const locked = ctx.packages[to]
  if (locked.name !== wanted.name) return `${kind}.${alias} resolved to ${quote(to)}, which is not ${quote(wanted.name)}`
  if (validRange(wanted.range, { loose: ctx.strict === true }) === null) return undefined
  return typeof locked.version === 'string' && satisfies(locked.version, wanted.range, { loose: true }) ? undefined : `${kind}.${alias} resolved to ${quote(to)}, which is not in ${quote(wanted.range)}`
}

// localSpecIsUpToDate: the specifier's path is read from the directory. Before it, pnpm reads a `link:` one of the
// directory's own from the lockfile's directory.
function localChild(ctx, { kind, alias }, spec, to, { dir, where }) {
  if (spec.startsWith('workspace:')) {
    if (ctx.strict) return undefined
    throw new DeptreeError(`a workspace: dependency, ${quote(alias)}, of a directory pnpm 11 holds to the lockfile is not supported`, where)
  }
  const path = to.startsWith('link:') ? to.slice(5) : spec.startsWith('file:') ? filePathOf(to) : undefined
  const bases = ctx.strict && spec.startsWith('link:') && compareVersions(ctx.pnpm, '12.8.0') < 0 ? [dir, '.'] : [dir]
  if (path === undefined || !bases.some((base) => specPath(base, spec.slice(5), where) === specPath('.', path, where))) return `${kind}.${alias} is ${quote(to)} in the lockfile, which is not where ${quote(spec)} leads`
  return undefined
}

// A frozen install lets an optional one go unresolved, but for pnpm 12 from
// 12.30.0, and before 12.15.0 one in both lists. `ctx.drops` says where pnpm
// leaves out one that is an optional peer too (package.js).
function missing(ctx, { kind, alias, optional }, pkg, read, where) {
  const unresolved = ctx.major < 12 || (compareVersions(ctx.pnpm, '12.30.0') < 0 && (compareVersions(ctx.pnpm, '12.15.0') >= 0 || own(read.dependencies, alias) === undefined))
  if (optional ? unresolved && own(pkg.dependencies, alias) === undefined : ctx.drops?.(read, alias)) return undefined
  const other = optional ? 'dependencies' : 'optionalDependencies'
  if (own(pkg[other], alias) === undefined) return `${kind}.${alias} is not in the lockfile`
  const why = `${kind}.${alias} is among the lockfile's ${other}`
  if (!ctx.strict || optional || own(pkg.peerDependenciesMeta, alias)?.optional !== true) return why
  // Resolved as the optional peer it is too, which another path to the directory provides.
  if (ctx.holdsPath) throw outdated(why, { pnpm: ctx.pnpm }, where)
  return undefined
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
    // Left out of the snapshot, which pnpm refuses once it holds a directory to it.
    if (to === undefined && ctx.takesSelf && child.spec.startsWith('file:') && specPath(dir, child.spec.slice(5), where) === specPath('.', dir, where)) continue
    const spec = to === undefined ? undefined : fromCatalog(ctx.catalogs, child.alias, child.spec)
    const local = spec !== undefined && /^(?:link|file|workspace):/u.test(spec)
    const why = to === undefined ? missing(ctx, dep, pkg, read, where)
      : spec === undefined ? `${dep.kind}.${child.alias}, ${quote(child.spec)}, names no catalog entry pnpm takes`
      : (local ? localChild : to.startsWith('link:') ? linkedChild : registryChild)(ctx, dep, spec, to, { dir, where })
    if (why !== undefined) throw outdated(why, ctx, where)
    if (local && !to.startsWith('link:')) walk(ctx, to, inner, visited)
  }
}

// Hooked with the directory as `dir`, so a path an override gives is read
// from it; `plain`, as for any package.
function readOf(ctx, key, dir, plain = false) {
  const reads = plain ? ctx.plain : ctx.reads
  if (!reads.has(dir)) reads.set(dir, ctx.hook(manifestAt(ctx.project, dir, quote(key)), `${quote(packageKeyOf(key))}: package.json`, plain ? {} : { dir }))
  return reads.get(dir)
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
// depends on, with the packages above it and the aliases they depend by, and
// the lowest project that reaches it.
function nestedOf({ packages, importers }) {
  const isDirectory = (key) => packages[key].resolution.type === 'directory'
  const edges = (pkg) => [...Object.entries(pkg.dependencies), ...Object.entries(pkg.optionalDependencies)].filter(([, to]) => !to.startsWith('link:'))
  const nested = new Set()
  const parents = new Map()
  for (const [key, pkg] of Object.entries(packages)) {
    for (const [, to] of edges(pkg)) {
      if (!isDirectory(key) && to.includes('file:') && isDirectory(to)) nested.add(to)
      if (!parents.has(to)) parents.set(to, [])
      parents.get(to).push(key)
    }
  }
  return [...nested].map((key) => {
    const above = new Set()
    const queue = [key]
    while (queue.length > 0) {
      for (const parent of parents.get(queue.pop()) ?? []) {
        if (parent === key || above.has(parent)) continue
        above.add(parent)
        queue.push(parent)
      }
    }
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

// `fresh` is pnpm 12's own check (local.js), run first for its message.
// Gives no check where no package is from a directory, as only those are held to one.
export function createDirectoryCheck(lockfile, { host, hook, project, projects, installed, settings, fresh, drops }) {
  const since = (version) => compareVersions(host.pnpm, version) >= 0
  const { packages } = lockfile
  if (!Object.values(packages).some((pkg) => pkg.resolution.type === 'directory')) return undefined
  const ctx = { packages, hook, project, projects: projectsByDir(projects), installed, drops, ...host, autoInstallPeers: settings.autoInstallPeers, catalogs: settings.catalogs ?? {}, reads: new Map(), plain: new Map() }
  const recorded = [...new Set(Object.values(packages).flatMap((pkg) => keysOf(pkg.peerDependencies)))]
  const directories = Object.entries(packages).filter(([, pkg]) => pkg.resolution.type === 'directory' && installed.has(pkg.resolution.directory))
  let everyPeer, nested
  const everyPeerOf = () => (everyPeer ??= [...recorded, ...directories.flatMap(([key, pkg]) => keysOf(readOf(ctx, key, pkg.resolution.directory).peerDependencies))])
  const pnpmWalk = { ...ctx, takesPaths: since('11.28.13'), takesProjects: since('11.29.0'), keyOf: (read, scope) => among(scope, [...keysOf(read.peerDependencies), ...recorded]) }
  const strictWalk = { ...ctx, strict: true, takesPaths: true, takesProjects: host.major < 12 || since('12.23.0'), recordsProvided: since('12.15.0'), takesSelf: !since(host.major < 12 ? '11.28.7' : '12.8.0'), keyOf: (read, scope) => among(scope, everyPeerOf()) }
  // From 12.15.0 pnpm 12 holds a directory to each path to it from a project that depends on it by `file:`, and from
  // 12.17.0 to that of the lowest project where a package from no directory is on it, refusing a lockfile it wrote.
  const pathWalk = { ...strictWalk, holdsPath: true }
  const isHeld = ({ direct, isLowest }) => (direct ? since('12.15.0') : isLowest && since('12.17.0'))
  return (manifest, importer) => {
    nested ??= nestedOf(lockfile)
    const starts = startsOf(manifest, importer, nested)
    if (host.major === 11 && since('11.28.7')) {
      // Before 11.28.9 each dependency of a project has a walk of its own.
      const shared = new Map()
      for (const { key, scope, direct } of starts) {
        if (direct || since('11.28.10')) walk(pnpmWalk, key, scope, direct && !since('11.28.9') ? new Map() : shared)
      }
    }
    for (const { key, direct } of fresh === undefined ? [] : starts) {
      const { resolution } = packages[key]
      if (direct && resolution.type === 'directory' && installed.has(resolution.directory)) fresh({ key }, readOf(ctx, key, resolution.directory, true))
    }
    const every = new Map()
    const held = new Map()
    for (const start of starts) walk(...(isHeld(start) ? [pathWalk, start.key, start.scope, held] : [strictWalk, start.key, start.scope, every]))
  }
}
