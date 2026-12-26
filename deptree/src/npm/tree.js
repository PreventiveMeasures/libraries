import { parseNpmLockfile } from '@preventive/lockfile/npm.js'
import { Vfs } from '@preventive/vfs'
import { dirname, relative } from '@preventive/vfs/path.js'
import { intersects, satisfies, valid, validRange } from '@preventive/upstream/semver.js'
import { eachConcurrently, limited } from '../concurrent.js'
import { DeptreeError, quote, refusalOf } from '../error.js'
import { unpacker, writeInto } from '../lazy.js'
import { checkNoModules, isInside, makeDirs, mount, writeFiles, writeLink } from '../mount.js'
import { productionOf } from '../project.js'
import { NO_ABOUT, fetchSize, fetchingOf } from '../tarball.js'
import { claimedBins, fixBins, fixClaimed } from './bins.js'
import { omittedOf, skippedOf } from './compat.js'
import { graphOf } from './graph.js'
import { checkHost, inputsOf } from './inputs.js'
import { WILDCARD, checkManifests, checkReferences, inOrderOf, overridesOf, recalculates, rootEdgesOf } from './manifests.js'
import { fetchNpmPackage, registryTarball } from './package.js'

const whereOf = (node) => `packages[${quote(node.location)}]`

function checkLinks(lockfile) {
  for (const [location, target] of Object.entries(lockfile.links)) {
    const where = whereOf({ location })
    const importer = lockfile.importers[target]
    if (!importer?.workspace) throw new DeptreeError(`a link to ${importer === undefined ? 'a package' : 'the project'} is not supported`, where)
    if (location !== `node_modules/${importer.name}`) throw new DeptreeError(`a workspace linked other than as node_modules/${importer.name} is not supported`, where)
  }
}

const LISTS = { prod: 'dependencies', optional: 'optionalDependencies', dev: 'devDependencies', peer: 'peerDependencies', peerOptional: 'peerDependencies', workspace: 'workspaces' }

// semver 7.8.4 (npm 11.17 on) reads `1.x.0` otherwise; npm 10 resolves an
// unmet optional peer again, where npm 11 takes it as it is.
function checkSpecs(lockfile, host) {
  for (const [location, pkg] of [...Object.entries(lockfile.importers), ...Object.entries(lockfile.packages)]) {
    for (const [name, { type, spec, accept, target }] of Object.entries(pkg.edges)) {
      const where = `packages[${quote(location === '.' ? '' : location)}].${LISTS[type]}[${quote(name)}]`
      const ranges = [spec, accept].filter((range) => range !== undefined)
      if (ranges.some((range) => WILDCARD.test(range))) throw new DeptreeError(`${quote(spec)} has a wildcard before a number, which npm's releases read otherwise`, where)
      if (!host.reuse || type !== 'peerOptional' || target === undefined) continue
      const { version } = target.startsWith('link:') ? lockfile.importers[target.slice(5)] : lockfile.packages[target]
      if (!ranges.some((range) => validRange(range, true) !== null && satisfies(version ?? '', range, true))) {
        throw new DeptreeError(`${quote(spec)} is an optional peer the lockfile does not meet, which npm 10 resolves again`, where)
      }
    }
  }
}

// Every URL is checked before any is fetched.
function tarballsOf(nodes) {
  const tarballs = new Map()
  for (const node of nodes) {
    const tarball = registryTarball(node.pkg, whereOf(node))
    const key = `${tarball.name}@${tarball.version} ${tarball.integrity}`
    if (!tarballs.has(key)) tarballs.set(key, { tarball, where: whereOf(node), nodes: [] })
    tarballs.get(key).nodes.push(node)
  }
  return tarballs
}

async function fetchAll(tarballs, host, fetching) {
  const fetched = new Map()
  const fetch = (tarball, where) => (fetching.sizeEstimateOnly ? fetchSize(tarball.name, tarball.version, tarball.integrity, where, fetching, tarball.tarball) : fetchNpmPackage(tarball, where, host.ratio, fetching))
  await eachConcurrently(tarballs.values(), async ({ tarball, where, nodes: copies }) => {
    const pkg = await fetch(tarball, where)
    for (const node of copies) fetched.set(node, pkg)
  }, ({ where }) => where)
  return fetched
}

// npm 10 makes every package's directory before leaving out those the host
// cannot run, or --omit=dev omits, and leaves the directories they were in.
function residueOf(nodes, left) {
  const removed = new Set(left.map((node) => node.location))
  const inRemoved = (dir) => {
    for (let at = dir; at !== '.'; at = dirname(at)) if (removed.has(at)) return true
    return false
  }
  const dirs = new Set()
  for (const location of removed) {
    for (let dir = dirname(location); dir !== '.' && !nodes.has(dir) && !inRemoved(dir); dir = dirname(dir)) dirs.add(dir)
  }
  return dirs
}

const withFixed = (files, fixed) => (fixed === undefined || fixed.size === 0 ? files : new Map([...files].map(([path, file]) => [path, fixed.get(path) ?? file])))

function writeTree({ lockfile, kept, fetched, changed, residue, sizeEstimateOnly, lazy }) {
  const vfs = new Vfs()
  const stats = { files: 0, bytes: 0, links: 0 }
  for (const node of kept) {
    if (sizeEstimateOnly || lazy) {
      makeDirs(vfs, node.location)
      if (sizeEstimateOnly) stats.bytes += fetched.get(node).size ?? 0
      continue
    }
    const { files, dirs } = fetched.get(node)
    writeFiles(vfs, node.location, { dirs, files: withFixed(files, changed.get(node.location)) }, stats)
  }
  // checkLinks has each a workspace's, in the project.
  for (const [location, target] of Object.entries(lockfile.links)) {
    if (!isInside(target)) throw new DeptreeError('links out of the project', whereOf({ location }))
    writeLink(vfs, location, relative(`/${dirname(location)}`, `/${target}`))
    stats.links++
  }
  for (const dir of residue) makeDirs(vfs, dir)
  return { vfs, stats }
}

// The bins each package links the lockfile alone tells, so none waits on another's files
function lazyUnpacker({ vfs, kept, tarballOf, settings, host, fetching, stats, folded, entryOf }) {
  const limit = limited()
  const claimed = settings.binLinks ? claimedBins(kept) : new Map()
  const left = new Map()
  const fetched = new Map()
  const fetchOnce = (group) => {
    if (!fetched.has(group)) {
      fetched.set(group, limit(() => fetchNpmPackage(group.tarball, group.where, host.ratio, fetching)).then((got) => {
        stats.tarballs++
        return got
      }, (error) => {
        throw refusalOf(error, group.where)
      }))
    }
    return fetched.get(group)
  }
  return unpacker(new Map(kept.map((node) => [node.location, node])), async (node) => {
    const group = tarballOf.get(node)
    const got = await fetchOnce(group)
    const tree = new Vfs()
    const written = { files: 0, bytes: 0, links: 0 }
    try {
      const fixed = claimed.has(node) ? fixClaimed(node.location, claimed.get(node), got, folded) : new Map()
      writeFiles(tree, node.location, { dirs: got.dirs, files: withFixed(got.files, fixed) }, written)
      writeInto(vfs, tree, folded)
    } catch (error) {
      throw refusalOf(error, whereOf(node))
    }
    stats.files += written.files
    stats.bytes += written.bytes
    left.set(group, (left.get(group) ?? group.nodes.length) - 1)
    if (left.get(group) === 0) fetched.delete(group)
    return entryOf(node, got)
  })
}

// The lockfile reader refuses what does not parse.
function entriesOf(text) {
  try {
    const packages = JSON.parse(text)?.packages
    return packages !== null && typeof packages === 'object' ? packages : {}
  } catch {
    return {}
  }
}

export async function buildNpmTree(options) {
  const given = options ?? {}
  const into = given.vfs
  if (into !== undefined && !(into instanceof Vfs)) throw new TypeError('vfs must be a Vfs, or left out')
  const fetching = fetchingOf(given, into)
  const production = productionOf(given)
  const host = checkHost(given.host)
  const folded = host.os === 'darwin'
  const inputs = inputsOf(given, folded)
  // Refused before anything is fetched; mount checks again.
  if (into !== undefined) checkNoModules(into, folded)
  const { settings, manifests } = inputs
  const rootEdges = rootEdgesOf(manifests, settings)
  // npm 10 takes the lockfile's flags as written, where it can.
  const recalculated = !host.reuse || recalculates(entriesOf(inputs.lockfile)[''] ?? {}, rootEdges)
  const overrides = overridesOf(manifests, host)
  checkReferences(overrides, manifests, () => entriesOf(inputs.lockfile))
  const read = (source) => parseNpmLockfile(source, { semver: { intersects, satisfies, valid, validRange }, legacyPeerDeps: settings.legacyPeerDeps, npm: recalculated ? host.npm : undefined, overrides })
  const lockfile = read(inputs.lockfile)
  if (lockfile.lockfileVersion === 1) throw new DeptreeError('of lockfileVersion 1, which has no package.json of its packages, npm fetching each from the registry: not supported', 'package-lock.json')
  checkManifests({ lockfile, manifests, settings, host, rootEdges })
  // npm 10's one walk for the flags follows each package.json's lists in their order there, by which it can set others.
  const ordered = host.reuse && recalculated ? inOrderOf(inputs.lockfile, manifests) : undefined
  if (ordered !== undefined) read(ordered)
  checkLinks(lockfile)
  checkSpecs(lockfile, host)
  const nodes = graphOf(lockfile, manifests)
  const omitted = production ? omittedOf(nodes) : new Set()
  const skipped = skippedOf(nodes, host, settings, omitted)
  const kept = nodes.values().filter((node) => node.kind === 'package' && !skipped.has(node) && !omitted.has(node)).toArray()
  const tarballs = tarballsOf(kept)
  const fetched = fetching.lazy ? new Map() : await fetchAll(tarballs, host, fetching)
  const changed = settings.binLinks && !fetching.sizeEstimateOnly && !fetching.lazy ? fixBins(kept, fetched, folded) : new Map()
  const residue = host.reuse ? residueOf(nodes, [...skipped, ...omitted]) : new Set()
  const { vfs, stats: written } = writeTree({ lockfile, kept, fetched, changed, residue, sizeEstimateOnly: fetching.sizeEstimateOnly, lazy: fetching.lazy })
  const packages = Object.keys(lockfile.packages).length
  const stats = { packages, installed: kept.length, skipped: packages - kept.length - omitted.size, tarballs: fetching.lazy ? 0 : tarballs.size, ...written }
  const entryOf = (node, { integrity, about, size }) => {
    const { name, version, dev, optional, devOptional, peer } = node.pkg
    return { path: node.location, name, version, integrity, ...about, dev, optional, devOptional, peer, ...fetching.sizeEstimateOnly ? { size } : {} }
  }
  const tarballOf = new Map(tarballs.values().flatMap((group) => group.nodes.map((node) => [node, group])))
  // With `lazy`, by the lockfile's integrity, and nothing a document says yet.
  const installed = kept.map((node) => entryOf(node, fetched.get(node) ?? { integrity: tarballOf.get(node).tarball.integrity, about: NO_ABOUT }))
  const tree = mount(vfs, into, folded)
  if (!fetching.lazy) return { vfs: tree, stats, installed }
  return { vfs: tree, stats, installed, unpack: lazyUnpacker({ vfs: tree, kept, tarballOf, settings, host, fetching, stats, folded, entryOf }) }
}
