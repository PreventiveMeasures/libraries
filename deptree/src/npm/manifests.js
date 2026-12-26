// The project's package.json files, which npm ci reads from disk in place
// of the lockfile's entries, held to ask for exactly what those entries do.

import { validRange } from '@preventive/upstream/semver.js'
import { join } from '@preventive/vfs/path.js'
import { DeptreeError, quote } from '../error.js'
import { matchesGlob } from '../glob.js'
import { isMapping, own } from '../manifest.js'
import { checkRuns } from './compat.js'
import { checkDevEngines } from './dev-engines.js'

const where = (dir) => `manifests[${quote(dir)}]`

// semver 7.8.4 (npm 11.17 on) reads `1.x.0` otherwise.
export const WILDCARD = /(?:^|[^\w-])[*Xx]\.\d/u

const NAME = /^(?:@[\w~-][\w.~-]*\/[\w~-]|[\dA-Za-z~-])[\w.~-]*$/u

// The root's flat overrides for the lockfile reader, or undefined for none; `.` at the top npm passes over.
export function overridesOf(manifests, host) {
  const { overrides } = manifests.get('.')
  const at = `${where('.')}.overrides`
  if (overrides == null || (isMapping(overrides) && Object.keys(overrides).every((key) => key === '.'))) return undefined
  if (!isMapping(overrides)) throw new DeptreeError('expected a mapping of names to specs, which npm reads otherwise', at)
  if (host.reuse) throw new DeptreeError('overrides, which npm 10 applies otherwise than npm 11, are not supported with npm 10', at)
  for (const [key, spec] of Object.entries(overrides)) {
    if (key === '.') continue
    const here = `${at}[${quote(key)}]`
    if (typeof spec !== 'string') throw new DeptreeError('a nested override, which npm\'s releases apply otherwise, is not supported', here)
    const index = key.indexOf('@', 1)
    const name = index === -1 ? key : key.slice(0, index)
    const range = index === -1 ? '' : key.slice(index + 1).trim()
    if (name.length > 214 || !NAME.test(name)) throw new DeptreeError(`${quote(name)} is not a package name, which npm fails on`, here)
    if (range !== '' && validRange(range) === null) throw new DeptreeError(`${quote(range)} is a range npm compares no version with, and fails on`, here)
    const wild = [range, spec].find((part) => WILDCARD.test(part))
    if (wild !== undefined) throw new DeptreeError(`${quote(wild)} has a wildcard before a number, which npm's releases read otherwise`, here)
  }
  return overrides
}

const REFERRED = ['devDependencies', 'optionalDependencies', 'dependencies', 'peerDependencies']
const referred = (lists, name) => REFERRED.map((list) => ({ list, spec: isMapping(lists?.[list]) ? own(lists[list], name) : undefined })).find(({ spec }) => spec) ?? {}

// npm reads a `$name` override's spec from package.json and the lockfile reader from the lockfile, which no edge
// holds alike for a peer under legacy-peer-deps. A workspace's is read where the root has none.
export function checkReferences(overrides, manifests, readEntries) {
  const names = new Set(Object.values(overrides ?? {}).filter((spec) => typeof spec === 'string' && spec.startsWith('$')).map((spec) => spec.slice(1)))
  if (names.size === 0) return
  const entries = readEntries()
  const as = (spec) => (spec === undefined ? 'nothing' : quote(spec))
  const projects = [['.', manifests.get('.')], ...[...manifests].filter(([dir]) => dir !== '.')]
  for (const name of names) {
    for (const [dir, manifest] of projects) {
      const ours = referred(manifest, name)
      const theirs = referred(entries[dir === '.' ? '' : dir], name)
      if (ours.spec !== theirs.spec) {
        const at = ours.list === undefined ? where(dir) : `${where(dir)}.${ours.list}[${quote(name)}]`
        throw new DeptreeError(`asks for ${quote(name)} as ${as(ours.spec)}, and the lockfile as ${as(theirs.spec)}, and npm reads "$${name}" in the overrides from package.json`, at)
      }
      if (dir === '.' && ours.spec !== undefined) break
    }
  }
}

function specsOf(manifest, list, at) {
  const specs = manifest[list] ?? {}
  if (!isMapping(specs) || Object.values(specs).some((spec) => typeof spec !== 'string')) {
    throw new DeptreeError('expected a mapping of names to specs, which npm fails without', `${at}.${list}`)
  }
  return specs
}

// Node#loadDeps: a name's edge is of the last list that has it, but a
// workspace's, which none takes over.
function edgesOf(manifest, at, workspaces, legacyPeerDeps) {
  const edges = new Map()
  const add = (name, type, spec) => {
    if (edges.get(name)?.type === 'workspace') return
    edges.delete(name)
    edges.set(name, { type, spec })
  }
  for (const [name, dir] of workspaces) add(name, 'workspace', `file:${dir}`)
  const peers = Object.entries(specsOf(manifest, 'peerDependencies', at))
  const meta = manifest.peerDependenciesMeta || {}
  if (!legacyPeerDeps) {
    for (const [name, spec] of peers) if (!own(meta, name)?.optional) add(name, 'peer', spec)
    for (const [name, spec] of peers) if (own(meta, name)?.optional) add(name, 'peerOptional', spec)
  }
  for (const [list, type] of [['dependencies', 'prod'], ['optionalDependencies', 'optional'], ['devDependencies', 'dev']]) {
    for (const [name, spec] of Object.entries(specsOf(manifest, list, at))) add(name, type, spec)
  }
  return edges
}

const describe = (edge) => (edge === undefined ? 'nothing' : `${edge.type} ${quote(edge.spec)}`)

function compareEdges(edges, importer, at) {
  for (const name of new Set([...edges.keys(), ...Object.keys(importer.edges)])) {
    const ours = edges.get(name)
    const theirs = importer.edges[name]
    if (ours?.type === theirs?.type && ours?.spec === theirs?.spec) continue
    throw new DeptreeError(`asks for ${quote(name)} as ${describe(ours)}, and the lockfile as ${describe(theirs)}, which npm ci refuses or resolves again`, at)
  }
}

// npm 10's #checkRootEdges: unless the root's edges are its lockfile lists
// to the letter (no name in two lists, no peer under legacy-peer-deps, no
// workspace asked for by name too, nor by no glob but one that ends in a
// "/", which finds it on disk alone), npm 10 works every flag out again.
// It reads the lockfile as written, before the lockfile reader refuses a list that is not a mapping.
const LISTS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta']
export function recalculates(lists, edges) {
  const written = lists?.workspaces?.packages ?? lists?.workspaces
  const globs = Array.isArray(written) ? written.filter((glob) => typeof glob === 'string') : []
  if (globs.some((glob) => glob.endsWith('/'))) {
    const others = globs.filter((glob) => !glob.endsWith('/')).map((glob) => glob.replace(/^\.?\/+/u, ''))
    const found = (dir) => others.some((glob) => matchesGlob(glob, dir))
    if (edges.values().some(({ type, spec }) => type === 'workspace' && !found(spec.slice('file:'.length)))) return true
  }
  const [dependencies, devDependencies, optionalDependencies, peerDependencies, peerDependenciesMeta] = LISTS.map((list) => (isMapping(lists?.[list]) ? lists[list] : {}))
  const byType = { dev: devDependencies, optional: optionalDependencies, peer: { ...peerDependencies }, peerOptional: {}, prod: { ...dependencies } }
  for (const [name, meta] of Object.entries(peerDependenciesMeta)) {
    if (meta?.optional && own(byType.peer, name) !== undefined) {
      byType.peerOptional[name] = byType.peer[name]
      delete byType.peer[name]
    }
  }
  for (const name of Object.keys(optionalDependencies)) delete byType.prod[name]
  const left = new Set(edges.keys().filter((name) => edges.get(name).type !== 'workspace'))
  for (const [type, specs] of Object.entries(byType)) {
    for (const [name, spec] of Object.entries(specs)) {
      if (edges.get(name)?.type !== type || edges.get(name).spec !== spec) return true
      left.delete(name)
    }
  }
  return left.size > 0
}

// The lockfile with the project's lists, and each workspace's, in the order its package.json has them, or undefined
// where they are.
export function inOrderOf(source, manifests) {
  const doc = JSON.parse(source)
  let moved = false
  for (const [dir, manifest] of manifests) {
    const entry = doc.packages[dir === '.' ? '' : dir] ?? {}
    for (const list of LISTS.filter((name) => isMapping(entry[name]) && isMapping(manifest[name]))) {
      const names = Object.keys(entry[list])
      const order = [...new Set([...Object.keys(manifest[list]).filter((name) => own(entry[list], name) !== undefined), ...names])]
      if (order.every((name, index) => name === names[index])) continue
      moved = true
      entry[list] = Object.fromEntries(order.map((name) => [name, entry[list][name]]))
    }
  }
  return moved ? `${JSON.stringify(doc, null, 2)}\n` : undefined
}

// map-workspaces names a workspace by its package.json, or its folder.
function workspacesOf(manifests) {
  const workspaces = new Map()
  for (const [dir, manifest] of manifests) {
    if (dir === '.') continue
    const segments = dir.split('/')
    const name = manifest.name || (segments.at(-2)?.startsWith('@') ? segments.slice(-2).join('/') : segments.at(-1))
    if (workspaces.has(name)) throw new DeptreeError(`the name of the workspace ${quote(workspaces.get(name))} too, which npm fails on`, where(dir))
    workspaces.set(name, dir)
  }
  return workspaces
}

export const rootEdgesOf = (manifests, settings) => edgesOf(manifests.get('.'), where('.'), workspacesOf(manifests), settings.legacyPeerDeps)

// A workspace's name is held to the lockfile's by the root's edge to it.
// npm links its bins after every package's, so only one into its own
// node_modules changes the tree.
function checkWorkspace(dir, manifest, importer) {
  if (/[#%]/u.test(dir)) throw new DeptreeError('a workspace whose directory has a "#" or "%", which npm escapes in one place and not another, is not supported', where(dir))
  if (manifest.version !== importer.version) throw new DeptreeError(`is ${quote(String(manifest.version))}, and the lockfile has ${quote(String(importer.version))}, which npm ci refuses`, `${where(dir)}.version`)
  if (manifest.directories?.bin !== undefined) throw new DeptreeError('directories.bin, which npm reads otherwise across its releases, is not supported', `${where(dir)}.directories.bin`)
  const { bin } = manifest
  const targets = typeof bin === 'string' ? [bin] : bin !== null && typeof bin === 'object' ? Object.values(bin) : []
  if (targets.some((target) => typeof target === 'string' && /^node_modules(?:\/|$)/u.test(join('/', target.replace(/\\/gu, '/')).slice(1)))) {
    throw new DeptreeError('a bin in its own node_modules, which is another package\'s, is not supported', `${where(dir)}.bin`)
  }
}

export function checkManifests({ lockfile, manifests, settings, host, rootEdges }) {
  const root = manifests.get('.')
  if (host.allowScripts && root.allowScripts !== undefined) throw new DeptreeError('allowScripts, which npm reads for whose bins to link, is not supported', `${where('.')}.allowScripts`)
  checkDevEngines(root.devEngines, host, `${where('.')}.devEngines`)
  if (lockfile.importers['.'].workspace) throw new DeptreeError('the project as a workspace of its own, which npm links in its node_modules, is not supported', `${where('.')}.workspaces`)
  for (const [dir, importer] of Object.entries(lockfile.importers)) {
    if (dir === '.') continue
    if (!importer.workspace) throw new DeptreeError('a directory linked by file:, not a workspace, is not supported', `importers[${quote(dir)}]`)
    if (!manifests.has(dir)) throw new DeptreeError('a workspace of the lockfile npm does not find', where(dir))
  }
  for (const [dir, manifest] of manifests) {
    const importer = lockfile.importers[dir]
    if (importer === undefined) throw new DeptreeError('a workspace the lockfile does not have, which npm ci refuses', where(dir))
    if (dir !== '.') checkWorkspace(dir, manifest, importer)
    if (manifest.acceptDependencies != null || Object.values(importer.edges).some((edge) => edge.accept !== undefined)) {
      throw new DeptreeError('acceptDependencies, which npm reads otherwise for devDependencies, is not supported', `${where(dir)}.acceptDependencies`)
    }
    compareEdges(dir === '.' ? rootEdges : edgesOf(manifest, where(dir), [], settings.legacyPeerDeps), importer, where(dir))
    if (host.reuse && dir !== '.' && manifest.scripts?.prepare) throw new DeptreeError('a workspace with a prepare script, which npm 10 runs even with --ignore-scripts, is not supported', `${where(dir)}.scripts.prepare`)
    // The root and workspaces are never left out; npm skips the root's engines
    // where it has devEngines.
    checkRuns(manifest, host, where(dir), settings.engineStrict && !(dir === '.' && manifest.devEngines))
  }
}
