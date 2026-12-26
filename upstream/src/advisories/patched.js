import { allows, normalize } from '@preventive/lockfile/composer-semver.js'

import { compareVersions as comparePypiVersions, isVersion as isPypiVersion, lowerBoundsBelow as pypiBoundsBelow, releaseOf as pypiRelease, readRange as readPypiRange } from '../pypi/version.js'
import { compareVersions as compareGemVersions, exclusionsOf, lowerBoundsBelow as gemBoundsBelow, releaseOf as gemRelease, isVersion as isGemVersion, meetsLowerBounds } from '../rubygems/version.js'
import { compareVersions as compareSemver, isExactVersion } from '../semver.js'
import { inRange, isOpenAbove, isReadable, npmRange, overlap } from './common.js'
import { parseRange } from './packagist.js'

function lineAt(a, b) {
  for (const at of [0, 1]) if ((a[at] ?? 0n) !== (b[at] ?? 0n)) return at
  return -1
}

// A range with no end of its own, ended below the versions an advisory names as patched: a range per release
// line (a major, or a minor where the next patched one is of its major), ended by its highest, a line none ends
// staying in and a gem's `!=` kept. Any other range, or a list it can't read all of, is as given.
function endBelow({ isVersion, compare, release, lowest, opensBelow, above, kept = () => [] }) {
  return (range, patched) => {
    const versions = typeof patched === 'string' && patched.length <= 1024 ? patched.split(',').map((part) => part.trim()) : []
    if (versions.length === 0 || !versions.every(isVersion)) return [range]
    const given = range.trim()
    const sorted = versions.toSorted(compare)
    const releases = sorted.length > 1 ? sorted.map(release) : []
    if ((given !== '' && !opensBelow(given, sorted.at(-1))) || releases.includes(undefined)) return [range]
    const ranges = []
    let from
    for (const [i, version] of sorted.entries()) {
      const at = i + 1 < sorted.length ? lineAt(releases[i], releases[i + 1]) : 0
      if (at === -1) continue
      const below = `< ${version}`
      if (from !== undefined && given === '') ranges.push(`>= ${from}, ${below}`)
      else if (given === '') ranges.push(below)
      else if (from !== undefined && above(given, from)) ranges.push([`>= ${from}`, ...kept(given), below].join(', '))
      else if (opensBelow(given, version)) ranges.push(`${given}, ${below}`)
      if (i + 1 < sorted.length) from = lowest([...releases[i].slice(0, at), (releases[i][at] ?? 0n) + 1n])
    }
    return ranges
  }
}

// A line from its lowest prerelease, `-0`.
export const boundSemverRange = endBelow({
  isVersion: isExactVersion,
  compare: compareSemver,
  release: (version) => /^\d+\.\d+\.\d+/u.exec(version)[0].split('.').map(BigInt),
  lowest: (release) => `${[...release, 0n, 0n].slice(0, 3).join('.')}-0`,
  opensBelow: (range, version) => isReadable(npmRange(range)) && isOpenAbove(npmRange(range)) && overlap(npmRange(range), `< ${version}`),
  above: (range, version) => inRange(version, npmRange(range)),
})

const meetsComposer = (version, operator, bound) => allows({ operator, version: normalize(bound) }, normalize(version))
// The four numbers of a release, or a pre-release or patch of it; none of a branch, or a date alone.
const composerRelease = (version) => /^(\d+(?:\.\d+){3})(?!.*-dev$)/u.exec(normalize(version) ?? '')?.[1].split('.').map(BigInt)
// A constraint's bounds where it has lower ones alone.
const lowerBounds = (constraint) => {
  if (constraint?.all) return []
  if (constraint?.conjunctive) return constraint.multi.flatMap(lowerBounds)
  return [constraint?.operator?.startsWith('>') ? constraint.version : undefined]
}

// From `-dev`, below any pre-release.
export const boundComposerRange = endBelow({
  isVersion: (version) => /^v?\d[\w.+-]*$/iu.test(version) && composerRelease(version) !== undefined,
  compare: (a, b) => Number(meetsComposer(a, '>', b)) - Number(meetsComposer(a, '<', b)),
  release: composerRelease,
  lowest: (release) => `${[...release, 0n, 0n].slice(0, 3).join('.')}-dev`,
  opensBelow: (range, version) => lowerBounds(parseRange(range)).every((bound) => bound !== undefined && meetsComposer(bound, '<', version)),
  above: (range, version) => allows(parseRange(range), normalize(version)),
})

// From `.A`, below any letters a prerelease has: Ruby orders them by byte.
export const boundGemRange = endBelow({
  isVersion: isGemVersion,
  compare: compareGemVersions,
  release: gemRelease,
  lowest: (release) => `${release.join('.')}.A`,
  opensBelow: gemBoundsBelow,
  above: meetsLowerBounds,
  kept: exclusionsOf,
})

// From `.dev0`, below its pre-releases.
export const boundPypiRange = endBelow({
  isVersion: isPypiVersion,
  compare: comparePypiVersions,
  release: pypiRelease,
  lowest: (release) => `${release.join('.')}.dev0`,
  opensBelow: pypiBoundsBelow,
  above: (range, version) => readPypiRange(range)(version),
})
