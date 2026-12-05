import { LockfileError, quote } from '../error.js'
import { checkOptions, checkSemver, flag, kind, record, refuse, text } from '../shape.js'
import { checkBundles } from './bundles.js'
import { FLAGS, withDevOptional } from './entries.js'
import { checkFlags } from './flags.js'
import { readJson } from './json.js'
import { checkLegacy } from './legacy.js'
import { applyOverrides, checkOverridesNpm, checkRules, readOverrides } from './overrides.js'
import { directoryOf, loadGraph, readNodes, readWorkspaces, targetOf } from './tree.js'
import { readVersion1 } from './v1.js'
import { checkEdges } from './valid.js'

const OPTIONS = ['checkVersions', 'semver', 'legacyPeerDeps', 'npm', 'overrides']
const SEMVER = ['satisfies', 'valid', 'validRange']
const FIELDS = ['name', 'version', 'lockfileVersion', 'requires', 'packages', ...FLAGS]

function readOptions(options) {
  const { semver, legacyPeerDeps = false, npm } = checkOptions(options, OPTIONS)
  const checkVersions = checkSemver(options, SEMVER)
  if (typeof legacyPeerDeps !== 'boolean') throw new TypeError('legacyPeerDeps: expected a boolean')
  if (npm !== undefined && !(/^\d+\.\d+\.\d+$/u.test(npm) && Number(npm.split('.')[0]) >= 9)) throw new TypeError('npm: expected a version of npm 9 or later, such as 11.12.1')
  if (npm === '11.6.1' || npm === '11.6.2') throw new TypeError(`npm: ${npm} works the flags out in a way not read here`)
  const rules = readOverrides(options.overrides)
  if (rules.length > 0) {
    if (!checkVersions) throw new TypeError('overrides: npm tells which apply by versions, so they need checkVersions')
    if (typeof semver.intersects !== 'function') throw new TypeError('semver: expected the semver package, with intersects, which overrides need')
    checkRules(rules, semver)
  }
  return { semver: checkVersions ? semver : undefined, legacyPeerDeps, npm, rules, forwards: rules.length > 0 && checkOverridesNpm(npm) }
}

const FIELDS_V1 = ['name', 'version', 'lockfileVersion', 'requires', 'dependencies']

function readVersion(doc) {
  const version = record(doc, undefined).lockfileVersion
  if (version !== 1 && version !== 2 && version !== 3) throw new LockfileError(`unsupported version: expected 1, 2 or 3, found ${kind(version)}`, 'lockfileVersion')
  record(doc, undefined, version === 1 ? FIELDS_V1 : version === 2 ? [...FIELDS, 'dependencies'] : FIELDS)
  if (doc.requires !== true) throw refuse('true', doc.requires, 'requires')
  return version
}

// The name, version and flags npm writes above the packages are the
// project's: its directory's name where its package.json has none, and the
// flags a link to it gives it in npm 11.6.3 to 11.17.
function readHeader(doc, root) {
  const name = text(doc.name, 'name')
  if (root.name !== undefined && root.name !== name) throw new LockfileError(`expected the project's, ${quote(root.name)}`, 'name')
  if (doc.version !== root.version) {
    throw new LockfileError(root.version === undefined ? 'a version, where the project has none' : `expected the project's, ${quote(root.version)}`, 'version')
  }
  const other = FLAGS.find((key) => flag(doc[key], key) !== root.flags[key])
  if (other !== undefined) throw new LockfileError(`expected ${root.flags[other] ? 'true' : 'none'}, as the project's in packages`, other)
  return { name, version: root.version }
}

function edgesOf(node) {
  const edges = Object.create(null)
  for (const edge of node.edges.values()) {
    edges[edge.name] = { type: edge.type, spec: edge.spec, accept: edge.accept, target: edge.to === undefined ? undefined : targetOf(edge.to) }
  }
  return edges
}

function manifestOf(node) {
  const { name, version, os, cpu, libc, license, funding, deprecated, hasInstallScript, flags } = node
  return {
    name,
    version,
    edges: edgesOf(node),
    bundleDependencies: node.bundleDependencies ?? [],
    engines: node.engines ?? Object.create(null),
    os,
    cpu,
    libc,
    bin: node.bin ?? Object.create(null),
    license,
    funding,
    deprecated,
    hasInstallScript,
    ...withDevOptional(flags),
  }
}

export function parseNpmLockfile(source, options = {}) {
  if (typeof source !== 'string') throw new TypeError('expected a string')
  const { semver, legacyPeerDeps, npm, rules, forwards } = readOptions(options)
  const doc = readJson(source)
  const lockfileVersion = readVersion(doc)
  if (lockfileVersion === 1) {
    if (rules.length > 0) throw new LockfileError('1, as npm 6 writes it, which reads no overrides: not read with them here', 'lockfileVersion')
    return readVersion1(doc, semver)
  }
  const nodes = readNodes(doc.packages)
  const root = nodes.get('')
  const workspaces = readWorkspaces(nodes)
  loadGraph(nodes, workspaces, legacyPeerDeps)
  applyOverrides(nodes, rules, semver, forwards)
  checkEdges(nodes, semver)
  checkFlags(nodes, npm)
  checkBundles(nodes)
  if (lockfileVersion === 2) checkLegacy(doc.dependencies, nodes, semver, npm)
  const header = readHeader(doc, root)
  const workspaceOf = new Set(workspaces.values())
  const importers = Object.create(null)
  const packages = Object.create(null)
  const links = Object.create(null)
  // The project first, which the lockfile may leave out.
  for (const node of new Set([root, ...nodes.values()])) {
    if (node.kind === 'link') links[node.location] = directoryOf(node.target)
    else if (node.kind === 'package') packages[node.location] = { ...manifestOf(node), resolution: node.resolution, inBundle: node.inBundle }
    else importers[directoryOf(node)] = { ...manifestOf(node), workspace: workspaceOf.has(node), workspaces: node.workspaces ?? [] }
  }
  return { lockfileVersion, ...header, importers, packages, links }
}
