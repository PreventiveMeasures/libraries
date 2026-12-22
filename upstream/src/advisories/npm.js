import assert from 'node:assert/strict'

import { assertPackageName, assertPackageVersion, isGhsa, isStrings, show } from '../args.js'
import { NPM_REGISTRY, answersHead, buildUrl, isNotFound, recover, request } from '../http.js'
import { chunks, pool } from '../pool.js'
import { compareVersions } from '../semver.js'
import { advisoryUrl, covered, detailsOf, githubPublished, isText, metrics, publicOnly } from './common.js'
import { withStatedVector } from './dos-only.js'
import { RECORDS_AT_ONCE, apart, getVuln, osvRows, scoresOf } from './osv.js'
import { npmRepos } from './repos.js'

const BULK_URL = buildUrl(NPM_REGISTRY, ['-', 'npm', 'v1', 'security', 'advisories', 'bulk'])
const NAMES_PER_REQUEST = 250
const GHSA_PAGE = 'https://github.com/advisories/'
// Each a small document, answered in about a tenth of a second.
const NAMES_AT_ONCE = 32

const isRow = (row) => row && typeof row === 'object' && Number.isSafeInteger(row.id)
  && ['url', 'severity', 'vulnerable_versions'].every((key) => typeof row[key] === 'string') && isText(row.title)
  && (row.cwe === undefined || isStrings(row.cwe))

function fromRegistry(name, row, asked) {
  const tail = row.url.startsWith(GHSA_PAGE) ? row.url.slice(GHSA_PAGE.length) : ''
  const ghsa = isGhsa(tail) ? tail : undefined
  return {
    name,
    source: 'registry',
    id: ghsa ?? `npm:${row.id}`,
    ...(ghsa && { ghsa, url: advisoryUrl(ghsa) }),
    aliases: [],
    title: row.title,
    ...metrics({ severity: row.severity, score: row.cvss?.score, vector: row.cvss?.vectorString, cwe: row.cwe }),
    range: row.vulnerable_versions,
    versions: covered(asked, row.vulnerable_versions),
  }
}

async function registryAdvisories(asked) {
  const names = [...asked.keys()]
  const advisories = []
  for (const chunk of chunks(names, NAMES_PER_REQUEST)) {
    const body = Object.fromEntries(chunk.map((name) => [name, asked.get(name)]))
    const answer = await request(BULK_URL, { method: 'POST', body, as: 'json' })
    assert.ok(answer && typeof answer === 'object' && !Array.isArray(answer), 'advisories: expected an object from the registry')
    for (const name of Object.keys(answer)) assert.ok(Object.hasOwn(body, name), `advisories: the registry answered for ${show(name)}, which was not asked`)
    for (const name of chunk) {
      const rows = Object.hasOwn(answer, name) ? answer[name] : []
      assert.ok(Array.isArray(rows) && rows.every(isRow), `advisories: malformed advisories for ${name}`)
      advisories.push(...rows.map((row) => fromRegistry(name, row, asked.get(name))))
    }
  }
  return advisories
}

// The registry gives no vector of an advisory scored in CVSS 4.0 alone (a
// score of 0, `vectorString: null`): where OSV's record of it is read
// anyway, a row the registry left without one takes the record's, with the
// score OSV's row gives it, or else the one its text states (`dosOnly`'s).
function scoredBy(row, { cvss, cvssVector, statedVector } = {}) {
  if (row.cvssVector !== undefined) return row
  if (cvssVector !== undefined) return { ...row, cvssVector, ...(cvss !== undefined && { cvss }) }
  return statedVector === undefined ? row : { ...row, statedVector }
}

// A registry row with the ids of OSV's record of its advisory: the
// record's own and its aliases, and those it is related to (osv.js apart).
function idsFrom(row, record) {
  const aliases = [...new Set([...row.aliases, record.id, ...record.aliases])].filter((id) => id !== row.id)
  const related = [...new Set([...row.related ?? [], ...record.related ?? []])].filter((id) => id !== row.id && !aliases.includes(id))
  return { ...row, aliases, ...(related.length > 0 && { related }) }
}

// The registry's rows carry no text, and no id but their GHSA: each GHSA's
// are OSV's record of it, asked once, unless `osv` already read it, its ids
// told apart as there.
async function withDetails(rows, { cache, githubAliases }) {
  const asks = (row) => row.source === 'registry' && row.details === undefined
  const ghsas = [...new Set(rows.filter((row) => asks(row) && row.ghsa && row.versions.length > 0).map((row) => row.ghsa))]
  const records = await pool(ghsas, RECORDS_AT_ONCE, async (ghsa) => {
    const record = await getVuln(ghsa).catch(recover(isNotFound, undefined))
    return record !== undefined && githubAliases ? await apart(record, cache) : record
  })
  const read = new Map(ghsas.map((ghsa, i) => [ghsa, records[i]]))
  return rows.map((row) => {
    if (!asks(row)) return row
    const record = read.get(row.ghsa)
    const published = record && githubPublished(record)
    const told = { ...row, ...(published && { published }), ...detailsOf(record?.details, row.ghsa) }
    return record === undefined ? told : withStatedVector(scoredBy(idsFrom(told, record), scoresOf(record)), record.details)
  })
}

// With `osv`, OSV's records too, malware's among them. A version a registry
// row reports under the same advisory is left to that row, which takes the
// record's ids as aliases, and those it is related to (osv.js apart), and
// its vector and score where the registry gave none, as `scoredBy`.
function withOsv(registry, osv) {
  const rows = registry.map((row) => ({ ...row }))
  const added = []
  for (const record of osv) {
    const ids = new Set([record.id, ...record.aliases])
    const same = rows.filter((row) => row.name === record.name && ids.has(row.id) && row.versions.some((version) => record.versions.includes(version)))
    for (const row of same) {
      Object.assign(row, idsFrom(row, record))
      if (record.id === row.id && record.details !== undefined) row.details = record.details
      if (record.id === row.id && record.published !== undefined) row.published = record.published
      if (record.id === row.id) Object.assign(row, scoredBy(row, record))
    }
    const versions = record.versions.filter((version) => !same.some((row) => row.versions.includes(version)))
    if (versions.length > 0) added.push({ ...record, versions })
  }
  return [...rows, ...added]
}

// Whether npm serves `name` without a token: its latest version's document,
// else (no `latest` tag) a HEAD of the package's; anything but 200 is
// private, as in triage. That order, as the HEAD is often slow.
async function servesAnyone(name) {
  try {
    const json = await request(buildUrl(NPM_REGISTRY, [...name.split('/'), 'latest']), { as: 'json' })
    return json?.name === name
  } catch (err) {
    if (!isNotFound(err)) return false
  }
  try {
    return await answersHead(buildUrl(NPM_REGISTRY, name.split('/')))
  } catch {
    return false
  }
}

// No request to OSV names a private package. The name decides, not the
// version: npm takes down malicious versions but keeps their name.
async function osvOfPublic(asked, options) {
  const told = await publicOnly(asked, options.cache, { dir: 'npm/public', atOnce: NAMES_AT_ONCE, serves: servesAnyone })
  return told.size > 0 ? await osvRows({ osv: 'npm' }, told, options) : []
}

export const NPM = {
  github: 'npm',
  lookUp: npmRepos,
  assertName: assertPackageName,
  assertVersion: assertPackageVersion,
  compare: compareVersions,
  advisories: async (asked, options) => {
    const [registry, osv] = await Promise.all([registryAdvisories(asked), options.osv ? osvOfPublic(asked, options) : []])
    const rows = withOsv(registry, osv)
    return options.details ? await withDetails(rows, options) : rows
  },
}
