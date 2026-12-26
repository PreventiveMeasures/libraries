import { LockfileError, at, quote, raise } from '../error.js'
import { checkMarker, checkNormalName } from '../python/pep508.js'
import { checkNormalVersion, checkSpecifiers, versionKeyOf } from '../python/pep440.js'
import { field, mapping, repeated } from '../shape.js'
import { arrayOf, checkListedOnce, kind, strings, table } from '../toml/shape.js'
import { parseToml } from '../toml/parse.js'
import { readSdist, readWheels } from './artifacts.js'
import { readConflicts, readDefaultGroups, readGroupPythons, readManifest, readMetadata, readOptions } from './inputs.js'
import { byName, names } from './shape.js'
import { isTree, readSource } from './source.js'

const TOP = ['version', 'revision', 'requires-python', 'resolution-markers', 'supported-markers', 'required-markers', 'conflicts', 'options', 'manifest', 'package']
const TOP_REFUSED = {
  distribution: '`distribution` is what uv 0.2 and older wrote for `package`, which is not read here',
  'requires-preview-features': '`requires-preview-features` is of a preview of uv\'s format, which is not read here',
}
const PACKAGE = ['name', 'version', 'source', 'default-groups', 'resolution-markers', 'dependencies', 'sdist', 'wheels', 'optional-dependencies', 'dev-dependencies', 'group-requires-python', 'metadata']
const PACKAGE_REFUSED = { 'dependency-groups': '`dependency-groups` is an older spelling of `dev-dependencies`, which uv no longer writes' }
const EDGE = ['name', 'version', 'source', 'extra', 'marker']

// uv wrote revision 4, which drops a package's metadata, only as a preview, and 5 from 0.12.22 on.
function checkRevision(value, where) {
  if (value === undefined) return 0
  if (value === 1 || value === 2 || value === 3 || value === 5) return value
  throw new LockfileError(`unsupported revision: expected 1, 2, 3 or 5, found ${kind(value)}`, where)
}

function checkLockVersion(value, where) {
  if (value === 1) return value
  if (value === undefined) throw new LockfileError('no `version`: a lockfile of uv 0.2 or older, which is not read here', where)
  throw new LockfileError(`unsupported version: expected 1, found ${kind(value)}`, where)
}

const markers = (value, where) => (value === undefined ? [] : strings(value, where, checkMarker))

const keyOf = (name, version, sourceId) => `${name}${version === undefined ? '' : `==${version}`} @ ${sourceId}`

function readEdge(value, where) {
  table(value, where, EDGE)
  const extras = field(value, 'extra', where, names) ?? []
  const twice = repeated(extras)
  if (twice !== undefined) throw new LockfileError(`${quote(twice)} is listed twice`, at(where, 'extra'))
  return {
    name: checkNormalName(value.name, at(where, 'name')),
    version: field(value, 'version', where, checkNormalVersion),
    source: field(value, 'source', where, readSource),
    extras,
    marker: field(value, 'marker', where, checkMarker),
    where,
  }
}

const edges = (value, where) => (value === undefined ? [] : arrayOf(readEdge)(value, where))

function readPackage(value, where) {
  table(value, where, PACKAGE, PACKAGE_REFUSED)
  const name = checkNormalName(value.name, at(where, 'name'))
  const source = readSource(value.source, at(where, 'source'))
  const version = field(value, 'version', where, checkNormalVersion)
  if (version === undefined && !isTree(source)) throw new LockfileError(`expected a version, which uv writes of any but a source tree's package`, where)
  const identity = { key: keyOf(name, version, source.id), name, version, versionKey: version === undefined ? undefined : versionKeyOf(version), source }
  return {
    ...identity,
    resolutionMarkers: markers(value['resolution-markers'], at(where, 'resolution-markers')),
    sdist: readSdist(value.sdist, at(where, 'sdist'), source),
    wheels: readWheels(value.wheels, at(where, 'wheels'), identity),
    edges: edges(value.dependencies, at(where, 'dependencies')),
    extraEdges: byName(value['optional-dependencies'], at(where, 'optional-dependencies'), edges),
    groupEdges: byName(value['dev-dependencies'], at(where, 'dev-dependencies'), edges),
    defaultGroups: field(value, 'default-groups', where, readDefaultGroups),
    groupRequiresPython: readGroupPythons(value['group-requires-python'], at(where, 'group-requires-python')),
    metadata: readMetadata(value.metadata, at(where, 'metadata')),
  }
}

const idOf = (name, key, sourceId) => `${name} ${key} ${sourceId}`

// uv's PackageIdForDependency::unwire, strict: a source left out is the one
// package of the name's, a version left out that package's, or none, of a
// source tree of a dynamic version.
function resolveEdge(edge, index) {
  const fail = (why) => raise(why, edge.where)
  const named = index.byName.get(edge.name) ?? fail(`${quote(edge.name)} names no package in the lockfile`)
  const only = named.length === 1 ? named[0] : undefined
  const sourceId = edge.source?.id ?? only?.source.id ?? fail(`${quote(edge.name)} could be any of ${named.length} packages, and names no source`)
  if (edge.version === undefined && only === undefined && !isTree(edge.source)) fail(`${quote(edge.name)} could be any of ${named.length} versions, and names none`)
  const key = edge.version === undefined ? only?.versionKey : versionKeyOf(edge.version)
  const found = index.byId.get(idOf(edge.name, key, sourceId)) ?? fail(`names a package the lockfile does not hold: ${quote(keyOf(edge.name, edge.version, sourceId))}`)
  if (edge.version !== undefined && edge.version !== found.version) fail(`${quote(edge.version)}, where the package is ${quote(found.version)}`)
  for (const extra of edge.extras) {
    if (!(extra in found.extraEdges)) fail(`${quote(extra)}, an extra ${quote(found.key)} has no dependencies for, which uv drops`)
  }
  return { package: found.key, extras: edge.extras, marker: edge.marker }
}

function resolveAll(list, index, where) {
  const resolved = list.map((edge) => resolveEdge(edge, index))
  const twice = repeated(resolved, (edge) => JSON.stringify([edge.package, [...edge.extras].sort(), edge.marker]))
  if (twice !== undefined) throw new LockfileError(`${quote(twice.package)} is listed twice alike`, where)
  return resolved
}

const resolveLists = (lists, index, where) => mapping(lists, where, (list, here) => resolveAll(list, index, here))

function membersOf(manifest, read, lookup) {
  if (manifest.members.length === 0) return read.filter((pkg) => isTree(pkg.source) && pkg.source.path === '.').map((pkg) => pkg.key)
  return manifest.members.map((name, index) => {
    const found = (lookup.byName.get(name) ?? []).filter((pkg) => isTree(pkg.source))
    if (found.length !== 1) throw new LockfileError(`${quote(name)} is ${found.length === 0 ? 'no package' : 'more than one package'} of a directory in the lockfile`, `manifest.members[${index}]`)
    return found[0].key
  })
}

export function parseUvLock(text) {
  const doc = table(parseToml(text), undefined, TOP, TOP_REFUSED)
  const version = checkLockVersion(doc.version, 'version')
  const revision = checkRevision(doc.revision, 'revision')
  const requiresPython = checkSpecifiers(doc['requires-python'], 'requires-python')
  const read = arrayOf(readPackage)(doc.package ?? [], 'package')
  const ids = checkListedOnce(read, (pkg) => idOf(pkg.name, pkg.versionKey, pkg.source.id), (pkg) => pkg.key)
  const index = { byName: Map.groupBy(read, (pkg) => pkg.name), byId: new Map([...ids].map(([id, i]) => [id, read[i]])) }
  const packages = Object.create(null)
  for (const [i, pkg] of read.entries()) {
    const where = `package[${i}]`
    packages[pkg.key] = {
      name: pkg.name,
      version: pkg.version,
      source: pkg.source,
      resolutionMarkers: pkg.resolutionMarkers,
      dependencies: resolveAll(pkg.edges, index, at(where, 'dependencies')),
      optionalDependencies: resolveLists(pkg.extraEdges, index, at(where, 'optional-dependencies')),
      devDependencies: resolveLists(pkg.groupEdges, index, at(where, 'dev-dependencies')),
      defaultGroups: pkg.defaultGroups,
      groupRequiresPython: pkg.groupRequiresPython,
      sdist: pkg.sdist,
      wheels: pkg.wheels,
      metadata: pkg.metadata,
    }
  }
  const manifest = readManifest(doc.manifest)
  return {
    version,
    revision,
    requiresPython,
    resolutionMarkers: markers(doc['resolution-markers'], 'resolution-markers'),
    supportedMarkers: markers(doc['supported-markers'], 'supported-markers'),
    requiredMarkers: markers(doc['required-markers'], 'required-markers'),
    conflicts: field(doc, 'conflicts', '', readConflicts) ?? [],
    options: readOptions(doc.options),
    manifest,
    members: membersOf(manifest, read, index),
    packages,
  }
}
