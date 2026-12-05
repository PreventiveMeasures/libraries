import { LockfileError, at, quote } from '../error.js'
import { isVersion, isWithin, resolvePath } from '../names.js'
import { mapping, record, text } from '../shape.js'
import { checkDescriptor } from './descriptors.js'
import { linkTypeOf, readResolution } from './references.js'
import { checkIdent, splitStruct } from './structs.js'

const FIELDS = ['version', 'resolution', 'dependencies', 'peerDependencies', 'dependenciesMeta', 'peerDependenciesMeta', 'bin', 'checksum', 'conditions', 'languageName', 'linkType']

// What yarn writes as the version of a soft link, which it does not lock.
const LOCAL = '0.0.0-use.local'

// yarn joins an entry's keys sorted, with ", ", and reads them split at
// / *, */: a space beside a comma would be lost.
function readDescriptors(key, where) {
  const descriptors = key.split(/ *, */u)
  if (descriptors.join(', ') !== key) throw new LockfileError('is not descriptors as yarn joins them, which it would read as others', where)
  for (const [i, descriptor] of descriptors.entries()) {
    if (i > 0 && !(descriptors[i - 1] < descriptor)) throw new LockfileError(`${quote(descriptor)} after ${quote(descriptors[i - 1])}, where yarn sorts the keys of an entry the other way`, where)
  }
  return descriptors
}

// sha512, in hex, of the package as it is in yarn's cache, after the cache's
// key: written bare by yarn 4.0, where that key is the file's.
function readChecksum(value, cacheKey, where) {
  const m = /^(?:(\d+(?:c\d)?)\/)?([\da-f]{128})$/u.exec(text(value, where))
  if (m === null) throw new LockfileError(`${quote(value)} is not a checksum: a cache key, "/" and a sha512 in hex`, where)
  return `${m[1] ?? cacheKey}/${m[2]}`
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
  const m = /^((?:@[^/]+?\/)?[^@/]+?)(?:@(.+))?$/u.exec(key)
  if (m === null || (m[2] !== undefined && !isVersion(m[2]))) throw new LockfileError(`${quote(key)} is neither a name nor a name and a version`, here)
  checkIdent(m[1], here)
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
  if (path.startsWith('/') || target === '.' || target === '' || target.startsWith('..') || !isWithin(target)) throw new LockfileError(`${quote(path)} is not a path within the package`, here)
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
    const [field] = fields
    if (field !== null && ORDER.indexOf(field) <= last) throw new LockfileError(`${quote(value)} has ${field} out of order, or twice`, where)
    if (field !== null) last = ORDER.indexOf(field)
  }
  return value
}

const readRanges = (value, where) => mapping(value ?? {}, where, (range, here, alias) => {
  checkIdent(alias, here)
  splitStruct(`${alias}@${text(range, here)}`, here, 'descriptor')
  return range
})

// yarn reads a peer range that is neither a range nor workspace: as `*`.
const readPeers = (value, where, semver) => mapping(value ?? {}, where, (range, here, name) => {
  checkIdent(name, here)
  if (semver !== undefined && !text(range, here).startsWith('workspace:') && semver.validRange(range) === null) {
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
    checksum: fields.checksum === undefined ? undefined : readChecksum(fields.checksum, cacheKey, at(where, 'checksum')),
    languageName,
    linkType,
    conditions: fields.conditions === undefined ? undefined : readConditions(fields.conditions, at(where, 'conditions')),
    dependencies: readRanges(fields.dependencies, at(where, 'dependencies')),
    peerDependencies: readPeers(fields.peerDependencies, at(where, 'peerDependencies'), semver),
    dependenciesMeta: readMeta(fields.dependenciesMeta ?? {}, at(where, 'dependenciesMeta')),
    peerDependenciesMeta: readPeerMeta(fields.peerDependenciesMeta ?? {}, at(where, 'peerDependenciesMeta')),
    bin: readBin(fields.bin ?? {}, at(where, 'bin')),
  }
}

// By descriptor, the descriptors of an entry sharing its package; and what
// each patch's source has to resolve to, for the caller to look up.
export function readPackages(records, { cacheKey, semver }) {
  const packages = Object.create(null)
  const resolved = new Map()
  const sources = []
  for (const { key, value } of records) {
    const descriptors = readDescriptors(key, at('', key))
    const where = at('', descriptors[0])
    record(value, where, FIELDS)
    const pkg = { descriptors, ...readPackage(value, where, { cacheKey, semver }) }
    const other = resolved.get(pkg.resolution)
    if (other !== undefined) throw new LockfileError(`resolves as ${quote(other)} does, which yarn writes as one entry, and reads as the last alone`, at(where, 'resolution'))
    resolved.set(pkg.resolution, descriptors[0])
    for (const descriptor of descriptors) {
      const here = at('', descriptor)
      if (descriptor in packages) throw new LockfileError(`a key of the entry of ${quote(packages[descriptor].descriptors[0])} too`, here)
      packages[descriptor] = pkg
      const need = checkDescriptor(descriptor, pkg, { semver, where: here })
      if (need !== undefined) sources.push(need)
    }
  }
  return { packages, sources }
}
