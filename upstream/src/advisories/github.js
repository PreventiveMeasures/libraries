import assert from 'node:assert/strict'

import { assertPodName, assertPodVersion, assertSoldeerName, assertSoldeerVersion, assertion, isGhsa, isRepo, isStrings } from '../args.js'
import { readRecord, writeRecord } from '../cache.js'
import { isGone } from '../github/client.js'
import { HttpError, recover } from '../http.js'
import { pool } from '../pool.js'
import { compareVersions, readRange } from '../rubygems/version.js'
import { absorbInto, advisoryUrl, covered, coveredBy, detailsOf, isReadable, isText, mayBeInRange, metrics, npmRange, order } from './common.js'
import { withStatedVector } from './dos-only.js'
import { boundGemRange, boundSemverRange } from './patched.js'
import { podRepos, soldeerRepos } from './repos.js'

const REPOS_AT_ONCE = 4
const DIR = 'github/advisories'
// Not a month: a maintainer's advisory is wanted before GitHub reviews it.
const LISTING_TTL_MS = 90 * 60 * 1000
// Raised when a listing is kept differently.
const VERSION = 3

const isRepoAdvisory = (advisory) => advisory && typeof advisory === 'object' && isGhsa(advisory.ghsa_id)
  && advisory.state === 'published' && isText(advisory.summary)
  && (advisory.vulnerabilities == null || Array.isArray(advisory.vulnerabilities)) && (advisory.cwe_ids == null || isStrings(advisory.cwe_ids))

export const assertClient = assertion('a GitHub client from createClient', (value) => typeof value?.listRepoAdvisories === 'function' && typeof value.getRepo === 'function')

// One whose only fault is a description is answered but not kept.
function digest(repo, list) {
  return list.flatMap((advisory) => {
    assert.ok(isRepoAdvisory(advisory), `advisories: malformed advisory from ${repo}`)
    if (advisory.withdrawn_at) return []
    const cvss = [advisory.cvss_severities?.cvss_v3, advisory.cvss_severities?.cvss_v4, advisory.cvss].find((entry) => typeof entry?.vector_string === 'string')
    const ranges = (advisory.vulnerabilities ?? []).map((vulnerability) => {
      const range = vulnerability?.vulnerable_version_range ?? ''
      assert.ok(typeof range === 'string', `advisories: malformed range in ${advisory.ghsa_id}`)
      const { ecosystem, name } = vulnerability?.package ?? {}
      const patched = vulnerability?.patched_versions
      return { range, ...(typeof patched === 'string' && { patched: patched.trim() }), ...(typeof ecosystem === 'string' && { ecosystem }), ...(typeof name === 'string' && { name }) }
    })
    return [{
      ghsa: advisory.ghsa_id,
      title: advisory.summary,
      ...(advisory.description != null && advisory.description !== '' && { description: advisory.description }),
      ...metrics({ severity: advisory.severity, score: cvss?.score, vector: cvss?.vector_string, cwe: advisory.cwe_ids }),
      ranges,
    }]
  })
}

const isDigest = (advisory) => advisory && typeof advisory === 'object' && isGhsa(advisory.ghsa) && isText(advisory.title)
  && (advisory.description === undefined || isText(advisory.description))
  && Array.isArray(advisory.ranges) && advisory.ranges.every((entry) => typeof entry?.range === 'string' && (entry.patched === undefined || typeof entry.patched === 'string'))

// A renamed or transferred repository redirects; getRepo follows it.
const isRedirect = (err) => err instanceof HttpError && err.status >= 300 && err.status < 400

async function listingOf(github, repo) {
  try {
    return { repo, list: await github.listRepoAdvisories({ repo }) }
  } catch (err) {
    if (!isRedirect(err)) throw err
  }
  const moved = (await github.getRepo({ repo, followRedirect: true })).full_name
  return { repo: moved, list: await github.listRepoAdvisories({ repo: moved }) }
}

async function listAdvisories(github, repo, cache) {
  const name = repo.toLowerCase()
  const entry = await readRecord(DIR, name, cache, LISTING_TTL_MS)
  if (entry?.v === VERSION && (entry.repo === undefined || isRepo(entry.repo)) && Array.isArray(entry.advisories) && entry.advisories.every(isDigest)) {
    return { repo: entry.repo ?? repo, advisories: entry.advisories }
  }
  const found = await listingOf(github, repo).catch(recover((err) => isGone(err) || isRedirect(err), null))
  if (found === null) return { repo, advisories: [] }
  const advisories = digest(found.repo, found.list)
  if (advisories.every(isDigest)) await writeRecord(DIR, name, { v: VERSION, ...(found.repo !== repo && { repo: found.repo }), advisories }, cache)
  return { repo: found.repo, advisories }
}

// A repository's range is its maintainer's own text, where the registry's is as GitHub writes one: one semver can't
// read all of covers every version.
export const bySemver = (covers) => (asked, range) => (isReadable(npmRange(range)) ? covered(asked, npmRange(range), covers) : [...asked])

// A maintainer's `none` is no version affected, not one semver can't read:
// smallvec's GHSA-5h7v-3586-wm8c, of a branch never published.
const isNone = (range) => range.trim().toLowerCase() === 'none'

// A maintainer's `2.0.0-beta.1+` is that version and later, as no ecosystem's version ends in a bare `+`, and a
// patched `2.0.0-rc.2+` is patched from that version: smallvec's GHSA-3752-7rr2-r6rm.
const AND_LATER = /^([^\s,|<>=!~^*+]+)\+$/u
const andLater = (range) => {
  const found = AND_LATER.exec(range.trim())
  return found ? `>= ${found[1]}` : range
}
// A maintainer's `=> 1.0.0` or `=>= 1.0.0` is `>= 1.0.0`, though no ecosystem reads it: twig's CVE-2022-39261,
// craftcms/cms' CVE-2026-50284.
const withOperators = (range) => range.replaceAll(/=>=?/gu, '>=').replaceAll('=<', '<=')
const patchedFrom = (patched) => patched?.split(',').map((part) => part.trim().replace(AND_LATER, '$1')).join(', ')

// A maintainer's `1.4.0, 1.4.1` is either, as no version is both.
const VERSION_ALONE = /^=?\s*v?\d[^\s|<>=!~^*]*$/iu
function eachOf(range) {
  const parts = range.split(',').map((part) => part.trim())
  return parts.every((part) => VERSION_ALONE.test(part)) ? parts : [range]
}

function fromRepository(repo, name, advisory, range, versions, details) {
  return withStatedVector({
    name,
    source: 'repository',
    id: advisory.ghsa,
    ghsa: advisory.ghsa,
    url: advisoryUrl(advisory.ghsa, repo),
    aliases: [],
    title: advisory.title,
    ...(details && detailsOf(advisory.description, advisory.ghsa)),
    ...metrics({ severity: advisory.severity, score: advisory.cvss, vector: advisory.cvssVector, cwe: advisory.cwe }),
    range,
    versions,
  }, advisory.description)
}

export async function repositoryAdvisories(github, asked, { repoOf, takes = () => true, versionsIn = bySemver(), bound = boundSemverRange, details, cache }) {
  const namesOf = Map.groupBy([...asked.keys()].filter(repoOf), (name) => repoOf(name).toLowerCase())
  const listed = await pool([...namesOf.values()], REPOS_AT_ONCE, async (names) => ({ names, ...(await listAdvisories(github, repoOf(names[0]), cache)) }))
  const rows = new Map()
  for (const { repo, names, advisories } of listed) {
    for (const advisory of advisories) {
      for (const { range: written, patched, ...pkg } of advisory.ranges) {
        if (isNone(written)) continue
        const taken = names.filter((candidate) => takes(candidate, pkg))
        const ranges = taken.length > 0 ? bound(withOperators(andLater(written)), patchedFrom(patched)) : []
        for (const [name, range] of taken.flatMap((each) => ranges.map((one) => [each, one]))) {
          const held = new Set(eachOf(range).flatMap((one) => versionsIn(asked.get(name), one)))
          rows.set(`${name} ${advisory.ghsa} ${range}`, fromRepository(repo, name, advisory, range, asked.get(name).filter((version) => held.has(version)), details))
        }
      }
    }
  }
  return [...rows.values()]
}

async function reposOf(asked, known, lookUp, cache) {
  const found = await lookUp([...asked.keys()].filter((name) => !known.has(name)), { asked, cache })
  return (name) => known.get(name) ?? found.get(name)
}

// What each package's repository publishes for it, in versions `rows` don't already report under that GHSA. An
// ecosystem with no `lookUp` adds none: it asks its repositories itself, if it has any. `writtenKey` is a name as a
// repository may write it, where that is not what tells two packages asked apart.
export async function withRepositories(rows, asked, { github, repoAdvisories, known, details, cache }, { github: ecosystem, lookUp, versionsIn, bound, nameKey = (name) => name, writtenKey = nameKey }) {
  if (!repoAdvisories || lookUp === undefined) return rows
  const reported = new Set(rows.flatMap((row) => [row.id, row.ghsa, ...row.aliases].filter(isGhsa).flatMap((id) => row.versions.map((version) => `${row.name} ${id} ${version}`))))
  const repoOf = await reposOf(asked, known, lookUp, cache)
  const takes = (name, pkg) => pkg.ecosystem === ecosystem && typeof pkg.name === 'string' && writtenKey(pkg.name) === writtenKey(name)
  const added = await repositoryAdvisories(github, asked, { repoOf, takes, versionsIn, bound, details, cache })
  const fresh = added.map((row) => ({ ...row, versions: row.versions.filter((version) => !reported.has(`${row.name} ${row.id} ${version}`)) }))
  // Ones whose versions all went to rows reporting their GHSA give those rows their severity, CWE ids and CVSS, or
  // the vector their text states.
  return [...absorbInto(rows, added.filter((row, j) => fresh[j].versions.length === 0)), ...fresh]
}

// stasis versions a repository without versions by its branch, or 0.0.0:
// every range covers those.
export const coversPlaceholder = (version, range) => version === '0.0.0' || mayBeInRange(version, range)

// No database has Soldeer packages: their repository's advisories are the
// only source, every range counting.
export const SOLDEER = {
  repositoryOnly: true,
  assertName: assertSoldeerName,
  assertVersion: assertSoldeerVersion,
  advisories: async (asked, { github, known, details, cache }) => await repositoryAdvisories(github, asked, { repoOf: await reposOf(asked, known, soldeerRepos, cache), details, cache }),
}

// Pod::Version is a Gem::Version, ordered without build metadata.
const podRelease = (version) => version.split('+')[0]

// No database has pods: the repository their podspec names is the only
// source, every range counting.
export const COCOAPODS = {
  repositoryOnly: true,
  assertName: assertPodName,
  assertVersion: assertPodVersion,
  compare: (a, b) => compareVersions(podRelease(a), podRelease(b)) || order(a, b),
  advisories: async (asked, { github, known, details, cache }) => await repositoryAdvisories(github, asked, { repoOf: await reposOf(asked, known, podRepos, cache), versionsIn: coveredBy(readRange, podRelease), bound: boundGemRange, details, cache }),
}
