import assert from 'node:assert/strict'

import { isGhsa, isRepo, isStrings, matches, show } from '../args.js'
import { readRecord, writeRecord } from '../cache.js'
import { pool } from '../pool.js'
import { intersects, satisfies, valid, validRange } from '../semver.js'

export const order = (a, b) => (a > b) - (a < b)
// An id as OSV and ruby-advisory-db write one.
export const isId = matches(/^(?=.{1,128}$)[A-Z][\dA-Z]*(?:-[\dA-Za-z]+)+$/u)
export const isCve = matches(/^CVE-\d{4}-\d{4,}$/u)
export const isUrl = (text) => /^https?:$/u.test(URL.parse(text)?.protocol)

export function advisoryUrl(ghsa, repo) {
  assert.ok(isGhsa(ghsa) && (repo === undefined || isRepo(repo)), `advisories: no GitHub advisory page for ${show(ghsa)} on ${show(repo)}`)
  return repo === undefined ? `https://github.com/advisories/${ghsa}` : `https://github.com/${repo}/security/advisories/${ghsa}`
}

// As `npm audit` matches: a prerelease is in a range around it.
const SEMVER = { includePrerelease: true, loose: true }

export const inRange = (version, range) => satisfies(version, range, SEMVER)

// A version semver can't read may be in any range.
export const mayBeInRange = (version, range) => valid(version) === null || inRange(version, range)

export const overlap = (a, b) => validRange(a, SEMVER) !== null && intersects(a, b, SEMVER)

// One set with no upper bound, as `>= 0` and `*` are.
const HIGHEST = `${Number.MAX_SAFE_INTEGER}.${Number.MAX_SAFE_INTEGER}.${Number.MAX_SAFE_INTEGER}`
export const isOpenAbove = (range) => !range.includes('|') && inRange(HIGHEST, range)

// A range or version semver can't read covers every version: a missed
// advisory is worse than a spare one.
export const covered = (asked, range, covers = mayBeInRange) => (validRange(range, SEMVER) === null ? [...asked] : asked.filter((version) => covers(version, range)))

// The same by an ecosystem's own readRange, undefined for a range it can't
// read, each version tested as `of` reads it.
export const coveredBy = (readRange, of = (version) => version) => (asked, range) => {
  const test = readRange(range)
  return test === undefined ? [...asked] : asked.filter((version) => test(of(version)))
}

// GitHub's `>= 1.0.0, < 1.2.6` is npm's without the commas.
export const npmRange = (range) => range.replaceAll(',', ' ')

export const isText = (value) => typeof value === 'string' && value.isWellFormed()

export function detailsOf(text, id) {
  if (text == null || text === '') return {}
  assert.ok(isText(text), `advisories: malformed details in ${id}`)
  return { details: text }
}

// MAL- records, CWE-506 (how GitHub files malware), or "malware" in the
// title (@solana/web3.js's GHSA-jcxm-7wvp-g6p5 has only CWE-200).
export const isMalware = ({ id, aliases, cwe, title }) => [id, ...aliases].some((each) => each.startsWith('MAL-')) || cwe.includes('CWE-506') || /\bmalware\b/iu.test(title ?? '')

export const SEVERITIES = ['critical', 'high', 'moderate', 'low', 'info']
// CVSS 4.0's `U` is a word: `U:Amber`.
export const isCvssVector = matches(/^CVSS:[34]\.\d(?:\/[A-Z]{1,4}:(?:[A-Z]{1,2}|[A-Z][a-z]{2,4}))+$/u)
const isCwe = matches(/^CWE-\d{1,6}$/u)

// The worst of some severities, undefined for none.
export const worst = (severities) => SEVERITIES.find((word) => severities.includes(word))

// The CVSS score and vector of each row a row has absorbed, its own first, kept on it until advisories() answers:
// a row absorbed in a later pass, a repository's after OSV's, is weighed against them all.
export const CVSS_TAKEN = Symbol('CVSS taken')
const cvssPair = ({ cvss, cvssVector }) => ({ cvss, cvssVector })

// Of the CVSS scores and vectors of a row and those it absorbed, its own first, the pair one of them gives, else the
// one of the two one gives. A score beside a vector no source gave it with may be of another vector, so where any
// two give different ones, the row's own stand.
function cvssOf(pairs) {
  if (['cvss', 'cvssVector'].some((key) => new Set(pairs.map((each) => each[key]).filter((value) => value !== undefined)).size > 1)) return pairs[0]
  return pairs.find((each) => each.cvss !== undefined && each.cvssVector !== undefined) ?? pairs.find((each) => each.cvss !== undefined || each.cvssVector !== undefined) ?? pairs[0]
}

// A row that took every version other rows of its advisory report takes the worst severity, every CWE id, a CVSS
// score and vector as cvssOf does, the vector a text of theirs states (`dosOnly`'s), and the date its GHSA's
// repository published it.
function absorb(row, others) {
  const severity = worst([row.severity, ...others.map((other) => other.severity)])
  const taken = [...(row[CVSS_TAKEN] ?? [cvssPair(row)]), ...others.map(cvssPair)]
  const { cvss, cvssVector } = cvssOf(taken)
  const statedVector = row.statedVector ?? others.find((other) => other.statedVector !== undefined)?.statedVector
  const published = row.published ?? others.find((other) => other.id === row.ghsa && other.published !== undefined)?.published
  const joined = { ...row, ...(severity && { severity }), cwe: [...new Set([row, ...others].flatMap((each) => each.cwe))], [CVSS_TAKEN]: taken }
  delete joined.cvss
  delete joined.cvssVector
  return { ...joined, ...(cvss !== undefined && { cvss }), ...(cvssVector !== undefined && { cvssVector }), ...(statedVector !== undefined && { statedVector }), ...(published !== undefined && { published }) }
}

// Each row with those of `absorbed` that report its id, GHSA or an alias for a version it reports.
export const absorbInto = (rows, absorbed) => rows.map((row) => {
  const others = absorbed.filter((other) => other.name === row.name && [row.id, row.ghsa, ...row.aliases].includes(other.id) && other.versions.some((version) => row.versions.includes(version)))
  return others.length > 0 ? absorb(row, others) : row
})

// Each field only in its documented shape: GitHub's `medium` is `moderate`,
// and npm's unscored 0 no score.
export function metrics({ severity, score, vector, cwe }) {
  const word = typeof severity === 'string' ? severity.toLowerCase().replace(/^medium$/u, 'moderate') : undefined
  return {
    ...(SEVERITIES.includes(word) && { severity: word }),
    ...(typeof score === 'number' && score > 0 && score <= 10 && { cvss: score }),
    ...(isCvssVector(vector) && { cvssVector: vector }),
    cwe: isStrings(cwe) ? cwe.filter(isCwe) : [],
  }
}

// Only public ones are kept: one not public is asked again each time, so one made public is asked of OSV at once.
export async function publicOnly(asked, cache, { dir, atOnce, serves, key = (name) => name }) {
  const names = [...asked.keys()]
  const kept = await pool(names, atOnce, (name) => readRecord(dir, key(name), cache))
  const serving = new Set(names.filter((name, i) => kept[i]?.public === true))
  const missing = names.filter((name) => !serving.has(name))
  const found = await pool(missing, atOnce, serves)
  const added = missing.filter((name, i) => found[i])
  await pool(added, atOnce, (name) => writeRecord(dir, key(name), { public: true }, cache))
  for (const name of added) serving.add(name)
  return new Map([...asked].filter(([name]) => serving.has(name)))
}
