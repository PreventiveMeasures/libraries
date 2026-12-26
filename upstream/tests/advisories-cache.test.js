import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, beforeEach, describe, it } from 'node:test'
import { gunzipSync, gzipSync } from 'node:zlib'

import { advisories } from '../advisories.js'
import { createClient } from '../github.js'
import { HttpError, setCacheDir } from '../npm.js'
import { mapStore } from './cache-store.js'

// A file of its own, since the cache directory is process-wide.

const dir = await mkdtemp(join(tmpdir(), 'upstream-advisories-cache-'))
const LISTINGS = join(dir, 'github', 'advisories')
const FILE = join(LISTINGS, 'openzeppelin+openzeppelin-contracts.json.gz')
const readEntry = async () => JSON.parse(gunzipSync(await readFile(FILE)))
const MINUTE = 60 * 1000
const realFetch = globalThis.fetch

beforeEach(async () => {
  await rm(dir, { recursive: true, force: true })
  setCacheDir(dir)
  globalThis.fetch = realFetch
})

after(async () => {
  globalThis.fetch = realFetch
  await rm(dir, { recursive: true, force: true })
})

const github = createClient({ token: 'test-token' })
const listing = (repo) => `https://api.github.com/repos/${repo}/security-advisories?state=published&per_page=100`
const OZ = listing('OpenZeppelin/openzeppelin-contracts')
const vuln = (name, range) => ({ package: { ecosystem: 'npm', name }, vulnerable_version_range: range })
// As GitHub lists one, with what no row is made from.
const advisory = (ghsa, vulnerabilities, overrides = {}) => ({
  ghsa_id: ghsa,
  state: 'published',
  summary: `Advisory ${ghsa}`,
  description: `Details of ${ghsa}.`,
  severity: 'medium',
  cwe_ids: ['CWE-79'],
  cvss_severities: { cvss_v3: { vector_string: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N', score: 6.1 }, cvss_v4: { vector_string: null, score: null } },
  author: { login: 'someone', avatar_url: 'https://avatars.githubusercontent.com/u/1' },
  credits_detailed: [{ user: { login: 'finder' }, type: 'reporter' }],
  vulnerabilities,
  ...overrides,
})
const LIST = [
  advisory('GHSA-aaaa-aaaa-aaaa', [vuln('@openzeppelin/contracts', '>= 4.0.0, < 4.9.3'), { package: null, vulnerable_version_range: null }]),
  advisory('GHSA-bbbb-bbbb-bbbb', [vuln('@openzeppelin/contracts', '< 9.0.0')], { withdrawn_at: '2026-01-01T00:00:00Z' }),
]

// Answers each URL in `answers`, a Response as is and anything else as
// JSON, and refuses any other; `calls` is every URL asked.
// OSV, asked of GitHub Actions alone, has no record of them unless given,
// nor lists any, and github.com serves every repository to anyone (its ref advertisement,
// asked before OSV is): none is counted among the calls.
const OSV_BATCH = 'https://api.osv.dev/v1/querybatch'
const OSV_LIST = 'https://osv-vulnerabilities.storage.googleapis.com/GitHub%20Actions/modified_id.csv'
const actionsOnly = (init) => JSON.parse(init?.body ?? '{}').queries?.every((query) => query.package.ecosystem === 'GitHub Actions')
const REFS = /^https:\/\/github\.com\/[^/]+\/[^/]+\.git\/info\/refs\?service=git-upload-pack$/u

function stubUrls(answers) {
  const calls = []
  globalThis.fetch = (url, init) => {
    if (String(url) === OSV_BATCH && !Object.hasOwn(answers, OSV_BATCH) && actionsOnly(init)) return Promise.resolve(Response.json({ results: JSON.parse(init.body).queries.map(() => ({})) }))
    if (String(url) === OSV_LIST) return Promise.resolve(new Response(''))
    if (REFS.test(String(url)) && !Object.hasOwn(answers, String(url))) return Promise.resolve(new Response('000eversion 2\n0000'))
    calls.push(String(url))
    const answer = answers[String(url)]
    if (answer === undefined) return Promise.reject(new Error(`unexpected request: ${url}`))
    return Promise.resolve(answer instanceof Response ? answer.clone() : Response.json(answer))
  }
  return calls
}

const audit = (name = 'OpenZeppelin/openzeppelin-contracts', options = {}) => advisories([{ ecosystem: 'github', name, versions: ['4.9.0'] }], { github, ...options })

// The same repository, looked up for an npm package by its version's
// document, and for a Soldeer project by Soldeer.
const BULK = 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk'
const NPM_DOC = 'https://registry.npmjs.org/@openzeppelin/contracts/4.9.0'
const SOLDEER = 'https://api.soldeer.xyz/api/v1/project?project_name=%40openzeppelin-contracts'
const OZ_REPO = 'https://github.com/OpenZeppelin/openzeppelin-contracts'
const NPM_DOCUMENT = {
  name: '@openzeppelin/contracts',
  version: '4.9.0',
  repository: { type: 'git', url: `git+${OZ_REPO}.git` },
  dist: { tarball: 'https://registry.npmjs.org/@openzeppelin/contracts/-/contracts-4.9.0.tgz', integrity: `sha512-${createHash('sha512').update('tarball').digest('base64')}` },
}
const LOOKUPS = { [BULK]: {}, [NPM_DOC]: NPM_DOCUMENT, [SOLDEER]: { data: [{ name: '@openzeppelin-contracts', github_url: OZ_REPO }] }, [OZ]: LIST }
const npmAudit = (options = {}) => advisories([{ ecosystem: 'npm', name: '@openzeppelin/contracts', versions: ['4.9.0'] }], { github, repoAdvisories: true, ...options })
const soldeerAudit = (options = {}) => advisories([{ ecosystem: 'soldeer', name: '@openzeppelin-contracts', versions: ['4.9.0'] }], { github, ...options })

describe("a repository's listing, through the cache", () => {
  it('is kept for 90 minutes, digested, and answers as GitHub did, details and all', async () => {
    let calls = stubUrls({ [OZ]: LIST })
    const fresh = await audit(undefined, { details: true })
    assert.deepEqual(calls, [OZ])
    calls = stubUrls({})
    assert.deepEqual(await audit(undefined, { details: true }), fresh)
    assert.deepEqual(await audit(), fresh.map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'details'))))
    assert.deepEqual(calls, [])
    assert.equal(fresh[0].details, 'Details of GHSA-aaaa-aaaa-aaaa.')
    // Only what rows are made from: no withdrawn advisory, no author.
    assert.deepEqual(await readdir(LISTINGS), ['openzeppelin+openzeppelin-contracts.json.gz'])
    const entry = await readEntry()
    // gzip's output is deterministic: these are the bytes of its default level.
    assert.deepEqual(await readFile(FILE), gzipSync(JSON.stringify(entry)))
    await writeFile(FILE, gzipSync(JSON.stringify({ ...entry, at: Date.now() - 89 * MINUTE })))
    assert.deepEqual(await audit(), fresh.map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'details'))))
    assert.deepEqual(calls, [], 'still fresh at 89 minutes')
    assert.deepEqual({ ...entry, at: 0 }, {
      at: 0,
      name: 'openzeppelin/openzeppelin-contracts',
      v: 3,
      advisories: [{
        ghsa: 'GHSA-aaaa-aaaa-aaaa', title: 'Advisory GHSA-aaaa-aaaa-aaaa', description: 'Details of GHSA-aaaa-aaaa-aaaa.',
        severity: 'moderate', cvss: 6.1, cvssVector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N', cwe: ['CWE-79'],
        ranges: [{ range: '>= 4.0.0, < 4.9.3', ecosystem: 'npm', name: '@openzeppelin/contracts' }, { range: '' }],
      }],
    })
  })

  it('answers every spelling of the repository from one entry, each with its own page', async () => {
    stubUrls({ [OZ]: LIST })
    await audit()
    const calls = stubUrls({})
    const found = await audit('openzeppelin/OpenZeppelin-Contracts')
    assert.deepEqual(calls, [])
    assert.equal(found[0].url, 'https://github.com/openzeppelin/OpenZeppelin-Contracts/security/advisories/GHSA-aaaa-aaaa-aaaa')
  })

  it('asks again past 90 minutes, for an entry dated in the future, kept differently, or not gzip, cut short or damaged', async () => {
    stubUrls({ [OZ]: LIST })
    await audit()
    const entry = await readEntry()
    const gzip = (value) => gzipSync(JSON.stringify(value))
    // Its CRC-32 a bit off: what decodes is the entry as it was, and the
    // file a miss all the same.
    const damaged = gzip(entry)
    damaged[damaged.length - 8] ^= 1
    for (const [i, stale] of [
      gzip({ ...entry, at: Date.now() - 91 * MINUTE }),
      gzip({ ...entry, at: Date.now() + 60_000 }),
      // Kept before a range was ended below its patched version, and a
      // gem's below one Gem::Version reads.
      gzip({ ...entry, v: 1 }),
      gzip({ ...entry, v: 2 }),
      gzip({ ...entry, name: 'acme/other' }),
      gzip({ ...entry, advisories: [{ ...entry.advisories[0], ranges: [{ range: 42 }] }] }),
      gzip({ ...entry, advisories: [{ ...entry.advisories[0], description: 42 }] }),
      gzip({ ...entry, advisories: {} }),
      JSON.stringify(entry),
      gzip(entry).subarray(0, 20),
      damaged,
    ].entries()) {
      await writeFile(FILE, stale)
      const calls = stubUrls({ [OZ]: [] })
      assert.deepEqual(await audit(), [], String(i))
      assert.deepEqual(calls, [OZ])
    }
  })

  it('keeps no listing of a repository gone, nor one malformed', async () => {
    stubUrls({ [OZ]: Response.json({ message: 'Not Found' }, { status: 404 }) })
    assert.deepEqual(await audit(), [])
    stubUrls({ [OZ]: [{ ...LIST[0], state: 'draft' }] })
    await assert.rejects(audit(), /advisories: malformed advisory from OpenZeppelin\/openzeppelin-contracts/u)
    stubUrls({ [OZ]: [{ ...LIST[0], vulnerabilities: [{ vulnerable_version_range: 42 }] }] })
    await assert.rejects(audit(), /advisories: malformed range in GHSA-aaaa-aaaa-aaaa/u)
    stubUrls({ [OZ]: Response.json({ message: 'rate limited' }, { status: 403 }) })
    await assert.rejects(audit(), { name: 'HttpError', status: 403 })
    // Text is checked only for `details`: the listing answers without it,
    // and is asked again for it.
    const calls = stubUrls({ [OZ]: [{ ...LIST[0], description: 'a\uD800b' }] })
    assert.equal((await audit()).length, 1)
    await assert.rejects(audit(undefined, { details: true }), /advisories: malformed details in GHSA-aaaa-aaaa-aaaa/u)
    assert.deepEqual(calls, [OZ, OZ])
    assert.deepEqual(await readdir(dir).catch(() => []), ['github', 'osv'])
    assert.deepEqual(await readdir(join(dir, 'github')), ['public'], 'no listing: only that the repository is public')
    assert.deepEqual(await readdir(join(dir, 'osv')), ['names'], 'and how OSV spells the Actions it has')
  })

  it('with cache false, is read from the directory as ever, and nothing is written', async () => {
    let calls = stubUrls({ [OZ]: LIST })
    const fresh = await audit(undefined, { cache: false })
    assert.deepEqual(calls, [OZ])
    assert.deepEqual(await readdir(dir).catch(() => []), [])
    await audit()
    const kept = await readFile(FILE)
    calls = stubUrls({})
    assert.deepEqual(await audit(undefined, { cache: false }), fresh)
    assert.deepEqual(calls, [])
    const stale = gzipSync(JSON.stringify({ ...await readEntry(), at: Date.now() - 91 * MINUTE }))
    await writeFile(FILE, stale)
    calls = stubUrls({ [OZ]: LIST })
    assert.deepEqual(await audit(undefined, { cache: false }), fresh)
    assert.deepEqual(calls, [OZ])
    assert.deepEqual(await readFile(FILE), stale, 'not written over')
    assert.notDeepEqual(kept, stale)
  })

  it('with cache false, writes no repository looked up either, and reads them from the directory', async () => {
    let calls = stubUrls(LOOKUPS)
    await npmAudit({ cache: false })
    await soldeerAudit({ cache: false })
    assert.deepEqual(calls, [BULK, NPM_DOC, OZ, SOLDEER, OZ])
    assert.deepEqual(await readdir(dir).catch(() => []), [])
    stubUrls(LOOKUPS)
    await npmAudit()
    await soldeerAudit()
    assert.deepEqual(await readdir(join(dir, 'npm', 'versions')), ['@openzeppelin+contracts@4.9.0.json.gz'])
    assert.deepEqual(await readdir(join(dir, 'soldeer', 'repos')), ['@openzeppelin-contracts.json'])
    calls = stubUrls({ [BULK]: {} })
    await npmAudit({ cache: false })
    await soldeerAudit({ cache: false })
    assert.deepEqual(calls, [BULK])
  })

  it('is asked every time with no cache set', async () => {
    setCacheDir(false)
    for (let i = 0; i < 2; i++) {
      const calls = stubUrls({ [OZ]: LIST })
      assert.equal((await audit()).length, 1)
      assert.deepEqual(calls, [OZ])
    }
    assert.deepEqual(await readdir(dir).catch(() => []), [])
  })
})

describe("a caller's store", () => {
  // Where a store keeps the listing (mapStore, as JSON).
  const TYPE = 'github/advisories'
  const KEY = 'openzeppelin/openzeppelin-contracts'

  it('keeps listings in place of the directory, by their type and the repository in lowercase', async () => {
    const store = mapStore()
    let calls = stubUrls({ [OZ]: LIST })
    const fresh = await audit(undefined, { cache: store, details: true })
    assert.deepEqual(calls, [OZ])
    // Beside the listing, and asked at once: that the repository is public, under its name in lowercase too, then OSV's
    // names of Actions.
    const logOf = (type) => store.log.filter((entry) => entry[1] === type)
    assert.deepEqual(logOf(TYPE), [['read', TYPE, KEY], ['write', TYPE, KEY]])
    assert.deepEqual(logOf('github/public'), [['read', 'github/public', KEY], ['write', 'github/public', KEY]])
    assert.deepEqual(logOf('osv/names'), [['read', 'osv/names', 'GitHub Actions'], ['write', 'osv/names', 'GitHub Actions']])
    assert.equal(store.log.length, 6)
    assert.equal(store.get('github/public', KEY).public, true)
    const entry = store.get(TYPE, KEY)
    assert.deepEqual([entry.name, entry.v, entry.advisories.map(({ ghsa }) => ghsa)], ['openzeppelin/openzeppelin-contracts', 3, ['GHSA-aaaa-aaaa-aaaa']])
    calls = stubUrls({})
    const respelled = (text) => text.replace('OpenZeppelin/openzeppelin-contracts', 'openzeppelin/OpenZeppelin-Contracts')
    assert.deepEqual(await audit('openzeppelin/OpenZeppelin-Contracts', { cache: store, details: true }), fresh.map((row) => ({ ...row, name: respelled(row.name), url: respelled(row.url) })))
    assert.deepEqual(calls, [])
    assert.deepEqual(await readdir(dir).catch(() => []), [], 'nothing on disk')
  })

  it("keeps each package's repository there too, an npm package's as its version's document", async () => {
    const store = mapStore()
    let calls = stubUrls(LOOKUPS)
    await npmAudit({ cache: store })
    assert.deepEqual(calls, [BULK, NPM_DOC, OZ])
    const VERSION_KEY = '@openzeppelin/contracts@4.9.0'
    assert.deepEqual(store.log, [['read', 'npm/versions', VERSION_KEY], ['write', 'npm/versions', VERSION_KEY], ['read', TYPE, KEY], ['write', TYPE, KEY]])
    assert.deepEqual(store.get('npm/versions', VERSION_KEY), NPM_DOCUMENT)
    store.log.length = 0
    calls = stubUrls(LOOKUPS)
    await soldeerAudit({ cache: store })
    assert.deepEqual(calls, [SOLDEER])
    assert.deepEqual(store.log, [['read', 'soldeer/repos', '@openzeppelin-contracts'], ['write', 'soldeer/repos', '@openzeppelin-contracts'], ['read', TYPE, KEY]])
    calls = stubUrls({ [BULK]: {} })
    await npmAudit({ cache: store })
    await soldeerAudit({ cache: store })
    assert.deepEqual(calls, [BULK])
    assert.deepEqual(await readdir(dir).catch(() => []), [], 'nothing on disk')
  })

  it('keeps the listing of a repository renamed or transferred under the name asked, with the one it has now', async () => {
    const store = mapStore()
    const moved = new Response('', { status: 301, headers: { location: 'https://api.github.com/repositories/9' } })
    const BY_ID = 'https://api.github.com/repositories/9'
    let calls = stubUrls({ [OZ]: moved, 'https://api.github.com/repos/OpenZeppelin/openzeppelin-contracts': moved, [BY_ID]: { id: 9, full_name: 'OpenZeppelin/contracts' }, [listing('OpenZeppelin/contracts')]: LIST })
    const fresh = await audit(undefined, { cache: store })
    assert.deepEqual(calls, [OZ, 'https://api.github.com/repos/OpenZeppelin/openzeppelin-contracts', BY_ID, listing('OpenZeppelin/contracts')])
    assert.ok(fresh.length > 0 && fresh.every((row) => row.url === 'https://github.com/OpenZeppelin/contracts/security/advisories/GHSA-aaaa-aaaa-aaaa'))
    const entry = store.get(TYPE, KEY)
    assert.deepEqual([entry.name, entry.repo, entry.advisories.map(({ ghsa }) => ghsa)], [KEY, 'OpenZeppelin/contracts', ['GHSA-aaaa-aaaa-aaaa']])
    calls = stubUrls({})
    assert.deepEqual(await audit('openzeppelin/OpenZeppelin-Contracts', { cache: store }), fresh.map((row) => ({ ...row, name: 'openzeppelin/OpenZeppelin-Contracts' })))
    assert.deepEqual(calls, [], 'answered from the store, its rows still on the page by its name now')
    // A name kept that is no `owner/name` is a miss.
    store.set(TYPE, KEY, { ...entry, repo: '../x' })
    calls = stubUrls({ [OZ]: [] })
    assert.deepEqual(await audit(undefined, { cache: store }), [])
    assert.deepEqual(calls, [OZ])
  })

    it('takes what the store does not have, or has stale or malformed, as a miss', async () => {
    const store = mapStore()
    const kept = { ghsa: 'GHSA-aaaa-aaaa-aaaa', title: 'Advisory', ranges: [] }
    const entry = (at, list) => ({ at, name: 'openzeppelin/openzeppelin-contracts', v: 3, advisories: list })
    for (const stored of [null, 'text', entry(Date.now() - 91 * MINUTE, []), entry(Date.now(), [{ ...kept, description: 42 }])]) {
      store.set(TYPE, KEY, stored)
      const calls = stubUrls({ [OZ]: [] })
      assert.deepEqual(await audit(undefined, { cache: store }), [])
      assert.deepEqual(calls, [OZ])
    }
  })

  it("passes on the store's own failures", async () => {
    stubUrls({ [OZ]: LIST })
    await assert.rejects(audit(undefined, { cache: { read: () => Promise.reject(new Error('read failed')), write: () => Promise.resolve() } }), /read failed/u)
    await assert.rejects(audit(undefined, { cache: { read: () => Promise.resolve(null), write: () => Promise.reject(new Error('write failed')) } }), /write failed/u)
    // A store's 404 is its own failure, never a version the registry has not.
    const gone = () => Promise.reject(new HttpError(404, 'store: gone'))
    stubUrls(LOOKUPS)
    await assert.rejects(npmAudit({ cache: { read: gone, write: () => Promise.resolve() } }), /store: gone/u)
    stubUrls(LOOKUPS)
    await assert.rejects(npmAudit({ cache: { read: () => Promise.resolve(), write: gone } }), /store: gone/u)
  })

  it('refuses what is neither false nor a store, before any request', async () => {
    const calls = stubUrls({})
    for (const cache of [null, true, {}, { read() {} }, 'dir']) {
      await assert.rejects(audit(undefined, { cache }), /advisories: cache must be false, or a store with read and write/u, String(cache))
    }
    assert.deepEqual(calls, [])
  })
})
