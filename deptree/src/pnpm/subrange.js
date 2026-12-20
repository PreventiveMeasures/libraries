// pnpm's isSubRange, by which pnpm 11 from 11.28.13 and 12 from 12.22 take the narrowest of the overrides a
// dependency meets: whether one selector's range holds every version another's does. The releases a range
// takes are intervals of [major, minor, patch], and the prereleases of each release one of its comparators
// names, which alone semver lets it take, are intervals apart.

import { validRange } from '@preventive/upstream/semver.js'

// A comparator as validRange writes it, which is as semver's Range holds it.
const COMPARATOR = /^(<=|>=|<|>|)(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/u

// Range.set, of the text validRange makes of it: `*` is the one set of no comparator.
const setsOf = (range) => range.split('||').map((set) => (set === '*' ? [] : set.split(' ').map((text) => {
  const [, operator, major, minor, patch, pre] = COMPARATOR.exec(text)
  return { operator, tuple: [Number(major), Number(minor), Number(patch)], pre: pre === undefined ? [] : pre.split('.') }
})))

// semver's compareIdentifiers.
const NUMERIC = /^\d+$/u
function compareIdentifiers(a, b) {
  const [x, y] = [NUMERIC.test(a), NUMERIC.test(b)]
  if (x !== y) return x ? -1 : 1
  const [p, q] = x ? [Number(a), Number(b)] : [a, b]
  return p === q ? 0 : p < q ? -1 : 1
}

const compareTuple = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
const compareRelease = (a, b) => a[0] - b[0] || a[1] - b[1] || (a[2] === b[2] ? 0 : a[2] < b[2] ? -1 : 1)
function comparePre(a, b) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const order = compareIdentifiers(a[i], b[i])
    if (order !== 0) return order
  }
  return a.length - b.length
}

// An interval is { low, high }, from low and up to, not at, high; a high of null has no end.
const max = (a, b, compare) => (compare(a, b) >= 0 ? a : b)
const minHigh = (a, b, compare) => (a === null ? b : compare(a, b) <= 0 ? a : b)
const compareHigh = (a, b, compare) => (a === b ? 0 : a === null ? 1 : b === null ? -1 : compare(a, b))
const nonEmpty = (interval, compare) => (interval.high === null || compare(interval.low, interval.high) < 0 ? interval : undefined)

// The releases a set takes: a prerelease in a comparator moves no bound by a
// patch, and one that asks for a prerelease alone takes none.
const point = ({ tuple: [major, minor, patch] }, step) => [major, minor, BigInt(patch) + step]
function releasesOf(set) {
  let interval = { low: [0, 0, 0n], high: null }
  for (const comparator of set) {
    const { operator, pre } = comparator
    const plain = pre.length === 0
    if (operator === '') {
      if (!plain) return undefined
      interval = { low: max(interval.low, point(comparator, 0n), compareRelease), high: minHigh(interval.high, point(comparator, 1n), compareRelease) }
    } else if (operator.startsWith('>')) {
      interval = { ...interval, low: max(interval.low, point(comparator, operator === '>' && plain ? 1n : 0n), compareRelease) }
    } else {
      interval = { ...interval, high: minHigh(interval.high, point(comparator, operator === '<=' && plain ? 1n : 0n), compareRelease) }
    }
  }
  return nonEmpty(interval, compareRelease)
}

// The prereleases a set takes, of each release one of its comparators names
// with a prerelease and which the set's bounds, by their releases, let in.
function prereleasesOf(set) {
  const raise = (floor, tuple) => (floor === null ? tuple : max(floor, tuple, compareTuple))
  const lower = (ceiling, tuple) => (ceiling === null || compareTuple(ceiling, tuple) > 0 ? tuple : ceiling)
  let [impossible, above, from, upTo] = [false, null, null, null]
  const named = new Map()
  for (const comparator of set) {
    const { operator, tuple, pre } = comparator
    const plain = pre.length === 0
    if (operator === '') {
      if (plain) impossible = true
      else [from, upTo] = [raise(from, tuple), lower(upTo, tuple)]
    } else if (operator.startsWith('>')) {
      if (plain) above = raise(above, tuple)
      else from = raise(from, tuple)
    } else upTo = lower(upTo, tuple)
    if (!plain) named.set(tuple.join('.'), [...named.get(tuple.join('.')) ?? [], comparator])
  }
  const admits = (tuple) => !impossible && (above === null || compareTuple(tuple, above) > 0) && (from === null || compareTuple(tuple, from) >= 0) && (upTo === null || compareTuple(tuple, upTo) <= 0)
  return named.entries().filter(([, bounds]) => admits(bounds[0].tuple)).map(([key, bounds]) => [key, prereleaseInterval(bounds)]).filter(([, interval]) => interval !== undefined)
}

function prereleaseInterval(bounds) {
  let interval = { low: ['0'], high: null }
  for (const { operator, pre } of bounds) {
    const next = [...pre, '0']
    if (operator === '') interval = { low: max(interval.low, pre, comparePre), high: minHigh(interval.high, next, comparePre) }
    else if (operator.startsWith('>')) interval = { ...interval, low: max(interval.low, operator === '>' ? next : pre, comparePre) }
    else interval = { ...interval, high: minHigh(interval.high, operator === '<=' ? next : pre, comparePre) }
  }
  return nonEmpty(interval, comparePre)
}

// Intervals in order, those that meet or touch made one.
function coalesce(intervals, compare) {
  const merged = []
  for (const { low, high } of intervals.toSorted((a, b) => compare(a.low, b.low))) {
    const last = merged.at(-1)
    if (last === undefined || (last.high !== null && compare(low, last.high) > 0)) merged.push({ low, high })
    else if (compareHigh(high, last.high, compare) > 0) last.high = high
  }
  return merged
}

// A range left out or empty takes every version, and one semver cannot read
// is held to its text alone.
export function parseRange(range) {
  const trimmed = range?.trim()
  if (!trimmed) return { unbounded: true }
  const valid = validRange(trimmed)
  if (valid === null) return { raw: trimmed }
  const releases = []
  const prereleases = new Map()
  for (const set of setsOf(valid)) {
    const interval = releasesOf(set)
    if (interval !== undefined) releases.push(interval)
    for (const [key, each] of prereleasesOf(set)) prereleases.set(key, [...prereleases.get(key) ?? [], each])
  }
  return { releases: coalesce(releases, compareRelease), prereleases: new Map(prereleases.entries().map(([key, list]) => [key, coalesce(list, comparePre)])) }
}

// Whether each interval of `inner` is within one of `outer`.
function within(outer, inner, compare) {
  let at = 0
  for (const { low, high } of inner) {
    while (at < outer.length && outer[at].high !== null && compare(outer[at].high, low) <= 0) at++
    const holder = outer[at]
    if (holder === undefined || compare(holder.low, low) > 0 || compareHigh(high, holder.high, compare) > 0) return false
  }
  return true
}

// pnpm's selectorRangeCovers, of two ranges parseRange has read.
export function rangeCovers(broad, narrow) {
  if (broad.unbounded) return true
  if (narrow.unbounded) return false
  if (broad.raw !== undefined || narrow.raw !== undefined) return broad.raw === narrow.raw
  if (!within(broad.releases, narrow.releases, compareRelease)) return false
  return narrow.prereleases.entries().every(([key, intervals]) => broad.prereleases.has(key) && within(broad.prereleases.get(key), intervals, comparePre))
}
