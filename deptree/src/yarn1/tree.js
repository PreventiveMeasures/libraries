import { parseYarn1Lockfile } from '@preventive/lockfile/yarn1.js'
import { Vfs } from '@preventive/vfs'
import { compareNames, dirname, relative } from '@preventive/vfs/path.js'
import { clean, satisfies, valid, validRange } from '@preventive/upstream/semver.js'
import { eachConcurrently } from '../concurrent.js'
import { DeptreeError, quote } from '../error.js'
import { checkNoModules, isInside, makeDirs, mount, writeFiles, writeLink } from '../mount.js'
import { productionOf, typeOf } from '../project.js'
import { fetchingOf } from '../tarball.js'
import { checkBinLinks } from './bins.js'
import { incompatibility } from './compat.js'
import { Hoister } from './hoist.js'
import { checkHost, inputsOf } from './inputs.js'
import { checkRoot, fixLists, hasNohoist, resolveRelative } from './manifest.js'
import { checkSha1, checkShared, fetchYarnPackage, listsBins, readYarnDirectory, registryTarball } from './package.js'
import { resolvePeers } from './peers.js'
import { AGGREGATOR, aggregatorOf, rulesOf, topRequests, workspacesOf } from './requests.js'
import { resolve, splitPattern } from './resolve.js'

const whereOf = (ref) => quote(ref.patterns[0])

// The basenames yarn's copy passes over, wherever they are in a package.
const IGNORED = new Set(['.bin', '.yarn-metadata.json', '.yarn-tarball.tgz'])
const skipped = (path) => path.split('/').some((segment) => IGNORED.has(segment))

function fetchedName(ref) {
  const { range } = splitPattern(ref.patterns[0])
  return range.startsWith('npm:') ? splitPattern(range.slice(4)).name : ref.name
}

// The first of each place in `first` is fetched, and every entry held to it.
async function fetchAll(refs, first, fetching, folded) {
  const fetched = new Map()
  const times = new Map()
  const tarballs = new Map(refs.map((ref) => [ref, registryTarball(ref.entry, fetchedName(ref), whereOf(ref))]))
  await eachConcurrently(first.values(), async (ref) => {
    fetched.set(ref, await fetchYarnPackage(tarballs.get(ref), whereOf(ref), times, fetching, folded))
  }, whereOf)
  for (const ref of refs) {
    const head = first.get(ref.loc)
    if (head !== ref) await checkShared(tarballs.get(ref), fetched.get(head), whereOf(ref), times)
  }
  return fetched
}

// Each file: directory, read from the project. yarn copies one into a place
// of its cache of its own each time it is asked for, as another package.
function readDirectories(order, project, fetched, folded) {
  const read = new Set()
  for (const ref of order) {
    if (ref.kind !== 'directory') continue
    if (project === undefined) throw new DeptreeError('a file: directory is read from the project, which is not given', whereOf(ref))
    if (read.has(ref.dir)) throw new DeptreeError(`${quote(ref.dir)} is asked for by another pattern too, which yarn copies as another package, and which is not supported`, whereOf(ref))
    read.add(ref.dir)
    fetched.set(ref, readYarnDirectory(project, ref, whereOf(ref), folded))
  }
  return read.size
}

function locationOf(names, workspaces) {
  if (names[0] === AGGREGATOR) return `${workspaces.get(names[1]).dir}/node_modules/${names.slice(2).join('/node_modules/')}`
  return `node_modules/${names.join('/node_modules/')}`
}

// With --production yarn still asks for, fetches, checks and hoists the root's devDependencies, but marks
// each ignored (install.js's markIgnored), installed only where something else needs it
function resolveProject(inputs, host, production) {
  const lockfile = parseYarn1Lockfile(inputs.lockfile, { manifests: Object.fromEntries(inputs.manifests), semver: { clean, satisfies, valid, validRange } })
  const manifests = new Map([...inputs.manifests].map(([dir, manifest]) => [dir, resolveRelative(fixLists(manifest), dir)]))
  const root = manifests.get('.')
  const workspaces = workspacesOf(manifests)
  if (workspaces.size > 0) workspaces.set(AGGREGATOR, aggregatorOf(root, workspaces))
  const rules = rulesOf(root)
  const { requests, asked } = topRequests(root, workspaces, rules)
  const reason = incompatibility(root, host, 'manifests["."]', inputs.settings)
  if (reason !== undefined) throw new DeptreeError(reason, 'manifests["."]')
  const { project } = inputs
  const isDirectory = project === undefined ? () => undefined : (tag) => typeOf(project, `/${tag}/package.json`) !== undefined
  const resolved = resolve({ lockfile, workspaces, rules, top: requests, isDirectory, production })
  if (production) for (const { pattern, dev } of asked) if (dev) resolved.patterns.get(pattern).ignore = true
  return { workspaces, asked, resolved }
}

// Every package fetched before any is checked, in yarn's resolver's order. Of two its cache keeps in one
// place only the first is fetched; the rest have their lockfile entry for package.json, with no peers,
// bins, platforms or engines, and are held to the first's tarball.
async function fetchChecked(resolved, host, settings, project, fetching) {
  const folded = host.os === 'darwin'
  const order = [...new Set(resolved.patterns.values())]
  const registry = order.filter((ref) => ref.kind === 'registry')
  const first = new Map()
  for (const ref of registry) if (!first.has(ref.loc)) first.set(ref.loc, ref)
  const fetched = await fetchAll(registry, first, fetching, folded)
  const directories = readDirectories(order, project, fetched, folded)
  const manifestOf = new Map()
  for (const ref of order) {
    let manifest = ref.workspace?.manifest
    if (ref.kind === 'registry') {
      const head = first.get(ref.loc)
      checkSha1(ref.entry.resolution.sha1, fetched.get(head).sha1, whereOf(ref))
      fetched.set(ref, fetched.get(head))
      ref.hasBins = head === ref && fetched.get(ref).hasBins
      manifest = head === ref ? fetched.get(ref).manifest : { name: ref.name, version: ref.version }
    } else if (ref.kind === 'directory') {
      ref.hasBins = fetched.get(ref).hasBins
      manifest = fetched.get(ref).manifest
    } else ref.hasBins = listsBins(manifest)
    const bundled = manifest.bundleDependencies ?? manifest.bundledDependencies
    if (bundled && !(Array.isArray(bundled) && bundled.length === 0)) throw new DeptreeError('a package with bundled dependencies is not supported', whereOf(ref))
    // yarn's hoister reads it of every package, a workspace or not, but passes over one's that is not private.
    if (manifest.private && hasNohoist(manifest)) throw new DeptreeError('nohoist is not supported', whereOf(ref))
    manifestOf.set(ref, manifest)
  }
  for (const ref of order) {
    const reason = incompatibility(manifestOf.get(ref), host, whereOf(ref), settings)
    if (reason === undefined) continue
    if (!ref.optional) throw new DeptreeError(`${reason}, and it is not optional, which yarn fails on`, whereOf(ref))
    ref.incompatible = true
  }
  return { packages: first.size + directories, fetched, manifestOf }
}

// Sorted as yarn's linker sorts its absolute paths, all under one directory,
// by localeCompare in Node's locale; that changes nothing written, as a link
// sorts before what is beneath it in any locale.
function layout({ resolved, manifestOf, asked, workspaces }) {
  resolvePeers(resolved, manifestOf)
  for (const ref of manifestOf.keys()) ref.dependencies = ref.asked.map(({ pattern }) => pattern)
  const hoister = new Hoister(resolved.patterns, (ref) => Object.keys(manifestOf.get(ref)?.peerDependencies ?? {}))
  hoister.seed(asked.map(({ pattern }) => pattern))
  const flat = hoister.flatten(workspaces.size > 0 ? AGGREGATOR : undefined)
  const placed = flat.map(({ names, info }) => ({ loc: locationOf(names, workspaces), info }))
  return { placed: placed.sort((a, b) => a.loc.localeCompare(b.loc)), hoister }
}

function realOf(links, path) {
  for (const [link, target] of links) if (path === link || path.startsWith(`${link}/`)) path = target + path.slice(link.length)
  return path
}

// A package beneath a workspace's link is copied through it, so two of the
// hoister's places may be one real path, which `copies` maps to both. yarn
// looks for that link by the hoister's place for it, `linked`, so misses one
// beneath another workspace's: what it copies there it deletes to make the link.
function writeTree(placed, fetched) {
  const vfs = new Vfs()
  makeDirs(vfs, 'node_modules')
  const linked = new Map()
  const links = new Map()
  const locations = new Map()
  const copies = new Map()
  const counted = { files: 0, bytes: 0 }
  let installed = 0
  for (const { loc, info } of placed) {
    const { ref } = info
    const at = realOf(linked, loc)
    const dest = realOf(links, at)
    if (!locations.has(ref)) locations.set(ref, [])
    if (!locations.get(ref).includes(dest)) locations.get(ref).push(dest)
    if (ref.kind === 'workspace') {
      // readManifests has each workspace in the project.
      if (!isInside(ref.workspace.dir)) throw new DeptreeError('links out of the project', whereOf(ref))
      if (at !== dest) throw new DeptreeError(`yarn links it at ${quote(at)}, beneath another link it makes at once, which is not supported`, whereOf(ref))
      linked.set(loc, ref.workspace.dir)
      links.set(dest, ref.workspace.dir)
      writeLink(vfs, dest, relative(`/${dirname(dest)}`, `/${ref.workspace.dir}`) || '.')
      continue
    }
    if (at !== dest) continue
    installed++
    const earlier = copies.get(dest)
    if (earlier?.[0].ref === ref) earlier.push(info)
    else copies.set(dest, [info])
    writeFiles(vfs, dest, fetched.get(ref), counted, skipped)
  }
  return { vfs, links, locations, copies, installed, ...counted }
}

// yarn makes the directory a link goes in as it plans what to copy. A package it finds in place then, for that
// directory in it, has what is not its own deleted at the end: the directory with its links, but for one that a
// package is copied into. Which of the two comes first varies.
function checkNestedLinks(links, copies) {
  const upTo = (path) => {
    const dirs = []
    let dir = dirname(path)
    for (; dir !== '.' && !copies.has(dir); dir = dirname(dir)) dirs.push(dir)
    return { dirs, within: dir }
  }
  const filled = new Set(copies.keys().flatMap((path) => upTo(path).dirs))
  for (const path of links.keys()) {
    const { dirs, within } = upTo(path)
    if (within !== '.' && !dirs.every((dir) => filled.has(dir))) throw new DeptreeError('yarn keeps this link to a workspace or deletes it, by what it comes to first, which varies, and which is not supported', quote(path))
  }
}

const said = (about) => Object.fromEntries(Object.entries(about).filter(([, value]) => value !== undefined))

function listInstalled(copies, fetched, asked, hoister) {
  const prod = hoister.reachedBut('dev', asked)
  const required = hoister.reachedBut('optional', asked)
  return [...copies].map(([path, places]) => {
    const { ref } = places[0]
    const { manifest, integrity, about } = fetched.get(ref)
    const from = ref.kind === 'directory' ? { directory: ref.dir } : { integrity, ...said(about) }
    return { path, name: manifest.name, version: manifest.version, ...from, dev: !places.some((info) => prod.has(info)), optional: !places.some((info) => required.has(info)) }
  }).sort((a, b) => compareNames(a.path, b.path))
}

export async function buildYarn1Tree(options) {
  const given = options ?? {}
  const into = given.vfs
  if (into !== undefined && !(into instanceof Vfs)) throw new TypeError('vfs must be a Vfs, or left out')
  const fetching = fetchingOf(given)
  for (const option of ['sizeEstimateOnly', 'lazy']) {
    if (fetching[option]) throw new TypeError(`${option} is not taken for yarn 1, which hoists and leaves out packages by what their package.json says, which only their tarballs hold`)
  }
  const production = productionOf(given)
  const inputs = inputsOf(given)
  const host = checkHost(given.host, inputs.manifests.get('.'))
  const folded = host.os === 'darwin'
  // Refused before anything is fetched; mount checks again.
  if (into !== undefined) checkNoModules(into, folded)
  checkRoot(inputs.manifests.get('.'))
  const { workspaces, asked, resolved } = resolveProject(inputs, host, production)
  const { packages, fetched, manifestOf } = await fetchChecked(resolved, host, inputs.settings, inputs.project, fetching)
  const { placed, hoister } = layout({ resolved, manifestOf, asked, workspaces })
  const { vfs, links, locations, copies, installed, files, bytes } = writeTree(placed, fetched)
  checkNestedLinks(links, copies)
  checkBinLinks({ placed, patterns: resolved.patterns, locations, copies, realOf: (path) => realOf(links, path) })
  const stats = {
    packages,
    skipped: manifestOf.keys().filter((ref) => ref.incompatible).toArray().length,
    installed,
    files,
    bytes,
    links: links.size,
  }
  return { vfs: mount(vfs, into, folded), stats, installed: listInstalled(copies, fetched, asked, hoister) }
}
