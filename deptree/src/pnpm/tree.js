import { packageKeyOf } from '@preventive/lockfile/pnpm.js'
import { compareVersions } from '@preventive/upstream/semver.js'
import { Vfs } from '@preventive/vfs'
import { dirname, relative } from '@preventive/vfs/path.js'
import { eachConcurrently } from '../concurrent.js'
import { DeptreeError, quote, refusalOf } from '../error.js'
import { checkNoModules, fold, makeDirs, mount, writeLink } from '../mount.js'
import { checkProject, productionOf } from '../project.js'
import { NO_ABOUT, REGISTRY, fetchSize, fetchingOf, isOwnUrl } from '../tarball.js'
import { binReads, binTargets, hoistedBinReads, hoistedBinTargets, hoistedBinTargets12, requiresBuild } from './bins.js'
import { buildGraph } from './graph.js'
import { hoist, hoistsProjects } from './hoist.js'
import { checkNoneDropped, hoistedBuilds, hoistedLayout, hoistedModules, mayDrop, modulesOf, packageIdOf, prodPackages, workspaceHoists } from './hoisted.js'
import { checkLocalChildren, checkLocalOverrides, checkLocalPeers, createFreshnessCheck, readDirectoryPackage, readLinked } from './local.js'
import { hoistedLayout12, hoistedLinks12 } from './hoisted12.js'
import { createPatchedCheck, createWalkerCheck, skippedSnapshots } from './install.js'
import { lazyUnpacker } from './lazy.js'
import { checkFetched, createPeerDrop, fetchPackage } from './package.js'
import { checkLinks, checkOptional } from './checks.js'
import { createDirectoryCheck } from './directories.js'
import { listExtensions } from './extensions.js'
import { createHook } from './hook.js'
import { productionLockfile, unwalkedEdges } from './production.js'
import { listOverrides } from './overrides.js'
import { checkHost, inReadOrder, inputsOf, manifestsOf, patchesOf, readLockfile } from './inputs.js'
import { checkProjects, pinsPnpm, workspaceNames } from './projects.js'
import { readSettings } from './settings.js'
import { checkUpToDate } from './uptodate.js'
import { checkWorkspace } from './workspace.js'
import { compose, parsedPatch, writeNode } from './write.js'

// On macOS, a node_modules in any case is one.
function checkProjectsOutside(ids, folded) {
  for (const id of ids) {
    if (id.split('/').some((name) => name === 'node_modules' || (folded && fold(name) === 'node_modules'))) throw new DeptreeError('a project inside node_modules would be inside the tree', `importers[${quote(id)}]`)
  }
}

function checkLockfile(lockfile, folded) {
  if (lockfile.settings.excludeLinksFromLockfile) throw new DeptreeError('links left out of the lockfile would be left out of the tree', 'settings.excludeLinksFromLockfile')
  if (lockfile.settings.injectWorkspacePackages) throw new DeptreeError('injected workspace packages are not supported', 'settings.injectWorkspacePackages')
  if (lockfile.pnpmfileChecksum !== undefined) throw new DeptreeError('a pnpmfile\'s hooks are not run here', 'pnpmfileChecksum')
  checkProjectsOutside(Object.keys(lockfile.importers), folded)
  for (const [id, importer] of Object.entries(lockfile.importers)) {
    if (id === '..' || id.startsWith('../')) throw new DeptreeError('a project outside the lockfile\'s directory is not supported', `importers[${quote(id)}]`)
    for (const [name, meta] of Object.entries(importer.dependenciesMeta)) {
      if (meta.injected) throw new DeptreeError('an injected dependency is not supported', `importers[${quote(id)}].dependenciesMeta[${quote(name)}]`)
    }
  }
}

// The lockfile reader holds a directory's key to it.
function checkSource(node, installed) {
  const { key, pkg } = node
  const { resolution } = pkg
  if (resolution.type === 'directory') {
    if (!installed.has(resolution.directory)) throw new DeptreeError('a dependency on a local directory is supported only where a file: override names it', quote(key))
    if (pkg.patchHash !== undefined) throw new DeptreeError('a patch to a package pnpm installs from a directory is not supported: it would be applied to the directory\'s own files, which pnpm hardlinks', quote(key))
    return
  }
  const fromRegistry = pkg.version !== undefined && packageKeyOf(key) === `${pkg.name}@${pkg.version}` && resolution.type === 'tarball'
    && resolution.path === undefined && !resolution.gitHosted && (resolution.tarball === undefined || isOwnUrl(resolution.tarball, pkg.name, pkg.version))
  if (!fromRegistry) throw new DeptreeError(`only packages from ${REGISTRY} are supported`, quote(key))
  if (!resolution.integrity?.startsWith('sha512-')) throw new DeptreeError('expected a sha512 integrity', quote(key))
}

const bytesOf = (files) => files.values().reduce((sum, file) => sum + file.data.length, 0)

// By name@version, which the lockfile reader gives one resolution and manifest.
async function fetchAll(nodes, project, host, fetching) {
  const packages = new Map([...nodes.values()].map(({ key, pkg }) => [packageKeyOf(key), pkg]))
  const fetched = new Map()
  const fetch = (pkg, where) => (fetching.sizeEstimateOnly ? fetchSize(pkg.name, pkg.version, pkg.resolution.integrity, where, fetching, pkg.resolution.tarball) : fetchPackage(pkg, where, host.major, fetching))
  const read = (pkg, where) => {
    const got = readDirectoryPackage(project, pkg, where, host)
    return fetching.sizeEstimateOnly ? { ...got, size: bytesOf(got.files) } : got
  }
  await eachConcurrently(packages, async ([id, pkg]) => {
    if (pkg.resolution.type === 'directory') {
      fetched.set(id, read(pkg, quote(id)))
    } else if (!fetching.lazy) {
      fetched.set(id, await fetch(pkg, quote(id)))
    }
  }, ([id]) => quote(id))
  return fetched
}

// With `lazy`, a registry package's snapshots are held to its files as each is unpacked, by `checks`
async function fetchNodes(nodes, checks, project, host, fetching) {
  const fetched = await fetchAll(nodes, project, host, fetching)
  const byDir = new Map()
  for (const node of nodes.values()) {
    const got = fetched.get(packageKeyOf(node.key))
    if (got !== undefined) checkFetched(node, got, checks)
    byDir.set(node.dir, { ...node, files: got?.files, manifest: got?.manifest, about: got?.about ?? NO_ABOUT, size: got?.size, folded: host.os === 'darwin' })
  }
  return { byDir, tarballs: [...fetched.values()].filter((got) => !got.local).length }
}

// pnpm hardlinks a directory package's files into each snapshot, so a file made executable in one is so
// in all (a CRLF `#!` rewritten stays its own), unless it builds it or, from 11, imports otherwise
function executableElsewhere(byDir, targets, packageImportMethod, major) {
  if (major >= 11 && packageImportMethod !== 'auto' && packageImportMethod !== 'hardlink') return new Map()
  const shared = [...byDir.values()].filter((node) => node.pkg.resolution.type === 'directory' && !requiresBuild(node.manifest, node.files, major))
  const byPackage = Map.groupBy(shared, (node) => packageKeyOf(node.key))
  return new Map(shared.map((node) => {
    const own = targets.get(node.dir) ?? new Set()
    const all = byPackage.get(packageKeyOf(node.key)).flatMap((other) => [...targets.get(other.dir) ?? []])
    return [node.dir, new Set(all.filter((path) => !own.has(path)))]
  }))
}

// As pnpm's symlink-dir spells it. A target may climb out of the tree, so both
// are resolved under as many dummy directories as it climbs.
function linkTarget(path, target) {
  const root = '/_'.repeat(target.split('/').filter((segment) => segment === '..').length)
  return relative(`${root}/${dirname(path)}`, `${root}/${target}`) || '.'
}

// What no project's dependencies or optionalDependencies reach, by the edges --prod walks, is dev-only.
function reachedInProd(importers, nodes, byDir, unwalked) {
  const reached = new Set(Object.values(importers)
    .flatMap(({ dependencies, optionalDependencies }) => [...Object.values(dependencies), ...Object.values(optionalDependencies)])
    .map((target) => nodes.get(target)?.dir)
    .filter((dir) => byDir.has(dir)))
  for (const dir of reached) {
    const { key, children } = byDir.get(dir)
    const aliases = unwalked.get(key)
    for (const [alias, child] of children) if (byDir.has(child) && !aliases?.has(alias)) reached.add(child)
  }
  return reached
}

function installedOf(node, dev, patches, sizeEstimateOnly) {
  const { key, name, dir, about, size, pkg: { version, resolution, optional, patchHash } } = node
  return {
    path: dir,
    key,
    name,
    version,
    integrity: resolution.integrity,
    directory: resolution.directory,
    ...about,
    dev,
    optional,
    patch: patchHash === undefined ? undefined : { hash: patchHash, path: patches.get(patchHash).path },
    ...sizeEstimateOnly ? { size } : {},
  }
}

// Later links win: each node's children, then what is hoisted, then each
// project's direct dependencies.
function linksOf(byDir, direct, settings, projects, { pnpm, major }, hoisting) {
  const links = new Map()
  for (const node of byDir.values()) {
    for (const [alias, dir] of node.children) if (alias !== node.name) links.set(`${node.modules}/${alias}`, dir)
    const self = node.children.get(node.name)
    if (major < 12 && byDir.has(self)) links.set(`${node.dir}/node_modules/${node.name}`, self)
  }
  for (const [path, dir] of hoist(byDir, direct, settings, projects, pnpm, hoisting)) links.set(path, dir)
  for (const [id, children] of direct) {
    for (const [alias, dir] of children) links.set(`${modulesOf(id)}/${alias}`, dir)
  }
  return links
}

// The import methods with which each copy of a package is its own.
const COPYING = new Set(['copy', 'clone', 'clone-or-copy'])

// The hoisted layout is built where each copy of a package is its own; pnpm 12's from 12.23.0, as it
// replaced its hoister then, and with none of the settings that change it
function checkHoisted(settings, host) {
  if (host.major >= 12 && compareVersions(host.pnpm, '12.23.0') < 0) throw new DeptreeError(`pnpm ${host.pnpm}'s hoisted layout is not supported: pnpm 12's is built for from 12.23.0 on, as pnpm replaced its hoister in 12.23.0`, 'nodeLinker')
  if (!COPYING.has(settings.packageImportMethod)) {
    throw new DeptreeError(`${quote(settings.packageImportMethod)} is not supported with the hoisted layout, which is built only where each copy of a package is its own: with copy, clone or clone-or-copy`, 'packageImportMethod')
  }
  if (host.major < 12) return
  if (settings.hoistingLimits !== 'none') throw new DeptreeError(`${quote(settings.hoistingLimits)} is not supported with pnpm 12's hoisted layout, which keeps packages from hoisting by it`, 'hoistingLimits')
  if (settings.externalDependencies.length > 0) throw new DeptreeError('not supported with pnpm 12\'s hoisted layout, which leaves out of the root\'s node_modules what it names', 'externalDependencies')
  if (!settings.autoInstallPeers) throw new DeptreeError('false is not supported with pnpm 12\'s hoisted layout, which hoists each peer as a dependency then', 'autoInstallPeers')
}

// The hoisted layout of pnpm 10 and 11 (hoisted.js), each copy a parent before what lands in its
// node_modules. `fixes` are what linking bins and the build pass do to the files, read once every
// package's are at hand; `builds` what the build pass builds; `checks` hold the lockfile to the whole one.
async function buildHoisted({ lockfile, checks, settings, host, project, installed, manifests, names, patched, skipped, unwalked, fetching }) {
  const { major } = host
  const since = (version) => compareVersions(host.pnpm, version) >= 0
  const directories = since('11.24.0')
  const { placed, links, projects } = hoistedLayout(lockfile, { autoInstallPeers: settings.autoInstallPeers, skipped, directories, rootLinks: since('11.28.1'), nested: since('11.29.0'), ownPeers: since('11.29.0') })
  if (since('11.28.0')) for (const [path, id] of workspaceHoists(placed, lockfile, settings, names)) links.set(path, id)
  for (const node of placed.values()) checkSource(node, installed)
  // pnpm builds where any patch is configured, though scripts are ignored.
  const building = Object.keys(settings.patchedDependencies ?? {}).length > 0
  const hardlinks = since('10.21.0')
  const keepsModules = since('11.25.0')
  const dropping = building && hardlinks && !keepsModules ? mayDrop(placed) : new Map()
  if (fetching.sizeEstimateOnly) checkNoneDropped(dropping, host.pnpm)
  const { byDir, tarballs } = await fetchNodes(placed, checks, project, host, fetching)
  const linked = readLinked(links, byDir, manifests, project)
  const prod = prodPackages(lockfile, skipped, directories, unwalked)
  const dev = (node) => !prod.has(packageIdOf(node.key, node.pkg, directories))
  const builds = building ? (node) => node.pkg.patchHash !== undefined || requiresBuild(node.manifest, node.files, major) : undefined
  const idOf = since('11.23.0') ? (key) => packageIdOf(key, lockfile.packages[key], directories) : (key) => key
  const changesOf = (node) => parsedPatch(patched, node.pkg.patchHash).parsed
  const builtOf = (built) => hoistedBuilds(byDir, new Set(projects), built, { hardlinks, keepsModules, dropping, idOf, changesOf, pnpm: host.pnpm })
  const fixes = () => {
    const built = building ? builtOf(builds) : []
    const targets = hoistedBinTargets({ nodes: byDir, projects: linked, modules: hoistedModules(byDir, links, projects, manifests, lockfile), builds: built, hardlinks, keepsModules, idOf, major })
    return { targets, executable: new Map() }
  }
  // With lazy, those that may drop a node_modules are fetched with the tree.
  const early = dropping.size === 0 ? undefined : { nodes: [...byDir.values()].filter((node) => dropping.has(node.key)), check: () => builtOf((node) => dropping.has(node.key) && builds(node)) }
  return { byDir, links, fixes, reads: () => hoistedBinReads({ nodes: byDir, building, packages: lockfile.packages }), builds, early, tarballs, dev }
}

// The hoisted layout of pnpm 12 (hoisted12.js), each copy a parent before what lands in its node_modules;
// every copy patched in place, and nothing built. `left` are the snapshots its walk leaves out too
async function buildHoisted12({ lockfile, checks, settings, host, project, installed, manifests, names, skipped, unwalked, fetching }) {
  const since = (version) => compareVersions(host.pnpm, version) >= 0
  const layout = hoistedLayout12(lockfile, { skipped, leftOut: createWalkerCheck({ host, settings }), choosing: since('12.30.0'), aliases: since('12.31.0') })
  const { placed, links, resolved } = hoistedLinks12(lockfile, layout, settings, names)
  for (const node of placed.values()) checkSource(node, installed)
  const { byDir, tarballs } = await fetchNodes(placed, checks, project, host, fetching)
  const linked = readLinked(links, byDir, manifests, project)
  const prod = prodPackages(lockfile, layout.skipped, true, unwalked)
  const dev = (node) => !prod.has(packageIdOf(node.key, node.pkg, true))
  const fixes = () => ({ targets: hoistedBinTargets12({ nodes: byDir, projects: linked, resolved, major: host.major }), executable: new Map() })
  return { byDir, links, fixes, reads: () => hoistedBinReads({ nodes: byDir, building: false, packages: lockfile.packages }), tarballs, dev, left: layout.skipped }
}

// The isolated layout: each package in node_modules/.pnpm, linked from what needs it and where it is
// hoisted; `reads` are the packages `fixes` read the files of (binReads)
async function buildIsolated({ lockfile, checks, settings, host, project, installed, manifests, names, skipped, unwalked, fetching }) {
  const { major } = host
  const { nodes, direct, hoisting } = await buildGraph(lockfile, skipped, settings.virtualStoreDirMaxLength, host.pnpm)
  for (const node of nodes.values()) checkSource(node, installed)
  const { byDir, tarballs } = await fetchNodes(nodes, checks, project, host, fetching)
  const links = linksOf(byDir, direct, settings, hoistsProjects(host, { nodes, installing: lockfile, lockfile: checks.lockfile }) ? names : new Map(), host, hoisting)
  const linked = readLinked(links, byDir, manifests, project)
  const prod = reachedInProd(lockfile.importers, nodes, byDir, unwalked)
  const dev = (node) => !prod.has(node.dir)
  const linking = {
    nodes: byDir,
    projects: linked,
    direct,
    links,
    publicHoist: settings.publicHoistPattern?.length > 0,
    building: Object.keys(settings.patchedDependencies ?? {}).length > 0,
    peers: settings.autoInstallPeers,
    major,
  }
  const fixes = () => {
    const targets = binTargets(linking)
    return { targets, executable: executableElsewhere(byDir, targets, settings.packageImportMethod, major) }
  }
  return { byDir, links, fixes, reads: () => binReads(linking), tarballs, dev }
}

// Whether pnpm makes node_modules/.pnpm though no package or link goes there: for the lock.yaml it keeps in it
// where a project has a dependency, of those --prod installs alone in pnpm 12, which before 12.4.2 makes it for
// any package of the lockfile too.
function makesVirtualStore(lockfile, installing, { pnpm, major }) {
  const { importers } = major >= 12 ? installing : lockfile
  if (Object.values(importers).some((importer) => [importer.dependencies, importer.devDependencies, importer.optionalDependencies].some((deps) => Object.keys(deps).length > 0))) return true
  return major >= 12 && compareVersions(pnpm, '12.4.2') < 0 && Object.keys(lockfile.packages).length > 0
}

export async function buildPnpmTree(options) {
  const opts = options ?? {}
  const { project, host: given, vfs: into } = opts
  if (into !== undefined && !(into instanceof Vfs)) throw new TypeError('vfs must be a Vfs, or left out')
  const fetching = fetchingOf(opts, into)
  const production = productionOf(opts)
  if (project !== undefined) checkProject(project)
  const machine = checkHost(given)
  const folded = machine.os === 'darwin'
  // Refused before anything is fetched; mount checks again.
  if (into !== undefined) checkNoModules(into, folded)
  const inputs = inputsOf(options)
  const { lockfile, env } = await readLockfile(inputs.lockfile)
  if (!('.' in lockfile.importers)) throw new DeptreeError('expected the root project, whose package.json holds settings', 'importers')
  // Before the project is read for any importer: none leads out of it.
  checkLockfile(lockfile, folded)
  const { manifests, pnpm, major, workspace } = manifestsOf(inputs, lockfile, given.pnpm)
  // Again with the projects given that the lockfile has no importer for.
  checkProjectsOutside(Object.keys(lockfile.importers), folded)
  const host = { pnpm, major, ...machine }
  // The env document locks config dependencies, refused, and the pnpm a project
  // pins, which leaves the tree as it is.
  if (env !== undefined && major < 11) throw new DeptreeError('the env document pnpm 11 writes is not supported', 'env')
  if (env !== undefined && Object.keys(env.importers['.'].configDependencies).length > 0) throw new DeptreeError('config dependencies are not supported', 'env.importers["."].configDependencies')
  // As pnpm 10 and 11 write the lockfile's own directory.
  const empty = major >= 12 ? Object.keys(lockfile.packages).find((key) => packageKeyOf(key).endsWith('@file:')) : undefined
  if (empty !== undefined) throw new DeptreeError('pnpm 12 refuses as broken a lockfile with `file:` and an empty path', quote(empty))
  const settings = readSettings({ workspace, npmrc: inputs.npmrc, manifest: manifests.get('.'), major, pnpm, pinned: pinsPnpm(manifests.get('.'), pnpm) })
  checkWorkspace(Object.keys(lockfile.importers), settings.packages, major)
  const overrides = listOverrides(settings.overrides, settings.catalogs, major, host.pnpm)
  const extensions = listExtensions(settings.packageExtensions, major)
  const installed = checkLocalOverrides(overrides, project)
  const patched = await checkUpToDate(lockfile, settings, { overrides, extensions }, patchesOf(inputs, settings.patchedDependencies), host)
  const hook = createHook({ overrides, extensions, ignored: settings.ignoredOptionalDependencies, major, pnpm: host.pnpm, catalogs: settings.catalogs })
  const fresh = createFreshnessCheck(lockfile, host, extensions, settings.autoInstallPeers)
  const drops = createPeerDrop(host, settings.autoInstallPeers)
  const directories = createDirectoryCheck(lockfile, { host, hook, project, projects: manifests, installed, settings, fresh, drops })
  checkProjects(lockfile, manifests, { hook, extensions, host, settings, env, directories })
  checkOptional(lockfile)
  if (major >= 11) checkLocalChildren(lockfile, { overrides, extensions })
  checkLocalPeers(lockfile, host)
  const names = settings.hoistWorkspacePackages ? workspaceNames(manifests) : new Map()
  const skippedOf = (walked, scanned) => skippedSnapshots(walked, { host, settings }, scanned)
  const peers = { ...host, resolvePeersFromWorkspaceRoot: settings.resolvePeersFromWorkspaceRoot }
  const hoisted = settings.nodeLinker === 'hoisted'
  const ordered = major < 11 && !hoisted ? inReadOrder(lockfile, inputs) : lockfile
  const { installing, skipped, incompatible, unsure } = production ? productionLockfile(ordered, peers, skippedOf) : { installing: ordered, ...skippedOf(ordered) }
  if (hoisted) checkHoisted(settings, host)
  const checks = { lockfile, hook, fresh, drops, unsure }
  const { byDir, links, fixes, reads, builds, early, tarballs, dev, left = skipped } = await (hoisted ? (major >= 12 ? buildHoisted12 : buildHoisted) : buildIsolated)({ lockfile: installing, checks, settings, host, project, installed, manifests, names, patched, skipped, unwalked: production ? new Map() : unwalkedEdges(lockfile, peers), fetching })
  const laidOut = fetching.sizeEstimateOnly || fetching.lazy
  const { targets, executable } = laidOut ? { targets: new Map(), executable: new Map() } : fixes()

  const vfs = new Vfs()
  if (!hoisted && makesVirtualStore(lockfile, installing, host)) makeDirs(vfs, 'node_modules/.pnpm')
  const stats = { projects: manifests.size, snapshots: Object.keys(lockfile.packages).length, installed: byDir.size, skipped: left.size, incompatible: incompatible.difference(left).size, tarballs, patched: [...byDir.values()].filter((node) => node.pkg.patchHash !== undefined).length, files: 0, bytes: 0, links: links.size }
  const listed = []
  const since = (version) => compareVersions(host.pnpm, version) >= 0
  const composing = { major, keepsEmptied: major === 11 || (major === 10 && since('10.2.1')), renames: major < 12 || since('12.15.0'), modes: major < 12 || since('12.11.0'), checkPatched: createPatchedCheck({ host, settings }) }
  // Each node is let go once written, so a package's files go with its last; `lazy` keeps them to unpack
  for (const node of byDir.values()) {
    if (!fetching.lazy) byDir.delete(node.dir)
    try {
      writeNode(vfs, node.dir, laidOut ? new Map() : compose(node, patched, { targets: targets.get(node.dir) ?? new Set(), executable: executable.get(node.dir) ?? new Set() }, composing), stats)
    } catch (error) {
      throw refusalOf(error, quote(node.key))
    }
    if (fetching.sizeEstimateOnly) stats.bytes += node.size ?? 0
    listed.push(installedOf(node, dev(node), patched, fetching.sizeEstimateOnly))
  }
  const real = new Set()
  for (const [path, target] of links) {
    try {
      writeLink(vfs, path, linkTarget(path, target), real)
    } catch (error) {
      throw new DeptreeError(`cannot be linked: ${error.message}`, quote(path), { cause: error })
    }
  }
  checkLinks(vfs, links)
  const tree = mount(vfs, into, folded)
  if (!fetching.lazy) return { vfs: tree, stats, installed: listed }
  const entryOf = (node) => installedOf(node, dev(node), patched, false)
  return { vfs: tree, stats, installed: listed, unpack: await lazyUnpacker({ vfs: tree, byDir, stats, fixes, reads, builds, early, checks, patched, composing, entryOf, fetching, folded }) }
}
