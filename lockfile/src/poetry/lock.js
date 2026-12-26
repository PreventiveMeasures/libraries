// As Poetry 1.5 to 2.3 write it. Of lock-version 2.1, each package has the groups and markers Poetry installs
// by; of 2.0 neither, and Poetry solves again for them.

import { LockfileError, at, quote } from '../error.js'
import { isHexSha256 } from '../names.js'
import { checkVersion, versionKeyOf } from '../python/pep440.js'
import { checkName, checkNormalName, checkPoetryMarker, normalName } from '../python/pep508.js'
import { field, repeated } from '../shape.js'
import { array, boolean, checkListedOnce, checker, entries, kind, string, strings, stringsOf, table, tableOf, text } from '../toml/shape.js'
import { parseToml } from '../toml/parse.js'
import { isTable } from '../toml/value.js'
import { readDependencies, readExtras, readFiles, readSource } from './package.js'

const TOP = ['package', 'extras', 'metadata']
const PACKAGE = ['name', 'version', 'description', 'optional', 'python-versions', 'files', 'dependencies', 'extras', 'source', 'develop']
const GROUPED = [...PACKAGE, 'groups', 'markers']
const PACKAGE_REFUSED = { category: '`category` is lock-version 1, which Poetry 1.4 and older write and is not read here' }

function readLockVersion(value, where) {
  if (value === '2.0' || value === '2.1') return value
  if (typeof value === 'string' && /^1\.\d+$/u.test(value)) throw new LockfileError(`lock-version ${value} is Poetry 1.4's or older, which is not read here`, where)
  throw new LockfileError(`unsupported lock-version: expected "2.0" or "2.1", found ${kind(value)}`, where)
}

function readMetadata(value) {
  table(value, 'metadata', ['lock-version', 'python-versions', 'content-hash'], {
    files: 'metadata.files is lock-version 1, which is not read here',
    hashes: 'metadata.hashes is lock-version 1, which is not read here',
  })
  const here = (key) => at('metadata', key)
  const contentHash = checker(isHexSha256, 'a hex sha256')(value['content-hash'], here('content-hash'))
  return { lockVersion: readLockVersion(value['lock-version'], here('lock-version')), pythonVersions: text(value['python-versions'], here('python-versions')), contentHash }
}

// By group in normal form, as readGroups hands them back.
function readMarkers(value, groups, where) {
  const every = typeof value === 'string' ? checkPoetryMarker(value, where) : undefined
  const markers = Object.create(null)
  for (const group of groups) markers[group] = every
  if (value === undefined || every !== undefined) return markers
  const seen = new Set()
  for (const [group, marker, here] of entries(value, where)) {
    const normal = normalGroup(group, here)
    if (!Object.hasOwn(markers, normal)) throw new LockfileError(`${quote(group)} is not one of the package's groups`, here)
    if (seen.has(normal)) throw new LockfileError(`${quote(group)} is a group given a marker already`, here)
    seen.add(normal)
    markers[normal] = checkPoetryMarker(marker, here)
  }
  return markers
}

const normalGroup = (name, where) => normalName(checkName(name, where))

// Poetry 2.0 and 2.1 write a group's name as pyproject.toml declares it, 2.2 and later in normal form, which
// is what Poetry reads either as: handed back in normal form, so that one name is one group.
function readGroups(value, where) {
  const groups = strings(value, where).map((group, index) => normalGroup(group, `${where}[${index}]`))
  if (groups.length === 0) throw new LockfileError('expected a group at least', where)
  const twice = repeated(groups)
  if (twice !== undefined) throw new LockfileError(`${quote(twice)} is listed twice`, where)
  return groups
}

function readPackage(value, where, lockVersion) {
  table(value, where, lockVersion === '2.1' ? GROUPED : PACKAGE, PACKAGE_REFUSED)
  const source = field(value, 'source', where, readSource)
  const developed = source?.type === 'directory' || source?.type === 'git'
  if (developed && value.develop === undefined) throw new LockfileError('expected develop, which Poetry writes of a directory or a git source', where)
  if (!developed && value.develop !== undefined) throw new LockfileError('develop, which Poetry writes of a directory or a git source alone', at(where, 'develop'))
  const groups = lockVersion === '2.1' ? readGroups(value.groups, at(where, 'groups')) : undefined
  return {
    name: checkName(value.name, at(where, 'name')),
    version: checkVersion(value.version, at(where, 'version')),
    description: field(value, 'description', where, string) ?? '',
    optional: boolean(value.optional, at(where, 'optional')),
    pythonVersions: text(value['python-versions'], at(where, 'python-versions')),
    groups,
    markers: groups === undefined ? undefined : readMarkers(value.markers, groups, at(where, 'markers')),
    files: readFiles(value.files, at(where, 'files')),
    dependencies: readDependencies(value.dependencies, at(where, 'dependencies')),
    extras: readExtras(value.extras, at(where, 'extras')),
    source,
    develop: field(value, 'develop', where, boolean),
  }
}

// As pyproject.toml declares them: a package whose markers no Python the project takes meets is named, though
// Poetry locks no package of the name.
const readRootExtras = (value) => tableOf(value, 'extras', checkNormalName, stringsOf(checkName))

// Poetry's identity of a package.
const identity = (pkg) => JSON.stringify([normalName(pkg.name), versionKeyOf(pkg.version), pkg.source ?? null])

export function parsePoetryLock(text_) {
  const doc = table(parseToml(text_), undefined, TOP)
  if (!isTable(doc.metadata)) throw new LockfileError('expected a [metadata] table, which Poetry requires', 'metadata')
  const { lockVersion, pythonVersions, contentHash } = readMetadata(doc.metadata)
  const packages = array(doc.package ?? [], 'package').map((item, index) => readPackage(item, `package[${index}]`, lockVersion))
  checkListedOnce(packages, identity, (pkg) => `${pkg.name} ${pkg.version}`)
  const extras = readRootExtras(doc.extras)
  return { lockVersion, pythonVersions, contentHash, extras, packages }
}
