import assert from 'node:assert/strict'

import { allows, normalize } from '@preventive/lockfile/composer-semver.js'

import { assertCrateName, assertCrateVersion, assertGemName, assertGemVersion, assertion, isGhsa, isRepo, isStrings, matches, show } from '../args.js'
import { readJSON, writeJSON } from '../cache.js'
import { GITHUB_RAW, OSV_API, OSV_EXPORTS, buildUrl, isNotFound, recover, request } from '../http.js'
import { chunks, pool } from '../pool.js'
import { assertPypiName, assertPypiVersion, compareVersions as comparePypiVersions, isVersion as isPypiVersion, normalName, readRange as readPypiRange } from '../pypi/version.js'
import { compareVersions as compareGemVersions, isVersion as isGemVersion, readRange as readGemRange } from '../rubygems/version.js'
import { compareVersions as compareSemver, isExactVersion } from '../semver.js'
import { advisoryUrl, detailsOf, inRange, isText, metrics, order } from './common.js'
import { bySemver, withRepositories } from './github.js'
import { boundGemRange, boundPypiRange } from './patched.js'
import { packagistRows } from './packagist.js'
import { composerRepos, crateRepos, gemRepos, pypiRepos } from './repos.js'
import { rubysecRows, sameIds } from './rubysec.js'

const QUERY_URL = buildUrl(OSV_API, ['v1', 'querybatch'])
const QUERIES_PER_REQUEST = 1000
export const RECORDS_AT_ONCE = 8
const isOsvId = matches(/^(?=.{1,128}$)[A-Z][\dA-Z]*(?:-[\dA-Za-z]+)+$/u)
// An id that is only another's alias (PKSA-...) has no page of its own.
const osvPage = (id) => `https://osv.dev/vulnerability/${id}`
const INFORMATIONAL = new Set(['unmaintained', 'unsound', 'notice'])
// Of one advisory's records, which a version is reported under: RustSec's
// (what `cargo audit` reads), then the GHSA, then by id.
const rank = (id) => (id.startsWith('RUSTSEC-') ? 0 : (isGhsa(id) ? 1 : 2))
const first = (a, b) => rank(a.id) - rank(b.id) || order(a.id, b.id)
const named = (a, b) => a.aliases.includes(b.id) || b.aliases.includes(a.id)
const isCve = matches(/^CVE-\d{4}-\d{4,}$/u)
// GitHub's advisory database, its records by whether GitHub reviewed them,
// then the year and month each was published:
// advisories/github-reviewed/2026/03/GHSA-37ch-88jc-xwx2/GHSA-37ch-88jc-xwx2.json.
const GITHUB_ADVISORIES = ['github', 'advisory-database', 'main', 'advisories']
const PUBLISHED = /^(?<year>\d{4})-(?<month>\d{2})-\d{2}T/u

export const CARGO = {
  osv: 'crates.io',
  github: 'rust',
  lookUp: crateRepos,
  assertName: assertCrateName,
  assertVersion: assertCrateVersion,
  advisories: (asked, options) => osvAdvisories(CARGO, asked, options),
}
// OSV, and Packagist's own, which has the FriendsOfPHP advisories OSV lacks.
export const COMPOSER = {
  osv: 'Packagist',
  github: 'composer',
  lookUp: composerRepos,
  assertName: assertion('a Composer package name', matches(/^(?=.{3,256}$)[a-z\d](?:[_.-]?[a-z\d]+)*\/[a-z\d](?:(?:[_.]|-{1,2})?[a-z\d]+)*$/u)),
  assertVersion: assertion('a Composer release version', matches(/^(?=.{1,64}$)v?\d+(?:\.\d+){0,3}(?:[._-]?(?:stable|beta|b|RC|alpha|a|patch|pl|p)(?:[.-]?\d+)*)?$/iu)),
  // What semver can't read (1.2.3.4, 1.0.0-p1) is covered by every range.
  versionsIn: bySemver((version, range) => {
    const plain = version.replace(/^v/iu, '')
    return !isExactVersion(plain) || inRange(plain, range)
  }),
  advisories: async (asked, options) => {
    const [osv, packagist] = await Promise.all([osvRows(COMPOSER, asked, options), packagistRows(asked)])
    return await withRepositories([...osv, ...sameIds(packagist, osv)], asked, options, COMPOSER)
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
  versionsIn: (asked, range) => {
    const test = readGemRange(range)
    return test === undefined ? [...asked] : asked.filter(test)
  },
  advisories: async (asked, options) => {
    const [osv, rubysec] = await Promise.all([osvRows(GEM, asked, options), options.github ? rubysecRows(options.github, asked, options) : []])
    return await withRepositories([...osv, ...sameIds(rubysec, osv)], asked, options, GEM)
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

// Each package name OSV has in `ecosystem`: from its list of records, each
// record read again only once it is modified.
async function osvNames(ecosystem, cache) {
  const kept = await readJSON('osv/names', ecosystem, cache)
  const records = isKept(kept) ? kept.records : {}
  const age = isKept(kept) ? Date.now() - kept.at : Number.NaN
  if (!(age >= 0 && age <= NAMES_TTL_MS)) {
    const list = (await request(buildUrl(OSV_EXPORTS, [ecosystem, 'modified_id.csv']), { as: 'text' })).split('\n').filter(Boolean).map((line) => LISTED.exec(line)?.groups)
    assert.ok(list.every((entry) => entry && isOsvId(entry.id)), `advisories: malformed list of OSV's ${ecosystem} records`)
    const changed = list.filter(({ id, modified }) => records[id]?.modified !== modified)
    const read = new Map((await pool(changed.map(({ id }) => id), RECORDS_AT_ONCE, getVuln)).map((record) => [record.id, namesIn(record, ecosystem)]))
    const fresh = Object.fromEntries(list.map(({ id, modified }) => [id, { modified, names: read.get(id) ?? records[id].names }]))
    await writeJSON('osv/names', ecosystem, { at: Date.now(), records: fresh }, cache)
    return Object.values(fresh).flatMap(({ names }) => names)
  }
  return Object.values(records).flatMap(({ names }) => names)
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
    // OSV matches a Swift package only as it spells it, case and all.
    const spelling = new Map((await osvNames('SwiftURL', options.cache)).map((name) => [name.toLowerCase(), name]))
    const osvName = (name) => spelling.get(name.toLowerCase()) ?? name
    const askedAs = new Map([...asked.keys()].map((name) => [osvName(name), name]))
    const rows = await osvRows(SWIFT, new Map([...asked].map(([name, versions]) => [osvName(name), versions])), options)
    return await withRepositories(rows.map((row) => ({ ...row, name: askedAs.get(row.name) })), asked, options, SWIFT)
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
  versionsIn: (asked, range) => {
    const test = readPypiRange(range)
    return test === undefined ? [...asked] : asked.filter(test)
  },
  advisories: (asked, options) => osvAdvisories(PYPI, asked, options),
}

// The ids OSV answers each query with, a thousand queries a request.
async function idsOf(queries, what) {
  const ids = []
  for (const chunk of chunks(queries, QUERIES_PER_REQUEST)) {
    const answer = await request(QUERY_URL, { method: 'POST', body: { queries: chunk }, as: 'json' })
    assert.ok(Array.isArray(answer?.results) && answer.results.length === chunk.length, 'advisories: expected one OSV result per query')
    for (const result of answer.results) {
      const vulns = result?.vulns ?? []
      assert.ok(result && result.next_page_token === undefined && Array.isArray(vulns) && vulns.every((vuln) => isOsvId(vuln?.id)), `advisories: malformed OSV result for ${what(ids.length)}`)
      ids.push(vulns.map(({ id }) => id))
    }
  }
  return ids
}

// Every record OSV has of each name, for an ecosystem whose versions it
// can't match: [{ record, names }], withdrawn ones left out.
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
  return { ...record, aliases: (record.aliases ?? []).filter(isOsvId) }
}

// The ids GitHub's own record of a GHSA names, as its advisory database
// keeps it, where OSV's record of it says where that is (`published`,
// `database_specific.github_reviewed`): kept by the record's `modified`;
// undefined where GitHub has no such file.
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

// A GHSA's record as OSV tells it, its ids those of every record OSV joins
// it with: another GHSA's among them, and that one's CVE, as
// GHSA-37ch-88jc-xwx2 (CVE-2026-4867 on GitHub) has GHSA-9wv6-86v2-598j's
// CVE-2024-45296. Where it names another GHSA, the GHSAs and CVEs GitHub's
// own record of it doesn't name are those it is `related` to, not its
// aliases; any other id (MAL-, PYSEC-...) stays one. As OSV tells it where
// GitHub has no record of it.
async function apart(record, cache) {
  if (!isGhsa(record.id) || !record.aliases.some((id) => isGhsa(id))) return record
  const own = await aliasesOnGithub(record, cache)
  if (own === undefined) return record
  const isRelated = (id) => (isGhsa(id) || isCve(id)) && !own.includes(id)
  const related = record.aliases.filter(isRelated)
  return related.length > 0 ? { ...record, aliases: record.aliases.filter((id) => !isRelated(id)), related } : record
}

// Whether a version is `>=`, `<` or `<=` a bound, as an ecosystem orders
// them; undefined where it can't read either.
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

// A SEMVER or ECOSYSTEM range's intervals, event by event: from the first
// `introduced` to the next `fixed` (out) or `last_affected` (in), else on.
// A GIT range is of commits, not versions.
function intervalsIn(range) {
  if (!['SEMVER', 'ECOSYSTEM'].includes(range?.type) || !Array.isArray(range.events)) return []
  const intervals = []
  let from
  for (const event of range.events) {
    if (from === undefined) {
      if (isBound(event?.introduced)) from = event.introduced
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

const intervalsOf = (entries) => entries.flatMap((entry) => (Array.isArray(entry.ranges) ? entry.ranges.flatMap(intervalsIn) : []))

// As GitHub writes a range, `>= 1.0.0, < 1.2.6`; `0` is the first version.
const written = ({ from, end }) => (end === undefined ? `>= ${from}` : [...(from === '0' ? [] : [`>= ${from}`]), end.join(' ')].join(', '))

// Whether an interval may hold a version: it does where its order can't
// tell.
function mayHold(ecosystem, version, { type, from, end }) {
  const meets = type === 'SEMVER' ? semverMeets : ORDERS[ecosystem]
  if (meets === undefined) return true
  return (from === '0' || meets(version, '>=', from) !== false) && (end === undefined || meets(version, ...end) !== false)
}

// OSV's ranges of a package, those holding one of the versions it reports,
// else all of them.
function rangeOf(ecosystem, entries, versions) {
  const intervals = intervalsOf(entries)
  const holding = intervals.filter((interval) => versions.some((version) => mayHold(ecosystem, version, interval)))
  const ranges = [...new Set((holding.length > 0 ? holding : intervals).map(written))]
  return ranges.length > 0 ? { range: ranges.join(' || ') } : {}
}

// An entry names a package as OSV spells it; a Python one in any spelling
// PEP 503 normalizes alike, as it was asked.
const NAME_KEYS = { __proto__: null, PyPI: normalName }
const names = (ecosystem, name) => {
  const key = NAME_KEYS[ecosystem] ?? ((each) => each)
  return (entry) => entry?.package?.ecosystem === ecosystem && typeof entry.package.name === 'string' && key(entry.package.name) === key(name)
}

export function toAdvisory(ecosystem, name, versions, record, details) {
  const { aliases } = record
  const ghsas = aliases.filter(isGhsa)
  const ghsa = isGhsa(record.id) ? record.id : (ghsas.length === 1 ? ghsas[0] : undefined)
  const vector = record.severity?.find?.((entry) => /^CVSS_V[34]$/u.test(entry?.type))?.score
  const entries = Array.isArray(record.affected) ? record.affected.filter(names(ecosystem, name)) : []
  const informational = entries[0]?.database_specific?.informational
  return {
    name,
    source: 'osv',
    id: record.id,
    ...(ghsa && { ghsa }),
    url: ghsa ? advisoryUrl(ghsa) : osvPage(record.id),
    aliases,
    ...(record.related && { related: record.related }),
    ...(record.summary && { title: record.summary }),
    ...(details && detailsOf(record.details, record.id)),
    ...metrics({ severity: record.database_specific?.severity, vector, cwe: record.database_specific?.cwe_ids }),
    ...rangeOf(ecosystem, entries, versions),
    ...(INFORMATIONAL.has(informational) && { informational }),
    versions,
  }
}

// OSV's batch query answers ids only, each record fetched after, a GHSA's
// told apart from those OSV joins it with (apart) unless `githubAliases` is
// false. Records of one advisory, naming each other as aliases, are one
// group: each version is reported under its first, the rest its aliases.
export async function osvRows({ osv }, asked, { details, cache, githubAliases = true }) {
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
  const groups = new Map()
  for (const record of records) {
    if (groups.has(record)) continue
    const group = [record]
    for (const member of group) group.push(...records.filter((other) => !group.includes(other) && named(member, other)))
    for (const member of group) groups.set(member, group)
  }
  const rows = []
  for (const record of records) {
    const group = groups.get(record)
    const above = group.filter((other) => first(other, record) < 0)
    const aliases = [...new Set([...record.aliases, ...group.map((other) => other.id)])].filter((id) => id !== record.id)
    for (const [name, versions] of hits.get(record.id)) {
      const rest = [...versions].filter((version) => !above.some((other) => hits.get(other.id).get(name)?.has(version)))
      if (rest.length > 0) rows.push(toAdvisory(osv, name, rest, { ...record, aliases }, details))
    }
  }
  rows.sort((a, b) => order(a.name, b.name) || order(a.id, b.id))
  return rows
}

async function osvAdvisories(ecosystem, asked, options) {
  return await withRepositories(await osvRows(ecosystem, asked, options), asked, options, ecosystem)
}
