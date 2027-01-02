// Which snapshots a frozen install leaves out. pnpm 10 walks depth first (@pnpm/lockfile.filtering),
// the first reach deciding, the projects in inReadOrder; pnpm 11 breadth first by edge kind.

import { satisfies } from '@preventive/upstream/semver.js'
import { DeptreeError, quote } from '../error.js'
import { readRange } from '../npm/versions.js'
import { depthFirst, reachable } from './nm-hoist.js'
import { prodEdgesOf } from './production.js'

// pnpm's checkList. pnpm 10 counts the exclusions over every value the host
// is taken to be, so a list of them alone takes nothing where there is more
// than one.
function checkList(values, list, major) {
  if (list.length === 1 && list[0] === 'any') return true
  let match = false
  let excluded = 0
  for (const value of values) {
    for (const item of list) {
      if (item.startsWith('!')) {
        if (item.slice(1) === value) return false
        excluded++
      } else if (item === value) match = true
    }
  }
  return match || (major >= 11 ? list.every((item) => item.startsWith('!')) : excluded === list.length)
}

// pnpm 11's inferPlatformFromPackageName, from the unscoped name's words.
const OS_WORDS = { __proto__: null, aix: 'aix', android: 'android', darwin: 'darwin', macos: 'darwin', osx: 'darwin', freebsd: 'freebsd', linux: 'linux', netbsd: 'netbsd', openbsd: 'openbsd', openharmony: 'openharmony', sunos: 'sunos', win32: 'win32', windows: 'win32' }
const CPU_WORDS = { __proto__: null, arm: 'arm', armv6: 'arm', armv7: 'arm', arm64: 'arm64', aarch64: 'arm64', ia32: 'ia32', loong64: 'loong64', mips64el: 'mips64el', ppc64: 'ppc64', ppc64le: 'ppc64', riscv64: 'riscv64', s390x: 's390x', x64: 'x64', amd64: 'x64', wasm32: 'wasm32' }
const LIBC_WORDS = { __proto__: null, glibc: 'glibc', gnu: 'glibc', gnueabihf: 'glibc', musl: 'musl', musleabihf: 'musl' }
function inferPlatform(name) {
  const words = name.slice(name.indexOf('/') + 1).toLowerCase().split(/[-_.]/u)
  const pick = (table) => {
    const values = [...new Set(words.map((word) => table[word]).filter((value) => value !== undefined))]
    return values.length > 0 ? values : undefined
  }
  return { os: pick(OS_WORDS), cpu: pick(CPU_WORDS), libc: pick(LIBC_WORDS) }
}

// pnpm 11's effectivePlatform, for a package checked as optional: one that declares no platform takes
// one from its name only where an os is named with a cpu or libc, as from 11.28.12 and 12.19.
function effectivePlatform(pkg) {
  const inferred = inferPlatform(pkg.name)
  const declares = pkg.os !== undefined || pkg.cpu !== undefined || pkg.libc !== undefined
  const target = inferred.os !== undefined && (inferred.cpu !== undefined || inferred.libc !== undefined)
  if (!declares && !target) return pkg
  return { os: pkg.os ?? inferred.os, cpu: pkg.cpu ?? inferred.cpu, libc: pkg.libc ?? inferred.libc }
}

const current = (value, supported) => (supported ?? ['current']).map((item) => (item === 'current' ? value : item))

const takesPlatform = (pkg, host, supported) => ['os', 'cpu', 'libc'].every((key) => (key === 'libc' && host.libc === 'unknown')
  || checkList(current(host[key], supported?.[key]), pkg[key] ?? ['any'], host.major))

const inRange = (version, range, { major }) => satisfies(version, readRange(range, { ordered: major >= 11 }), { includePrerelease: true })

// A Node unknown (host.node left out, and none in the settings) takes any.
const takesEngine = (engines, node, host) => !engines.node || node === undefined || inRange(node, engines.node, host)

const nodeOf = ({ host, settings }) => settings.nodeVersion ?? settings.runtimeNodeVersion ?? host.node

// With engineStrict, pnpm 11 checks a patched snapshot's engines from its
// package.json, once patched, rather than from the lockfile.
const patchedLater = ({ host, settings }) => host.major >= 11 && settings.engineStrict === true

// A package.json's os, cpu or libc as pnpm's checkList reads one.
export function platformList(value, where) {
  if (value == null) return undefined
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.filter((item) => typeof item === 'string')
  throw new DeptreeError('expected a string or a list of them', where)
}

// pnpm 12 holds every project to its engines, as from 12.19: its engines.pnpm always, its engines.node with engineStrict.
function checkEngines12(manifest, where, context) {
  const { pnpm, node: range } = manifest.engines ?? {}
  if (typeof pnpm === 'string' && pnpm !== '' && !inRange(context.host.pnpm, pnpm, context.host)) {
    throw new DeptreeError(`its engines.pnpm, ${quote(pnpm)}, does not take pnpm ${context.host.pnpm}, which pnpm refuses`, where)
  }
  if (!context.settings.engineStrict || typeof range !== 'string' || range === '') return
  const node = nodeOf(context)
  if (!takesEngine({ node: range }, node, context.host)) throw new DeptreeError(`its engines.node, ${quote(range)}, does not take Node ${node}, which engineStrict refuses`, where)
}

// As pnpm's packageIsInstallable: a platform the host is not only warns, and
// is found first, so that pnpm 10 then checks no engines; pnpm 11 checks
// them all the same, as from 11.28.12.
export function checkProject(manifest, where, { host, settings }) {
  if (host.major >= 12) {
    checkEngines12(manifest, where, { host, settings })
    return
  }
  const platform = { os: platformList(manifest.os, `${where}.os`), cpu: platformList(manifest.cpu, `${where}.cpu`), libc: platformList(manifest.libc, `${where}.libc`) }
  if (host.major < 11 && !takesPlatform(platform, host, settings.supportedArchitectures)) return
  const { engines } = manifest
  if (engines == null) return
  const node = nodeOf({ host, settings })
  if (engines.pnpm && !inRange(host.pnpm, engines.pnpm, host)) {
    throw new DeptreeError(`its engines.pnpm, ${quote(String(engines.pnpm))}, does not take pnpm ${host.pnpm}, which pnpm refuses`, where)
  }
  if (settings.engineStrict && !takesEngine(engines, node, host)) throw new DeptreeError(`its engines.node, ${quote(String(engines.node))}, does not take Node ${node}, which engineStrict refuses`, where)
}

// True where the host can run a snapshot, false where it is optional and cannot, null where it is
// installed anyway. pnpm 11 and 12 take `optional` from the edge; a patched one's engines are checked
// later (patchedLater), but for its published ones when pnpm 12 is `walking` the lockfile.
function createCheck(context) {
  const { host, settings } = context
  const node = nodeOf(context)
  const later = patchedLater(context)
  return (key, pkg, optional = pkg.optional, walking = false) => {
    const platform = takesPlatform(host.major >= 11 && optional ? effectivePlatform(pkg) : pkg, host, settings.supportedArchitectures)
    const engines = later && !(walking && host.major >= 12) && pkg.patchHash !== undefined ? {} : pkg.engines
    if (platform && takesEngine(engines, node, host)) return true
    if (optional) return false
    if (settings.engineStrict && (host.major >= 12 || !pkg.optional)) throw new DeptreeError(`the host does not take its ${platform ? 'engines.node' : 'os, cpu or libc'}, which engineStrict refuses`, quote(key))
    return null
  }
}

// pnpm 12's hoisted walk checks each copy again (presence.rs),
// and leaves out one the host cannot run that only optional dependencies reach, though an installed
// package requires it; with engineStrict, a patched one's engines passed over. Whether it leaves out `key`
export function createWalkerCheck(context) {
  const { host, settings } = context
  const node = nodeOf(context)
  const later = patchedLater(context)
  return (key, pkg) => {
    if (!pkg.optional) return false
    const engines = later && pkg.patchHash !== undefined ? {} : pkg.engines
    return !(takesPlatform(effectivePlatform(pkg), host, settings.supportedArchitectures) && takesEngine(engines, node, host))
  }
}

// pnpm removes an optional package that fails this from the tree already
// linked, also refused. pnpm 12 passes over engines.runtime's Node here.
export function createPatchedCheck(context) {
  if (!patchedLater(context)) return undefined
  const { host, settings } = context
  const node = host.major >= 12 ? settings.nodeVersion ?? host.node : nodeOf(context)
  return (manifest, where) => {
    if (manifest.engines == null) return
    if (takesEngine(manifest.engines, node, host)) return
    throw new DeptreeError(`its package.json, patched, has an engines.node, ${quote(String(manifest.engines.node))}, that does not take Node ${node}, which pnpm ${host.major} refuses with engineStrict, or removes the package for where it is optional`, where)
  }
}

function split(targets, lockfile) {
  const keys = []
  const projects = []
  for (const target of targets) {
    if (!target.startsWith('link:')) keys.push(target)
    else if (target.slice(5) in lockfile.importers) projects.push(target.slice(5))
  }
  return { keys, projects }
}

// As pnpm's toImporterDepPaths lists them: a project's snapshots, then those
// of projects it links to not walked yet. A loop where pnpm recurses, so a
// long chain of projects runs out of no stack.
function projectKeys(lockfile, ids, walked) {
  const all = []
  for (let more = ids; more.length > 0;) {
    const targets = more.flatMap((id) => {
      const importer = lockfile.importers[id]
      return Object.values({ ...importer.dependencies, ...importer.devDependencies, ...importer.optionalDependencies })
    })
    const { keys, projects } = split(targets, lockfile)
    for (const key of keys) all.push(key)
    more = projects.filter((id) => !walked.has(id))
    for (const id of more) walked.add(id)
  }
  return all
}

function checkEach(keys, check, skipped = new Set()) {
  const incompatible = new Set()
  for (const key of keys) {
    const ok = check(key)
    if (ok === false) skipped.add(key)
    if (ok === null) incompatible.add(key)
  }
  return { skipped, incompatible }
}

// pnpm 11's filterLockfileByImportersAndEngine, breadth first by edge kind:
// an optional edge to a snapshot the host cannot run is not taken, a
// required one is, with a warning; each reachable one not taken is left out.
function skippedSnapshots11(lockfile, check, scanned) {
  // pnpm 12 finds what is required in what it installs alone, less what --prod leaves out.
  const { packages } = scanned ?? lockfile
  const edgesOf = (deps, optional) => Object.values(deps).filter((target) => !target.startsWith('link:')).map((key) => ({ key, optional }))
  const queue = Object.values(lockfile.importers).flatMap((importer) => [...edgesOf(importer.dependencies, false), ...edgesOf(importer.devDependencies, false), ...edgesOf(importer.optionalDependencies, true)])
  const starts = queue.map(({ key }) => key)
  const installed = new Set()
  const required = new Set()
  const reached = new Map()
  for (let i = 0; i < queue.length; i++) {
    const { key, optional } = queue[i]
    if (!optional) required.add(key)
    if (installed.has(key)) continue
    const pkg = packages[key]
    if (!reached.has(key)) reached.set(key, optional && check(key, pkg, true, true) === false)
    if (optional && reached.get(key)) continue
    installed.add(key)
    // One by one, here and wherever a list may be as long as a lockfile: spread into a call, some 125,000 overflow the stack.
    for (const edge of [...edgesOf(pkg.dependencies, false), ...edgesOf(pkg.optionalDependencies, true)]) queue.push(edge)
  }
  const checked = checkEach(reached.keys(), (key) => check(key, lockfile.packages[key], !installed.has(key) || !required.has(key)))
  const next = (key) => prodEdgesOf(lockfile.packages[key])
  const isLeft = (key) => !installed.has(key) && check(key, lockfile.packages[key], true) === false
  // pnpm 11 keeps what only a snapshot left out reaches, where a devDependency --prod leaves out requires it.
  const kept = scanned && reachable(starts, next, isLeft)
  for (const key of reachable(starts, next)) {
    if (kept ? !kept.has(key) : isLeft(key) || (!installed.has(key) && lockfile.packages[key].optional)) checked.skipped.add(key)
  }
  return checked
}

// The snapshots left out, and those installed that the host cannot run.
export function skippedSnapshots(lockfile, context, scanned = lockfile) {
  const check = createCheck(context)
  if (context.host.major >= 11) return skippedSnapshots11(lockfile, check, context.host.major >= 12 ? scanned : undefined)
  const ids = Object.keys(lockfile.importers)
  const walked = new Set(ids)
  const picked = new Set()
  const skipped = new Set()
  // Depth first, as pnpm recurses, on a stack of its own: a chain of
  // snapshots as long as a lockfile can make runs out of none.
  depthFirst({ items: projectKeys(lockfile, ids, walked).values(), installable: true }, (key, { installable: parentInstallable }) => {
    if (picked.has(key)) return undefined
    const pkg = lockfile.packages[key]
    const installable = parentInstallable && check(key, pkg) !== false
    if (!installable && pkg.optional) skipped.add(key)
    picked.add(key)
    const { keys: next, projects } = split(Object.values({ ...pkg.dependencies, ...pkg.optionalDependencies }), lockfile)
    for (const id of projects) walked.add(id)
    return { items: [...next, ...projectKeys(lockfile, projects, walked)].values(), installable }
  })
  // @pnpm/deps.graph-builder checks the rest again, each on its own.
  return checkEach([...picked].filter((key) => !skipped.has(key)), (key) => check(key, lockfile.packages[key]), skipped)
}
