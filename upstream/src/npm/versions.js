import assert from 'node:assert/strict'

import { assertArgs, assertion, matches, show } from '../args.js'
import { readJSON, writeJSON } from '../cache.js'
import { NPM_REGISTRY, buildUrl, isNotFound, recover } from '../http.js'
import { clean } from '../semver.js'
import { getDocument } from './registry.js'

const DIR = 'npm/versions' // No expiry: the registry never takes a version twice, nor changes its dist.
// One sha512 and nothing else, as the registry writes it: a sha1, a second
// hash or an option is refused rather than trusted. 64 bytes leave the
// last character before `==` two bits, so only A, Q, g or w is canonical.
const assertIntegrity = assertion('"sha512-" and a base64 sha512', matches(/^sha512-[\dA-Za-z+/]{85}[AQgw]==$/u))

// `{ tarball, integrity }` alone, the tarball the registry's own URL for the version. Each is read once, as the
// object's own, into a copy checked and used from then on: the caller's object can change while a request is
// out, and a field on its prototype is not one it has.
export function checkedDist(method, name, version, dist) {
  assertArgs(method, dist, { tarball: null, integrity: null }, 'dist')
  const [tarball, integrity] = ['tarball', 'integrity'].map((key) => (Object.hasOwn(dist, key) ? dist[key] : undefined))
  assertIntegrity(method, 'dist.integrity', integrity)
  const segments = name.split('/')
  const expected = buildUrl(NPM_REGISTRY, [...segments, '-', `${segments.at(-1)}-${version}.tgz`])
  // An old one keeps the name it was published by: express-3.0.0rc5.tgz is 3.0.0-rc5's, watch@0.3.0.tgz 0.3.0's.
  const base = buildUrl(NPM_REGISTRY, [...segments, '-', segments.at(-1)])
  const published = typeof tarball === 'string' && tarball.startsWith(base) && /^[-@](\d[\dA-Za-z.-]*)\.tgz$/u.exec(tarball.slice(base.length))?.[1]
  assert.ok(tarball === expected || (published && clean(published, { loose: true }) === version), `${method}: dist.tarball must be ${expected}, got ${show(tarball)}`)
  return { tarball, integrity }
}

const distOf = (method, name, version, json) => checkedDist(method, name, version, { tarball: json.dist?.tarball, integrity: json.dist?.integrity })

function keptDist(name, version, json) {
  if (json?.name !== name || json.version !== version) return undefined
  try {
    return distOf('keptDist', name, version, json)
  } catch {
    return undefined
  }
}

// One whose dist is refused is answered all the same.
async function keepDocument(method, name, version, json, cache) {
  assert.ok(json.version === version, `${method}: the registry answered for ${name}@${show(json.version)}, not ${name}@${version}`)
  if (keptDist(name, version, json) !== undefined) await writeJSON(DIR, `${name}@${version}`, json, cache)
  return json
}

// A version's document, kept or fetched, for what is not an integrity: a package's repo, as trusted as the
// cache's repo records. Null where the registry does not have that version (its 404 alone, not a cache failure).
export async function getVersionDocument(method, name, version, cache) {
  const kept = await readJSON(DIR, `${name}@${version}`, cache)
  if (keptDist(name, version, kept) !== undefined) return kept
  const json = await getDocument(method, name, version).catch(recover(isNotFound, null))
  return json && await keepDocument(method, name, version, json, cache)
}

// A cache never supplies a dist, only confirms one.
export function matchingDist(name, version, json, given) {
  const dist = keptDist(name, version, json)
  return dist !== undefined && dist.integrity === given.integrity && dist.tarball === given.tarball ? dist : undefined
}

export async function getVersion(method, name, version, given, cache) {
  if (given !== undefined) {
    const kept = await readJSON(DIR, `${name}@${version}`, cache)
    const dist = matchingDist(name, version, kept, given)
    if (dist) return { dist, json: kept }
  }
  const json = await keepDocument(method, name, version, await getDocument(method, name, version), cache)
  const dist = distOf(method, name, version, json)
  if (given !== undefined) {
    assert.ok(dist.integrity === given.integrity, `${method}: ${name}@${version} is ${dist.integrity} on the registry, not ${given.integrity}`)
    assert.ok(dist.tarball === given.tarball, `${method}: ${name}@${version} is at ${dist.tarball} on the registry, not ${given.tarball}`)
  }
  return { dist, json }
}
