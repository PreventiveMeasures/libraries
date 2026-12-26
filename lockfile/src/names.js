// Held to the form the lockfiles write and no looser one, so a value read
// here means one thing to every reader downstream.

import { fromBase64 } from '@exodus/bytes/base64.js'
import { LockfileError, attempt, quote } from './error.js'
import { checkerOf, text } from './shape.js'

export const checker = checkerOf(text)

// npm's rule for a name, less the `'!()*` it stopped taking in new names: `(` would start a peer suffix in a
// pnpm key. Capitals stay, as old names have them. None starts with `.` or `_`, so none is `..` or `__proto__`; the
// parts of one with a scope may start with `_`, as `@_ts/max`.
// ASCII alone, as npm takes: `/k/iu` takes the Kelvin sign, which a file system that normalizes names makes `K`.
const NAME = /^(?:@[\w~-][\w.~-]*\/[\w~-]|[\dA-Za-z~-])[\w.~-]*$/u

export const isName = (name) => name.length <= 214 && NAME.test(name)

export function checkName(name, where) {
  if (!isName(name)) throw new LockfileError(`${quote(name)} is not a package name`, where)
  return name
}

// SemVer 2.0.0 exactly, as `semver.valid` reads it and hands it back
// unchanged: no `v` or `=` in front and no spaces around.
const NUMBER = '(0|[1-9]\\d*)'
const PRERELEASE = '(?:0|[1-9]\\d*|\\d*[A-Za-z-][\\dA-Za-z-]*)'
const SEMVER = new RegExp(`^${NUMBER}\\.${NUMBER}\\.${NUMBER}(?:-${PRERELEASE}(?:\\.${PRERELEASE})*)?(?:\\+[\\dA-Za-z-]+(?:\\.[\\dA-Za-z-]+)*)?$`, 'u')

export function isVersion(version) {
  if (version.length > 256) return false
  const m = SEMVER.exec(version)
  return m !== null && m.slice(1, 4).every((part) => Number(part) <= Number.MAX_SAFE_INTEGER)
}

export const checkVersion = checker(isVersion, 'a version')

// Paths as pnpm writes them, from one directory to another; a backslash is a separator on Windows.
const UNSAFE = /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}\\]/u

export const isSegment = (segment) => segment !== '' && segment !== '.' && segment !== '..' && !UNSAFE.test(segment)

// Windows reads `C:/x` and `C:x` from a drive, out of the directory.
export const isWithin = (path) => !/^[A-Za-z]:/u.test(path) && path.split('/').every(isSegment)

export function checkRelative(value, where) {
  const path = text(value, where)
  if (path === '.') return path
  let climbing = true
  for (const segment of path.split('/')) {
    if (segment === '..' && climbing) continue
    climbing = false
    if (!isSegment(segment)) {
      throw new LockfileError(`${quote(path)} is not a relative path in normal form`, where)
    }
  }
  if (/^[A-Za-z]:/u.test(path)) throw new LockfileError(`${quote(path)} starts with a drive letter`, where)
  return path
}

export function checkWithin(value, where) {
  const path = checkRelative(value, where)
  if (path === '..' || path.startsWith('../')) throw new LockfileError(`${quote(path)} climbs out of the directory it is in`, where)
  return path
}

// Both are in the form checkRelative holds a path to, and so is the answer.
export function joinRelative(base, path) {
  const segments = base === '.' ? [] : base.split('/')
  for (const segment of path === '.' ? [] : path.split('/')) {
    if (segment === '..' && segments.length > 0 && segments.at(-1) !== '..') segments.pop()
    else segments.push(segment)
  }
  return segments.length === 0 ? '.' : segments.join('/')
}

export const resolvePath = (base, path) => joinRelative(base, path.split('/').filter((segment) => segment !== '' && segment !== '.').join('/') || '.')

// Neither leaves the directory they are relative to.
export function relativeTo(base, path) {
  const from = base === '.' ? [] : base.split('/')
  const to = path === '.' ? [] : path.split('/')
  let common = 0
  while (common < from.length && common < to.length && from[common] === to[common]) common++
  return [...from.slice(common).map(() => '..'), ...to.slice(common)].join('/') || '.'
}

export const isCommit = (hash) => /^(?:[\da-f]{40}|[\da-f]{64})$/u.test(hash)

export const isHexSha256 = (value) => /^[\da-f]{64}$/u.test(value)

export const isHexSha1 = (value) => /^[\da-f]{40}$/u.test(value)

// git check-ref-format under refs/heads/ or refs/tags/, a rule for each alternative. A leading `-`
// git branch refuses, and git checkout reads as an option.
const BAD_REF = /^$|^@$|^-|[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control} ~^:?*[\\]|\.\.|@\{|^\/|\/$|\/\/|(?:^|\/)\.|\.lock(?:\/|$)|\.$/u

export const checkRefName = checker((ref) => !BAD_REF.test(ref), 'a branch or tag name git takes')

// A `-` that leads a repository, the user before its host or the host, which
// git, or the ssh it runs, would read as an option where it does not refuse
// one first: `-oProxyCommand=...` runs a command.
const AS_OPTION = /^(?:[^/:]*:\/\/)?(?:[^/@]*@)?-/u
// `transport::address`, which git hands to the remote helper of the name;
// `ext::` runs a command.
const HELPER = /^[\dA-Za-z][\d+.A-Za-z-]*::/u

// git decodes a URL before it reads the user and the host in it:
// `ssh://%2doProxyCommand=x/repo` is of the host `-oProxyCommand=x`.
const decode = (repo) => repo.replace(/%([\dA-Fa-f]{2})/gu, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))

// A path may have a space.
export function checkRemote(value, where) {
  const repo = text(value, where)
  if (AS_OPTION.test(repo) || AS_OPTION.test(decode(repo))) throw new LockfileError(`${quote(repo)} has a "-" where git or ssh would read an option`, where)
  if (HELPER.test(repo)) throw new LockfileError(`${quote(repo)} names a remote helper of git's, which is not supported`, where)
  return repo
}

export function checkRepo(value, where) {
  if (/[\s\p{Cc}]/u.test(text(value, where))) throw new LockfileError(`${quote(value)} is not a repository URL`, where)
  return checkRemote(value, where)
}

// One hash, as pnpm writes it: the digest in base64, padded, each byte one way.
const DIGEST = { __proto__: null, sha1: 20, sha256: 32, sha384: 48, sha512: 64 }

const digestSize = (base64) => attempt(() => fromBase64(base64, { padding: true }).length, () => undefined)

export function checkIntegrity(value, where) {
  const integrity = text(value, where)
  const sep = integrity.indexOf('-')
  const size = sep === -1 ? undefined : DIGEST[integrity.slice(0, sep)]
  if (size === undefined || digestSize(integrity.slice(sep + 1)) !== size) {
    throw new LockfileError(`${quote(value)} is not a sha1, sha256, sha384 or sha512 integrity`, where)
  }
  return value
}

export function readIntegrities(value, where) {
  const hashes = new Map()
  for (const part of text(value, where).split(' ')) {
    const algorithm = checkIntegrity(part, where).slice(0, part.indexOf('-'))
    if (hashes.has(algorithm)) throw new LockfileError(`two ${algorithm} integrities`, where)
    hashes.set(algorithm, part)
  }
  return hashes
}

// scp's `user@host:path`, as git reads it: a colon before any slash, the
// host up to it, or in brackets with a colon in it.
const SCHEME = /^(?:https?|ssh|git|git\+ssh|ssh\+git):\/\/[^/]/u
const SCP = /^(?:[^@/:\\]+@)?(?:\[[^\]/\\]+\]|[^@/:\\[\]]+):(?!:|\/\/)/u

// `user@x:path`, and `[` with a colon in it, are hosts on Windows too.
export function checkHostUrl(url, where, tool) {
  if (/^[^[]:(?!:)/u.test(url)) throw new LockfileError(`${quote(url)} is a path on a drive to ${tool} on Windows, and a host's to git elsewhere`, where)
  if (SCHEME.test(url) ? !URL.canParse(url) : !SCP.test(url) || url.includes('\\')) throw new LockfileError(`${quote(url)} is not a URL of a host that git fetches from: http(s), ssh, git, or user@host:path`, where)
  return url
}

// No space or control, which the URL parser drops, or trims, where a reader
// of the text would not.
export const isHttpUrl = (value) => /^https?:\/\//u.test(value) && !/[\s\p{Cc}]/u.test(value) && URL.canParse(value)

export const checkHttpUrl = checker(isHttpUrl, 'an http(s) URL')

// A scheme in any case, as a tool takes one a user wrote.
export const isHttpUrlAnyCase = (value) => isHttpUrl(value.replace(/^https?:/iu, (scheme) => scheme.toLowerCase()))

// npm's registry, by either of its names, and yarn's mirror of it, keep a
// package's tarball under its name, a scope's `/` once written `%2f`, and
// named after its version.
const REGISTRIES = new Set(['registry.npmjs.org', 'registry.npmjs.com', 'registry.yarnpkg.com'])

// An old version's tarball is named after it as published, before the registry read it as semver does: with zeros
// leading a number, or no `-` ahead of a prerelease (esprima-fb-3001.0001.0000-dev-harmony-fb, express-3.0.0rc5).
// Some of the oldest have an `@` between the name and the version (watch@0.3.0).
const dropZeros = (parts) => parts.split('.').map((part) => (/^\d+$/u.test(part) ? part.replace(/^0+(?=\d)/u, '') : part)).join('.')
const asSemver = (version) => version.replace(/^(\d+\.\d+\.\d+)(?:-?([\dA-Za-z-][^+]*))?/u, (_, numbers, prerelease) => (
  `${dropZeros(numbers)}${prerelease === undefined ? '' : `-${dropZeros(prerelease)}`}`
))

export function checkRegistryTarball(tarball, name, version, where) {
  const url = new URL(tarball)
  // A host a dot ends is the same host to DNS and to TLS. A run of dots is
  // tried from its start alone, as otherwise in quadratic time.
  const host = url.hostname.replace(/(?<!\.)\.+$/u, '')
  const path = url.pathname.replace(/^(\/@[^/]+)%2f/iu, '$1/')
  const base = `/${name}/-/${name.slice(name.indexOf('/') + 1)}`
  const published = path.startsWith(base) ? /^[-@](.*)\.tgz$/u.exec(path.slice(base.length))?.[1] : undefined
  if (REGISTRIES.has(host) && (published === undefined || asSemver(published) !== version)) {
    throw new LockfileError(`${quote(tarball)} is not the registry's tarball of ${name}@${version}`, where)
  }
}
