import assert from 'node:assert/strict'

import { allows, normalize, parseConstraints } from '@preventive/lockfile/composer-semver.js'

import { isGhsa, isStrings, matches, show } from '../args.js'
import { PACKAGIST, request } from '../http.js'
import { chunks } from '../pool.js'
import { advisoryUrl, coveredBy, isCve, isText, isUrl, metrics } from './common.js'

// What `composer audit` reads. Its `/` is needed: without it, a 404.
const ADVISORIES_URL = `${PACKAGIST}/api/security-advisories/`
// POSTed, as a name can be 256 characters.
const NAMES_PER_REQUEST = 100
const isPksa = matches(/^PKSA(?:-[\da-z]{4}){3}$/u)

const isAdvisory = (advisory, name) => advisory && typeof advisory === 'object' && isPksa(advisory.advisoryId) && advisory.packageName === name
  && isText(advisory.title) && typeof advisory.affectedVersions === 'string'
  && [advisory.cve, advisory.link, advisory.severity].every((value) => value == null || typeof value === 'string')
  && Array.isArray(advisory.sources) && isStrings(advisory.sources.map((source) => source?.remoteId))

function ghsaOf({ sources, link }) {
  const ghsas = new Set([...sources.map((source) => source.remoteId), /\/(GHSA[\w-]+)$/u.exec(link ?? '')?.[1]].filter(isGhsa))
  return ghsas.size === 1 ? [...ghsas][0] : undefined
}

// As `composer audit` matches. A constraint or version Composer can't read
// is covered: a missed advisory is worse than a spare one.
const versionsIn = coveredBy((constraints) => {
  const parsed = parseConstraints(constraints)
  return parsed && ((normal) => normal === undefined || allows(parsed, normal))
}, normalize)

// Here a pre-release is in a range around it, where Composer's `<1.2.0` ends before 1.2.0's and its `>=1.2.0` starts
// with them: `1.2.0-stable` does neither. Its `>=1.2` starts with them as semver's does, so stays.
const BOUND = /(<\s*v?\d+(?:\.\d+)*|>=\s*v?\d+(?:\.\d+){2})(?=[\s,|]|$)/giu
const constraintOf = (range) => range.replaceAll(BOUND, '$1-stable')
export const parseRange = (range) => parseConstraints(constraintOf(range))
export const versionsInRange = (asked, range) => versionsIn(asked, constraintOf(range))

function toRow(name, advisory, asked) {
  const ghsa = ghsaOf(advisory)
  const id = ghsa ?? advisory.advisoryId
  const url = isUrl(advisory.link) ? advisory.link : (ghsa && advisoryUrl(ghsa))
  return {
    name,
    source: 'packagist',
    id,
    ...(ghsa && { ghsa }),
    ...(url && { url }),
    aliases: [advisory.advisoryId, advisory.cve].filter((other) => (isPksa(other) || isCve(other)) && other !== id),
    title: advisory.title,
    ...metrics({ severity: advisory.severity }),
    range: advisory.affectedVersions,
    versions: versionsIn(asked, advisory.affectedVersions),
  }
}

// An answer of none is PHP's empty array, `[]`.
export async function packagistRows(asked) {
  const rows = []
  for (const chunk of chunks([...asked.keys()], NAMES_PER_REQUEST)) {
    const body = new TextEncoder().encode(new URLSearchParams(chunk.map((name) => ['packages[]', name])).toString())
    const answer = await request(ADVISORIES_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body, as: 'json' })
    const found = Array.isArray(answer?.advisories) && answer.advisories.length === 0 ? {} : answer?.advisories
    assert.ok(found && typeof found === 'object' && !Array.isArray(found), 'advisories: expected an object of advisories from Packagist')
    for (const name of Object.keys(found)) assert.ok(chunk.includes(name), `advisories: Packagist answered for ${show(name)}, which was not asked`)
    for (const name of chunk) {
      const list = Object.hasOwn(found, name) ? found[name] : []
      assert.ok(Array.isArray(list) && list.every((advisory) => isAdvisory(advisory, name)), `advisories: malformed advisories from Packagist for ${name}`)
      rows.push(...list.map((advisory) => toRow(name, advisory, asked.get(name))))
    }
  }
  return rows
}
