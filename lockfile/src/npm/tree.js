// The tree npm loads a lockfile into, as Arborist's loadVirtual does: a node for each location, under the package
// whose node_modules it is in, or, a link's target, under the nearest directory of the tree it is in; a link stands
// for what it leads to. A dependency is looked for as Node.js looks: in the asker's node_modules, then up the tree.

import { LockfileError, at, quote } from '../error.js'
import { checkName, checkRelative, joinRelative } from '../names.js'
import { entries, orEmpty } from '../shape.js'
import { compile, matches } from '../glob.js'
import { readEntry, readLink } from './entries.js'

const WHERE = 'packages'

const IN_NODE_MODULES = /^(?:(.+)\/)?node_modules\/((?:@[^/]+\/)?[^/]+)$/u

function folderName(location) {
  const segments = location.split('/')
  const base = segments.at(-1)
  return segments.at(-2)?.startsWith('@') ? `${segments.at(-2)}/${base}` : base
}

function placeOf(location, where) {
  if (location === '') return { kind: 'root', parent: undefined, folder: undefined }
  checkRelative(location, where)
  const found = IN_NODE_MODULES.exec(location)
  if (found !== null) {
    if (found[2] === 'node_modules') throw new LockfileError('a folder named "node_modules", which no package is', where)
    return { kind: 'package', parent: found[1] ?? '', folder: checkName(found[2], where) }
  }
  const segments = location.split('/')
  if (segments.includes('node_modules')) throw new LockfileError('in a node_modules, but none of its packages', where)
  if (segments.every((segment) => segment === '..')) throw new LockfileError('a directory the project is in, which is not supported', where)
  return { kind: 'importer', parent: undefined, folder: folderName(location) }
}

export const locationIn = (node, folder) => `${node.location === '' ? '' : `${node.location}/`}node_modules/${folder}`

export function newNode(location, where, kind, folder, parentLocation) {
  return { location, where, kind, folder, parentLocation, parent: undefined, fsParent: undefined, children: new Map(), links: [], edges: new Map(), edgesIn: [] }
}

function readNode(location, entry, where) {
  const { kind, parent, folder } = placeOf(location, where)
  const node = newNode(location, where, kind, folder, parent)
  if (entry?.link === undefined) return Object.assign(node, readEntry(entry, where, kind === 'package' ? 'package' : 'importer', folder))
  if (kind !== 'package') throw new LockfileError('a link outside a node_modules, where npm writes none', where)
  return Object.assign(node, { kind: 'link', targetLocation: readLink(entry, where), target: undefined })
}

export function place(node, nodes) {
  const parent = nodes.get(node.parentLocation)
  if (parent === undefined) throw new LockfileError(`in the node_modules of ${quote(node.parentLocation)}, which the lockfile does not have`, node.where)
  if (parent.kind === 'link') throw new LockfileError(`in the node_modules of ${quote(node.parentLocation)}, a link, in which npm installs nothing`, node.where)
  const key = node.folder.toLowerCase()
  const other = parent.children.get(key)
  if (other !== undefined) throw new LockfileError(`in the folder of ${quote(other.location)} to npm, which takes names in one case`, node.where)
  parent.children.set(key, node)
  node.parent = parent
}

function link(node, nodes) {
  const target = nodes.get(node.targetLocation)
  const where = at(node.where, 'resolved')
  if (target === undefined) throw new LockfileError(`${quote(node.targetLocation)} is not in the lockfile, where npm looks for what a link leads to`, where)
  if (target.kind === 'link') throw new LockfileError(`${quote(node.targetLocation)} is a link, where npm links the project, a directory or a package`, where)
  node.target = target
  target.links.push(node)
}

// None out of the project's, which npm leaves to itself.
export function fsParentOf(node, nodes) {
  const segments = node.location.split('/')
  while (segments.pop() !== undefined && segments.at(-1) !== '..') {
    const parent = nodes.get(segments.join('/'))
    if (parent !== undefined) return parent
  }
  return undefined
}

export const resolveParent = (node) => node.parent ?? node.fsParent

export const packageOf = (node) => (node.kind === 'link' ? node.target : node)

export const directoryOf = (node) => node.location || '.'

export const targetOf = (node) => (node?.kind === 'link' ? `link:${directoryOf(node.target)}` : node?.location)

// fromPath: a package from a tarball on disk asks from the tarball's
// directory, any other node from its own.
export function fromPath(node) {
  const tarball = node.resolution?.tarball
  return tarball?.startsWith('file:') ? joinRelative(tarball.slice(5), '..') : directoryOf(node)
}

// Node#resolve.
function resolve(node, name) {
  const key = name.toLowerCase()
  for (let from = node; from !== undefined; from = resolveParent(from)) {
    const child = from.children.get(key)
    if (child !== undefined) return child
  }
  return undefined
}

// npm writes the project's own entry only where it has something to say.
export function readNodes(packages) {
  const nodes = new Map()
  for (const [location, entry, where] of entries(packages, WHERE)) nodes.set(location, readNode(location, entry, where))
  if (!nodes.has('')) nodes.set('', readNode('', Object.create(null), at(WHERE, '')))
  for (const node of nodes.values()) {
    if (node.parentLocation !== undefined) place(node, nodes)
    if (node.kind === 'link') link(node, nodes)
  }
  for (const node of nodes.values()) {
    if (node.kind !== 'importer') continue
    if (node.links.length === 0) throw new LockfileError('a directory no link leads to, of which npm installs nothing', node.where)
    node.fsParent = fsParentOf(node, nodes)
  }
  return nodes
}

// @npmcli/map-workspaces, as npm maps the root's workspaces from the
// lockfile: each directory of the tree a glob matches, by its name, and the
// project by a `.`.
export function readWorkspaces(nodes, projectName) {
  const root = nodes.get('')
  const where = at(root.where, 'workspaces')
  const found = new Map()
  const globs = (root.workspaces ?? []).map((glob) => glob.replace(/^\.?\/+/u, '').replace(/(?<!\/)\/+$/u, ''))
  // A lone `./` is the project to npm 9, and nothing to npm 10 and later.
  const project = globs.some(Boolean) ? ['.', ''] : ['.']
  for (const [index, glob] of globs.entries()) {
    const tests = project.includes(glob) ? undefined : compile(glob, `${where}[${index}]`)
    for (const node of nodes.values()) {
      if (tests === undefined ? node !== root : node.kind !== 'importer' || !matches(tests, node.location)) continue
      const name = checkName(node.name ?? projectName, at(node.where, 'name'))
      if (found.get(name) === node) continue
      if (found.has(name)) throw new LockfileError(`the name of the workspace ${quote(directoryOf(found.get(name)))} too, of which npm keeps one`, node.where)
      found.set(name, node)
    }
  }
  return found
}

const LISTS = { __proto__: null, peer: 'peerDependencies', peerOptional: 'peerDependencies', prod: 'dependencies', optional: 'optionalDependencies', dev: 'devDependencies' }

export const edgeAt = (edge) => (edge.type === 'workspace' ? at(edge.from.where, 'workspaces') : at(at(edge.from.where, LISTS[edge.type]), edge.name))

// Node#loadDeps: a name's one edge is of the last list that has it, of the peer dependencies, the optional ones
// after, then dependencies, optional ones and, for a node on top of none, dev ones; a workspace's from the project,
// none but those. npm takes two names in other cases as one there too.
function loadEdges(node, workspaces, legacyPeerDeps) {
  const add = (name, type, spec) => {
    const key = name.toLowerCase()
    const prior = node.edges.get(key)
    if (prior?.type === 'workspace') return
    const edge = { name, type, spec, accept: node.acceptDependencies?.[name], from: node, to: undefined }
    if (prior !== undefined && prior.name !== name) throw new LockfileError(`${quote(prior.name)} too, to npm, which takes names in one case`, edgeAt(edge))
    node.edges.delete(key)
    node.edges.set(key, edge)
  }
  if (node.kind === 'root') for (const [name, workspace] of workspaces) add(name, 'workspace', `file:${directoryOf(workspace)}`)
  const meta = orEmpty(node.peerDependenciesMeta)
  const peers = legacyPeerDeps ? [] : Object.entries(orEmpty(node.peerDependencies))
  for (const [name, spec] of peers) if (!meta[name]?.optional) add(name, 'peer', spec)
  for (const [name, spec] of peers) if (meta[name]?.optional) add(name, 'peerOptional', spec)
  for (const type of node.parent === undefined ? ['prod', 'optional', 'dev'] : ['prod', 'optional']) {
    for (const [name, spec] of Object.entries(orEmpty(node[LISTS[type]]))) add(name, type, spec)
  }
}

export function resolveEdges(nodes) {
  for (const node of nodes.values()) {
    for (const edge of node.edges.values()) {
      edge.to = resolve(node, edge.name)
      edge.to?.edgesIn.push(edge)
    }
  }
}

export function loadGraph(nodes, workspaces, legacyPeerDeps) {
  for (const node of nodes.values()) if (node.kind !== 'link') loadEdges(node, workspaces, legacyPeerDeps)
  resolveEdges(nodes)
}
