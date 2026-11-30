import assert from 'node:assert/strict'

import { isVersion as isGemVersion } from './rubygems/version.js'
import { isExactVersion } from './semver.js'

const isControl = (char) => char < ' ' || (char >= '\u007F' && char <= '\u009F')
export const matches = (regex) => (value) => typeof value === 'string' && regex.test(value)
// Bidi controls can make a log line read as something it doesn't say.
const isBidi = (char) => (char >= '\u202A' && char <= '\u202E') || (char >= '\u2066' && char <= '\u2069')
// A prototype's properties would be read as options without being checked.
export const isPlainObject = (value) => value != null && [Object.prototype, null].includes(Object.getPrototypeOf(value))
// Lone surrogates make encodeURIComponent throw.
const isString = (value, max, allowed = '') => typeof value === 'string' && value.length <= max && value.isWellFormed()
  && ![...value].some((char) => isControl(char) && !allowed.includes(char))
const isLogin = matches(/^(?=.{1,39}$)[a-z\d](?:-?[a-z\d])*$/iu)
const isRepoName = matches(/^(?!\.\.?$)[\w.-]{1,100}$/u)
// `.git` is never in a repo's tree, and no commit should write into it.
export const isRepoPath = (value) => isString(value, 4096) && value.split('/').every((part) => !['', '.', '..', '.git'].includes(part.toLowerCase()))
// git check-ref-format, a rule per alternative. A tag's name may be `@` or
// start with `-`; a branch's may not.
const BAD_REF = /^$|[ ~^:?*[\\]|\.\.|@\{|^\/|\/$|\/\/|(?:^|\/)\.|\.lock(?:\/|$)|\.$/u
const isToken = matches(/^[!-~]+$/u)
// npm's rules for existing names: capitals allowed (JSONStream), the
// legacy `~'!()*` not, and an unscoped name starts with neither `.`, `_` nor `-`.
const isPackageName = matches(/^(?=.{1,214}$)(?:@[\w.-]+\/[\w-]|[\dA-Za-z])[\w.-]*$/u)

export function printable(text) {
  return [...String(text)].map((char) => (isControl(char) || isBidi(char) ? `\\u${char.codePointAt(0).toString(16).padStart(4, '0')}` : char)).join('')
}

export function show(value) {
  if (typeof value === 'string') return printable(JSON.stringify(value))
  return value && (typeof value === 'object' || typeof value === 'function') ? typeof value : String(value)
}

export function isRepo(value) {
  const [owner, name, ...rest] = typeof value === 'string' ? value.split('/') : []
  return isLogin(owner) && isRepoName(name) && rest.length === 0
}

export const isStrings = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string')
export const isIterable = (value) => typeof value?.[Symbol.iterator] === 'function' && typeof value !== 'string'
export const sameName = (a, b) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase()
export const isTagName = (value) => isString(value, 255) && !BAD_REF.test(value)
export const isRefName = (value) => isTagName(value) && !/^(?:@$|-)/u.test(value)
export const isSha = matches(/^(?:[\da-f]{40}|[\da-f]{64})$/u)
export const isGhsa = matches(/^GHSA(?:-[\da-hj-km-np-tv-z]{4}){3}$/u)
export const assertion = (must, predicate) => (method, what, value) => assert.ok(predicate(value), `${method}: ${what} must be ${must}, got ${show(value)}`)
export const optional = (check) => (method, what, value) => value === undefined || check(method, what, value)

// A `null` in `spec` allows the key and leaves its check to the caller.
export function assertArgs(method, options, spec, name) {
  const label = (key) => printable(name ? `${name}.${String(key)}` : String(key))
  assert.ok(isPlainObject(options), `${method}: ${name ?? 'options'} must be an options object, got ${show(options)}`)
  for (const key of Reflect.ownKeys(options)) assert.ok(Object.hasOwn(spec, key), `${method}: unknown option ${label(key)}`)
  for (const [key, check] of Object.entries(spec)) check?.(method, label(key), options[key])
}

// The names a resolve*Repos call is given, each checked and given once,
// and its options.
export function assertNames(method, what, names, options, assertName) {
  assert.ok(isIterable(names), `${method}: ${what} must be an iterable of names`)
  assertArgs(method, options, { cachedOnly: optional(assertBoolean) })
  const unique = [...new Set(names)]
  for (const name of unique) assertName(method, 'name', name)
  return unique
}

export const assertBoolean = assertion('a boolean', (value) => typeof value === 'boolean')
export const assertNumber = assertion('a positive integer', (value) => Number.isSafeInteger(value) && value > 0)
export const assertLevels = assertion('a whole number of levels', (value) => Number.isSafeInteger(value) && value >= 0)
export const assertVersions = assertion('a non-empty array', (value) => Array.isArray(value) && value.length > 0)
export const assertOneOf = (values) => assertion(`one of ${[...values].join(', ')}`, (value) => values.has(value))
export const assertLine = assertion('a non-empty single line', (value) => isString(value, 1024) && value.trim() !== '')
// 65,536 is GitHub's own limit on a body.
export const assertText = assertion('text with no control characters', (value) => isString(value, 65_536, '\t\n\r'))
export const assertDirectoryPath = assertion('a directory path', (value) => isString(value, 4096) && value !== '')
// A short ASCII name, which no filesystem refuses, reads as another or takes
// for a device: none of those is six characters of these alone.
export const assertCacheName = assertion('6 to 32 of a-z, A-Z, 0-9, _ and -', matches(/^[a-zA-Z0-9_-]{6,32}$/u))
export const assertLogin = assertion('a GitHub login', isLogin)
export const assertRepoName = assertion('a repository name', isRepoName)
export const assertRepo = assertion('"owner/name"', isRepo)
export const assertRef = assertion('a branch or tag name', isRefName)
export const assertTagName = assertion('a tag name', isTagName)
export const assertSha = assertion('a full commit sha', isSha)
export const isSha1 = matches(/^[\da-f]{40}$/u)
export const assertTreeId = assertion('a full tree id', isSha1)
export const assertPath = assertion('a path inside a repository', isRepoPath)
export const assertToken = assertion('a token', isToken)
export const assertTokenOrNull = assertion('a token, or null for anonymous access', (value) => value === null || isToken(value))
export const assertUserAgent = assertion('a printable user agent', matches(/^[ -~]*[!-~][ -~]*$/u))
export const assertPackageName = assertion('an npm package name', isPackageName)
export const assertPackageVersion = assertion('an exact semver version', isExactVersion)
export const assertGhsa = assertion('a GHSA id', isGhsa)
export const assertCrateName = assertion('a crate name', matches(/^[A-Za-z][\w-]{0,63}$/u))
export const assertCrateVersion = assertion('a semver version', matches(/^(?=.{5,256}$)(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][\dA-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][\dA-Za-z-]*))*)?(?:\+[\dA-Za-z-]+(?:\.[\dA-Za-z-]+)*)?$/u))
// Soldeer's own rule for a name: 3 to 100 of lowercase letters, digits and
// `-`, starting with one of them or `@`, ending with a letter or digit.
export const assertSoldeerName = assertion('a Soldeer package name', matches(/^(?=.{3,100}$)[@\da-z][\da-z-]*[\da-z]$/u))
// Soldeer takes any version but an empty one. Its registry has semver
// (`5.7.0-rc.0`, `1.0.2-solc-0.8-simulate`), bare numbers and commit hashes.
export const assertSoldeerVersion = assertion('letters, digits, `.`, `_`, `+` and `-`', matches(/^(?=.{1,128}$)[\dA-Za-z][\w.+-]*$/u))
// A root's name as Podfile.lock has it, and @preventive/lockfile reads it:
// printable ASCII but for spaces, parentheses, slashes and backslashes, no
// `.` first, which the spec linter refuses, and 1024 characters at most.
export const assertPodName = assertion('a pod\'s root name', matches(/^(?=.{1,1024}$)(?!\.)[!-'*-.0-[\]-~]+$/u))
// Pod::Version's pattern, as Podfile.lock writes a version.
export const assertPodVersion = assertion('a CocoaPods version', matches(/^(?=.{1,256}$)\d+(?:\.[\dA-Za-z-]+)*(?:\+[\dA-Za-z.-]+)?$/u))
// Gem::SpecificationPolicy#validate_name's rule; the 256 cap is ours.
export const assertGemName = assertion('a gem name', matches(/^(?=.{1,256}$)(?=[\w.-]*[A-Za-z])[A-Za-z\d][\w.-]*$/u))
// As Gemfile.lock writes one: no `-`, which Bundler reads as the start of a
// platform.
export const assertGemVersion = assertion('a RubyGems version', (value) => isGemVersion(value) && !value.includes('-'))
// A package's name and version, as a registry's getters take them.
const assertNameVersion = (assertName, assertVersion) => (method, name, version) => {
  assertName(method, 'name', name)
  assertVersion(method, 'version', version)
}
export const assertCrate = assertNameVersion(assertCrateName, assertCrateVersion)
export const assertPackage = assertNameVersion(assertPackageName, assertPackageVersion)
export const assertSoldeerPackage = assertNameVersion(assertSoldeerName, assertSoldeerVersion)
export const assertPod = assertNameVersion(assertPodName, assertPodVersion)
export const assertGem = assertNameVersion(assertGemName, assertGemVersion)
// As Cargo.lock and soldeer.lock write a checksum.
export const isSha256 = matches(/^[\da-f]{64}$/u)
export const assertSha256 = assertion('a sha256 in lowercase hex', isSha256)
// As Podfile.lock writes a podspec's checksum.
export const assertSha1 = assertion('a sha1 in lowercase hex', isSha1)
