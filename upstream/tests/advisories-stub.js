// Shared by the advisories tests: a stubbed fetch, the answers OSV and
// GitHub give it, and what a test asks of the requests made.

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createClient } from '../github.js'
import { setCacheDir } from '../npm.js'

export const BULK = 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk'
export const BATCH = 'https://api.osv.dev/v1/querybatch'
export const VULN = 'https://api.osv.dev/v1/vulns/'
export const ACTIONS_LIST = 'https://osv-vulnerabilities.storage.googleapis.com/GitHub%20Actions/modified_id.csv'
export const PACKAGIST = 'https://packagist.org/api/security-advisories/'
export const GITHUB_API = 'https://api.github.com/'
export const listing = (repo) => `${GITHUB_API}repos/${repo}/security-advisories?state=published&per_page=100`

export const github = createClient({ token: 'test-token' })

const realFetch = globalThis.fetch
export const restoreFetch = () => {
  globalThis.fetch = realFetch
}

// Answers each request with the first answer any of `sources` has for it,
// a Response as is, an Error by failing, anything else as JSON, and refuses
// one that none has. `calls` is every request, its JSON body parsed.
export function stubFetch(...sources) {
  const calls = []
  globalThis.fetch = (url, { method = 'GET', headers, redirect, body } = {}) => {
    const call = { url: String(url), method, headers, redirect, body: typeof body === 'string' ? JSON.parse(body) : body, at: Date.now() }
    calls.push(call)
    for (const source of sources) {
      const answer = source(call)
      if (answer instanceof Error) return Promise.reject(answer)
      if (answer !== undefined) return Promise.resolve(answer instanceof Response ? answer : Response.json(answer))
    }
    return Promise.reject(new Error(`unexpected request: ${method} ${url}`))
  }
  return calls
}

// A source: each URL of `answers`, a Response cloned, so that it can be
// asked again.
export const byUrl = (answers) => ({ url }) => (answers[url] instanceof Response ? answers[url].clone() : answers[url])

// A source: each repository's list of its advisories.
export const listings = (byRepo = {}) => byUrl(Object.fromEntries(Object.entries(byRepo).map(([repo, list]) => [listing(repo), list])))

// A source: OSV, with the ids in `hits` by `name@version`, or by name alone
// where a query has no version, `records`, and of Actions a list of `spelled`.
const keyOf = ({ package: { name }, version }) => (version === undefined ? name : `${name}@${version}`)
export const osv = (hits = {}, records = [], spelled = []) => ({ url, body }) => {
  if (url === ACTIONS_LIST) return new Response(spelled.map((id) => `2026-01-01T00:00:00Z,${id}\n`).join(''))
  if (url === BATCH) return { results: body.queries.map((query) => ({ vulns: hits[keyOf(query)]?.map((id) => ({ id, modified: '2026-01-01T00:00:00Z' })) })) }
  if (url.startsWith(VULN)) return records.find(({ id }) => url === `${VULN}${id}`) ?? Response.json({ code: 5, message: 'Bug not found.' }, { status: 404 })
  return undefined
}

// github.com's ref advertisement of a repository, asked before OSV is.
export const REFS = /^https:\/\/github\.com\/([^/]+\/[^/]+)\.git\/info\/refs\?service=git-upload-pack$/u

// Answers each URL in `answers`; `calls` is every URL asked, but for two
// kinds: OSV, asked of GitHub Actions alone, has no record of them, and
// github.com serves every repository to anyone.
export function stubUrls(answers) {
  const calls = []
  stubFetch(({ url, body }) => {
    if (REFS.test(url)) return new Response('000eversion 2\n0000')
    if (url === BATCH && body.queries.every((query) => query.package.ecosystem === 'GitHub Actions')) return { results: body.queries.map(() => ({})) }
    if (url === ACTIONS_LIST) return new Response('')
    calls.push(url)
    return byUrl(answers)({ url })
  })
  return calls
}

// The URLs asked that begin with `start`.
export const urlsOf = (calls, start = '') => calls.map(({ url }) => url).filter((url) => url.startsWith(start))

// What OSV was asked of, named as in `hits`.
export const queried = (calls) => calls.filter(({ url }) => url === BATCH).flatMap(({ body }) => body.queries.map(keyOf))

// An advisory as its repository lists it, `vulnerabilities` a `vuln` for
// each range of a package.
export const repoAdvisory = (id, vulnerabilities, overrides = {}) => ({ ghsa_id: id, state: 'published', summary: `Advisory ${id}`, severity: 'high', vulnerabilities, ...overrides })
export const vuln = (ecosystem, name, range, patched) => ({ package: { ecosystem, name }, vulnerable_version_range: range, patched_versions: patched })
// An advisory's `cvss_severities`, scored in CVSS 3 alone.
export const cvss3 = (score, vector) => ({ cvss_v3: { vector_string: vector, score }, cvss_v4: { vector_string: null, score: null } })

// The keys a mapStore was given to keep under `type`.
export const keysWritten = (store, type) => store.log.filter(([op, of]) => op === 'write' && of === type).map(([, , key]) => key)

// A cache directory of the test's own, set until it ends.
export async function cacheDirFor(t) {
  const dir = await mkdtemp(join(tmpdir(), 'upstream-advisories-'))
  setCacheDir(dir)
  t.after(async () => {
    setCacheDir(false)
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}
