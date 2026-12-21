import { allows, normalize } from '@preventive/lockfile/composer-semver.js'

import { compareVersions as comparePypiVersions, isVersion as isPypiVersion } from '../pypi/version.js'
import { compareVersions as compareGemVersions, isVersion as isGemVersion } from '../rubygems/version.js'
import { compareVersions as compareSemver, isExactVersion } from '../semver.js'

// OSV's SEMVER and ECOSYSTEM ranges: the intervals of an entry's events, ordered as each ecosystem orders its
// versions, written as GitHub writes a range.

const MEETS = { '>=': (cmp) => cmp >= 0, '<': (cmp) => cmp < 0, '<=': (cmp) => cmp <= 0 }
const meetsBy = (isVersion, compare) => (version, operator, bound) => (isVersion(version) && isVersion(bound) ? MEETS[operator](compare(version, bound)) : undefined)
const semverMeets = meetsBy(isExactVersion, compareSemver)
// Composer's own order, as `version_compare` has it, of what it normalizes.
function composerMeets(version, operator, bound) {
  const [normal, against] = [normalize(version), normalize(bound)]
  return normal === undefined || against === undefined ? undefined : allows({ operator, version: against }, normal)
}
// OSV's ECOSYSTEM ranges, by ecosystem; its SEMVER ones are semver's.
const ORDERS = {
  __proto__: null,
  npm: semverMeets,
  'crates.io': semverMeets,
  SwiftURL: semverMeets,
  PyPI: meetsBy(isPypiVersion, comparePypiVersions),
  RubyGems: meetsBy(isGemVersion, compareGemVersions),
  Packagist: composerMeets,
}

// A bound as OSV writes one, nothing in it to garble a range.
const isBound = (text) => typeof text === 'string' && /^[^\s,|]{1,256}$/u.test(text)

// The first version is GitHub's `0`, and in a SEMVER range RustSec's
// `0.0.0-0`, semver's lowest.
const lowest = (type, introduced) => (type === 'SEMVER' && introduced === '0.0.0-0' ? '0' : introduced)

// A SEMVER or ECOSYSTEM range's intervals, event by event: from the first
// `introduced` to the next `fixed` (out) or `last_affected` (in), else on.
// A GIT range is of commits, not versions.
function intervalsIn(range) {
  if (!['SEMVER', 'ECOSYSTEM'].includes(range?.type) || !Array.isArray(range.events)) return []
  const intervals = []
  let from
  for (const event of range.events) {
    if (from === undefined) {
      if (isBound(event?.introduced)) from = lowest(range.type, event.introduced)
      continue
    }
    const end = isBound(event?.fixed) ? ['<', event.fixed] : (isBound(event?.last_affected) ? ['<=', event.last_affected] : undefined)
    if (end === undefined) continue
    intervals.push({ type: range.type, from, end })
    from = undefined
  }
  if (from !== undefined) intervals.push({ type: range.type, from })
  return intervals
}

const meetsOf = (ecosystem, type) => (type === 'SEMVER' ? semverMeets : ORDERS[ecosystem])

// GitHub's own range of an entry, its `last_known_affected_version_range`, may end below the entry's events,
// which run to the next version GitHub names as patched: GHSA-fjx5-qpf4-xjf2's to 1.0.0-alpha.1, its range
// `<= 0.10.3`, borsh 0.10.4 a backport. Its one upper bound (`=`'s too), the rest lower bounds the events have.
function lastKnownEnd(entry) {
  const range = entry?.database_specific?.last_known_affected_version_range
  if (typeof range !== 'string' || range.length > 256) return undefined
  const parts = range.split(',').map((part) => /^(<=|<|=|>=|>)\s*([^\s,|]+)$/u.exec(part.trim()))
  if (parts.includes(null)) return undefined
  const upper = parts.filter(([, operator]) => !operator.startsWith('>'))
  return upper.length === 1 ? [upper[0][1] === '=' ? '<=' : upper[0][1], upper[0][2]] : undefined
}

// An entry of one interval, ended as GitHub's own range ends it, where that is lower and the order tells.
function githubInterval(ecosystem, entry) {
  const end = lastKnownEnd(entry)
  const intervals = end && Array.isArray(entry.ranges) ? entry.ranges.flatMap(intervalsIn) : []
  if (intervals.length !== 1) return undefined
  const [interval] = intervals
  const meets = meetsOf(ecosystem, interval.type)
  const lower = interval.end === undefined || meets?.(end[1], interval.end[0] === '<' && end[0] === '<=' ? '<' : '<=', interval.end[1]) === true
  return meets && lower ? { ...interval, end } : undefined
}

const intervalsOf = (ecosystem, entries) => entries.flatMap((entry) => {
  const github = githubInterval(ecosystem, entry)
  return github ? [github] : (Array.isArray(entry.ranges) ? entry.ranges.flatMap(intervalsIn) : [])
})

// As GitHub writes a range, `>= 1.0.0, < 1.2.6`; `0` is the first version.
const written = ({ from, end }) => (end === undefined ? `>= ${from}` : [...(from === '0' ? [] : [`>= ${from}`]), end.join(' ')].join(', '))

// Where the order can't tell, it may.
function mayHold(ecosystem, version, { type, from, end }) {
  const meets = meetsOf(ecosystem, type)
  if (meets === undefined) return true
  return (from === '0' || meets(version, '>=', from) !== false) && (end === undefined || meets(version, ...end) !== false)
}

// OSV matches a version by an entry's events: one every entry naming the package leaves out of GitHub's own
// range, as far as the order tells, is not affected.
export const outsideGithubRanges = (ecosystem, entries, version) => entries.length > 0 && entries.every((entry) => {
  const interval = githubInterval(ecosystem, entry)
  return interval !== undefined && !mayHold(ecosystem, version, interval)
})

export function rangeOf(ecosystem, entries, versions) {
  const intervals = intervalsOf(ecosystem, entries)
  const holding = intervals.filter((interval) => versions.some((version) => mayHold(ecosystem, version, interval)))
  const ranges = [...new Set((holding.length > 0 ? holding : intervals).map(written))]
  return ranges.length > 0 ? { range: ranges.join(' || ') } : {}
}
