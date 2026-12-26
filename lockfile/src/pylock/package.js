import { LockfileError, at, quote } from '../error.js'
import { checkRepo, isCommit } from '../names.js'
import { DIGESTS, checkDigest, checkHttpUrl, checkPath, checkSubdirectory, fileNameOf, parseSdistName, parseWheelName } from '../python/files.js'
import { versionKey } from '../python/pep440.js'
import { checkerOf, field } from '../shape.js'
import { TomlDateTime } from '../toml/datetime.js'
import { arrayOf, boolean, entries, refuse, size, string, table, text } from '../toml/shape.js'

const FILE_SCHEMES = ['https:', 'http:', 'file:']

function parseUrl(value, where) {
  const url = URL.parse(text(value, where))
  if (url === null || !FILE_SCHEMES.includes(url.protocol)) throw new LockfileError(`${quote(value)} is not a URL of ${FILE_SCHEMES.map((scheme) => scheme.slice(0, -1)).join(', ')}`, where)
  return url
}

// uv gives a local --find-links directory as a file: URL, as it does each file there.
export const checkIndex = (value, where) => (parseUrl(value, where).protocol === 'file:' ? value : checkHttpUrl(value, where))

const checkUrl = checkerOf(text)((url) => URL.canParse(url), 'a URL')

function readHashes(value, where) {
  const hashes = Object.create(null)
  for (const [algorithm, digest, here] of entries(value, where)) {
    if (!(algorithm in DIGESTS)) throw new LockfileError(`${quote(algorithm)} is not a hash algorithm of hashlib's this reader knows`, here)
    hashes[algorithm] = checkDigest(algorithm, string(digest, here), DIGESTS[algorithm], here)
  }
  if (Object.keys(hashes).length === 0) throw new LockfileError('expected a hash at least', where)
  return hashes
}

function readTime(value, where) {
  if (!(value instanceof TomlDateTime)) throw refuse('a date-time', value, where)
  if (!/(?:Z|[+-]00:00)$/u.test(value.text)) throw new LockfileError(`${value.text} is not in UTC`, where)
  return value.text
}

function readFile(value, where, fields) {
  table(value, where, ['url', 'path', 'size', 'upload-time', 'hashes', ...fields])
  if (value.url === undefined && value.path === undefined) throw new LockfileError('expected a url or a path', where)
  const url = field(value, 'url', where, parseUrl)
  const file = {
    url: value.url,
    path: field(value, 'path', where, checkPath),
    size: field(value, 'size', where, size),
    uploadTime: field(value, 'upload-time', where, readTime),
    hashes: readHashes(value.hashes, at(where, 'hashes')),
  }
  return { file, pathname: url?.pathname }
}

function readDistribution(value, where, pkg, wheel) {
  const given = field(value, 'name', where, text)
  const { file, pathname } = readFile(value, where, ['name'])
  const name = fileNameOf({ name: given, path: file.path, pathname })
  if (name === undefined) throw new LockfileError(`${quote(file.url)} names no file`, where)
  const parsed = wheel ? parseWheelName(name) : parseSdistName(name)
  if (parsed === undefined) throw new LockfileError(`${quote(name)} is not the name of ${wheel ? 'a wheel' : 'an sdist, .tar.gz or .zip'}`, where)
  if (parsed.name !== pkg.name) throw new LockfileError(`${quote(name)} is not a file of ${quote(pkg.name)}`, where)
  if (pkg.versionKey !== undefined && versionKey(parsed.version) !== pkg.versionKey) throw new LockfileError(`${quote(name)} is not of version ${quote(pkg.version)}`, where)
  return { name, ...file }
}

export const readSdist = (value, where, pkg) => (value === undefined ? undefined : readDistribution(value, where, pkg, false))

// uv lists a wheel of one name for each place it found it, an index and --find-links, with a hash of its own.
export const readWheels = (value, where, pkg) => (value === undefined ? [] : arrayOf((item, here) => readDistribution(item, here, pkg, true))(value, where))

export const readArchive = (value, where) => ({ ...readFile(value, where, ['subdirectory']).file, subdirectory: field(value, 'subdirectory', where, checkSubdirectory) })

export function readDirectory(value, where) {
  table(value, where, ['path', 'editable', 'subdirectory'])
  return {
    path: checkPath(value.path, at(where, 'path')),
    editable: field(value, 'editable', where, boolean) ?? false,
    subdirectory: field(value, 'subdirectory', where, checkSubdirectory),
  }
}

// The VCSs PEP 610 registers; git and hg name a commit by its full hash.
const VCS = new Set(['git', 'hg', 'bzr', 'svn'])

export function readVcs(value, where) {
  table(value, where, ['type', 'url', 'path', 'requested-revision', 'commit-id', 'subdirectory'])
  const type = text(value.type, at(where, 'type'))
  if (!VCS.has(type)) throw new LockfileError(`expected one of ${[...VCS].join(', ')}`, at(where, 'type'))
  if (value.url === undefined && value.path === undefined) throw new LockfileError('expected a url or a path', where)
  const commitId = text(value['commit-id'], at(where, 'commit-id'))
  if ((type === 'git' || type === 'hg') && !isCommit(commitId)) throw new LockfileError(`${quote(commitId)} is not a full commit hash, which the spec requires`, at(where, 'commit-id'))
  return {
    type,
    url: field(value, 'url', where, (url, here) => checkRepo(checkUrl(url, here), here)),
    path: field(value, 'path', where, checkPath),
    requestedRevision: field(value, 'requested-revision', where, text),
    commitId,
    subdirectory: field(value, 'subdirectory', where, checkSubdirectory),
  }
}

export const readAttestations = arrayOf((item, here) => {
  text(table(item, here).kind, at(here, 'kind'))
  return item
})
