// Which snapshots a frozen install leaves out. pnpm 10, and 11 before 11.18.0, walk depth first
// (@pnpm/lockfile.filtering), the first reach deciding, in pnpm 10 the projects in inReadOrder; pnpm since
// breadth first by edge kind.

import { compareVersions, satisfies, validRange } from '@preventive/upstream/semver.js'
import { DeptreeError, quote } from '../error.js'
import { readRange } from '../npm/versions.js'
import { depthFirst, reachable } from './nm-hoist.js'

// pnpm's checkList. pnpm 10 counts the exclusions over every value the host
// is taken to be, so a list of them alone takes nothing where there is more
// than one. pnpm 12 before 12.30 takes, of each value, the first item that names it.
function checkList(values, list, { pnpm, major }) {
  if (list.length === 1 && list[0] === 'any') return true
  let match = false
  let excluded = 0
  for (const value of values) {
    for (const item of list) {
      if (item.startsWith('!')) {
        if (item.slice(1) === value) return false
        excluded++
      } else if (item === value) {
        match = true
        if (major >= 12 && compareVersions(pnpm, '12.30.0') < 0) break
      }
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

// pnpm 11's effectivePlatform, from 11.6.0, for a package checked as optional: one that declares no platform
// takes one from its name only where an os is named, from 11.28.12 and 12.19 with a cpu or libc.
function effectivePlatform(pkg, { pnpm, major }) {
  const since = (version) => compareVersions(pnpm, version) >= 0
  if (!since('11.6.0') || (pkg.os !== undefined && pkg.cpu !== undefined && pkg.libc !== undefined)) return pkg
  const inferred = inferPlatform(pkg.name)
  const declares = pkg.os !== undefined || pkg.cpu !== undefined || pkg.libc !== undefined
  const target = inferred.os !== undefined && (!since(major >= 12 ? '12.19.0' : '11.28.12') || inferred.cpu !== undefined || inferred.libc !== undefined)
  if (declares ? Object.values(inferred).every((value) => value === undefined) : !target) return pkg
  return { ...pkg, os: pkg.os ?? inferred.os, cpu: pkg.cpu ?? inferred.cpu, libc: pkg.libc ?? inferred.libc }
}

const current = (value, supported) => (supported ?? ['current']).map((item) => (item === 'current' ? value : item))

const takesPlatform = (pkg, host, supported) => ['os', 'cpu', 'libc'].every((key) => (key === 'libc' && host.libc === 'unknown')
  || checkList(current(host[key], supported?.[key]), pkg[key] ?? ['any'], host))

// A range as pnpm's semver reads it: npm's, or for pnpm 12 its own, which reads as npm's from 12.30, and before it
// `>=24.x.5` as `>=24.0.5`.
export function rangeFor(range, { pnpm, major }) {
  const ordered = compareVersions(pnpm, major >= 12 ? '12.30.0' : '11.7.0') >= 0
  return readRange(major >= 12 && !ordered && typeof range === 'string' ? range.replaceAll(/(?<=>=\s*v?\d+\.)[*xX](?=\.\d)/gu, '0') : range, { ordered })
}
const inRange = (version, range, host) => satisfies(version, rangeFor(range, host), { includePrerelease: true })

// A Node unknown (host.node left out, and none in the settings) takes any.
const takesEngine = (engines, node, host) => !engines.node || node === undefined || inRange(node, engines.node, host)

// pnpm 12 before 12.30 drops what of a range it cannot parse, where npm's semver takes none of it, reads a `-`
// range with an `x` as taking nothing, and reads otherwise, or fails on, a wildcard some operators come before,
// from 12.28 only one a number follows after `>` and `<=`.
const OTHERWISE = /(?:\^|~>?|>(?!=)|<=|(?<![<>])=)\s*v?[*xX]|(?:\^|~>?|>(?!=)|<=)\s*v?\d+\.[*xX]\.\d/u
const OTHERWISE_LATER = /(?:>(?!=)|<=)\s*v?\d+\.[*xX]\.\d/u
export function checkSure12(range, where, host, what = 'its engines.node') {
  if (typeof range !== 'string' || compareVersions(host.pnpm, '12.30.0') >= 0) return
  const otherwise = compareVersions(host.pnpm, '12.28.0') >= 0 ? OTHERWISE_LATER : OTHERWISE
  if (validRange(rangeFor(range, host)) !== null && !otherwise.test(range) && !(/\s-\s/u.test(range) && /[*xX]/u.test(range))) return
  throw new DeptreeError(`${what}, ${quote(range)}, pnpm 12 reads otherwise than npm's semver, which is not supported`, where)
}

const nodeOf = ({ host, settings }) => settings.nodeVersion ?? settings.runtimeNodeVersion ?? host.node

// With engineStrict, pnpm checks a patched snapshot's engines from its package.json, once patched,
// rather than from the lockfile, as from 11.28.1 and 12.8.0.
const patchedLater = ({ host, settings }) => settings.engineStrict === true && compareVersions(host.pnpm, host.major >= 12 ? '12.8.0' : '11.28.1') >= 0

// A package.json's os, cpu or libc as pnpm's checkList, and the lockfile reader, reads one.
export function platformList(value, where) {
  if (value == null) return undefined
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.filter((item) => typeof item === 'string')
  throw new DeptreeError('expected a string or a list of them', where)
}

// pnpm 12 holds every project to its engines, as from 12.19: its engines.pnpm always, its engines.node with engineStrict.
function checkEngines12(manifest, where, context) {
  const { pnpm, node: range } = manifest.engines ?? {}
  if (typeof pnpm === 'string' && pnpm !== '') {
    checkSure12(pnpm, where, context.host, 'its engines.pnpm')
    if (!inRange(context.host.pnpm, pnpm, context.host)) throw new DeptreeError(`its engines.pnpm, ${quote(pnpm)}, does not take pnpm ${context.host.pnpm}, which pnpm refuses`, where)
  }
  if (!context.settings.engineStrict || typeof range !== 'string' || range === '') return
  const node = nodeOf(context)
  checkSure12(range, where, context.host)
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
// installed anyway. pnpm 11 from 11.18.0 and 12 take `optional` from the edge; a patched one's engines are
// checked later (patchedLater), but for its published ones when pnpm 12 is `walking` the lockfile.
function createCheck(context) {
  const { host, settings } = context
  const node = nodeOf(context)
  const later = patchedLater(context)
  return (key, pkg, optional = pkg.optional, walking = false) => {
    const platform = takesPlatform(optional ? effectivePlatform(pkg, host) : pkg, host, settings.supportedArchitectures)
    const engines = later && !(walking && host.major >= 12) && pkg.patchHash !== undefined ? {} : pkg.engines
    if (host.major >= 12 && platform && (optional || settings.engineStrict)) checkSure12(engines.node, quote(key), host)
    if (platform && takesEngine(engines, node, host)) return true
    if (optional) return false
    if (settings.engineStrict && (host.major >= 12 || !pkg.optional)) throw new DeptreeError(`the host does not take its ${platform ? 'engines.node' : 'os, cpu or libc'}, which engineStrict refuses`, quote(key))
    return null
  }
}

// pnpm 12's hoisted walk checks each copy again (presence.rs), and leaves out one the host cannot run that
// the lockfile has as optional, though an installed package requires it; with engineStrict, a patched one's
// engines passed over. Whether it leaves out `key`
export function createWalkerCheck(context) {
  const { host, settings } = context
  const node = nodeOf(context)
  const later = patchedLater(context)
  return (key, pkg) => {
    if (!pkg.optional) return false
    const engines = later && pkg.patchHash !== undefined ? {} : pkg.engines
    checkSure12(engines.node, quote(key), host)
    return !(takesPlatform(effectivePlatform(pkg, host), host, settings.supportedArchitectures) && takesEngine(engines, node, host))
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
    if (host.major >= 12) checkSure12(manifest.engines.node, where, host, 'the engines.node of its package.json, patched')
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

const edgesOf = (deps, optional) => Object.values(deps).filter((target) => !target.startsWith('link:')).map((key) => ({ key, optional }))
const childEdges = ({ dependencies, optionalDependencies }) => [...edgesOf(dependencies, false), ...edgesOf(optionalDependencies, true)]
const directEdges = ({ importers }) => Object.values(importers).flatMap((importer) => [...edgesOf(importer.dependencies, false), ...edgesOf(importer.devDependencies, false), ...edgesOf(importer.optionalDependencies, true)])
const keysOf = (edges) => edges.map(({ key }) => key)

// Breadth first by edge kind: an optional edge to a snapshot the host cannot run is not taken, a
// required one is. What is installed, what of it is required, and all that was come to.
function takenEdges(lockfile, check) {
  const queue = directEdges(lockfile)
  const installed = new Set()
  const required = new Set()
  const reached = new Map()
  for (let i = 0; i < queue.length; i++) {
    const { key, optional } = queue[i]
    if (!optional) required.add(key)
    if (installed.has(key)) continue
    const pkg = lockfile.packages[key]
    if (!reached.has(key)) reached.set(key, optional && check(key, pkg, true, true) === false)
    if (optional && reached.get(key)) continue
    installed.add(key)
    queue.push(...childEdges(pkg))
  }
  return { installed, required, reached }
}

// pnpm 11's filterLockfileByImportersAndEngine from 11.18.0. Of what only a snapshot left out reaches, one the
// lockfile has as optional is left out too, or one the host cannot run; with --prod, another may be there, as
// a devDependency requires it, and is installed.
function skippedSnapshots11(lockfile, check) {
  const { installed, required, reached } = takenEdges(lockfile, check)
  const checked = checkEach(reached.keys(), (key) => check(key, lockfile.packages[key], !installed.has(key) || !required.has(key)))
  const seen = new Set(keysOf(directEdges(lockfile)))
  for (const key of seen) {
    const pkg = lockfile.packages[key]
    if (!installed.has(key) && (pkg.optional || check(key, pkg, true) === false)) checked.skipped.add(key)
    for (const child of keysOf(childEdges(pkg))) seen.add(child)
  }
  return checked
}

// pnpm 12's compute_skip_set: all that only a snapshot left out reaches is left out, whatever the lockfile has it
// as. The edges of `scanned` tell what is required, those of `lockfile` what is reached.
function skippedSnapshots12(lockfile, scanned, check) {
  const { installed, required } = takenEdges(scanned, check)
  const { incompatible } = checkEach(installed, (key) => check(key, scanned.packages[key], !required.has(key)))
  const walk = (skip) => reachable(keysOf(directEdges(lockfile)), (key) => keysOf(childEdges(lockfile.packages[key])), skip)
  const kept = walk((key) => !installed.has(key) && check(key, lockfile.packages[key], true) === false)
  return { skipped: walk().difference(kept), incompatible: incompatible.intersection(kept) }
}

// The snapshots left out, and those installed that the host cannot run.
// `scanned` is the lockfile pnpm 12 looks for what is required in, where that is another.
export function skippedSnapshots(lockfile, context, scanned = lockfile) {
  const check = createCheck(context)
  const { pnpm, major } = context.host
  if (major >= 12) return skippedSnapshots12(lockfile, scanned, check)
  if (compareVersions(pnpm, '11.18.0') >= 0) return skippedSnapshots11(lockfile, check)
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
