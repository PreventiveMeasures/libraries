// A lockfile of version 1, as npm 6 writes it, and npm 7 and later when set to: the tree alone, each package by its
// folder under `dependencies`, with what it asks for, peers left out, under `requires`; a link's are its directory's.
// It has no package.json: npm 7 and later fetch each package's from the registry, and the project's from disk.

import { LockfileError, at, placed, quote } from '../error.js'
import { checkName, checkRepo, isCommit, isVersion } from '../names.js'
import { field, flag, record, text, textMap } from '../shape.js'
import { FLAGS, checkTarball, readFlags, readIntegrity, readResolution } from './entries.js'
import { sshUrlOf } from './hosted.js'
import { GIT_PROTOCOL, readSpec } from './spec.js'
import { fsParentOf, resolve, targetOf } from './tree.js'
import { checkEdge } from './valid.js'

const FIELDS = ['version', 'resolved', 'integrity', 'bundled', ...FLAGS, 'requires', 'dependencies', 'from']

// The fields beside `version` each kind of entry may have.
const SOURCE_FIELDS = ['resolved', 'integrity', 'bundled', 'from']
const ALLOWED = { registry: ['resolved', 'integrity', 'bundled'], tarball: ['integrity'], git: ['from'], link: [] }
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
  checkTarball(source.tarball, undefined, undefined, at(where, 'version'))
  const integrity = field(entry, 'integrity', where, readIntegrity)
  if (integrity === undefined) throw new LockfileError('expected an integrity, which npm checks the tarball with', where)
  return { type: 'tarball', tarball: source.tarball, integrity }
}

function newNode(location, where, kind, folder, parent) {
  return { location, where, kind, folder, parent, fsParent: undefined, children: new Map(), edges: new Map(), edgesIn: [] }
}

function readRequires(node, entry, where) {
  const requires = field(entry, 'requires', where, (value, here) => textMap(value, here, checkName)) ?? Object.create(null)
  node.requiresAt = at(where, 'requires')
  for (const [name, spec] of Object.entries(requires)) {
    const key = name.toLowerCase()
    if (node.edges.has(key)) throw new LockfileError(`${quote(node.edges.get(key).name)} too, to npm, which takes names in one case`, at(node.requiresAt, name))
    node.edges.set(key, { name, type: 'prod', spec, accept: undefined, from: node, to: undefined })
  }
}

// A link leads to a directory, whose requires and node_modules every link to it writes again: read the first time,
// and the directory handed back to read them into.
function linkTo(node, source, entry, context) {
  const { path } = source
  const segments = path.split('/')
  if (path === '.' || segments.every((segment) => segment === '..') || segments.includes('node_modules')) {
    throw new LockfileError(`a link to ${quote(path)}, the project, a directory it is in or one in a node_modules, which is not supported`, at(node.where, 'version'))
  }
  node.kind = 'link'
  const written = JSON.stringify(entry)
  const known = context.importers.get(path)
  if (known !== undefined) {
    if (known.written !== written) throw new LockfileError(`written otherwise at ${known.node.where}, which links to ${quote(path)} too`, node.where)
    node.target = known.node
    return undefined
  }
  const target = newNode(path, node.where, 'importer', undefined, undefined)
  // A directory's package.json, which the lockfile does not have either.
  target.unread = true
  target.flags = readFlags(entry, node.where)
  readRequires(target, entry, node.where)
  context.importers.set(path, { node: target, written })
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
  readRequires(node, entry, where)
  return node
}

function readTree(dependencies, owner, where, context) {
  for (const [folder, entry] of Object.entries(record(dependencies, where))) {
    const here = at(where, folder)
    checkName(folder, here)
    record(entry, here, FIELDS)
    const location = `${owner.location === '' ? '' : `${owner.location}/`}node_modules/${folder}`
    const key = folder.toLowerCase()
    if (owner.children.has(key)) throw new LockfileError(`in the folder of ${quote(owner.children.get(key).location)} to npm, which takes names in one case`, here)
    const node = newNode(location, here, 'package', folder, owner)
    owner.children.set(key, node)
    context.nodes.set(location, node)
    const source = sourceOf(text(entry.version, at(here, 'version')), folder, at(here, 'version'))
    const extra = SOURCE_FIELDS.find((name) => entry[name] !== undefined && !ALLOWED[source.kind].includes(name))
    if (extra !== undefined) throw new LockfileError(`npm writes none of a ${NOUNS[source.kind]}`, at(here, extra))
    const under = source.kind === 'link' ? linkTo(node, source, entry, context) : readPackage(node, source, entry)
    if (under !== undefined && entry.dependencies !== undefined) readTree(entry.dependencies, under, at(here, 'dependencies'), context)
  }
}

const flagsOf = ({ dev, optional, devOptional, peer }) => ({ dev, optional, devOptional: devOptional || dev || optional, peer })

function requiresOf(node) {
  const requires = Object.create(null)
  for (const edge of node.edges.values()) requires[edge.name] = { spec: edge.spec, target: edge.to === undefined ? undefined : targetOf(edge.to) }
  return requires
}

// Each `requires` met where npm looks, but in a directory out of the project, which npm leaves to itself, and what a
// package bundles, which is as its tarball has it.
function checkRequires(nodes, semver) {
  for (const node of nodes.values()) {
    if (node.kind === 'link' || node.location.startsWith('../')) continue
    for (const edge of node.edges.values()) {
      if (edge.to?.inBundle && edge.to.parent === node) continue
      checkEdge(edge, semver, at(node.requiresAt, edge.name))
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
  for (const node of nodes.values()) {
    for (const edge of node.edges.values()) {
      edge.to = resolve(node, edge.name)
      edge.to?.edgesIn.push(edge)
    }
  }
  checkRequires(nodes, semver)
  const importers = Object.create(null)
  const packages = Object.create(null)
  const links = Object.create(null)
  for (const node of nodes.values()) {
    if (node.kind === 'link') links[node.location] = node.target.location
    else if (node.kind === 'importer') importers[node.location] = { requires: requiresOf(node), ...flagsOf(node.flags) }
    else if (node.kind === 'package') {
      const { name, version, resolution, inBundle } = node
      packages[node.location] = { name, version, resolution, requires: requiresOf(node), inBundle, ...flagsOf(node.flags) }
    }
  }
  const version = doc.version === undefined ? undefined : text(doc.version, 'version')
  return { lockfileVersion: 1, name: text(doc.name, 'name'), version, importers, packages, links }
}
