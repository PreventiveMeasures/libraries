// What a lockfile entry resolves to, its `resolution`: a locator, read by the protocol of its reference as the
// resolver yarn 4 has for that protocol forms it.

import { LockfileError, quote } from '../error.js'
import { checkRepo, isCommit, isHttpUrl, isVersion, isWithin } from '../names.js'
import { parseRange, readParams, splitStruct } from './structs.js'

// yarn's git resolver: the URLs it takes, and normalizeRepoUrl, which makes
// a GitHub shorthand a URL; both as plugin-git has them.
const GITHUB = '(?!\\.{1,2}\\/)([\\w.-]+)\\/(?!\\.{1,2}(?:#|$))([\\w.-]+?)'
const GITHUB_TARBALL = new RegExp(`^https:\\/\\/github\\.com\\/${GITHUB}\\/tarball\\/(.+)?$`, 'u')
const GITHUB_REPO = new RegExp(`^(?:github:|https:\\/\\/github\\.com\\/|git:\\/\\/github\\.com\\/)?${GITHUB}(?:\\.git)?(#.*)?$`, 'u')
const GIT = [
  /^ssh:/u, /^git(?:\+[^:]+)?:/u, /^(?:git\+)?https?:[^#]+\/[^#]+\.git(?:#.*)?$/u, /^git@[^#]+\/[^#]+\.git(?:#.*)?$/u,
  new RegExp(`^(?:github:|https:\\/\\/github\\.com\\/)?${GITHUB}(?:\\.git)?(?:#.*)?$`, 'u'),
  GITHUB_TARBALL,
]
export const isGit = (range) => GIT.some((re) => re.test(range))

export const normalizeRepo = (url) => url
  .replace(/^git\+https:/u, 'https:')
  .replace(GITHUB_REPO, 'https://github.com/$1/$2.git$3')
  .replace(GITHUB_TARBALL, 'https://github.com/$1/$2.git#$3')

// yarn's http resolver: an http(s) URL to a .tgz, a .tar.gz, or a last
// segment without a dot.
export function isTarballUrl(range) {
  // The scheme first, before parsing, which the URL parser lets spaces precede.
  if (!/^ *https?:/iu.test(range)) return false
  const url = URL.parse(range)
  return url !== null && (url.protocol === 'http:' || url.protocol === 'https:') && /(?:\.tar\.gz|\.tgz|\/[^.]+)$/u.test(url.pathname)
}

const SOFT = new Set(['workspace', 'link', 'portal'])
export const linkTypeOf = (source) => (source.type === 'patch' ? linkTypeOf(source.inner) : SOFT.has(source.type) ? 'soft' : 'hard')

function expectParams(range, keys, where) {
  const names = Object.keys(range.params ?? {})
  if (names.join() !== keys.join()) throw new LockfileError(`expected the params ${keys.length === 0 ? 'none' : keys.join(', ')}, found ${names.length === 0 ? 'none' : names.join(', ')}`, where)
  return range.params ?? {}
}

// A path as a user writes it in a manifest, from the directory of what asks:
// relative, and on no drive, but `.` and `..` may be anywhere in it.
function checkPath(path, where) {
  if (path === '' || path.startsWith('/') || path.split('/').some((segment) => segment !== '.' && segment !== '..' && segment !== '' && !isWithin(segment))) {
    throw new LockfileError(`${quote(path)} is not a relative path`, where)
  }
  return path
}

// What a relative path is from: the locator of the package that asks for it.
function readParent(locator, where) {
  splitStruct(locator, where, 'locator')
  return locator
}

const PATCH_HASH = /^[\da-f]{6}$/u

// A patch's file, by where it is, as yarn's visitPatchPath: one of yarn's
// builtins, in the project (`~/`), or from what asks for it, after flags up to
// the last `!`, of which yarn knows `optional` alone. An absolute path is
// refused, as it names a file on one machine.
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

// makeLocator of the patch resolver: the descriptor's name, the package it
// patches, which may be of another name or a patch itself, then the version of
// that, the patches' hash, and the package it is bound to, which a relative
// patch needs.
function readPatch(range, where) {
  const params = range.params ?? {}
  const patches = range.selector.split('&')
  const relative = patches.map((path) => readPatchPath(path, where)).includes('relative')
  expectParams(range, relative || params.locator !== undefined ? ['version', 'hash', 'locator'] : ['version', 'hash'], where)
  if (!PATCH_HASH.test(params.hash)) throw new LockfileError(`${quote(params.hash)} is not the hash of a patch, six hex digits`, where)
  const inner = splitStruct(range.source ?? '', where, 'locator')
  const source = readSource(inner.range, where)
  return { type: 'patch', inner: source, source: range.source, patches, version: params.version, hash: params.hash, parent: params.locator === undefined ? undefined : readParent(params.locator, where) }
}

// A git locator is the repository, normalized, and its commit last after the
// other params of the request.
function readGit(reference, where) {
  if (normalizeRepo(reference) !== reference) throw new LockfileError(`${quote(reference)} is not a repository as yarn normalizes it`, where)
  const hash = reference.indexOf('#')
  if (hash === -1) throw new LockfileError(`${quote(reference)} has no commit after "#"`, where)
  const repo = checkRepo(reference.slice(0, hash), where)
  const params = readParams(reference.slice(hash + 1), where)
  const { commit, ...rest } = params
  const extra = Object.assign(Object.create(null), rest)
  if (Object.keys(params).at(-1) !== 'commit' || !isCommit(commit)) throw new LockfileError(`${quote(reference)} does not end in a full commit hash, "commit=..."`, where)
  if (Object.keys(extra).some((key) => ['head', 'tag', 'semver'].includes(key))) throw new LockfileError(`${quote(reference)} asks for a ref beside its commit`, where)
  return { type: 'git', repo, commit, extra }
}

function readNpm(range, where) {
  if (range.source !== null || !isVersion(range.selector)) throw new LockfileError(`${quote(range.selector)} is not a version, which an npm: locator has`, where)
  const { __archiveUrl: archiveUrl } = expectParams(range, range.params === null ? [] : ['__archiveUrl'], where)
  if (archiveUrl !== undefined && !isHttpUrl(archiveUrl)) throw new LockfileError(`${quote(archiveUrl)} is not an http(s) URL`, where)
  return { type: 'npm', version: range.selector, archiveUrl }
}

// file: and exec: name their path twice, as the source and the selector,
// and the hash of what they found there.
function readLocal(type, range, where) {
  const params = expectParams(range, ['hash', 'locator'], where)
  if (range.source !== range.selector) throw new LockfileError(`expected the path ${quote(range.selector)} before "#" too`, where)
  if (!PATCH_HASH.test(params.hash)) throw new LockfileError(`${quote(params.hash)} is not a hash of six hex digits`, where)
  return { type, path: checkPath(range.selector, where), hash: params.hash, parent: readParent(params.locator, where) }
}

function readSource(reference, where) {
  if (isGit(reference)) return readGit(reference, where)
  if (isTarballUrl(reference)) {
    if (!isHttpUrl(reference)) throw new LockfileError(`${quote(reference)} is not an http(s) URL`, where)
    return { type: 'tarball', url: reference }
  }
  const range = parseRange(reference, where)
  switch (range.protocol) {
    case 'npm:': return readNpm(range, where)
    case 'workspace:': {
      expectParams(range, [], where)
      const directory = range.selector
      if (range.source !== null || (directory !== '.' && !isWithin(directory))) throw new LockfileError(`${quote(directory)} is not the directory of a workspace, from the project's`, where)
      return { type: 'workspace', directory }
    }
    case 'patch:': return readPatch(range, where)
    case 'link:': case 'portal:':
      expectParams(range, ['locator'], where)
      if (range.source !== null) throw new LockfileError(`${quote(reference)} has a "#", which a ${range.protocol} path does not`, where)
      return { type: range.protocol.slice(0, -1), path: checkPath(range.selector, where), parent: readParent(range.params.locator, where) }
    case 'file:': case 'exec:':
      return readLocal(range.protocol.slice(0, -1), range, where)
    default:
      throw new LockfileError(`${quote(reference)} is a reference of no protocol yarn 4 locks${range.protocol === 'jsr:' ? ', but for jsr:, which is not supported' : ''}`, where)
  }
}

export function readResolution(value, where) {
  const { name, range } = splitStruct(value, where, 'locator')
  return { name, source: readSource(range, where) }
}
