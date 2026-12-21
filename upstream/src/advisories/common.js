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
const isCvssVector = matches(/^CVSS:[34]\.\d(?:\/[A-Z]{1,4}:[A-Z]{1,2})+$/u)
const isCwe = matches(/^CWE-\d{1,6}$/u)

// CVSS 3.x's base metrics, each value's weight.
const IMPACT = { H: 0.56, L: 0.22, N: 0 }
const WEIGHTS = {
  AV: { N: 0.85, A: 0.62, L: 0.55, P: 0.2 },
  AC: { L: 0.77, H: 0.44 },
  PR: { N: 0.85, L: 0.62, H: 0.27 },
  UI: { N: 0.85, R: 0.62 },
  S: { U: 0, C: 1 },
  C: IMPACT,
  I: IMPACT,
  A: IMPACT,
}
// A privilege required weighs more where the scope changes.
const PR_CHANGED = { N: 0.85, L: 0.68, H: 0.5 }

// Up to a tenth, as CVSS 3.1 rounds, past floating point's error.
function roundUp(value) {
  const whole = Math.round(value * 100_000)
  return whole % 10_000 === 0 ? whole / 100_000 : (Math.floor(whole / 10_000) + 1) / 10
}

// A CVSS 3.0 or 3.1 vector's base score, as its specification computes it, with each base metric once and no
// metric twice; undefined for any other. Temporal and environmental metrics don't change the base score.
export function cvss3Score(vector) {
  if (!isCvssVector(vector) || !/^CVSS:3\.[01]\//u.test(vector)) return undefined
  const given = new Map()
  for (const [key, value] of vector.split('/').slice(1).map((part) => part.split(':'))) {
    if (given.has(key)) return undefined
    given.set(key, value)
  }
  if (!Object.keys(WEIGHTS).every((key) => Object.hasOwn(WEIGHTS[key], given.get(key)))) return undefined
  const [av, ac, pr, ui, scope, c, i, a] = Object.keys(WEIGHTS).map((key) => WEIGHTS[key][given.get(key)])
  const changed = scope === 1
  const iss = 1 - (1 - c) * (1 - i) * (1 - a)
  const impact = changed ? 7.52 * (iss - 0.029) - 3.25 * (iss - 0.02) ** 15 : 6.42 * iss
  if (impact <= 0) return 0
  const exploitability = 8.22 * av * ac * (changed ? PR_CHANGED[given.get('PR')] : pr) * ui
  return roundUp(Math.min((changed ? 1.08 : 1) * (impact + exploitability), 10))
}

// A score's rating, as CVSS 3.x and 4.0 name it, CVSS's `medium` being `moderate`; a score of 0, `none`, has none.
export const ratingOf = (score) => {
  if (typeof score !== 'number' || !(score > 0 && score <= 10)) return undefined
  return score < 4 ? 'low' : (score < 7 ? 'moderate' : (score < 9 ? 'high' : 'critical'))
}

// The worst of some severities, undefined for none.
export const worst = (severities) => severities.filter((word) => word !== undefined).toSorted((a, b) => SEVERITIES.indexOf(a) - SEVERITIES.indexOf(b))[0]

// A row that took every version another row of its advisory reports takes the worse severity and its CWE ids.
export function absorb(row, other) {
  const severity = worst([row.severity, other.severity])
  return { ...row, ...(severity && { severity }), cwe: [...new Set([...row.cwe, ...other.cwe])] }
}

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
