// The Rust semver crate, 1.0: Version::parse, VersionReq::parse and
// VersionReq::matches. Numbers are u64, read as bigints.

import { MAX_LINE } from '../lines.js'

const MAX = 2n ** 64n - 1n

const NUMBER = '0|[1-9]\\d*'
const IDENTIFIER = `\\d*[A-Za-z-][\\dA-Za-z-]*|${NUMBER}`
const PRE = `(?:${IDENTIFIER})(?:\\.(?:${IDENTIFIER}))*`
const BUILD = '[\\dA-Za-z-]+(?:\\.[\\dA-Za-z-]+)*'
const WILD = '[*Xx]'

const VERSION = new RegExp(`^(${NUMBER})\\.(${NUMBER})\\.(${NUMBER})(?:-(${PRE}))?(?:\\+(${BUILD}))?$`, 'u')
const PRERELEASE = new RegExp(`^(?:${PRE})?$`, 'u')
const METADATA = new RegExp(`^(?:${BUILD})?$`, 'u')
const LONE_WILD = new RegExp(`^ *${WILD} *$`, 'u')
// One comparator, each run of spaces read one way alone, as backtracking
// would otherwise be quadratic; a prerelease comes only after a patch.
const COMPARATOR = new RegExp(`^ *(?:(>=|<=|=|>|<|~|\\^) *)?(${NUMBER})(?:\\.(?:(${WILD})(?:\\.${WILD})?|(${NUMBER})(?:\\.(?:(${WILD})|(${NUMBER})(?:-(${PRE}))?(?:\\+${BUILD})?))?))? *$`, 'u')

// Past lines.js's MAX_LINE, a prerelease or build metadata could run V8's regex engine out of stack, a RangeError.
const exec = (re, source) => (source.length > MAX_LINE ? null : re.exec(source))

// Null past a u64, read without a bigint of every digit.
function u64(digits) {
  if (digits === undefined) return undefined
  if (digits.length > 20) return null
  const value = BigInt(digits)
  return value > MAX ? null : value
}

const isU64 = (value) => typeof value === 'bigint' && value >= 0n && value <= MAX

export function text(value) {
  if (typeof value !== 'string') throw new TypeError('expected a string')
  return value
}

export function parseVersion(source) {
  const match = exec(VERSION, text(source))
  if (match === null) return undefined
  const [major, minor, patch] = match.slice(1, 4).map(u64)
  if ([major, minor, patch].includes(null)) return undefined
  return { major, minor, patch, pre: match[4] ?? '', build: match[5] ?? '' }
}

function comparator(source) {
  const match = exec(COMPARATOR, source)
  if (match === null) return undefined
  const [, op, majorText, minorStar, minorText, patchStar, patchText, pre = ''] = match
  const [major, minor, patch] = [majorText, minorText, patchText].map(u64)
  if ([major, minor, patch].includes(null)) return undefined
  return { op: op ?? (minorStar || patchStar ? '*' : '^'), major, minor, patch, pre }
}

const MOST = 32

export function parseVersionReq(source) {
  if (LONE_WILD.test(text(source))) return []
  const written = source.split(',', MOST + 1)
  if (written.length > MOST) return undefined
  const comparators = written.map(comparator)
  return comparators.includes(undefined) ? undefined : comparators
}

const sign = (a, b) => (a === b ? 0 : a < b ? -1 : 1)

function comparePre(a, b) {
  if (a === b) return 0
  if (a === '') return 1
  if (b === '') return -1
  const [left, right] = [a.split('.'), b.split('.')]
  for (const [index, x] of left.entries()) {
    const y = right[index]
    if (y === undefined) return 1
    // A number below a word; numbers by their length first, as no zero leads.
    const [dx, dy] = [/^\d+$/u.test(x), /^\d+$/u.test(y)]
    if (dx !== dy) return dx ? -1 : 1
    const by = (dx && sign(x.length, y.length)) || sign(x, y)
    if (by !== 0) return by
  }
  return left.length === right.length ? 0 : -1
}

// Past a part the comparator leaves out, 0 for the same prerelease, and NaN, which no comparison holds, for another.
// A comparator with no patch has no prerelease.
function order(cmp, ver) {
  for (const part of ['major', 'minor', 'patch']) {
    if (cmp[part] === undefined) return ver.pre === cmp.pre ? 0 : Number.NaN
    if (ver[part] !== cmp[part]) return sign(ver[part], cmp[part])
  }
  return comparePre(ver.pre, cmp.pre)
}

const tilde = (cmp, ver) => ver.major === cmp.major && (cmp.minor === undefined || ver.minor === cmp.minor) && order(cmp, ver) >= 0

function caret(cmp, ver) {
  if (ver.major !== cmp.major) return false
  if (cmp.minor === undefined) return true
  if (cmp.patch === undefined) return cmp.major > 0n ? ver.minor >= cmp.minor : ver.minor === cmp.minor
  return (cmp.major > 0n || (ver.minor === cmp.minor && (cmp.minor > 0n || ver.patch === cmp.patch))) && order(cmp, ver) >= 0
}

const MATCH = new Map([
  ['=', (cmp, ver) => order(cmp, ver) === 0],
  ['*', (cmp, ver) => order(cmp, ver) === 0],
  ['>', (cmp, ver) => order(cmp, ver) > 0],
  ['>=', (cmp, ver) => order(cmp, ver) >= 0],
  ['<', (cmp, ver) => order(cmp, ver) < 0],
  ['<=', (cmp, ver) => order(cmp, ver) <= 0],
  ['~', tilde],
  ['^', caret],
])

const isTag = (re, value) => typeof value === 'string' && exec(re, value) !== null

// Each field read once, so that what is matched is what was checked.
function versionOf(value) {
  const { major, minor, patch, pre, build } = value ?? {}
  const valid = isU64(major) && isU64(minor) && isU64(patch) && isTag(PRERELEASE, pre) && isTag(METADATA, build)
  return valid ? { major, minor, patch, pre } : undefined
}

function comparatorOf(value) {
  const { op, major, minor, patch, pre } = value ?? {}
  const valid = MATCH.has(op) && isU64(major) && (minor === undefined || isU64(minor)) && (patch === undefined || (minor !== undefined && op !== '*' && isU64(patch))) && isTag(PRERELEASE, pre) && (pre === '' || patch !== undefined)
  return valid ? { op, major, minor, patch, pre } : undefined
}

// Every slot, a hole too, by its index.
function comparatorsOf(value) {
  if (!Array.isArray(value)) return undefined
  const { length } = value
  if (length > MOST) return undefined
  const list = Array.from({ length }, (_, index) => comparatorOf(value[index]))
  return list.includes(undefined) ? undefined : list
}

export function matches(comparators, version) {
  const list = comparatorsOf(comparators)
  if (list === undefined) throw new TypeError('expected comparators, as parseVersionReq makes')
  const ver = versionOf(version)
  if (ver === undefined) throw new TypeError('expected a version, as parseVersion makes')
  if (!list.every((cmp) => MATCH.get(cmp.op)(cmp, ver))) return false
  return ver.pre === '' || list.some((cmp) => cmp.major === ver.major && cmp.minor === ver.minor && cmp.patch === ver.patch && cmp.pre !== '')
}
