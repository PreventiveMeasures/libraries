// An entry's `resolution`, a locator, read as the yarn 4 resolver for its protocol forms it.

import { LockfileError, quote } from '../error.js'
import { checkHttpUrl, checkRelative, checkRepo, checkVersion, checker, isCommit, isWithin } from '../names.js'
import { parseRange, readParams, splitStruct } from './structs.js'

// plugin-git's URL patterns, and normalizeRepoUrl, which makes GitHub shorthands URLs. The `[^#]+\/` of a .git
// URL ends here at the first `/` it can, as trying each takes quadratic time.
const GITHUB = '(?!\\.{1,2}\\/)([\\w.-]+)\\/(?!\\.{1,2}(?:#|$))([\\w.-]+?)'
const GITHUB_TARBALL = new RegExp(`^https:\\/\\/github\\.com\\/${GITHUB}\\/tarball\\/(.+)?$`, 'u')
const GITHUB_REPO = new RegExp(`^(?:github:|https:\\/\\/github\\.com\\/|git:\\/\\/github\\.com\\/)?${GITHUB}(?:\\.git)?(#.*)?$`, 'u')
const GIT = [
  /^ssh:/u, /^git(?:\+[^:]+)?:/u, /^(?:git\+)?https?:[^#][^#/]*\/[^#]+\.git(?:#.*)?$/u, /^git@[^#][^#/]*\/[^#]+\.git(?:#.*)?$/u,
  new RegExp(`^(?:github:|https:\\/\\/github\\.com\\/)?${GITHUB}(?:\\.git)?(?:#.*)?$`, 'u'),
  GITHUB_TARBALL,
]
const isGit = (range) => GIT.some((re) => re.test(range))

export const normalizeRepo = (url) => url
  .replace(/^git\+https:/u, 'https:')
  .replace(GITHUB_REPO, 'https://github.com/$1/$2.git$3')
  .replace(GITHUB_TARBALL, 'https://github.com/$1/$2.git#$3')

// yarn's http resolver: an http(s) URL to a .tgz, a .tar.gz, or a last segment without a dot. Its `\/[^.]+$`
// stops here at the next `/`, as running on from each to the end takes quadratic time.
function isTarballUrl(range) {
  // A cheap test first; the URL parser lets spaces precede the scheme.
  if (!/^ *https?:/iu.test(range)) return false
  const url = URL.parse(range)
  return url !== null && (url.protocol === 'http:' || url.protocol === 'https:') && /(?:\.tar\.gz|\.tgz|\/[^./]*[^.])$/u.test(url.pathname)
}

const SOFT = new Set(['workspace', 'link', 'portal'])
export const linkTypeOf = (source) => (source.type === 'patch' ? linkTypeOf(source.inner) : SOFT.has(source.type) ? 'soft' : 'hard')

function expectParams(range, keys, where) {
  const names = Object.keys(range.params ?? {})
  if (names.join() !== keys.join()) throw new LockfileError(`expected the params ${keys.length === 0 ? 'none' : keys.join(', ')}, found ${names.length === 0 ? 'none' : names.join(', ')}`, where)
  return range.params ?? {}
}

// A manifest path from the asking package's directory: relative and on no drive; `.` and `..` anywhere.
function checkPath(path, where) {
  if (path === '' || path.startsWith('/') || path.split('/').some((segment) => segment !== '.' && segment !== '..' && segment !== '' && !isWithin(segment))) {
    throw new LockfileError(`${quote(path)} is not a relative path`, where)
  }
  return path
}

function readParent(locator, where) {
  splitStruct(locator, where, 'locator')
  return locator
}

const checkHash = checker((hash) => /^[\da-f]{6}$/u.test(hash), 'a hash of six hex digits')

// yarn's visitPatchPath: a builtin, in the project (`~/`) or from the asking package, after flags up to
// the last `!`, of which yarn knows `optional` alone. Absolute paths name a file on one machine.
const plainOf = (path) => path.slice(path.lastIndexOf('!') + 1)

function patchPathKind(plain) {
  if (/^builtin<[^<>]+>$/u.test(plain)) return 'builtin'
  return plain.startsWith('~/') ? 'project' : plain.startsWith('/') ? 'absolute' : 'relative'
}

export const isRelativePatch = (path) => patchPathKind(plainOf(path)) === 'relative'

function readPatchPath(path, where) {
  const flags = path.slice(0, Math.max(path.lastIndexOf('!'), 0))
  if (flags !== '' && flags !== 'optional') throw new LockfileError(`${quote(path)} has flags yarn does not know, before its last "!"`, where)
  const plain = plainOf(path)
  const kind = patchPathKind(plain)
  if (kind === 'absolute' || (kind === 'project' && !isWithin(plain.slice(2)))) throw new LockfileError(`${quote(path)} is not a patch in the project, nor one from what asks for it`, where)
  if (kind === 'relative') checkPath(plain, where)
  return kind
}

// The patch resolver's locator: the descriptor's name, the patched locator (any name, maybe a patch),
// then its version, the patches' hash, and the `locator` a relative patch is bound to.
function readPatch(range, where) {
  const patches = range.selector.split('&')
  const relative = patches.map((path) => readPatchPath(path, where)).includes('relative')
  const params = expectParams(range, relative || range.params?.locator !== undefined ? ['version', 'hash', 'locator'] : ['version', 'hash'], where)
  const hash = checkHash(params.hash, where)
  const inner = readSource(splitStruct(range.source ?? '', where, 'locator').range, where)
  return { type: 'patch', inner, source: range.source, patches, version: params.version, hash, parent: params.locator === undefined ? undefined : readParent(params.locator, where) }
}

// A git locator: the normalized repository, `commit` last among the request's params.
function readGit(reference, where) {
  if (normalizeRepo(reference) !== reference) throw new LockfileError(`${quote(reference)} is not a repository as yarn normalizes it`, where)
  const hash = reference.indexOf('#')
  if (hash === -1) throw new LockfileError(`${quote(reference)} has no commit after "#"`, where)
  const repo = checkRepo(reference.slice(0, hash), where)
  const extra = readParams(reference.slice(hash + 1), where)
  const { commit } = extra
  if (Object.keys(extra).at(-1) !== 'commit' || !isCommit(commit)) throw new LockfileError(`${quote(reference)} does not end in a full commit hash, "commit=..."`, where)
  delete extra.commit
  if (['head', 'tag', 'semver'].some((key) => key in extra)) throw new LockfileError(`${quote(reference)} asks for a ref beside its commit`, where)
  return { type: 'git', repo, commit, extra }
}

function readNpm(range, where) {
  if (range.source !== null) throw new LockfileError('a "#" in an npm: locator, which yarn writes of a version alone', where)
  const version = checkVersion(range.selector, where)
  const { __archiveUrl: archiveUrl } = expectParams(range, range.params === null ? [] : ['__archiveUrl'], where)
  return { type: 'npm', version, archiveUrl: archiveUrl === undefined ? undefined : checkHttpUrl(archiveUrl, where) }
}

// file: and exec: give the path as both source and selector, and a hash of what they found.
function readLocal(range, where) {
  const params = expectParams(range, ['hash', 'locator'], where)
  if (range.source !== range.selector) throw new LockfileError(`expected the path ${quote(range.selector)} before "#" too`, where)
  return { type: range.protocol.slice(0, -1), path: checkPath(range.selector, where), hash: checkHash(params.hash, where), parent: readParent(params.locator, where) }
}

// Which resolver yarn picks for a range, in its order: workspace:, which reads the rest as a directory,
// literally; git; an http(s) tarball; then by protocol.
export function classify(range, where) {
  if (range.startsWith('workspace:')) return { kind: 'workspace:', parsed: undefined }
  if (isGit(range)) return { kind: 'git', parsed: undefined }
  if (isTarballUrl(range)) return { kind: 'tarball', parsed: undefined }
  const parsed = parseRange(range, where)
  return { kind: parsed.protocol, parsed }
}

function readSource(reference, where) {
  const { kind, parsed: range } = classify(reference, where)
  switch (kind) {
    case 'git': return readGit(reference, where)
    case 'tarball': return { type: 'tarball', url: checkHttpUrl(reference, where) }
    case 'npm:': return readNpm(range, where)
    case 'workspace:': return { type: 'workspace', directory: checkRelative(reference.slice(kind.length), where) }
    case 'patch:': return readPatch(range, where)
    case 'link:': case 'portal:':
      expectParams(range, ['locator'], where)
      if (range.source !== null) throw new LockfileError(`${quote(reference)} has a "#", which a ${range.protocol} path does not`, where)
      return { type: range.protocol.slice(0, -1), path: checkPath(range.selector, where), parent: readParent(range.params.locator, where) }
    case 'file:': case 'exec:':
      return readLocal(range, where)
    default:
      throw new LockfileError(`${quote(reference)} is a reference of no protocol yarn 4 locks${range.protocol === 'jsr:' ? ', but for jsr:, which is not supported' : ''}`, where)
  }
}

export function readResolution(value, where) {
  const { name, range } = splitStruct(value, where, 'locator')
  return { name, source: readSource(range, where) }
}
