import { LockfileError, at, quote } from '../error.js'
import { isVersion, isWithin, resolvePath } from '../names.js'
import { field, mapping, orEmpty, record, text } from '../shape.js'
import { checkDescriptor, isRange } from './descriptors.js'
import { linkTypeOf, readResolution } from './references.js'
import { checkIdent, matchStruct, splitStruct } from './structs.js'

const FIELDS = ['version', 'resolution', 'dependencies', 'peerDependencies', 'dependenciesMeta', 'peerDependenciesMeta', 'bin', 'checksum', 'conditions', 'languageName', 'linkType']

// What yarn writes as the version of a soft link, which it does not lock.
const LOCAL = '0.0.0-use.local'

// yarn joins an entry's keys sorted, with ", ", and reads them split at
// / *, */: a space beside a comma would be lost.
function readDescriptors(key) {
  const descriptors = key.split(/ *, */u)
  if (descriptors.join(', ') !== key) throw new LockfileError('is not descriptors as yarn joins them, which it would read as others', at('', key))
  for (const [i, descriptor] of descriptors.entries()) {
    if (i > 0 && !(descriptors[i - 1] < descriptor)) throw new LockfileError(`${quote(descriptor)} after ${quote(descriptors[i - 1])}, where yarn sorts the keys of an entry the other way`, at('', key))
  }
  return descriptors
}

// The key of yarn's cache: its version, and `c` and the compression level but
// for mixed.
export const CACHE_KEY = /^\d+(?:c\d)?$/u

// sha512, in hex, of the package as it is in yarn's cache, after the cache's
// key: written bare by yarn 4.0, where that key is the file's.
function readChecksum(value, where, cacheKey) {
  const slash = text(value, where).indexOf('/')
  const [key, hash] = slash === -1 ? [cacheKey, value] : [value.slice(0, slash), value.slice(slash + 1)]
  if (!CACHE_KEY.test(key) || !/^[\da-f]{128}$/u.test(hash)) throw new LockfileError(`${quote(value)} is not a checksum: a cache key, "/" and a sha512 in hex`, where)
  return `${key}/${hash}`
}

function readBoolean(value, where) {
  if (value !== 'true' && value !== 'false') throw new LockfileError(`expected true or false, found ${quote(value)}`, where)
  return value === 'true'
}

const readFlags = (value, where, fields) => {
  record(value, where, fields)
  return Object.fromEntries(fields.map((name) => [name, value[name] === undefined ? undefined : readBoolean(value[name], at(where, name))]))
}

// By name, or by name and version, as yarn's Manifest reads them.
const readMeta = (value, where) => mapping(value, where, (meta, here, key) => {
  const struct = matchStruct(key)
  if (struct !== undefined && !isVersion(struct.range)) throw new LockfileError(`${quote(key)} is neither a name nor a name and a version`, here)
  checkIdent(struct?.name ?? key, here)
  return readFlags(meta, here, ['built', 'optional', 'unplugged'])
})

const readPeerMeta = (value, where) => mapping(value, where, (meta, here, name) => {
  checkIdent(name, here)
  const { optional } = readFlags(meta, here, ['optional'])
  if (optional === undefined) throw new LockfileError('expected optional, the one field of a peer', here)
  return { optional }
})

// yarn keys a bin by the name its manifest's parses to, the scope dropped; a
// path that climbs out of the package, or starts anywhere but in it, is
// refused.
const readBin = (value, where) => mapping(value, where, (path, here, name) => {
  if (!isWithin(name) || name.includes('@')) throw new LockfileError(`${quote(name)} is not the name of a bin`, here)
  const target = text(path, here).trim() === '' ? '' : resolvePath('.', path)
  if (path.startsWith('/') || target.startsWith('..') || !isWithin(target)) throw new LockfileError(`${quote(path)} is not a path within the package`, here)
  return path
})

// Manifest.getConditions: os, then cpu, then libc, each one `field=value` or
// several within parentheses, `!` before one that excludes, ` & ` between.
const TOKEN = /^(?:(!?)(os|cpu|libc)=[\w.-]+|invalid)$/u
const ORDER = ['os', 'cpu', 'libc']

function readConditions(value, where) {
  let last = -1
  for (const part of text(value, where).split(' & ')) {
    const tokens = part.startsWith('(') && part.endsWith(')') ? part.slice(1, -1).split(' | ') : [part]
    const fields = new Set(tokens.map((token) => TOKEN.exec(token)?.[2] ?? (token === 'invalid' ? null : undefined)))
    if (fields.has(undefined) || fields.size !== 1 || (tokens.length > 1) !== part.startsWith('(')) throw new LockfileError(`${quote(value)} is not conditions as yarn writes them`, where)
    const [name] = fields
    if (name === null) continue
    const index = ORDER.indexOf(name)
    if (index <= last) throw new LockfileError(`${quote(value)} has ${name} out of order, or twice`, where)
    last = index
  }
  return value
}

const readRanges = (value, where) => mapping(value, where, (range, here, alias) => {
  checkIdent(alias, here)
  splitStruct(`${alias}@${text(range, here)}`, here, 'descriptor')
  return range
})

// yarn reads a peer range that is neither a range nor workspace: as `*`.
const readPeers = (value, where, semver) => mapping(value, where, (range, here, name) => {
  checkIdent(name, here)
  if (semver !== undefined && !text(range, here).startsWith('workspace:') && !isRange(range, semver)) {
    throw new LockfileError(`${quote(range)} is not a range, which yarn reads as "*"`, here)
  }
  return text(range, here)
})

// A soft link's version yarn does not lock; a hard one's is its manifest's,
// which an npm: and a patch: locator name too.
function readVersion(value, source, linkType, where) {
  const version = text(value, where)
  if (linkType === 'soft') {
    if (version !== LOCAL) throw new LockfileError(`expected ${quote(LOCAL)}, which yarn writes for a soft link`, where)
  } else if ((source.type === 'npm' || source.type === 'patch') && version !== source.version) {
    throw new LockfileError(`${quote(version)} is not the version it resolves to, ${source.version}`, where)
  }
  return version
}

function readPackage(fields, where, { cacheKey, semver }) {
  const resolutionAt = at(where, 'resolution')
  const resolution = text(fields.resolution, resolutionAt)
  const { name, source } = readResolution(resolution, resolutionAt)
  const linkType = text(fields.linkType, at(where, 'linkType'))
  if (linkType !== linkTypeOf(source)) throw new LockfileError(`expected ${linkTypeOf(source)}, as yarn links a ${source.type} package`, at(where, 'linkType'))
  const languageName = text(fields.languageName, at(where, 'languageName'))
  const language = source.type === 'workspace' ? ['unknown'] : ['node', 'unknown']
  if (!language.includes(languageName)) throw new LockfileError(`expected ${language.join(' or ')}`, at(where, 'languageName'))
  if (fields.checksum !== undefined && linkType === 'soft') throw new LockfileError('a checksum, which yarn writes of what it fetches, not of a soft link', at(where, 'checksum'))
  return {
    name,
    version: readVersion(fields.version, source, linkType, at(where, 'version')),
    resolution,
    source,
    checksum: field(fields, 'checksum', where, (value, here) => readChecksum(value, here, cacheKey)),
    languageName,
    linkType,
    conditions: field(fields, 'conditions', where, readConditions),
    // Ranges, until linkDependencies makes each the key it leads to.
    dependencies: readRanges(orEmpty(fields.dependencies), at(where, 'dependencies')),
    peerDependencies: readPeers(orEmpty(fields.peerDependencies), at(where, 'peerDependencies'), semver),
    dependenciesMeta: readMeta(orEmpty(fields.dependenciesMeta), at(where, 'dependenciesMeta')),
    peerDependenciesMeta: readPeerMeta(orEmpty(fields.peerDependenciesMeta), at(where, 'peerDependenciesMeta')),
    bin: readBin(orEmpty(fields.bin), at(where, 'bin')),
  }
}

// By descriptor, the descriptors of an entry sharing its package; and each
// entry once, in the file's order, with where it is.
export function readPackages(records, { cacheKey, semver }) {
  const packages = Object.create(null)
  const resolved = new Map()
  const list = []
  for (const { key, value } of records) {
    const descriptors = readDescriptors(key)
    const where = at('', descriptors[0])
    record(value, where, FIELDS)
    const pkg = { descriptors, ...readPackage(value, where, { cacheKey, semver }) }
    const other = resolved.get(pkg.resolution)
    if (other !== undefined) throw new LockfileError(`resolves as ${quote(other)} does, which yarn writes as one entry, and reads as the last alone`, at(where, 'resolution'))
    resolved.set(pkg.resolution, descriptors[0])
    list.push({ pkg, where })
    for (const descriptor of descriptors) {
      const here = at('', descriptor)
      if (descriptor in packages) throw new LockfileError(`a key of the entry of ${quote(packages[descriptor].descriptors[0])} too`, here)
      packages[descriptor] = pkg
      checkDescriptor(descriptor, pkg, { semver, where: here })
    }
  }
  return { packages, entries: list }
}
