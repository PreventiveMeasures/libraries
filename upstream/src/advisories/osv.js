import assert from 'node:assert/strict'

import { assertCrateName, assertCrateVersion, assertGemName, assertGemVersion, assertion, isGhsa, isRepo, isStrings, matches, show } from '../args.js'
import { readJSON, writeJSON } from '../cache.js'
import { GITHUB_RAW, OSV_API, OSV_EXPORTS, buildUrl, encodeSegment, isNotFound, recover, request } from '../http.js'
import { chunks, pool } from '../pool.js'
import { assertPypiName, assertPypiVersion, compareVersions as comparePypiVersions, normalName, readRange as readPypiRange } from '../pypi/version.js'
import { compareVersions as compareGemVersions, readRange as readGemRange } from '../rubygems/version.js'
import { absorbInto, advisoryUrl, coveredBy, detailsOf, isCve, isId, isText, metrics, order, worst } from './common.js'
import { cvssScore, ratingOf } from './cvss.js'
import { withStatedVector } from './dos-only.js'
import { bySemver } from './github.js'
import { outsideGithubRanges, rangeOf } from './osv-ranges.js'
import { boundComposerRange, boundGemRange, boundPypiRange } from './patched.js'
import { packagistRows, parseRange, versionsInRange } from './packagist.js'
import { composerRepos, crateRepos, gemRepos, pypiRepos } from './repos.js'
import { rubysecRows, sameIds } from './rubysec.js'

const QUERY_URL = buildUrl(OSV_API, ['v1', 'querybatch'])
const QUERIES_PER_REQUEST = 1000
export const RECORDS_AT_ONCE = 8
// An id that is only another's alias (PKSA-...) has no page of its own.
const osvPage = (id) => `https://osv.dev/vulnerability/${id}`
const INFORMATIONAL = new Set(['unmaintained', 'unsound', 'notice'])
// RustSec's categories of a record (`denial-of-service`, `memory-corruption`, ...), which index.js reads for
// `dosOnly` and keeps no further.
const categoriesOf = (record, entries) => (record.id.startsWith('RUSTSEC-')
  ? entries.flatMap((entry) => entry.database_specific?.categories).filter((category) => typeof category === 'string')
  : [])
// Of one advisory's records, which a version is reported under: RustSec's
// (what `cargo audit` reads), then the GHSA, then by id.
const rank = (id) => (id.startsWith('RUSTSEC-') ? 0 : (isGhsa(id) ? 1 : 2))
const first = (a, b) => rank(a.id) - rank(b.id) || order(a.id, b.id)
const named = (a, b) => a.aliases.includes(b.id) || b.aliases.includes(a.id)
// One and those of `records` it is of one advisory with, through naming each other as aliases.
function groupOf(record, records) {
  const group = [record]
  for (const member of group) group.push(...records.filter((other) => !group.includes(other) && named(member, other)))
  return group
}
// Told apart by GitHub's record of either, whatever other record names both.
const toldApart = (a, b) => a.related?.includes(b.id) || b.related?.includes(a.id)
// GitHub's advisory database, its records by whether GitHub reviewed them,
// then the year and month each was published:
// advisories/github-reviewed/2026/03/GHSA-37ch-88jc-xwx2/GHSA-37ch-88jc-xwx2.json.
const GITHUB_ADVISORIES = ['github', 'advisory-database', 'main', 'advisories']
const PUBLISHED = /^(?<year>\d{4})-(?<month>\d{2})-\d{2}T/u

// crates.io and OSV take a crate's name in any case, and `_` as `-`.
const crateKey = (name) => name.toLowerCase().replaceAll('_', '-')

export const CARGO = {
  osv: 'crates.io',
  github: 'rust',
  lookUp: crateRepos,
  writtenKey: crateKey,
  assertName: assertCrateName,
  assertVersion: assertCrateVersion,
  advisories: (asked, options) => osvRows(CARGO, asked, options),
}
// OSV, and Packagist's own, which has the FriendsOfPHP advisories OSV lacks.
export const COMPOSER = {
  osv: 'Packagist',
  github: 'composer',
  lookUp: composerRepos,
  // Packagist has a name in lowercase, its repository's advisories as its author writes it: `WWBN/AVideo`.
  writtenKey: (name) => name.toLowerCase(),
  // Composer's own regexes, but each repeat starts with a separator, optional in Composer's, as backtracking would
  // otherwise be exponential in a run of letters or digits.
  assertName: assertion('a Composer package name', matches(/^(?=.{3,256}$)[a-z\d]+(?:[_.-][a-z\d]+)*\/[a-z\d]+(?:(?:[_.]|-{1,2})[a-z\d]+)*$/u)),
  assertVersion: assertion('a Composer release version', matches(/^(?=.{1,64}$)v?\d+(?:\.\d+){0,3}(?:[._-]?(?:stable|beta|b|RC|alpha|a|patch|pl|p)\d*(?:[.-]\d+)*)?(?:\+[!-~]+)?$/iu)),
  // Semver can't read 1.2.3.4, and has 1.0.0-p1 before 1.0.0. A range Composer can't read, `<= 5.x` or `< 4.24.0-lts`,
  // is as semver reads it, where it can.
  bound: boundComposerRange,
  versionsIn: (asked, range) => (parseRange(range) === undefined ? bySemver()(asked, range) : versionsInRange(asked, range)),
  advisories: async (asked, options) => {
    const [osv, packagist] = await Promise.all([osvRows(COMPOSER, asked, options), packagistRows(asked)])
    return [...osv, ...sameIds(packagist, osv)]
  },
}

// OSV, and with a GitHub client ruby-advisory-db, which OSV lacks.
export const GEM = {
  osv: 'RubyGems',
  github: 'rubygems',
  lookUp: gemRepos,
  assertName: assertGemName,
  assertVersion: assertGemVersion,
  // `1.0` and `1.0.0` are equal, so are ordered by their text.
  compare: (a, b) => compareGemVersions(a, b) || order(a, b),
  bound: boundGemRange,
  versionsIn: coveredBy(readGemRange),
  advisories: async (asked, options) => {
    const [osv, rubysec] = await Promise.all([osvRows(GEM, asked, options), options.github ? rubysecRows(options.github, asked, options) : []])
    return [...osv, ...sameIds(rubysec, osv)]
  },
}

// As OSV's SwiftURL names it, `github.com/vapor/vapor`, in any case.
const SWIFT_NAME = /^(?=.{1,512}$)[a-z\d-]+(?:\.[a-z\d-]+)+(?:\/(?!\.\.?(?:\/|$))[\w.~-]+)+(?<!\.git)$/u
// TSCUtility.Version: SemVer, but an identifier may be empty, or a number
// have a leading zero.
const SWIFT_VERSION = /^(?=.{5,256}$)(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}(?:-[\dA-Za-z.-]*)?(?:\+[\dA-Za-z.-]*)?$/u
const swiftRepo = (name) => {
  const repo = name.startsWith('github.com/') ? name.slice('github.com/'.length) : ''
  return isRepo(repo) ? repo : null
}

// How late a package OSV adds is asked in its spelling.
const NAMES_TTL_MS = 90 * 60 * 1000
const LISTED = /^(?<modified>[^,]{1,64}),(?<id>[^,]+)$/u
const namesIn = (record, ecosystem) => (Array.isArray(record.affected) ? record.affected : []).map((entry) => entry?.package)
  .filter((pkg) => pkg?.ecosystem === ecosystem && typeof pkg.name === 'string').map((pkg) => pkg.name)
const isKept = (value) => value && typeof value === 'object' && typeof value.at === 'number' && value.records && typeof value.records === 'object'
  && Object.values(value.records).every((record) => typeof record?.modified === 'string' && isStrings(record.names))

// From OSV's list of records, each record read again only once it is modified.
async function osvNames(ecosystem, cache) {
  const kept = await readJSON('osv/names', ecosystem, cache)
  const { at, records } = isKept(kept) ? kept : { at: Number.NaN, records: {} }
  const age = Date.now() - at
  if (!(age >= 0 && age <= NAMES_TTL_MS)) {
    const list = (await request(buildUrl(OSV_EXPORTS, [encodeSegment(ecosystem), 'modified_id.csv']), { as: 'text' })).split('\n').filter(Boolean).map((line) => LISTED.exec(line)?.groups)
    assert.ok(list.every((entry) => entry && isId(entry.id)), `advisories: malformed list of OSV's ${ecosystem} records`)
    const changed = list.filter(({ id, modified }) => records[id]?.modified !== modified)
    const read = new Map((await pool(changed.map(({ id }) => id), RECORDS_AT_ONCE, getVuln)).map((record) => [record.id, namesIn(record, ecosystem)]))
    const fresh = Object.fromEntries(list.map(({ id, modified }) => [id, { modified, names: read.get(id) ?? records[id].names }]))
    await writeJSON('osv/names', ecosystem, { at: Date.now(), records: fresh }, cache)
    return Object.values(fresh).flatMap(({ names }) => names)
  }
  return Object.values(records).flatMap(({ names }) => names)
}

// Names asked in any case, by OSV's spelling of each, or spellings where its records differ: OSV matches a Swift package
// or an Action only as a record spells it, case and all.
export async function askedAsOsv(ecosystem, asked, cache) {
  const spellings = Map.groupBy(await osvNames(ecosystem, cache), (name) => name.toLowerCase())
  return new Map([...asked.keys()].flatMap((name) => (spellings.get(name.toLowerCase()) ?? [name]).map((osvName) => [osvName, name])))
}

export const SWIFT = {
  osv: 'SwiftURL',
  github: 'swift',
  lookUp: (names) => new Map(names.map((name) => [name, swiftRepo(name)])),
  assertName: assertion("a Swift package's repository, `github.com/owner/name`", matches(SWIFT_NAME)),
  assertVersion: assertion('a version as SwiftPM writes one', matches(SWIFT_VERSION)),
  // GitHub's URLs are case-insensitive.
  nameKey: (name) => name.toLowerCase(),
  advisories: async (asked, options) => {
    const askedAs = await askedAsOsv(SWIFT.osv, asked, options.cache)
    const rows = await osvRows(SWIFT, new Map([...askedAs].map(([osvName, name]) => [osvName, asked.get(name)])), options)
    return rows.map((row) => ({ ...row, name: askedAs.get(row.name) }))
  },
}

// What `pip-audit` reads. OSV takes a name in any spelling PEP 503
// normalizes alike.
export const PYPI = {
  osv: 'PyPI',
  github: 'pip',
  lookUp: pypiRepos,
  assertName: assertPypiName,
  assertVersion: assertPypiVersion,
  nameKey: normalName,
  // `1.0` and `1.0.0` are equal, so are ordered by their text.
  compare: (a, b) => comparePypiVersions(a, b) || order(a, b),
  bound: boundPypiRange,
  versionsIn: coveredBy(readPypiRange),
  advisories: (asked, options) => osvRows(PYPI, asked, options),
}

// The ids OSV answers each query with, a thousand queries a request.
async function idsOf(queries, what) {
  const ids = []
  for (const chunk of chunks(queries, QUERIES_PER_REQUEST)) {
    const answer = await request(QUERY_URL, { method: 'POST', body: { queries: chunk }, as: 'json' })
    assert.ok(Array.isArray(answer?.results) && answer.results.length === chunk.length, 'advisories: expected one OSV result per query')
    for (const result of answer.results) {
      const vulns = result?.vulns ?? []
      assert.ok(result && result.next_page_token === undefined && Array.isArray(vulns) && vulns.every((vuln) => isId(vuln?.id)), `advisories: malformed OSV result for ${what(ids.length)}`)
      ids.push(vulns.map(({ id }) => id))
    }
  }
  return ids
}

// For an ecosystem whose versions OSV can't match.
export async function packageRecords(osv, names) {
  const byId = new Map()
  for (const [j, ids] of (await idsOf(names.map((name) => ({ package: { name, ecosystem: osv } })), (at) => names[at])).entries()) {
    for (const id of ids) (byId.get(id) ?? byId.set(id, new Set()).get(id)).add(names[j])
  }
  const records = await pool([...byId.keys()], RECORDS_AT_ONCE, getVuln)
  return records.filter((record) => !record.withdrawn).map((record) => ({ record, names: byId.get(record.id) }))
}

export async function getVuln(id) {
  const record = await request(buildUrl(OSV_API, ['v1', 'vulns', id]), { as: 'json' })
  assert.ok(record?.id === id, `advisories: OSV answered for ${show(record?.id)}, not ${id}`)
  assert.ok((record.aliases === undefined || isStrings(record.aliases)) && (record.summary === undefined || isText(record.summary))
    && (record.withdrawn === undefined || typeof record.withdrawn === 'string'), `advisories: malformed OSV record ${id}`)
  // OSV's own `related` may name the record's own CVE: a row's is what `apart` tells, alone.
  const { related: _, ...rest } = record
  return { ...rest, aliases: (record.aliases ?? []).filter(isId) }
}

// The ids GitHub's own record of a GHSA names, found in its advisory database by OSV's `published` and
// `database_specific.github_reviewed`, kept by OSV's `modified`; undefined where GitHub has no such file.
async function aliasesOnGithub(record, cache) {
  const published = PUBLISHED.exec(record.published ?? '')?.groups
  if (!published || typeof record.modified !== 'string') return undefined
  const kept = await readJSON('osv/github-aliases', record.id, cache)
  if (kept?.modified === record.modified && isStrings(kept.aliases)) return kept.aliases
  const reviewed = record.database_specific?.github_reviewed === true ? 'github-reviewed' : 'unreviewed'
  const url = buildUrl(GITHUB_RAW, [...GITHUB_ADVISORIES, reviewed, published.year, published.month, record.id, `${record.id}.json`])
  const github = await request(url, { as: 'json' }).catch(recover(isNotFound, undefined))
  if (github === undefined) return undefined
  assert.ok(github?.id === record.id && (github.aliases === undefined || isStrings(github.aliases)), `advisories: malformed GitHub record of ${record.id}`)
  const aliases = github.aliases ?? []
  await writeJSON('osv/github-aliases', record.id, { modified: record.modified, aliases }, cache)
  return aliases
}

// OSV gives a GHSA the ids of every record it joins it with. Where it names another GHSA, the GHSAs and CVEs
// GitHub's own record doesn't name are `related`, not aliases; other ids (MAL-, PYSEC-...) stay. As OSV has it
// where GitHub has none.
export async function apart(record, cache) {
  if (!isGhsa(record.id) || !record.aliases.some((id) => isGhsa(id))) return record
  const own = await aliasesOnGithub(record, cache)
  if (own === undefined) return record
  const isRelated = (id) => (isGhsa(id) || isCve(id)) && !own.includes(id)
  const related = record.aliases.filter(isRelated)
  return related.length > 0 ? { ...record, aliases: record.aliases.filter((id) => !isRelated(id)), related } : record
}

// An entry names a package as OSV spells it; a Python one or a crate in any
// spelling its registry takes for it, as it was asked. A Drupal module's is of
// `Packagist:https://packages.drupal.org/8`, answered for `Packagist` too.
const NAME_KEYS = { __proto__: null, PyPI: normalName, 'crates.io': crateKey }
export const isEntryOf = (ecosystem, name) => {
  const key = NAME_KEYS[ecosystem] ?? ((each) => each)
  return (entry) => {
    const pkg = entry?.package
    return typeof pkg?.ecosystem === 'string' && `${pkg.ecosystem}:`.startsWith(`${ecosystem}:`) && typeof pkg.name === 'string' && key(pkg.name) === key(name)
  }
}

const entriesOf = (record, ecosystem, name) => (Array.isArray(record.affected) ? record.affected.filter(isEntryOf(ecosystem, name)) : [])

// A record's severity, CVSS score and vector, and CWE ids. Its severity GitHub's word, else the rating of its CVSS 3.x
// vector, else its 4.0 one: RustSec's only severity. Its score only where it has no other vector, which might score
// otherwise.
export function scoresOf(record) {
  const vectors = (Array.isArray(record.severity) ? record.severity : []).filter((entry) => /^CVSS_V\d$/u.test(entry?.type))
  const vector = (vectors.find((entry) => entry.type === 'CVSS_V3') ?? vectors.find((entry) => entry.type === 'CVSS_V4'))?.score
  const score = cvssScore(vector)
  const given = metrics({ severity: record.database_specific?.severity, score: vectors.length === 1 ? score : undefined, vector, cwe: record.database_specific?.cwe_ids })
  const severity = given.severity ?? ratingOf(score)
  return { ...given, ...(severity && { severity }) }
}

export function toAdvisory(ecosystem, name, versions, record, details) {
  const { aliases } = record
  const ghsas = aliases.filter(isGhsa)
  const ghsa = isGhsa(record.id) ? record.id : (ghsas.length === 1 ? ghsas[0] : undefined)
  const entries = entriesOf(record, ecosystem, name)
  const informational = entries[0]?.database_specific?.informational
  const categories = categoriesOf(record, entries)
  return withStatedVector({
    name,
    source: 'osv',
    id: record.id,
    ...(ghsa && { ghsa }),
    url: ghsa ? advisoryUrl(ghsa) : osvPage(record.id),
    aliases,
    ...(record.related && { related: record.related }),
    ...(record.summary && { title: record.summary }),
    ...(details && detailsOf(record.details, record.id)),
    ...scoresOf(record),
    ...rangeOf(ecosystem, entries, versions),
    ...(INFORMATIONAL.has(informational) && { informational }),
    ...(categories.length > 0 && { categories }),
    versions,
  }, record.details)
}

// A record without a severity of its own, as RustSec's with no CVSS vector, takes the worst the GHSAs it is
// one advisory with give, of those OSV answered with: atty's RUSTSEC-2021-0145 is GHSA-g98v-hv3f-hcfr's `LOW`.
function withGhsaSeverity(row, group) {
  if (row.severity !== undefined) return row
  const severity = worst(group.filter((other) => isGhsa(other.id)).map((other) => scoresOf(other).severity))
  return severity === undefined ? row : { ...row, severity }
}

// OSV's batch query answers ids only, each record fetched after and told apart unless `githubAliases` is false.
// Records of one advisory, naming each other as aliases, are one group: each version is reported under its
// first, the rest its aliases. One naming GHSAs told apart, as PYSEC-2024-232 does python-jose's two, is of each's
// group, neither GHSA of the other's; a RUSTSEC- one, which stands for all it names, is still their first.
export async function osvRows({ osv }, asked, { details, cache, githubAliases }) {
  const list = [...asked].flatMap(([name, versions]) => versions.map((version) => ({ name, version })))
  const hits = new Map() // id -> name -> versions, in `list` order
  const found = await idsOf(list.map(({ name, version }) => ({ package: { name, ecosystem: osv }, version })), (j) => `${list[j].name}@${list[j].version}`)
  for (const [j, ids] of found.entries()) {
    const { name, version } = list[j]
    for (const id of ids) {
      const byName = hits.get(id) ?? hits.set(id, new Map()).get(id)
      byName.set(name, (byName.get(name) ?? new Set()).add(version))
    }
  }
  const fetched = (await pool([...hits.keys()], RECORDS_AT_ONCE, getVuln)).filter((record) => !record.withdrawn)
  const records = githubAliases ? await pool(fetched, RECORDS_AT_ONCE, (record) => apart(record, cache)) : fetched
  for (const record of records) {
    for (const [name, versions] of hits.get(record.id)) {
      const entries = entriesOf(record, osv, name)
      for (const version of versions) if (outsideGithubRanges(osv, entries, version)) versions.delete(version)
    }
  }
  const groups = new Map()
  for (const record of records) {
    if (groups.has(record)) continue
    const group = groupOf(record, records)
    for (const member of group) {
      const same = group.filter((other) => !toldApart(member, other))
      groups.set(member, same.length === group.length ? group : groupOf(member, same))
    }
  }
  // The versions each record reports: those no record of its group above it reports. One above may itself leave a
  // version to a GHSA told apart from this record, whose row does not stand for it.
  const own = new Map()
  for (const record of records.toSorted(first)) {
    const above = groups.get(record).filter((other) => own.has(other) && groups.get(other).includes(record))
    own.set(record, new Map([...hits.get(record.id)].map(([name, versions]) => [name, [...versions].filter((version) => !above.some((other) => own.get(other).get(name)?.includes(version)))])))
  }
  const rows = []
  const absorbed = []
  for (const record of records) {
    const group = groups.get(record)
    const aliases = [...new Set([...record.aliases, ...group.map((other) => other.id)])].filter((id) => id !== record.id)
    for (const [name, versions] of hits.get(record.id)) {
      const rest = own.get(record).get(name)
      if (rest.length > 0) rows.push(withGhsaSeverity(toAdvisory(osv, name, rest, { ...record, aliases }, details), group))
      else if (versions.size > 0) absorbed.push(withStatedVector({ id: record.id, name, versions: [...versions], ...scoresOf(record) }, record.details))
    }
  }
  // Records whose versions all went to records above them give those rows their severity, CWE ids and CVSS, or the
  // vector their text states: only theirs report the same versions and name them, every row naming its group.
  return absorbInto(rows, absorbed).sort((a, b) => order(a.name, b.name) || order(a.id, b.id))
}
