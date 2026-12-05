// A lockfile of version 1, as npm 6 writes it, and npm 7 and later when set to: the tree alone, each package by its
// folder under `dependencies`, with what it asks for, peers left out, under `requires`; a link's are its directory's.
// It has no package.json: npm 7 and later fetch each package's from the registry, and the project's from disk.

import { LockfileError, at, placed, quote } from '../error.js'
import { checkName, checkRepo, isCommit, isVersion } from '../names.js'
import { entries, field, flag, record, text, textMap } from '../shape.js'
import { checkTarball, readFlags, readIntegrity, readResolution, withDevOptional } from './entries.js'
import { sshUrlOf } from './hosted.js'
import { FIELDS } from './legacy.js'
import { GIT_PROTOCOL, readSpec } from './spec.js'
import { fsParentOf, packageOf, place, resolveEdges, targetOf } from './tree.js'
import { checkEdge } from './valid.js'

// The fields beside `version` npm writes none of, of each kind of entry.
const NOT_WRITTEN = {
  registry: ['from'],
  tarball: ['resolved', 'bundled', 'from'],
  git: ['resolved', 'integrity', 'bundled'],
  link: ['resolved', 'integrity', 'bundled', 'from'],
}
const NOUNS = { registry: 'registry package', tarball: 'tarball', git: 'repository', link: 'directory' }

// What `version` says a package is, as npm reads it: a version of the
// registry, or an alias's, a tarball, a directory or a repository at a commit.
function sourceOf(version, folder, where) {
  const spec = placed(() => readSpec(folder, version, '.', undefined), where)
  switch (spec.type) {
    case 'registry':
    case 'alias': {
      const { name, fetchSpec } = spec.type === 'alias' ? spec.sub : spec
      const written = spec.type === 'alias' ? `npm:${name}@${fetchSpec}` : fetchSpec
      if (!isVersion(fetchSpec) || written !== version) throw new LockfileError(`${quote(version)} is not a version, or an alias's, as npm writes one`, where)
      return { kind: 'registry', name, version: fetchSpec }
    }
    case 'directory':
    case 'file':
      if (version !== `file:${spec.path}`) throw new LockfileError(`expected ${quote(`file:${spec.path}`)}, as npm writes a path`, where)
      return spec.type === 'file' ? { kind: 'tarball', tarball: version } : { kind: 'link', path: spec.path }
    case 'remote':
      return { kind: 'tarball', tarball: version }
    default: {
      if (spec.range !== null || !isCommit(spec.committish ?? '')) throw new LockfileError(`expected a full commit hash after the "#" of ${quote(version)}`, where)
      // A repository by a shortcut, `github:user/repo`, is saved by its ssh URL.
      const repo = GIT_PROTOCOL.test(version) ? version.slice(0, version.lastIndexOf('#')) : sshUrlOf(spec.hosted)
      return { kind: 'git', resolution: { type: 'git', repo: checkRepo(repo, where), commit: spec.committish } }
    }
  }
}

function resolutionOf(source, entry, where) {
  if (source.kind === 'registry') {
    const resolution = readResolution(entry, where, source.name, source.version)
    if (resolution?.type === 'git') throw new LockfileError('a repository, where npm writes it as the version', at(where, 'resolved'))
    return resolution
  }
  if (source.kind === 'git') return source.resolution
  checkTarball(source.tarball, at(where, 'version'))
  const integrity = field(entry, 'integrity', where, readIntegrity)
  if (integrity === undefined) throw new LockfileError('expected an integrity, which npm checks the tarball with', where)
  return { type: 'tarball', tarball: source.tarball, integrity }
}

// As tree.js's nodes, `parentLocation` that of the node_modules it is in.
function newNode(location, where, kind, folder, parentLocation) {
  return { location, where, kind, folder, parentLocation, parent: undefined, children: new Map(), edges: new Map(), edgesIn: [] }
}

const requiresAt = (node) => at(node.where, 'requires')

function readRequires(node, entry) {
  const requires = field(entry, 'requires', node.where, (value, here) => textMap(value, here, checkName)) ?? Object.create(null)
  for (const [name, spec] of Object.entries(requires)) {
    const key = name.toLowerCase()
    if (node.edges.has(key)) throw new LockfileError(`${quote(node.edges.get(key).name)} too, to npm, which takes names in one case`, at(requiresAt(node), name))
    node.edges.set(key, { name, type: 'prod', spec, accept: undefined, from: node, to: undefined })
  }
}

// An entry but for its node_modules, which npm writes short of a link back to a directory it is under.
const headOf = (entry) => JSON.stringify({ ...entry, dependencies: undefined })

// A link leads to a directory, whose requires and node_modules every link to it writes again: the directory handed
// back, to read each link's node_modules into, as npm reads them all.
function linkTo(node, source, entry, context) {
  const { path } = source
  const segments = path.split('/')
  if (path === '.' || segments.every((segment) => segment === '..') || segments.includes('node_modules')) {
    throw new LockfileError(`a link to ${quote(path)}, the project, a directory it is in or one in a node_modules, which is not supported`, at(node.where, 'version'))
  }
  node.kind = 'link'
  const known = context.importers.get(path)
  if (known !== undefined) {
    if (headOf(entry) !== headOf(known.entry)) throw new LockfileError(`written otherwise at ${known.where}, which links to ${quote(path)} too`, node.where)
    node.target = known
    return known
  }
  const target = Object.assign(newNode(path, node.where, 'importer', undefined, undefined), { entry })
  // A directory's package.json, which the lockfile does not have either.
  target.unread = true
  target.flags = readFlags(entry, node.where)
  readRequires(target, entry)
  context.importers.set(path, target)
  context.nodes.set(path, target)
  node.target = target
  return target
}

// What a package bundles is in its node_modules, and comes in its tarball alone.
function readPackage(node, source, entry) {
  const { where } = node
  node.inBundle = flag(entry.bundled, at(where, 'bundled'))
  if (node.inBundle) {
    if (node.parent.kind !== 'package') throw new LockfileError('set, where nothing bundles it', at(where, 'bundled'))
    const own = ['resolved', 'integrity'].find((name) => entry[name] !== undefined)
    if (own !== undefined) throw new LockfileError(`npm takes it from the tarball of ${quote(node.parent.location)}, and from nothing else`, at(where, own))
  }
  node.resolution = node.inBundle ? undefined : resolutionOf(source, entry, where)
  if (source.kind === 'git') field(entry, 'from', where, text)
  // Of a tarball or a repository, the name and version are its package.json's, which the lockfile does not have.
  Object.assign(node, { name: source.name, version: source.version, unread: source.kind !== 'registry', flags: readFlags(entry, where) })
  readRequires(node, entry)
  return node
}

// The node an entry is, and the one its node_modules are of; one written again under another link to the directory
// it is in, the one read already.
function readNode(location, folder, owner, entry, here, context) {
  const known = context.nodes.get(location)
  if (known !== undefined) {
    if (headOf(entry) !== headOf(known.entry)) throw new LockfileError(`written otherwise at ${known.where}, under another link to the directory it is in`, here)
    return packageOf(known)
  }
  const node = Object.assign(newNode(location, here, 'package', folder, owner.location), { entry })
  place(node, context.nodes)
  context.nodes.set(location, node)
  const source = sourceOf(text(entry.version, at(here, 'version')), folder, at(here, 'version'))
  const extra = NOT_WRITTEN[source.kind].find((name) => entry[name] !== undefined)
  if (extra !== undefined) throw new LockfileError(`npm writes none of a ${NOUNS[source.kind]}`, at(here, extra))
  return source.kind === 'link' ? linkTo(node, source, entry, context) : readPackage(node, source, entry)
}

function readTree(dependencies, owner, where, context) {
  for (const [folder, entry, here] of entries(dependencies, where)) {
    checkName(folder, here)
    record(entry, here, FIELDS)
    const location = `${owner.location === '' ? '' : `${owner.location}/`}node_modules/${folder}`
    const under = readNode(location, folder, owner, entry, here, context)
    if (entry.dependencies !== undefined) readTree(entry.dependencies, under, at(here, 'dependencies'), context)
  }
}

function requiresOf(node) {
  const requires = Object.create(null)
  for (const edge of node.edges.values()) requires[edge.name] = { spec: edge.spec, target: edge.to === undefined ? undefined : targetOf(edge.to) }
  return requires
}

// Each `requires` met where npm looks, but in a directory out of the project, which npm leaves to itself, and what a
// package bundles, which is as its tarball has it.
function checkRequires(nodes, semver) {
  for (const node of nodes.values()) {
    if (node.location.startsWith('../')) continue
    for (const edge of node.edges.values()) {
      if (edge.to?.inBundle && edge.to.parent === node) continue
      checkEdge(edge, semver, at(requiresAt(node), edge.name))
    }
  }
}

// The header is read already: lockfileVersion 1, and requires.
export function readVersion1(doc, semver) {
  const root = newNode('', undefined, 'root', undefined, undefined)
  const context = { nodes: new Map([['', root]]), importers: new Map() }
  if (doc.dependencies !== undefined) readTree(doc.dependencies, root, 'dependencies', context)
  const { nodes } = context
  for (const node of nodes.values()) if (node.kind === 'importer') node.fsParent = fsParentOf(node, nodes)
  resolveEdges(nodes)
  checkRequires(nodes, semver)
  const importers = Object.create(null)
  const packages = Object.create(null)
  const links = Object.create(null)
  for (const node of nodes.values()) {
    if (node.kind === 'link') links[node.location] = node.target.location
    else if (node.kind === 'importer') importers[node.location] = { requires: requiresOf(node), ...withDevOptional(node.flags) }
    else if (node.kind === 'package') {
      const { name, version, resolution, inBundle } = node
      packages[node.location] = { name, version, resolution, requires: requiresOf(node), inBundle, ...withDevOptional(node.flags) }
    }
  }
  const version = doc.version === undefined ? undefined : text(doc.version, 'version')
  return { lockfileVersion: 1, name: text(doc.name, 'name'), version, importers, packages, links }
}
