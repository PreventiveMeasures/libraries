import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import { HttpError, advisories } from '../advisories.js'
import { createClient } from '../github.js'
import { mapStore } from './cache-store.js'

const BULK = 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk'
const realFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = realFetch
})

// `{ name, version }` pairs as the packages advisories takes, with
// `defaults` for options.
const as = (ecosystem, defaults) => (pairs, options = defaults) => advisories(pairs.map(({ name, version, ...rest }) => ({ ecosystem, name, versions: [version], ...rest })), options)
const npm = as('npm')

const github = createClient({ token: 'test-token' })
const listing = (repo) => `https://api.github.com/repos/${repo}/security-advisories?state=published&per_page=100`
const advisory = (ghsa, vulnerabilities, overrides = {}) => ({ ghsa_id: ghsa, state: 'published', summary: `Advisory ${ghsa}`, severity: 'high', cwe_ids: [], vulnerabilities, ...overrides })
const vuln = (name, range, ecosystem = 'npm') => ({ package: { ecosystem, name }, vulnerable_version_range: range })

// Answers each URL in `answers`, a Response as is and anything else as
// JSON, and refuses any other; `calls` is every URL asked.
// OSV, asked of GitHub Actions alone, has no record of them unless given,
// and github.com serves every repository to anyone (its ref advertisement,
// asked before OSV is): neither is counted among the calls.
const OSV_BATCH = 'https://api.osv.dev/v1/querybatch'
const actionsOnly = (init) => JSON.parse(init?.body ?? '{}').queries?.every((query) => query.package.ecosystem === 'GitHub Actions')
const REFS = /^https:\/\/github\.com\/[^/]+\/[^/]+\.git\/info\/refs\?service=git-upload-pack$/u

function stubUrls(answers) {
  const calls = []
  globalThis.fetch = (url, init) => {
    if (String(url) === OSV_BATCH && !Object.hasOwn(answers, OSV_BATCH) && actionsOnly(init)) return Promise.resolve(Response.json({ results: JSON.parse(init.body).queries.map(() => ({})) }))
    if (REFS.test(String(url)) && !Object.hasOwn(answers, String(url))) return Promise.resolve(new Response('000eversion 2\n0000'))
    calls.push(String(url))
    const answer = answers[String(url)]
    if (answer === undefined) return Promise.reject(new Error(`unexpected request: ${url}`))
    return Promise.resolve(answer instanceof Response ? answer.clone() : Response.json(answer))
  }
  return calls
}

// Answers each bulk request with `respond(body)`, and keeps every body.
function stubRegistry(respond) {
  const calls = []
  globalThis.fetch = (url, init = {}) => {
    const body = JSON.parse(init.body)
    calls.push({ url: String(url), method: init.method, body })
    return Promise.resolve(Response.json(respond(body)))
  }
  return calls
}

const row = (overrides = {}) => ({
  id: 1,
  url: 'https://github.com/advisories/GHSA-xvch-5gv4-984h',
  title: 'Prototype Pollution in minimist',
  severity: 'critical',
  vulnerable_versions: '>=1.0.0 <1.2.6',
  cwe: ['CWE-1321'],
  cvss: { score: 9.8, vectorString: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' },
  ...overrides,
})

describe('advisories', () => {
  it('refuses a package it cannot take, or options, before any request', async () => {
    const calls = stubRegistry(() => assert.fail('no request expected'))
    const ok = { ecosystem: 'npm', name: 'lodash', versions: ['1.0.0'] }
    for (const packages of ['lodash', undefined, ok]) {
      await assert.rejects(advisories(packages), /advisories: packages must be an iterable of \{ ecosystem, name, github\?, versions \}/u, String(packages))
    }
    for (const [pkg, error] of [
      [null, /advisories: package must be an options object/u],
      [{ ...ok, ecosystem: 'maven' }, /advisories: package\.ecosystem must be one of npm, cargo, composer, gem, ruby, pypi, swift, cocoapods, soldeer, github/u],
      [{ ...ok, ecosystem: '__proto__' }, /advisories: package\.ecosystem must be one of/u],
      [{ ...ok, versions: [] }, /advisories: package\.versions must be a non-empty array/u],
      [{ ...ok, versions: '1.0.0' }, /advisories: package\.versions must be a non-empty array/u],
      [{ ...ok, version: '1.0.0' }, /advisories: unknown option package\.version/u],
      [{ ...ok, github: 'lodash' }, /advisories: package\.github must be "owner\/name"/u],
      [{ ecosystem: 'github', name: 'acme/app', versions: ['1.0.0'], github: 'acme/app' }, /advisories: a github package is its own repository/u],
    ]) {
      await assert.rejects(advisories([ok, pkg]), error, JSON.stringify(pkg))
    }
    await assert.rejects(advisories([{ ...ok, github: 'acme/a' }, { ...ok, github: 'acme/b' }]), /advisories: lodash is given two repositories/u)
    await assert.rejects(advisories([ok], { repoAdvisories: true }), /advisories: repoAdvisories needs a github client/u)
    await assert.rejects(advisories([{ ecosystem: 'github', name: 'acme/app', versions: ['1.0.0'] }]), /advisories: github packages need a github client/u)
    await assert.rejects(advisories([ok], { github: {} }), /advisories: github must be a GitHub client from createClient/u)
    await assert.rejects(advisories([ok], { github: { listRepoAdvisories: github.listRepoAdvisories } }), /advisories: github must be a GitHub client from createClient/u)
    await assert.rejects(advisories([ok], { gitHub: {} }), /advisories: unknown option gitHub/u)
    await assert.rejects(advisories([ok], { details: 'yes' }), /advisories: details must be a boolean/u)
    await assert.rejects(advisories([ok], { osv: 'yes' }), /advisories: osv must be a boolean/u)
    assert.deepEqual(calls, [])
  })

  it('makes no request for no packages', async () => {
    const calls = stubRegistry(() => assert.fail('no request expected'))
    assert.deepEqual(await advisories([]), [])
    assert.deepEqual(calls, [])
  })

  it('takes one repository spelled in two cases as one', async () => {
    stubRegistry(() => ({}))
    const pkg = { ecosystem: 'npm', name: 'lodash', versions: ['1.0.0'] }
    assert.deepEqual(await advisories([{ ...pkg, github: 'Lodash/Lodash' }, { ...pkg, github: 'lodash/lodash' }]), [])
  })
})

describe('npm', () => {
  it('answers one entry per package and range, with the asked versions it covers', async () => {
    const calls = stubRegistry(() => ({
      minimist: [row({ id: 1, vulnerable_versions: '<0.2.4' }), row({ id: 2 })],
      lodash: [row({ id: 3, url: 'https://github.com/advisories/GHSA-35jh-r3h4-6jhm', title: 'Command Injection in lodash', severity: 'high', vulnerable_versions: '<4.17.21', cwe: undefined, cvss: { score: 0, vectorString: null } })],
    }))
    const found = await npm([
      { name: 'minimist', version: '1.2.0' },
      { name: 'lodash', version: '4.17.21' },
      { name: 'lodash', version: '4.17.15' },
      { name: 'minimist', version: '1.2.0' },
    ])
    assert.deepEqual(calls, [{ url: BULK, method: 'POST', body: { lodash: ['4.17.15', '4.17.21'], minimist: ['1.2.0'] } }])
    assert.deepEqual(found, [
      { ecosystem: 'npm', name: 'lodash', source: 'registry', id: 'GHSA-35jh-r3h4-6jhm', ghsa: 'GHSA-35jh-r3h4-6jhm', url: 'https://github.com/advisories/GHSA-35jh-r3h4-6jhm', aliases: [], title: 'Command Injection in lodash', severity: 'high', cwe: [], range: '<4.17.21', versions: ['4.17.15'], dosOnly: false },
      {
        ecosystem: 'npm', name: 'minimist', source: 'registry', id: 'GHSA-xvch-5gv4-984h', ghsa: 'GHSA-xvch-5gv4-984h', url: 'https://github.com/advisories/GHSA-xvch-5gv4-984h', aliases: [],
        title: 'Prototype Pollution in minimist', severity: 'critical',
        cvss: 9.8, cvssVector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H', cwe: ['CWE-1321'], range: '>=1.0.0 <1.2.6', versions: ['1.2.0'], dosOnly: false,
      },
    ])
  })

  it('answers an advisory npm has a row of for each range as one row, its ranges, CWEs and versions together', async () => {
    stubRegistry(() => ({
      jquery: [
        row({ id: 1, url: 'https://github.com/advisories/GHSA-gpvr-g6gh-9mc2', title: 'No charset', severity: 'moderate', vulnerable_versions: '>=4.0.0 <4.5.0', cwe: ['CWE-79'], cvss: { score: 0 } }),
        row({ id: 2, url: 'https://github.com/advisories/GHSA-gpvr-g6gh-9mc2', title: 'No charset', severity: 'moderate', vulnerable_versions: '<3.11.0', cwe: ['CWE-79', 'CWE-20'], cvss: { score: 6.1 } }),
        // A range of it covering none asked is in no row.
        row({ id: 3, url: 'https://github.com/advisories/GHSA-gpvr-g6gh-9mc2', title: 'No charset', severity: 'moderate', vulnerable_versions: '>=9.0.0' }),
      ],
    }))
    const found = await npm(['3.10.0', '4.4.0', '4.5.0'].map((version) => ({ name: 'jquery', version })))
    assert.deepEqual(found, [{
      ecosystem: 'npm', name: 'jquery', source: 'registry', id: 'GHSA-gpvr-g6gh-9mc2', ghsa: 'GHSA-gpvr-g6gh-9mc2', url: 'https://github.com/advisories/GHSA-gpvr-g6gh-9mc2', aliases: [],
      title: 'No charset', severity: 'moderate', cvss: 6.1, cwe: ['CWE-79', 'CWE-20'], range: '>=4.0.0 <4.5.0 || <3.11.0', versions: ['3.10.0', '4.4.0'], dosOnly: false,
    }])
  })

  it('takes a GHSA only from a GitHub advisory page, and ids a row without one by the registry, with no page', async () => {
    stubRegistry(() => ({
      pkg: [
        row({ id: 1, url: 'https://npmjs.com/advisories/1' }),
        row({ id: 2, url: 'https://evil.example/advisories/GHSA-xvch-5gv4-984h' }),
        row({ id: 3, url: 'https://github.com/advisories/GHSA-xvch-5gv4-984h/x' }),
      ],
    }))
    const found = await npm([{ name: 'pkg', version: '1.0.0' }])
    assert.deepEqual(found.map(({ id, ghsa, url }) => [id, ghsa, url]), [['npm:1', undefined, undefined], ['npm:2', undefined, undefined], ['npm:3', undefined, undefined]])
  })

  it("with details, answers each GHSA's text from OSV, asked once, and none for a row without a GHSA or one OSV does not have", async () => {
    const VULN = 'https://api.osv.dev/v1/vulns/'
    const text = 'Minimist prior to 1.2.6 and 0.2.4 is vulnerable to Prototype Pollution.'
    const records = { 'GHSA-xvch-5gv4-984h': { id: 'GHSA-xvch-5gv4-984h', summary: 'Prototype Pollution in minimist', details: text } }
    const bulk = {
      minimist: [
        row({ id: 1 }),
        row({ id: 2, url: 'https://npmjs.com/advisories/2' }),
        // OSV does not have it yet.
        row({ id: 3, url: 'https://github.com/advisories/GHSA-vh95-rmgr-6w4m' }),
        // Covers no version asked: never reported, so never asked about.
        row({ id: 4, url: 'https://github.com/advisories/GHSA-35jh-r3h4-6jhm', vulnerable_versions: '<0.0.1' }),
      ],
      // The same GHSA on another package.
      'minimist-fork': [row({ id: 5 })],
    }
    const stub = () => {
      const calls = []
      globalThis.fetch = (url) => {
        calls.push(String(url))
        if (String(url) === BULK) return Promise.resolve(Response.json(bulk))
        const id = String(url).slice(VULN.length)
        return Promise.resolve(Object.hasOwn(records, id) ? Response.json(records[id]) : Response.json({ code: 5, message: 'Bug not found.' }, { status: 404 }))
      }
      return calls
    }
    const packages = [{ name: 'minimist', version: '1.2.0' }, { name: 'minimist-fork', version: '1.2.0' }]
    let calls = stub()
    const found = await npm(packages, { details: true })
    assert.deepEqual(calls.filter((url) => url !== BULK).toSorted(), [`${VULN}GHSA-vh95-rmgr-6w4m`, `${VULN}GHSA-xvch-5gv4-984h`])
    assert.deepEqual(found.map(({ name, id, details }) => [name, id, details]), [
      ['minimist', 'GHSA-xvch-5gv4-984h', text],
      ['minimist', 'npm:2', undefined],
      ['minimist', 'GHSA-vh95-rmgr-6w4m', undefined],
      ['minimist-fork', 'GHSA-xvch-5gv4-984h', text],
    ])
    calls = stub()
    assert.ok((await npm(packages)).every((entry) => !Object.hasOwn(entry, 'details')))
    assert.deepEqual(calls, [BULK])
  })

  it('with details, throws on any other OSV failure, a record not asked for, or text that is not well-formed', async () => {
    for (const [answer, error] of [
      [Response.json({ message: 'x' }, { status: 500 }), (err) => err instanceof HttpError && err.status === 500],
      [Response.json({ id: 'GHSA-vh95-rmgr-6w4m' }), /advisories: OSV answered for "GHSA-vh95-rmgr-6w4m", not GHSA-xvch-5gv4-984h/u],
      [Response.json({ id: 'GHSA-xvch-5gv4-984h', details: 'a\uD800b' }), /advisories: malformed details in GHSA-xvch-5gv4-984h/u],
    ]) {
      globalThis.fetch = (url) => Promise.resolve(String(url) === BULK ? Response.json({ pkg: [row()] }) : answer.clone())
      await assert.rejects(npm([{ name: 'pkg', version: '1.2.0' }], { details: true }), error)
    }
  })

  it('asks for 250 names at a time, in name order', async () => {
    const calls = stubRegistry(() => ({}))
    const names = Array.from({ length: 251 }, (_, i) => `pkg-${String(i).padStart(3, '0')}`)
    assert.deepEqual(await npm(names.toReversed().map((name) => ({ name, version: '1.0.0' }))), [])
    assert.deepEqual(calls.map((call) => Object.keys(call.body)), [names.slice(0, 250), names.slice(250)])
  })

  it('refuses a malformed name or version, before any request', async () => {
    const calls = stubRegistry(() => assert.fail('no request expected'))
    for (const name of ['../x', ['lodash'], undefined]) {
      await assert.rejects(npm([{ name: 'ok', version: '1.0.0' }, { name, version: '1.0.0' }]), /advisories: package\.name must be an npm package name/u, JSON.stringify(name))
    }
    for (const version of ['^1.0.0', 'file:../x', '1.0.0+build', 'latest', undefined]) {
      await assert.rejects(npm([{ name: 'lodash', version }]), /advisories: package\.versions must be an exact semver version/u, String(version))
    }
    assert.deepEqual(calls, [])
  })

  it('refuses an answer about a name not asked, or one that is malformed', async () => {
    for (const [answer, error] of [
      [[], /expected an object from the registry/u],
      [null, /expected an object from the registry/u],
      [{ other: [] }, /the registry answered for "other", which was not asked/u],
      [{ pkg: row() }, /malformed advisories for pkg/u],
      [{ pkg: [row({ id: '1' })] }, /malformed advisories for pkg/u],
      [{ pkg: [row({ url: null })] }, /malformed advisories for pkg/u],
      [{ pkg: [row({ vulnerable_versions: undefined })] }, /malformed advisories for pkg/u],
      [{ pkg: [row({ cwe: 'CWE-1321' })] }, /malformed advisories for pkg/u],
    ]) {
      stubRegistry(() => answer)
      await assert.rejects(npm([{ name: 'pkg', version: '1.0.0' }]), error, JSON.stringify(answer))
    }
  })

  it('matches ranges as npm audit does: a prerelease inside one, and every version for one semver cannot read', async () => {
    const npmRow = (id, range) => row({ id, url: `https://npmjs.com/advisories/${id}`, vulnerable_versions: range })
    stubRegistry(() => ({ pkg: [npmRow(1, '<1.2.6'), npmRow(2, 'not a range'), npmRow(3, '>=2.0.0')] }))
    const found = await npm([{ name: 'pkg', version: '1.0.0-beta.1' }, { name: 'pkg', version: '1.3.0' }])
    assert.deepEqual(found.map(({ id, versions }) => [id, versions]), [['npm:1', ['1.0.0-beta.1']], ['npm:2', ['1.0.0-beta.1', '1.3.0']]])
  })

  it('keeps only what is in its documented shape: a severity word, a score out of 10, a CVSS vector, CWE ids', async () => {
    stubRegistry(() => ({
      pkg: [
        row({ id: 1, url: 'https://npmjs.com/advisories/1', severity: 'MEDIUM', cvss: { score: 10, vectorString: 'CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N' }, cwe: ['CWE-79', 'NVD-CWE-Other', 'CWE-'] }),
        row({ id: 2, url: 'https://npmjs.com/advisories/2', severity: 'severe', cvss: { score: 11, vectorString: 'CVSS:3.1/AV:N\u001B[2J' } }),
        row({ id: 3, url: 'https://npmjs.com/advisories/3', cvss: { score: -1, vectorString: 7 } }),
      ],
    }))
    const found = await npm([{ name: 'pkg', version: '1.2.0' }])
    assert.deepEqual(found.map(({ id, severity, cvss, cvssVector, cwe }) => ({ id, severity, cvss, cvssVector, cwe })), [
      { id: 'npm:1', severity: 'moderate', cvss: 10, cvssVector: 'CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N', cwe: ['CWE-79'] },
      { id: 'npm:2', severity: undefined, cvss: undefined, cvssVector: undefined, cwe: ['CWE-1321'] },
      { id: 'npm:3', severity: 'critical', cvss: undefined, cvssVector: undefined, cwe: ['CWE-1321'] },
    ])
  })

  it('flags malware: an advisory filed under CWE-506, as GitHub files its malware advisories, or titled malware, whatever it is rated; hidden functionality alone is no malware', async () => {
    stubRegistry(() => ({
      'ua-parser-js': [row({ id: 1, url: 'https://github.com/advisories/GHSA-pjwm-rvh2-c87w', title: 'Embedded malware in ua-parser-js', severity: 'high', vulnerable_versions: '=0.7.29', cwe: ['CWE-506', 'CWE-912'] })],
      '@solana/web3.js': [row({ id: 3, url: 'https://github.com/advisories/GHSA-jcxm-7wvp-g6p5', title: 'Modified package published to npm, containing malware that exfiltrates private key material', severity: 'high', vulnerable_versions: '>=1.95.6 <1.95.8', cwe: ['CWE-200'] })],
      backdoored: [row({ id: 2, url: 'https://github.com/advisories/GHSA-2222-3333-4444', title: 'Hidden debug endpoint', severity: 'moderate', vulnerable_versions: '*', cwe: ['CWE-912'] })],
      // Not the whole word.
      scanner: [row({ id: 4, url: 'https://github.com/advisories/GHSA-5555-6666-7777', title: 'Malwareless mode skips signature checks', severity: 'low', vulnerable_versions: '*', cwe: ['CWE-693'] })],
      minimist: [row()],
    }))
    const found = await npm([{ name: 'ua-parser-js', version: '0.7.29' }, { name: '@solana/web3.js', version: '1.95.6' }, { name: 'backdoored', version: '1.0.0' }, { name: 'scanner', version: '1.0.0' }, { name: 'minimist', version: '1.2.5' }])
    assert.deepEqual(found.map(({ name, severity, malware }) => [name, severity, malware]), [
      ['@solana/web3.js', 'high', true], ['backdoored', 'moderate', undefined], ['minimist', 'critical', undefined], ['scanner', 'low', undefined], ['ua-parser-js', 'high', true],
    ], 'its severity as rated')
  })

  it('refuses a title that is not well-formed text', async () => {
    stubRegistry(() => ({ pkg: [row({ title: 'a\uD800b' })] }))
    await assert.rejects(npm([{ name: 'pkg', version: '1.2.0' }]), /advisories: malformed advisories for pkg/u)
  })

  it('throws an HttpError for a failed request', async () => {
    globalThis.fetch = () => Promise.resolve(Response.json({ error: 'nope' }, { status: 503 }))
    await assert.rejects(npm([{ name: 'pkg', version: '1.0.0' }]), (err) => err instanceof HttpError && err.status === 503)
  })
})

describe('npm, with osv', () => {
  const BATCH = 'https://api.osv.dev/v1/querybatch'
  const VULN = 'https://api.osv.dev/v1/vulns/'

  const LATEST = /^https:\/\/registry\.npmjs\.org\/(.+)\/latest$/u

  // The registry answering `registry` (name → rows), and each name's latest
  // version's document, or 404 for `hidden` names and those `untagged` (no
  // `latest`), a HEAD of the package's 200 but for `hidden` names; OSV
  // answering `hits` (`name@version` → ids) and `records` (id → record);
  // and GitHub's advisory database answering `database` (URL → record), 404
  // for any other. `calls` lists every URL, a HEAD's as `HEAD <url>`.
  function stubBoth(registry, hits, records, hidden = [], untagged = [], database = {}) {
    const calls = []
    globalThis.fetch = (url, init = {}) => {
      if (init.method === 'HEAD') {
        calls.push(`HEAD ${url}`)
        return Promise.resolve(new Response(null, { status: hidden.includes(String(url).slice('https://registry.npmjs.org/'.length)) ? 404 : 200 }))
      }
      calls.push(String(url))
      const latest = LATEST.exec(String(url))?.[1]
      if (untagged.includes(latest)) return Promise.resolve(Response.json('Not Found', { status: 404 }))
      if (latest !== undefined) return Promise.resolve(hidden.includes(latest) ? Response.json('Not Found', { status: 404 }) : Response.json({ name: latest, version: '1.0.0' }))
      const body = init.body && JSON.parse(init.body)
      if (String(url) === BULK) return Promise.resolve(Response.json(Object.fromEntries(Object.keys(body).filter((name) => registry[name]).map((name) => [name, registry[name]]))))
      if (String(url) === BATCH) {
        const results = body.queries.map(({ package: { name }, version }) => {
          const ids = hits[`${name}@${version}`] ?? []
          return ids.length > 0 ? { vulns: ids.map((id) => ({ id })) } : {}
        })
        return Promise.resolve(Response.json({ results }))
      }
      if (String(url).startsWith(GITHUB_ADVISORIES)) return Promise.resolve(Object.hasOwn(database, String(url)) ? Response.json(database[url]) : new Response('404: Not Found', { status: 404 }))
      const id = String(url).slice(VULN.length)
      return Promise.resolve(Object.hasOwn(records, id) ? Response.json(records[id]) : Response.json({ code: 5, message: 'Bug not found.' }, { status: 404 }))
    }
    return calls
  }

  const record = (id, name, summary, aliases = []) => ({ id, summary, aliases, affected: [{ package: { ecosystem: 'npm', name } }] })

  it('adds the versions OSV has an advisory of and the registry does not, the malicious packages\' records above all; the rest stay the registry\'s, with OSV\'s ids', async () => {
    const calls = stubBoth({
      minimist: [row()],
      'event-stream': [row({ id: 2, url: 'https://github.com/advisories/GHSA-mh6f-8j2x-4483', title: 'Critical severity vulnerability that affects event-stream and flatmap-stream', vulnerable_versions: '=3.3.6', cwe: ['CWE-506'], cvss: { score: 0 } })],
    }, {
      'minimist@1.2.5': ['GHSA-xvch-5gv4-984h'],
      'event-stream@3.3.6': ['MAL-2018-1'],
      'nx@21.5.0': ['MAL-2025-41443'],
    }, {
      'GHSA-xvch-5gv4-984h': record('GHSA-xvch-5gv4-984h', 'minimist', 'Prototype Pollution in minimist', ['CVE-2021-44906']),
      'MAL-2018-1': record('MAL-2018-1', 'event-stream', 'Malicious code in event-stream (npm)', ['GHSA-mh6f-8j2x-4483']),
      'MAL-2025-41443': record('MAL-2025-41443', 'nx', 'Malicious code in nx (npm)', ['GHSA-cxm3-wv7p-598c']),
    })
    const found = await advisories([
      { ecosystem: 'npm', name: 'minimist', versions: ['1.2.5', '1.2.6'] },
      { ecosystem: 'npm', name: 'event-stream', versions: ['3.3.6'] },
      { ecosystem: 'npm', name: 'nx', versions: ['21.4.0', '21.5.0'] },
    ], { osv: true })
    assert.deepEqual(found.map(({ source, name, id, aliases, versions }) => ({ source, name, id, aliases, versions })), [
      { source: 'registry', name: 'event-stream', id: 'GHSA-mh6f-8j2x-4483', aliases: ['MAL-2018-1'], versions: ['3.3.6'] },
      { source: 'registry', name: 'minimist', id: 'GHSA-xvch-5gv4-984h', aliases: ['CVE-2021-44906'], versions: ['1.2.5'] },
      { source: 'osv', name: 'nx', id: 'MAL-2025-41443', aliases: ['GHSA-cxm3-wv7p-598c'], versions: ['21.5.0'] },
    ])
    assert.deepEqual(found.at(-1), { ecosystem: 'npm', name: 'nx', source: 'osv', id: 'MAL-2025-41443', ghsa: 'GHSA-cxm3-wv7p-598c', url: 'https://github.com/advisories/GHSA-cxm3-wv7p-598c',
      aliases: ['GHSA-cxm3-wv7p-598c'], title: 'Malicious code in nx (npm)', cwe: [], malware: true, versions: ['21.5.0'] })
    assert.deepEqual(found.map(({ name, malware }) => [name, malware]), [['event-stream', true], ['minimist', undefined], ['nx', true]])
    assert.deepEqual(calls.filter((url) => url.startsWith(VULN)).toSorted(), ['GHSA-xvch-5gv4-984h', 'MAL-2018-1', 'MAL-2025-41443'].map((id) => `${VULN}${id}`), 'each record fetched once')
  })

  it('joins the versions an OSV record covers beyond the registry\'s narrower range for it to the registry\'s row', async () => {
    stubBoth({ nocodb: [row({ url: 'https://github.com/advisories/GHSA-96fh-m4r8-6v9v', title: 'NocoDB: Cross-Workspace Integration Use', vulnerable_versions: '<0.200.0' })] },
      { 'nocodb@0.100.0': ['GHSA-96fh-m4r8-6v9v'], 'nocodb@0.300.0': ['GHSA-96fh-m4r8-6v9v'] },
      { 'GHSA-96fh-m4r8-6v9v': record('GHSA-96fh-m4r8-6v9v', 'nocodb', 'NocoDB: Cross-Workspace Integration Use') })
    const found = await advisories([{ ecosystem: 'npm', name: 'nocodb', versions: ['0.100.0', '0.300.0'] }], { osv: true })
    // As hermes-engine's GHSA-f5x2-xv93-4p23: npm's range ends at the last
    // version known affected, OSV's record at the one fixed.
    assert.deepEqual(found.map(({ source, id, range, versions }) => ({ source, id, range, versions })), [
      { source: 'registry', id: 'GHSA-96fh-m4r8-6v9v', range: '<0.200.0', versions: ['0.100.0', '0.300.0'] },
    ])
    // Where npm's range covers none asked, OSV's row stands alone.
    const beyond = await advisories([{ ecosystem: 'npm', name: 'nocodb', versions: ['0.300.0'] }], { osv: true })
    assert.deepEqual(beyond.map(({ source, id, range, versions }) => ({ source, id, range, versions })), [
      { source: 'osv', id: 'GHSA-96fh-m4r8-6v9v', range: undefined, versions: ['0.300.0'] },
    ])
  })

  it('keeps advisories the registry has apart that OSV names as each other\'s aliases, each as rated', async () => {
    // As lodash's GHSA-35jh-r3h4-6jhm and GHSA-r5fr-rjxr-66jc.
    stubBoth({ lodash: [
      row({ id: 1, url: 'https://github.com/advisories/GHSA-35jh-r3h4-6jhm', title: 'Command Injection in lodash', severity: 'high', vulnerable_versions: '<4.17.21', cvss: { score: 7.2 } }),
      row({ id: 2, url: 'https://github.com/advisories/GHSA-r5fr-rjxr-66jc', title: 'Code Injection via _.template', severity: 'high', vulnerable_versions: '>=4.0.0 <=4.17.23', cvss: { score: 8.1 } }),
    ] }, { 'lodash@4.17.20': ['GHSA-35jh-r3h4-6jhm', 'GHSA-r5fr-rjxr-66jc'], 'lodash@4.17.23': ['GHSA-r5fr-rjxr-66jc'] }, {
      'GHSA-35jh-r3h4-6jhm': record('GHSA-35jh-r3h4-6jhm', 'lodash', 'Command Injection in lodash', ['CVE-2021-23337']),
      'GHSA-r5fr-rjxr-66jc': record('GHSA-r5fr-rjxr-66jc', 'lodash', 'Code Injection via _.template', ['GHSA-35jh-r3h4-6jhm', 'CVE-2021-23337']),
    })
    const found = await advisories([{ ecosystem: 'npm', name: 'lodash', versions: ['4.17.20', '4.17.23'] }], { osv: true })
    assert.deepEqual(found.map(({ id, title, cvss, versions }) => [id, title, cvss, versions]), [
      ['GHSA-35jh-r3h4-6jhm', 'Command Injection in lodash', 7.2, ['4.17.20']],
      ['GHSA-r5fr-rjxr-66jc', 'Code Injection via _.template', 8.1, ['4.17.20', '4.17.23']],
    ])
  })

  // path-to-regexp's: GHSA-37ch-88jc-xwx2 of CVE-2026-4867 (< 0.1.13), and
  // GHSA-9wv6-86v2-598j of CVE-2024-45296 (< 0.1.10), which OSV tells as
  // one, each's record naming every id of both.
  const GITHUB_ADVISORIES = 'https://raw.githubusercontent.com/github/advisory-database/main/advisories/'
  const pathToRegexp = {
    'GHSA-37ch-88jc-xwx2': { ...record('GHSA-37ch-88jc-xwx2', 'path-to-regexp', 'path-to-regexp vulnerable to Regular Expression Denial of Service via multiple route parameters',
      ['CVE-2024-45296', 'CVE-2026-4867', 'GHSA-9wv6-86v2-598j']), published: '2026-03-27T20:04:53Z', modified: '2026-09-10T03:50:36Z', database_specific: { github_reviewed: true } },
    'GHSA-9wv6-86v2-598j': { ...record('GHSA-9wv6-86v2-598j', 'path-to-regexp', 'path-to-regexp outputs backtracking regular expressions',
      ['CVE-2024-45296', 'CVE-2026-4867', 'GHSA-37ch-88jc-xwx2']), published: '2024-09-09T20:19:15Z', modified: '2026-09-10T03:50:36Z', database_specific: { github_reviewed: true } },
  }
  const pathToRegexpOnGithub = {
    [`${GITHUB_ADVISORIES}github-reviewed/2026/03/GHSA-37ch-88jc-xwx2/GHSA-37ch-88jc-xwx2.json`]: { id: 'GHSA-37ch-88jc-xwx2', aliases: ['CVE-2026-4867'] },
    [`${GITHUB_ADVISORIES}github-reviewed/2024/09/GHSA-9wv6-86v2-598j/GHSA-9wv6-86v2-598j.json`]: { id: 'GHSA-9wv6-86v2-598j', aliases: ['CVE-2024-45296'] },
  }
  const ids = ({ source, id, aliases, related, versions }) => ({ source, id, aliases, related, versions })

  it('tells a GHSA\'s own ids apart from those of another OSV joins it with, as GitHub\'s record of it tells them, read once a change of the record', async () => {
    const calls = stubBoth({ 'path-to-regexp': [row({ id: 1, url: 'https://github.com/advisories/GHSA-37ch-88jc-xwx2', title: pathToRegexp['GHSA-37ch-88jc-xwx2'].summary, severity: 'high',
      vulnerable_versions: '<0.1.13' })] }, { 'path-to-regexp@0.1.12': ['GHSA-37ch-88jc-xwx2'] }, pathToRegexp, [], [], pathToRegexpOnGithub)
    const cache = mapStore()
    const asked = [{ ecosystem: 'npm', name: 'path-to-regexp', versions: ['0.1.12'] }]
    const found = await advisories(asked, { osv: true, cache })
    assert.deepEqual(found.map(ids), [
      { source: 'registry', id: 'GHSA-37ch-88jc-xwx2', aliases: ['CVE-2026-4867'], related: ['CVE-2024-45296', 'GHSA-9wv6-86v2-598j'], versions: ['0.1.12'] },
    ], 'its own CVE its alias alone, the 2024 advisory and its CVE related')
    const ofDatabase = url => url.startsWith(GITHUB_ADVISORIES)
    assert.deepEqual(calls.filter(ofDatabase), [`${GITHUB_ADVISORIES}github-reviewed/2026/03/GHSA-37ch-88jc-xwx2/GHSA-37ch-88jc-xwx2.json`], 'as reviewed, by the month it was published')
    await advisories(asked, { osv: true, cache })
    assert.equal(calls.filter(ofDatabase).length, 1, 'kept while the record is as it was')
    pathToRegexp['GHSA-37ch-88jc-xwx2'].modified = '2026-10-01T00:00:00Z'
    try { await advisories(asked, { osv: true, cache }) } finally { pathToRegexp['GHSA-37ch-88jc-xwx2'].modified = '2026-09-10T03:50:36Z' }
    assert.equal(calls.filter(ofDatabase).length, 2, 'read again once it changes')
  })

  it('reports a version of advisories OSV joins as one, GitHub\'s records telling them apart, under each, each with its own ids', async () => {
    stubBoth({}, { 'path-to-regexp@0.1.7': ['GHSA-37ch-88jc-xwx2', 'GHSA-9wv6-86v2-598j'] }, pathToRegexp, [], [], pathToRegexpOnGithub)
    const found = await advisories([{ ecosystem: 'npm', name: 'path-to-regexp', versions: ['0.1.7'] }], { osv: true })
    assert.deepEqual(found.map(ids), [
      { source: 'osv', id: 'GHSA-37ch-88jc-xwx2', aliases: ['CVE-2026-4867'], related: ['CVE-2024-45296', 'GHSA-9wv6-86v2-598j'], versions: ['0.1.7'] },
      { source: 'osv', id: 'GHSA-9wv6-86v2-598j', aliases: ['CVE-2024-45296'], related: ['CVE-2026-4867', 'GHSA-37ch-88jc-xwx2'], versions: ['0.1.7'] },
    ], 'as `npm audit` tells them, rather than one of both')
  })

  it('keeps OSV\'s ids of a GHSA where GitHub has no record of it, and any not a GHSA\'s or a CVE among its aliases', async () => {
    stubBoth({}, { 'path-to-regexp@0.1.12': ['GHSA-37ch-88jc-xwx2'] }, pathToRegexp)
    const unread = await advisories([{ ecosystem: 'npm', name: 'path-to-regexp', versions: ['0.1.12'] }], { osv: true })
    assert.deepEqual(unread.map(ids), [{ source: 'osv', id: 'GHSA-37ch-88jc-xwx2', aliases: ['CVE-2024-45296', 'CVE-2026-4867', 'GHSA-9wv6-86v2-598j'], related: undefined, versions: ['0.1.12'] }])
    // A malicious package's GHSA, OSV joining it with its MAL- record and another GHSA: malware still.
    const evil = { ...record('GHSA-aaaa-bbbb-cccc', 'evil', 'Malicious code in evil', ['MAL-2026-1', 'GHSA-dddd-eeee-ffff', 'CVE-2026-0001']), published: '2026-01-02T00:00:00Z',
      modified: '2026-01-03T00:00:00Z', database_specific: { github_reviewed: false } }
    stubBoth({}, { 'evil@1.0.0': ['GHSA-aaaa-bbbb-cccc'] }, { 'GHSA-aaaa-bbbb-cccc': evil }, [], [],
      { [`${GITHUB_ADVISORIES}unreviewed/2026/01/GHSA-aaaa-bbbb-cccc/GHSA-aaaa-bbbb-cccc.json`]: { id: 'GHSA-aaaa-bbbb-cccc', aliases: [] } })
    const [malicious] = await advisories([{ ecosystem: 'npm', name: 'evil', versions: ['1.0.0'] }], { osv: true })
    assert.deepEqual([malicious.aliases, malicious.related, malicious.malware], [['MAL-2026-1'], ['GHSA-dddd-eeee-ffff', 'CVE-2026-0001'], true], 'an unreviewed one\'s too')
  })

  it('with `githubAliases: false`, reads no GitHub record, and takes OSV\'s ids and its grouping as OSV tells them', async () => {
    const calls = stubBoth({}, { 'path-to-regexp@0.1.7': ['GHSA-37ch-88jc-xwx2', 'GHSA-9wv6-86v2-598j'] }, pathToRegexp, [], [], pathToRegexpOnGithub)
    const found = await advisories([{ ecosystem: 'npm', name: 'path-to-regexp', versions: ['0.1.7'] }], { osv: true, githubAliases: false })
    assert.deepEqual(calls.filter((url) => url.startsWith(GITHUB_ADVISORIES)), [])
    assert.deepEqual(found.map(ids), [
      { source: 'osv', id: 'GHSA-37ch-88jc-xwx2', aliases: ['CVE-2024-45296', 'CVE-2026-4867', 'GHSA-9wv6-86v2-598j'], related: undefined, versions: ['0.1.7'] },
    ], 'one row of both, the other its alias')
    await assert.rejects(advisories([{ ecosystem: 'npm', name: 'path-to-regexp', versions: ['0.1.7'] }], { githubAliases: 'no' }), /advisories: githubAliases must be a boolean/u)
  })

  it('with details, gives a registry row the ids of OSV\'s record of its GHSA, told apart as with osv', async () => {
    const calls = stubBoth({
      'path-to-regexp': [row({ id: 1, url: 'https://github.com/advisories/GHSA-37ch-88jc-xwx2', title: pathToRegexp['GHSA-37ch-88jc-xwx2'].summary, severity: 'high', vulnerable_versions: '<0.1.13' })],
      lodash: [row({ id: 3, url: 'https://github.com/advisories/GHSA-35jh-r3h4-6jhm', title: 'Command Injection in lodash', vulnerable_versions: '<4.17.21' })],
    }, {}, { ...pathToRegexp, 'GHSA-35jh-r3h4-6jhm': record('GHSA-35jh-r3h4-6jhm', 'lodash', 'Command Injection in lodash', ['CVE-2021-23337']) }, [], [], pathToRegexpOnGithub)
    const asked = [{ ecosystem: 'npm', name: 'path-to-regexp', versions: ['0.1.12'] }, { ecosystem: 'npm', name: 'lodash', versions: ['4.17.15'] }]
    const ofDatabase = (url) => url.startsWith(GITHUB_ADVISORIES)
    assert.deepEqual((await advisories(asked, { details: true })).map(ids), [
      { source: 'registry', id: 'GHSA-35jh-r3h4-6jhm', aliases: ['CVE-2021-23337'], related: undefined, versions: ['4.17.15'] },
      { source: 'registry', id: 'GHSA-37ch-88jc-xwx2', aliases: ['CVE-2026-4867'], related: ['CVE-2024-45296', 'GHSA-9wv6-86v2-598j'], versions: ['0.1.12'] },
    ])
    assert.deepEqual(calls.filter(ofDatabase), [`${GITHUB_ADVISORIES}github-reviewed/2026/03/GHSA-37ch-88jc-xwx2/GHSA-37ch-88jc-xwx2.json`], 'GitHub\'s record read only of one naming another GHSA')
    assert.deepEqual((await advisories(asked, { details: true, githubAliases: false })).map(({ aliases }) => aliases), [['CVE-2021-23337'], ['CVE-2024-45296', 'CVE-2026-4867', 'GHSA-9wv6-86v2-598j']])
    assert.equal(calls.filter(ofDatabase).length, 1, 'and none with `githubAliases: false`')
    // Unasked, the registry's rows have no other id.
    assert.deepEqual((await advisories(asked)).map(({ aliases, related }) => [aliases, related]), [[[], undefined], [[], undefined]])
  })

  it('with details, gives a registry row the text of OSV\'s record of its GHSA read once, and asks OSV for the rest', async () => {
    const calls = stubBoth({
      minimist: [row()],
      lodash: [row({ id: 3, url: 'https://github.com/advisories/GHSA-35jh-r3h4-6jhm', title: 'Command Injection in lodash', vulnerable_versions: '<4.17.21' })],
    }, { 'minimist@1.2.5': ['GHSA-xvch-5gv4-984h'] }, {
      'GHSA-xvch-5gv4-984h': { ...record('GHSA-xvch-5gv4-984h', 'minimist', 'Prototype Pollution in minimist'), details: 'Text of GHSA-xvch-5gv4-984h' },
      'GHSA-35jh-r3h4-6jhm': { ...record('GHSA-35jh-r3h4-6jhm', 'lodash', 'Command Injection in lodash'), details: 'Text of GHSA-35jh-r3h4-6jhm' },
    })
    const found = await advisories([{ ecosystem: 'npm', name: 'minimist', versions: ['1.2.5'] }, { ecosystem: 'npm', name: 'lodash', versions: ['4.17.15'] }], { osv: true, details: true })
    assert.deepEqual(found.map(({ source, id, details }) => ({ source, id, details })), [
      { source: 'registry', id: 'GHSA-35jh-r3h4-6jhm', details: 'Text of GHSA-35jh-r3h4-6jhm' },
      { source: 'registry', id: 'GHSA-xvch-5gv4-984h', details: 'Text of GHSA-xvch-5gv4-984h' },
    ])
    assert.deepEqual(calls.filter((url) => url.startsWith(VULN)).toSorted(), [`${VULN}GHSA-35jh-r3h4-6jhm`, `${VULN}GHSA-xvch-5gv4-984h`], 'each record read once')
  })

  it("gives a registry row the time GitHub published its GHSA, of OSV's record it reads or another package's row does, unless a repository published it first", async () => {
    const lodash = row({ id: 3, url: 'https://github.com/advisories/GHSA-35jh-r3h4-6jhm', title: 'Command Injection in lodash', vulnerable_versions: '<4.17.21' })
    const qs = row({ id: 4, url: 'https://github.com/advisories/GHSA-hrpp-h998-j3pp', title: 'Prototype Pollution in qs', vulnerable_versions: '<6.10.3' })
    // minimist-fork's of minimist's GHSA, which OSV does not answer for: its time is the GHSA's all the same.
    const asked = ['minimist@1.2.5', 'minimist-fork@1.2.5', 'lodash@4.17.15', 'qs@6.10.0'].map((pair) => pair.split('@')).map(([name, version]) => ({ ecosystem: 'npm', name, versions: [version] }))
    const stub = () => stubBoth({ minimist: [row()], 'minimist-fork': [row()], lodash: [lodash], qs: [qs] }, { 'minimist@1.2.5': ['GHSA-xvch-5gv4-984h'], 'qs@6.10.0': ['GHSA-hrpp-h998-j3pp'] }, {
      'GHSA-xvch-5gv4-984h': { ...record('GHSA-xvch-5gv4-984h', 'minimist', 'Prototype Pollution in minimist'), published: '2022-03-18T00:01:09Z' },
      'GHSA-35jh-r3h4-6jhm': { ...record('GHSA-35jh-r3h4-6jhm', 'lodash', 'Command Injection in lodash'), published: '2021-05-06T16:05:48Z' },
      // Its repository's first, as its page there tells: GitHub's time is when it reviewed it.
      'GHSA-hrpp-h998-j3pp': { ...record('GHSA-hrpp-h998-j3pp', 'qs', 'Prototype Pollution in qs'), published: '2022-12-06T00:00:00Z', references: [{ type: 'WEB', url: 'https://github.com/ljharb/qs/security/advisories/GHSA-hrpp-h998-j3pp' }] },
    })
    // `osv` reads the records of what OSV answers for, `details` of every GHSA.
    for (const [options, lodashTime] of [[{ osv: true }, undefined], [{ details: true }, '2021-05-06T16:05:48.000Z'], [{}, undefined]]) {
      stub()
      const found = await advisories(asked, options)
      const minimistTime = Object.keys(options).length > 0 ? '2022-03-18T00:01:09.000Z' : undefined
      assert.deepEqual(found.map(({ name, source, id, published }) => [name, source, id, published]), [
        ['lodash', 'registry', 'GHSA-35jh-r3h4-6jhm', lodashTime],
        ['minimist', 'registry', 'GHSA-xvch-5gv4-984h', minimistTime],
        ['minimist-fork', 'registry', 'GHSA-xvch-5gv4-984h', minimistTime],
        ['qs', 'registry', 'GHSA-hrpp-h998-j3pp', undefined],
      ], JSON.stringify(options))
    }
  })

  // The registry's row of an advisory scored in CVSS 4.0 alone, as axios's
  // GHSA-c29m-xwm3-cm6r: a score of 0 and no vector. OSV's record gives the
  // vector, which scores 8.2.
  const V3 = 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H'
  const V4 = 'CVSS:4.0/AV:N/AC:L/AT:P/PR:N/UI:N/VC:N/VI:N/VA:H/SC:N/SI:N/SA:N'
  const scored = (id, title, vector) => ({ ...record(id, 'axios', title), severity: [{ type: 'CVSS_V4', score: vector }] })
  const axios = () => [
    row({ id: 1, url: 'https://github.com/advisories/GHSA-c29m-xwm3-cm6r', title: 'Axios: ReDoS in fromDataURI', severity: 'high', vulnerable_versions: '<1.16.0', cwe: ['CWE-1333'], cvss: { score: 0, vectorString: null } }),
    row({ id: 2, url: 'https://github.com/advisories/GHSA-4hjh-wcwx-xvwj', title: 'Axios is vulnerable to DoS attack', severity: 'high', vulnerable_versions: '<1.12.0', cwe: ['CWE-770'], cvss: { score: 7.5, vectorString: V3 } }),
  ]
  const axiosRecords = {
    'GHSA-c29m-xwm3-cm6r': scored('GHSA-c29m-xwm3-cm6r', 'Axios: ReDoS in fromDataURI', V4),
    // Its own vector stands, whatever OSV's record says.
    'GHSA-4hjh-wcwx-xvwj': scored('GHSA-4hjh-wcwx-xvwj', 'Axios is vulnerable to DoS attack', V4.replace('VC:N', 'VC:H')),
  }
  const vectors = (found) => found.map(({ source, id, cvss, cvssVector }) => ({ source, id, cvss, cvssVector }))

  it('with details, gives a registry row without a vector that of OSV\'s record it reads, scored, and leaves one with a vector its own', async () => {
    const calls = stubBoth({ axios: axios() }, {}, axiosRecords)
    const asked = [{ ecosystem: 'npm', name: 'axios', versions: ['1.11.0'] }]
    assert.deepEqual(vectors(await advisories(asked, { details: true })), [
      { source: 'registry', id: 'GHSA-c29m-xwm3-cm6r', cvss: 8.2, cvssVector: V4 },
      { source: 'registry', id: 'GHSA-4hjh-wcwx-xvwj', cvss: 7.5, cvssVector: V3 },
    ])
    assert.equal(calls.filter((url) => url.startsWith(VULN)).length, 2)
    // Unasked, OSV is asked nothing, and the registry's row stays as it is.
    stubBoth({ axios: axios() }, {}, {})
    assert.deepEqual(vectors(await advisories(asked)).map(({ cvssVector }) => cvssVector), [undefined, V3])
  })

  it('with osv or details, tells a registry row without a vector by the one its OSV record\'s text states, and gives it no further', async () => {
    const registry = { axios: [row({ id: 1, url: 'https://github.com/advisories/GHSA-c29m-xwm3-cm6r', title: 'Denial of Service in axios', severity: 'high', vulnerable_versions: '<1.16.0', cwe: [], cvss: { score: 0, vectorString: null } })] }
    const records = { 'GHSA-c29m-xwm3-cm6r': { ...record('GHSA-c29m-xwm3-cm6r', 'axios', 'Denial of Service in axios'), details: `**CVSS**: 7.5. ${V3}` } }
    for (const options of [{ osv: true }, { osv: true, details: true }, { details: true }]) {
      stubBoth(registry, { 'axios@1.11.0': ['GHSA-c29m-xwm3-cm6r'] }, records)
      const found = await advisories([{ ecosystem: 'npm', name: 'axios', versions: ['1.11.0'] }], options)
      assert.deepEqual(found.map(({ source, id, dosOnly, ...rest }) => [source, id, dosOnly, ['cvss', 'cvssVector', 'statedVector'].filter((key) => Object.hasOwn(rest, key))]), [
        ['registry', 'GHSA-c29m-xwm3-cm6r', true, []],
      ], JSON.stringify(options))
    }
  })

  it('with osv, gives a registry row without a vector that of OSV\'s record of the same advisory, scored', async () => {
    stubBoth({ axios: axios() }, { 'axios@1.11.0': ['GHSA-c29m-xwm3-cm6r', 'GHSA-4hjh-wcwx-xvwj'] }, axiosRecords)
    const found = await advisories([{ ecosystem: 'npm', name: 'axios', versions: ['1.11.0'] }], { osv: true })
    assert.deepEqual(vectors(found), [
      { source: 'registry', id: 'GHSA-c29m-xwm3-cm6r', cvss: 8.2, cvssVector: V4 },
      { source: 'registry', id: 'GHSA-4hjh-wcwx-xvwj', cvss: 7.5, cvssVector: V3 },
    ])
  })

  it('tells OSV of no package whose name the registry serves no one, a private one or another registry\'s; a version it took down, of a name it serves, it does', async () => {
    const queries = []
    const calls = stubBoth({}, { 'flatmap-stream@0.1.1': ['MAL-2025-20690'] }, {
      'MAL-2025-20690': record('MAL-2025-20690', 'flatmap-stream', 'Malicious code in flatmap-stream (npm)'),
    }, ['@acme/secret', 'internal-only'])
    const fetch = globalThis.fetch
    globalThis.fetch = (url, init) => {
      if (String(url) === BATCH) queries.push(...JSON.parse(init.body).queries)
      return fetch(url, init)
    }
    const found = await advisories([
      // Taken down by npm, which keeps its name.
      { ecosystem: 'npm', name: 'flatmap-stream', versions: ['0.1.1'] },
      { ecosystem: 'npm', name: '@acme/secret', versions: ['1.0.0'] },
      { ecosystem: 'npm', name: 'internal-only', versions: ['3.1.4'] },
    ], { osv: true })
    assert.deepEqual(queries, [{ package: { name: 'flatmap-stream', ecosystem: 'npm' }, version: '0.1.1' }])
    assert.deepEqual(found.map(({ name, id }) => [name, id]), [['flatmap-stream', 'MAL-2025-20690']])
    assert.deepEqual(calls.filter((url) => LATEST.test(url)).toSorted(), [
      'https://registry.npmjs.org/@acme/secret/latest',
      'https://registry.npmjs.org/flatmap-stream/latest',
      'https://registry.npmjs.org/internal-only/latest',
    ], 'an unscoped name asked too')
    assert.ok(calls.includes(BULK), 'the registry is asked for every one\'s advisories, as before')
    // No public name: OSV isn't asked.
    calls.length = 0
    assert.deepEqual(await advisories([{ ecosystem: 'npm', name: '@acme/secret', versions: ['1.0.0'] }], { osv: true }), [])
    assert.ok(!calls.some((url) => url.startsWith('https://api.osv.dev/')), calls.join('\n'))
  })

  it('keeps a name found public for a month, and asks again each time of one not found', async () => {
    const calls = stubBoth({}, {}, {}, ['@acme/secret'])
    const cache = mapStore()
    const ask = () => advisories([{ ecosystem: 'npm', name: 'nx', versions: ['21.4.0'] }, { ecosystem: 'npm', name: '@acme/secret', versions: ['1.0.0'] }], { osv: true, cache })
    await ask()
    assert.equal(cache.get('npm/public', 'nx').public, true)
    assert.equal(cache.get('npm/public', '@acme/secret'), undefined, 'one not found is not kept')
    calls.length = 0
    await ask()
    assert.deepEqual(calls.filter((url) => LATEST.test(url)), ['https://registry.npmjs.org/@acme/secret/latest'])
    cache.set('npm/public', 'nx', { ...cache.get('npm/public', 'nx'), at: Date.now() - 31 * 24 * 60 * 60 * 1000 })
    calls.length = 0
    await ask()
    assert.deepEqual(calls.filter((url) => LATEST.test(url)).toSorted(), ['https://registry.npmjs.org/@acme/secret/latest', 'https://registry.npmjs.org/nx/latest'], 'a month on, asked again')
  })

  it('takes a name whose latest version the registry doesn\'t answer with, or not for that name, for one served to no one, and goes on', async () => {
    const cache = mapStore()
    for (const [what, latest] of [
      ['401', () => Promise.resolve(Response.json({}, { status: 401 }))],
      ['403', () => Promise.resolve(Response.json({}, { status: 403 }))],
      ['503', () => Promise.resolve(Response.json({}, { status: 503 }))],
      ['a redirect', () => Promise.resolve(new Response(null, { status: 301, headers: { location: 'https://evil.example/nx' } }))],
      ['no answer', () => Promise.reject(new TypeError('fetch failed'))],
      ['another name\'s document', () => Promise.resolve(Response.json({ name: 'other', version: '1.0.0' }))],
      ['no JSON', () => Promise.resolve(new Response('<html>', { status: 200 }))],
    ]) {
      const calls = stubBoth({ nx: [row({ url: 'https://github.com/advisories/GHSA-cxm3-wv7p-598c', title: 'Malicious versions of Nx', vulnerable_versions: '=21.5.0' })] }, { 'nx@21.5.0': ['MAL-2025-41443'] }, {})
      const fetch = globalThis.fetch
      globalThis.fetch = (url, init = {}) => (LATEST.test(String(url)) ? latest() : fetch(url, init))
      const found = await npm([{ name: 'nx', version: '21.5.0' }], { osv: true, cache })
      assert.deepEqual(found.map(({ source, id }) => [source, id]), [['registry', 'GHSA-cxm3-wv7p-598c']], `${what}: the registry's advisories all the same`)
      assert.ok(!calls.includes(BATCH), `${what}: OSV not asked`)
    }
    assert.equal(cache.get('npm/public', 'nx'), undefined, 'none kept')
  })

  it('takes a name with no `latest` tag for public where the package\'s document answers a HEAD, and only then asks it', async () => {
    const calls = stubBoth({}, { 'tagless@1.0.0': ['MAL-2025-1'] }, { 'MAL-2025-1': record('MAL-2025-1', 'tagless', 'Malicious code in tagless (npm)') }, ['@acme/secret'], ['tagless'])
    const found = await advisories([
      { ecosystem: 'npm', name: 'tagless', versions: ['1.0.0'] },
      { ecosystem: 'npm', name: '@acme/secret', versions: ['1.0.0'] },
      { ecosystem: 'npm', name: 'nx', versions: ['21.4.0'] },
    ], { osv: true })
    assert.deepEqual(found.map(({ name, id }) => [name, id]), [['tagless', 'MAL-2025-1']], 'one published with --tag alone, or unpublished whole, asked of OSV')
    assert.deepEqual(calls.filter((url) => url.startsWith('HEAD ')).toSorted(), ['HEAD https://registry.npmjs.org/@acme/secret', 'HEAD https://registry.npmjs.org/tagless'],
      'a HEAD only where its latest version is 404: not for nx')
  })

  it('checks 32 names at once', async () => {
    const calls = stubBoth({}, {}, {})
    const fetch = globalThis.fetch
    let open = 0
    let most = 0
    globalThis.fetch = async (url, init) => {
      if (!LATEST.test(String(url))) return await fetch(url, init)
      most = Math.max(most, ++open)
      await new Promise((resolve) => {
        setTimeout(resolve, 5)
      })
      open--
      return await fetch(url, init)
    }
    await advisories(Array.from({ length: 70 }, (_, i) => ({ ecosystem: 'npm', name: `pkg-${i}`, versions: ['1.0.0'] })), { osv: true })
    assert.equal(most, 32)
    assert.equal(calls.filter((url) => LATEST.test(url)).length, 70)
  })

  it('asks OSV of nothing without it', async () => {
    const calls = stubBoth({}, { 'nx@21.5.0': ['MAL-2025-41443'] }, {})
    assert.deepEqual(await npm([{ name: 'nx', version: '21.5.0' }]), [])
    assert.deepEqual(calls, [BULK])
  })

  it('throws where OSV fails, as for cargo and composer', async () => {
    stubBoth({}, {}, {})
    const fetch = globalThis.fetch
    globalThis.fetch = (url, init) => (String(url) === BATCH ? Promise.resolve(Response.json({ error: 'nope' }, { status: 503 })) : fetch(url, init))
    await assert.rejects(npm([{ name: 'nx', version: '21.5.0' }], { osv: true }), (err) => err instanceof HttpError && err.status === 503)
  })
})

describe('npm, with a GitHub client', () => {
  const REPO_ADVISORIES = listing('acme/mono')
  const REPO = 'https://api.github.com/repos/acme/mono'
  const GIVEN = listing('acme/given')
  const repoAdvisory = (ghsa, vulnerabilities, overrides = {}) => ({
    ghsa_id: ghsa,
    state: 'published',
    summary: `Advisory ${ghsa}`,
    severity: 'medium',
    cwe_ids: ['CWE-79'],
    cvss_severities: { cvss_v3: { vector_string: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N', score: 6.1 }, cvss_v4: { vector_string: null, score: null } },
    vulnerabilities,
    ...overrides,
  })

  // The registry (bulk advisories, and `latest` documents naming each
  // package's repo) and GitHub, each answering from what is given.
  function stubAll({ bulk = {}, repos = {}, github: answers = {} }) {
    const calls = []
    globalThis.fetch = (url, init = {}) => {
      url = String(url)
      calls.push(url)
      if (url === BULK) return Promise.resolve(Response.json(bulk))
      // A version's document, naming the repo `repos` gives the package,
      // or by version, the one `repos[name][version]` gives.
      const document = /^https:\/\/registry\.npmjs\.org\/(.+)\/(\d[^/]*)$/u.exec(url)
      if (document) {
        const [name, version] = [decodeURIComponent(document[1]), document[2]]
        const repo = typeof repos[name] === 'object' ? repos[name][version] : Object.hasOwn(repos, name) && repos[name]
        return Promise.resolve(repo ? Response.json({ name, version, repository: { url: `git+https://github.com/${repo}.git` } }) : Response.json({ error: 'Not found' }, { status: 404 }))
      }
      if (Object.hasOwn(answers, url)) {
        const answer = answers[url]
        return Promise.resolve(answer instanceof Response ? answer.clone() : Response.json(answer))
      }
      return Promise.reject(new Error(`unexpected request: ${url} ${init.method ?? 'GET'}`))
    }
    return calls
  }

  it('adds what the repository publishes and the registry does not have, for the packages it is named for', async () => {
    stubAll({
      bulk: { 'mono-a': [row({ id: 7, url: 'https://github.com/advisories/GHSA-aaaa-aaaa-aaaa', vulnerable_versions: '<1.0.1' })] },
      repos: { 'mono-a': 'acme/mono', 'mono-b': 'acme/mono' },
      github: {
        [REPO_ADVISORIES]: [
          // Reviewed, and the registry's range stops short of 2.0.5, which the
          // repository's newer one covers: 2.0.5 joins the registry's row.
          repoAdvisory('GHSA-aaaa-aaaa-aaaa', [vuln('mono-a', '< 3.0.0')]),
          // Two disjoint ranges are two entries, and one row.
          repoAdvisory('GHSA-bbbb-bbbb-bbbb', [vuln('mono-a', '>= 1.0.0, < 1.2.6'), vuln('mono-a', '>= 2.0.0, < 2.1.0'), vuln('mono-a', '>= 3.0.0')]),
          // Another package in the repo, one not asked, another ecosystem.
          repoAdvisory('GHSA-cccc-cccc-cccc', [vuln('mono-b', 'not a range'), vuln('mono-c', '< 9.0.0'), vuln('mono-a', '< 9.0.0', 'pip')], { severity: null, cvss_severities: null, cwe_ids: null }),
          repoAdvisory('GHSA-dddd-dddd-dddd', [vuln('mono-a', '< 9.0.0')], { withdrawn_at: '2026-01-01T00:00:00Z' }),
        ],
      },
    })
    const found = await npm([
      { name: 'mono-a', version: '1.0.0' },
      { name: 'mono-a', version: '2.0.5' },
      { name: 'mono-b', version: '4.0.0' },
    ], { github, repoAdvisories: true })
    // Its own page, which GitHub's database may not have yet.
    const page = (ghsa) => `https://github.com/acme/mono/security/advisories/${ghsa}`
    const common = { ecosystem: 'npm', source: 'repository', aliases: [], severity: 'moderate', cvss: 6.1, cvssVector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N', cwe: ['CWE-79'] }
    assert.deepEqual(found, [
      {
        ecosystem: 'npm', name: 'mono-a', source: 'registry', id: 'GHSA-aaaa-aaaa-aaaa', ghsa: 'GHSA-aaaa-aaaa-aaaa', url: 'https://github.com/advisories/GHSA-aaaa-aaaa-aaaa', aliases: [],
        title: 'Prototype Pollution in minimist', severity: 'critical',
        cvss: 9.8, cvssVector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H', cwe: ['CWE-1321', 'CWE-79'], range: '<1.0.1 || < 3.0.0', versions: ['1.0.0', '2.0.5'], dosOnly: false,
      },
      { ...common, name: 'mono-a', id: 'GHSA-bbbb-bbbb-bbbb', ghsa: 'GHSA-bbbb-bbbb-bbbb', url: page('GHSA-bbbb-bbbb-bbbb'), title: 'Advisory GHSA-bbbb-bbbb-bbbb', range: '>= 1.0.0, < 1.2.6 || >= 2.0.0, < 2.1.0', versions: ['1.0.0', '2.0.5'], dosOnly: false },
      {
        ecosystem: 'npm', name: 'mono-b', source: 'repository', id: 'GHSA-cccc-cccc-cccc', ghsa: 'GHSA-cccc-cccc-cccc', url: page('GHSA-cccc-cccc-cccc'), aliases: [], title: 'Advisory GHSA-cccc-cccc-cccc', cwe: [], range: 'not a range', versions: ['4.0.0'],
      },
    ])
  })

  it('tells a denial of service by the vector its text states, where its fields have none, and gives that vector no further', async () => {
    const description = '**CWE**: CWE-770. Allocation of Resources Without Limits or Throttling\n**CVSS**: 7.5. CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H'
    stubAll({
      repos: { 'mono-a': 'acme/mono' },
      github: { [REPO_ADVISORIES]: [repoAdvisory('GHSA-aaaa-aaaa-aaaa', [vuln('mono-a', '<= 1.4.30')], {
        summary: 'Denial of Service via Unbounded Array Index in multipart/form-data Field Names', severity: 'high', cwe_ids: null, cvss_severities: null, description,
      })] },
    })
    const [found] = await npm([{ name: 'mono-a', version: '1.4.30' }], { github, repoAdvisories: true })
    assert.equal(found.dosOnly, true)
    assert.deepEqual(['cvss', 'cvssVector', 'statedVector', 'details'].filter((key) => Object.hasOwn(found, key)), [])
    const [told] = await npm([{ name: 'mono-a', version: '1.4.30' }], { github, repoAdvisories: true, details: true })
    assert.deepEqual([told.dosOnly, told.details, told.cvssVector], [true, description, undefined])
  })

  it('gives a registry row without a vector the one its repository\'s text of the same advisory states, there of more versions or not', async () => {
    const description = '**CVSS**: 7.5. CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H'
    stubAll({
      bulk: { 'mono-a': [row({ id: 7, url: 'https://github.com/advisories/GHSA-aaaa-aaaa-aaaa', title: 'Denial of Service in mono-a', severity: 'high', vulnerable_versions: '<1.0.1', cwe: [], cvss: { score: 0, vectorString: null } })] },
      repos: { 'mono-a': 'acme/mono' },
      github: { [REPO_ADVISORIES]: [repoAdvisory('GHSA-aaaa-aaaa-aaaa', [vuln('mono-a', '< 3.0.0')], { severity: 'high', cwe_ids: null, cvss_severities: null, description })] },
    })
    // 1.0.0 alone, the registry's row takes the repository's; with 2.0.5, beyond the registry's range, the two join.
    for (const versions of [['1.0.0'], ['1.0.0', '2.0.5']]) {
      const found = await npm(versions.map((version) => ({ name: 'mono-a', version })), { github, repoAdvisories: true })
      assert.deepEqual(found.map((each) => [each.source, each.versions, each.dosOnly, ['cvss', 'cvssVector', 'statedVector'].filter((key) => Object.hasOwn(each, key))]), [
        ['registry', versions, true, []],
      ], String(versions))
    }
  })

  it("gives the time its repository published an advisory, to a registry row of its GHSA too, there of more versions or not, where earlier than GitHub's", async () => {
    stubAll({
      bulk: { 'mono-a': [row({ id: 7, url: 'https://github.com/advisories/GHSA-aaaa-aaaa-aaaa', vulnerable_versions: '<1.0.1' })] },
      repos: { 'mono-a': 'acme/mono' },
      github: {
        [REPO_ADVISORIES]: [
          repoAdvisory('GHSA-aaaa-aaaa-aaaa', [vuln('mono-a', '< 3.0.0')], { published_at: '2026-03-04T05:06:07Z' }),
          repoAdvisory('GHSA-bbbb-bbbb-bbbb', [vuln('mono-a', '< 3.0.0')], { published_at: '2026-03-05T06:07:08.5Z' }),
          // None where GitHub gives no time of its form.
          repoAdvisory('GHSA-cccc-cccc-cccc', [vuln('mono-a', '< 3.0.0')], { published_at: 'March 6, 2026' }),
          repoAdvisory('GHSA-dddd-dddd-dddd', [vuln('mono-a', '< 3.0.0')], { published_at: '2026-02-30T00:00:00Z' }),
        ],
        // GitHub's time, of a record that does not name the repository's advisory, is not the repository's.
        'https://api.osv.dev/v1/vulns/GHSA-aaaa-aaaa-aaaa': { id: 'GHSA-aaaa-aaaa-aaaa', aliases: [], published: '2026-03-20T00:00:00Z' },
      },
    })
    // 1.0.0 alone, the registry's row takes the repository's; with 2.0.5, beyond the registry's range, the two join.
    for (const [versions, details] of [[['1.0.0'], false], [['1.0.0', '2.0.5'], false], [['1.0.0'], true], [['1.0.0', '2.0.5'], true]]) {
      const found = await npm(versions.map((version) => ({ name: 'mono-a', version })), { github, repoAdvisories: true, details })
      assert.deepEqual(found.map(({ source, id, published }) => [source, id, published]), [
        ['registry', 'GHSA-aaaa-aaaa-aaaa', '2026-03-04T05:06:07.000Z'],
        ['repository', 'GHSA-bbbb-bbbb-bbbb', '2026-03-05T06:07:08.500Z'],
        ['repository', 'GHSA-cccc-cccc-cccc', undefined],
        ['repository', 'GHSA-dddd-dddd-dddd', undefined],
      ], `${versions} ${details}`)
    }
    // The registry's alone has none.
    const [alone] = await npm([{ name: 'mono-a', version: '1.0.0' }], {})
    assert.equal(Object.hasOwn(alone, 'published'), false)
  })

  it('rates an advisory its repository publishes beyond the registry\'s range as the worse of the two, its highest score with its own vector', async () => {
    stubAll({
      bulk: { 'mono-a': [row({ id: 7, url: 'https://github.com/advisories/GHSA-aaaa-aaaa-aaaa', severity: 'moderate', vulnerable_versions: '<1.0.1', cvss: { score: 5.3, vectorString: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:L/I:N/A:N' } })] },
      repos: { 'mono-a': 'acme/mono' },
      github: { [REPO_ADVISORIES]: [repoAdvisory('GHSA-aaaa-aaaa-aaaa', [vuln('mono-a', '< 3.0.0')], { severity: 'critical', cvss_severities: { cvss_v3: { vector_string: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H', score: 9.8 }, cvss_v4: { vector_string: null, score: null } } })] },
    })
    const found = await npm([{ name: 'mono-a', version: '1.0.0' }, { name: 'mono-a', version: '2.0.5' }], { github, repoAdvisories: true })
    assert.deepEqual(found.map(({ source, id, severity, cvss, cvssVector, range, versions }) => [source, id, severity, cvss, cvssVector, range, versions]), [
      ['registry', 'GHSA-aaaa-aaaa-aaaa', 'critical', 9.8, 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H', '<1.0.1 || < 3.0.0', ['1.0.0', '2.0.5']],
    ])
  })

  it('ends a range with no end of its own below the version GitHub names as patched', async () => {
    const patched = (name, range, patchedVersions) => ({ ...vuln(name, range), patched_versions: patchedVersions })
    stubAll({
      repos: { 'mono-a': 'acme/mono' },
      github: {
        [REPO_ADVISORIES]: [
          // As vitest's GHSA-82fw-gwwq-j7x9 gives them: one range ended, one
          // only begun, its fix named apart.
          repoAdvisory('GHSA-aaaa-aaaa-aaaa', [patched('mono-a', '>= 2.1.0, < 4.1.11', '4.1.11'), patched('mono-a', '>= 5.0.0-beta.1', '5.0.0-rc.2')]),
          // No range at all, but a fix; and a fix in more than one version,
          // 5.0.3 in 5.0.1's line, which that ends.
          repoAdvisory('GHSA-bbbb-bbbb-bbbb', [patched('mono-a', '', '5.0.0')]),
          repoAdvisory('GHSA-cccc-cccc-cccc', [patched('mono-a', '>= 5.0.0', '5.0.1, 6.0.0')]),
        ],
      },
    })
    const found = await npm(['4.1.10', '4.1.11', '5.0.0-beta.3', '5.0.0-rc.2', '5.0.3'].map((version) => ({ name: 'mono-a', version })), { github, repoAdvisories: true })
    assert.deepEqual(found.map(({ id, range, versions }) => [id, range, versions]), [
      ['GHSA-aaaa-aaaa-aaaa', '>= 2.1.0, < 4.1.11 || >= 5.0.0-beta.1, < 5.0.0-rc.2', ['4.1.10', '5.0.0-beta.3']],
      ['GHSA-bbbb-bbbb-bbbb', '< 5.0.0', ['4.1.10', '4.1.11', '5.0.0-beta.3', '5.0.0-rc.2']],
    ])
  })

  it("ends a range below each line its patched versions end, as Next.js's GHSA-ggv3-7p47-pfv8 needs: `>=9.5.0`, patched in 16.1.7 and 15.5.13", async () => {
    const patched = { patched_versions: '16.1.7, 15.5.13' }
    stubAll({
      // GitHub reviewed mono-a's, so the registry has it as two ranges; not
      // yet mono-b's.
      bulk: {
        'mono-a': [
          row({ id: 7, url: 'https://github.com/advisories/GHSA-aaaa-aaaa-aaaa', vulnerable_versions: '>=9.5.0 <15.5.13' }),
          row({ id: 8, url: 'https://github.com/advisories/GHSA-aaaa-aaaa-aaaa', vulnerable_versions: '>=16.0.0-beta.0 <16.1.7' }),
        ],
      },
      repos: { 'mono-a': 'acme/mono', 'mono-b': 'acme/mono' },
      github: { [REPO_ADVISORIES]: [repoAdvisory('GHSA-aaaa-aaaa-aaaa', [{ ...vuln('mono-a', '>=9.5.0'), ...patched }]), repoAdvisory('GHSA-bbbb-bbbb-bbbb', [{ ...vuln('mono-b', '>=9.5.0'), ...patched }])] },
    })
    const versions = ['9.4.0', '15.5.12', '15.5.13', '16.0.0-canary.1', '16.1.7', '16.2.5']
    const found = await npm(['mono-a', 'mono-b'].flatMap((name) => versions.map((version) => ({ name, version }))), { github, repoAdvisories: true })
    // Neither 16.2.5 nor 15.5.13, each in a line a fix ends.
    assert.deepEqual(found.map(({ name, source, id, range, versions: affected }) => [name, source, id, range, affected]), [
      ['mono-a', 'registry', 'GHSA-aaaa-aaaa-aaaa', '>=9.5.0 <15.5.13 || >=16.0.0-beta.0 <16.1.7', ['15.5.12', '16.0.0-canary.1']],
      ['mono-b', 'repository', 'GHSA-bbbb-bbbb-bbbb', '>=9.5.0, < 15.5.13 || >= 16.0.0-0, < 16.1.7', ['15.5.12', '16.0.0-canary.1']],
    ])
  })

  it('ends a range below its patched version only where it is lower bounds alone, below that version', async () => {
    const patched = (name, range, patchedVersions) => ({ ...vuln(name, range), patched_versions: patchedVersions })
    stubAll({
      repos: { 'mono-a': 'acme/mono' },
      github: {
        [REPO_ADVISORIES]: [
          // Fixed below, or at, where the range begins: bounded, none of it.
          repoAdvisory('GHSA-aaaa-aaaa-aaaa', [patched('mono-a', '>= 3.0.0', '2.2.9')]),
          repoAdvisory('GHSA-bbbb-bbbb-bbbb', [patched('mono-a', '>= 3.0.0', '3.0.0')]),
          // Ended already, if not by a `<`.
          repoAdvisory('GHSA-cccc-cccc-cccc', [patched('mono-a', '= 3.1.2', '3.1.2')]),
          repoAdvisory('GHSA-dddd-dddd-dddd', [patched('mono-a', '^3.1.0', '3.1.3')]),
          // Lower bounds alone, partial ones too, fixed above them.
          repoAdvisory('GHSA-eeee-eeee-eeee', [patched('mono-a', '> 3.0.0, >= 3.0.5', '3.1.3'), patched('mono-a', '>= 3', '3.1.0')]),
          // Fixed in the next release: bounded, as 3.1.3-0 is in between.
          repoAdvisory('GHSA-ffff-ffff-ffff', [patched('mono-a', '> 3.1.2', '3.1.3')]),
          // Lower bounds as semver writes them, without a comma; alternatives,
          // which `< 3.1.3` would end only one of, as given.
          repoAdvisory('GHSA-gggg-gggg-gggg', [patched('mono-a', '>= 3.0.0 >= 3.0.5', '3.1.3'), patched('mono-a', '>= 3.2.0 || >= 3.0.0', '3.1.3')]),
          // Lower bounds semver reads as every version.
          repoAdvisory('GHSA-hhhh-hhhh-hhhh', [patched('mono-a', '>= 0', '3.1.3'), patched('mono-a', '>= 0.0.0-0', '3.1.3'), patched('mono-a', '*', '3.1.3')]),
        ],
      },
    })
    const found = await npm(['3.0.0', '3.1.2', '3.1.3-rc.1', '3.2.0'].map((version) => ({ name: 'mono-a', version })), { github, repoAdvisories: true })
    assert.deepEqual(found.map(({ id, range, versions }) => [id, range, versions]), [
      ['GHSA-aaaa-aaaa-aaaa', '>= 3.0.0', ['3.0.0', '3.1.2', '3.1.3-rc.1', '3.2.0']],
      ['GHSA-bbbb-bbbb-bbbb', '>= 3.0.0', ['3.0.0', '3.1.2', '3.1.3-rc.1', '3.2.0']],
      ['GHSA-cccc-cccc-cccc', '= 3.1.2', ['3.1.2']],
      ['GHSA-dddd-dddd-dddd', '^3.1.0', ['3.1.2', '3.1.3-rc.1', '3.2.0']],
      ['GHSA-eeee-eeee-eeee', '> 3.0.0, >= 3.0.5, < 3.1.3 || >= 3, < 3.1.0', ['3.0.0', '3.1.2', '3.1.3-rc.1']],
      ['GHSA-ffff-ffff-ffff', '> 3.1.2, < 3.1.3', ['3.1.3-rc.1']],
      ['GHSA-gggg-gggg-gggg', '>= 3.0.0 >= 3.0.5, < 3.1.3 || >= 3.2.0 || >= 3.0.0', ['3.0.0', '3.1.2', '3.1.3-rc.1', '3.2.0']],
      ['GHSA-hhhh-hhhh-hhhh', '>= 0, < 3.1.3 || >= 0.0.0-0, < 3.1.3 || *, < 3.1.3', ['3.0.0', '3.1.2', '3.1.3-rc.1']],
    ])
  })

  it('asks no repository without repoAdvisories, and with it, one given as is and the rest looked up, each once', async () => {
    const answers = { repos: { 'mono-a': 'acme/mono', 'mono-b': 'acme/mono' }, github: { [REPO_ADVISORIES]: [], [GIVEN]: [] } }
    const packages = [{ name: 'mono-a', version: '1.0.0' }, { name: 'mono-b', version: '1.0.0' }, { name: 'given', version: '1.0.0', github: 'acme/given' }]
    let calls = stubAll(answers)
    assert.deepEqual(await npm(packages, { github }), [])
    assert.deepEqual(calls, [BULK])
    calls = stubAll(answers)
    assert.deepEqual(await npm([...packages, { name: 'norepo', version: '1.0.0' }], { github, repoAdvisories: true }), [])
    assert.deepEqual(calls.filter((url) => url.startsWith('https://registry.npmjs.org/') && url !== BULK).toSorted(), ['mono-a', 'mono-b', 'norepo'].map((name) => `https://registry.npmjs.org/${name}/1.0.0`))
    assert.deepEqual(calls.filter((url) => url.startsWith('https://api.github.com/')).toSorted(), [GIVEN, REPO_ADVISORIES])
  })

  it("takes the repository the newest version asked names, from that version's document", async () => {
    const calls = stubAll({ repos: { 'mono-a': { '1.0.0': 'acme/old', '2.0.5': 'acme/mono' } }, github: { [REPO_ADVISORIES]: [] } })
    assert.deepEqual(await npm([{ name: 'mono-a', version: '2.0.5' }, { name: 'mono-a', version: '1.0.0' }], { github, repoAdvisories: true }), [])
    assert.deepEqual(calls, [BULK, 'https://registry.npmjs.org/mono-a/2.0.5', REPO_ADVISORIES])
  })

  it('asks one repository spelled in two cases once', async () => {
    const calls = stubAll({ github: { [REPO_ADVISORIES]: [] } })
    await npm([{ name: 'mono-a', version: '1.0.0', github: 'acme/mono' }, { name: 'mono-b', version: '1.0.0', github: 'Acme/Mono' }], { github, repoAdvisories: true })
    assert.deepEqual(calls.filter((url) => url.startsWith('https://api.github.com/')), [REPO_ADVISORIES])
  })

  it('skips a repository gone or blocked, or redirected anywhere but to a repository by its id, and throws on any other failure', async () => {
    const one = [{ name: 'mono-a', version: '1.0.0', github: 'acme/mono' }]
    const options = { github, repoAdvisories: true }
    for (const status of [404, 410, 451]) {
      stubAll({ github: { [REPO_ADVISORIES]: Response.json({ message: 'x' }, { status }) } })
      assert.deepEqual(await npm(one, options), [], String(status))
    }
    // getRepo asked where it leads, and refusing it, whichever redirect it is.
    for (const status of [301, 302, 307, 308]) {
      const elsewhere = new Response('', { status, headers: { location: 'https://example.com/repositories/1' } })
      const calls = stubAll({ github: { [REPO_ADVISORIES]: elsewhere, [REPO]: elsewhere } })
      assert.deepEqual(await npm(one, options), [], String(status))
      assert.deepEqual(calls.filter((url) => url.startsWith('https://api.github.com/')), [REPO_ADVISORIES, REPO], String(status))
    }
    // Or followed to the repository by its id, which redirects again.
    const moved = new Response('', { status: 301, headers: { location: 'https://api.github.com/repositories/1' } })
    const again = new Response('', { status: 307, headers: { location: 'https://api.github.com/repositories/2' } })
    stubAll({ github: { [REPO_ADVISORIES]: moved, [REPO]: moved, 'https://api.github.com/repositories/1': again } })
    assert.deepEqual(await npm(one, options), [])
    for (const status of [403, 500]) {
      stubAll({ github: { [REPO_ADVISORIES]: Response.json({ message: 'x' }, { status }) } })
      await assert.rejects(npm(one, options), (err) => err instanceof HttpError && err.status === status, String(status))
    }
    stubAll({ github: { [REPO_ADVISORIES]: [{ ghsa_id: 'GHSA-aaaa-aaaa-aaaa', state: 'draft', summary: 'x' }] } })
    await assert.rejects(npm(one, options), /advisories: malformed advisory from acme\/mono/u)
  })

  it('lists a repository renamed or transferred by the name GitHub gives it now, its rows on its page there', async () => {
    const moved = new Response('', { status: 301, headers: { location: 'https://api.github.com/repositories/9' } })
    const BY_ID = 'https://api.github.com/repositories/9'
    const calls = stubAll({
      repos: { 'mono-a': 'acme/mono' },
      github: { [REPO_ADVISORIES]: moved, [REPO]: moved, [BY_ID]: { id: 9, full_name: 'other/renamed' }, [listing('other/renamed')]: [repoAdvisory('GHSA-aaaa-aaaa-aaaa', [vuln('mono-a', '< 3.0.0')])] },
    })
    const found = await npm([{ name: 'mono-a', version: '1.0.0' }], { github, repoAdvisories: true })
    assert.deepEqual(found.map(({ source, id, url, versions }) => [source, id, url, versions]), [['repository', 'GHSA-aaaa-aaaa-aaaa', 'https://github.com/other/renamed/security/advisories/GHSA-aaaa-aaaa-aaaa', ['1.0.0']]])
    assert.deepEqual(calls.filter((url) => url.startsWith('https://api.github.com/')), [REPO_ADVISORIES, REPO, BY_ID, listing('other/renamed')])
  })

  it("with details, takes a repository advisory's text from the listing, asking nothing more", async () => {
    const answers = (description) => ({
      repos: { 'mono-a': 'acme/mono' },
      github: {
        [REPO_ADVISORIES]: [
          repoAdvisory('GHSA-aaaa-aaaa-aaaa', [vuln('mono-a', '< 3.0.0')], { description }),
          repoAdvisory('GHSA-bbbb-bbbb-bbbb', [vuln('mono-a', '< 3.0.0')], { description: null }),
        ],
      },
    })
    const one = [{ name: 'mono-a', version: '1.0.0' }]
    const calls = stubAll(answers('### Impact\n\nEvery version before 3.0.0.'))
    const found = await npm(one, { github, repoAdvisories: true, details: true })
    assert.deepEqual(found.map(({ id, details }) => [id, details]), [['GHSA-aaaa-aaaa-aaaa', '### Impact\n\nEvery version before 3.0.0.'], ['GHSA-bbbb-bbbb-bbbb', undefined]])
    assert.deepEqual(calls, [BULK, 'https://registry.npmjs.org/mono-a/1.0.0', REPO_ADVISORIES])
    stubAll(answers('a\uD800b'))
    assert.ok((await npm(one, { github, repoAdvisories: true })).every((entry) => !Object.hasOwn(entry, 'details')))
    stubAll(answers('a\uD800b'))
    await assert.rejects(npm(one, { github, repoAdvisories: true, details: true }), /advisories: malformed details in GHSA-aaaa-aaaa-aaaa/u)
  })

  it("throws when a package's repository cannot be looked up, and skips one the registry does not have", async () => {
    const one = [{ name: 'mono-a', version: '1.0.0' }]
    stubAll({ repos: {} })
    assert.deepEqual(await npm(one, { github, repoAdvisories: true }), [])
    for (const status of [429, 500]) {
      const calls = []
      globalThis.fetch = (url) => {
        calls.push(String(url))
        return Promise.resolve(String(url) === BULK ? Response.json({}) : Response.json({ error: 'x' }, { status }))
      }
      await assert.rejects(npm(one, { github, repoAdvisories: true }), (err) => err instanceof HttpError && err.status === status, String(status))
      assert.deepEqual(calls, [BULK, 'https://registry.npmjs.org/mono-a/1.0.0'])
    }
    globalThis.fetch = (url) => Promise.resolve(String(url) === BULK ? Response.json({}) : Response.json({ name: 'other' }))
    await assert.rejects(npm(one, { github, repoAdvisories: true }), /advisories: the registry answered for "other", not mono-a/u)
  })
})

describe('github', () => {
  const OZ = listing('OpenZeppelin/openzeppelin-contracts')
  const repo = (versions) => advisories([{ ecosystem: 'github', name: 'OpenZeppelin/openzeppelin-contracts', versions }], { github })

  it("counts every range a repository's advisories list, whichever package, in one row an advisory", async () => {
    const calls = stubUrls({
      [OZ]: [
        advisory('GHSA-aaaa-aaaa-aaaa', [vuln('@openzeppelin/contracts', '>= 4.0.0, < 4.9.3'), vuln('@openzeppelin/contracts-upgradeable', '>= 4.0.0, < 4.9.3')]),
        advisory('GHSA-bbbb-bbbb-bbbb', [vuln('@openzeppelin/contracts', '>= 5.0.0, < 5.0.2'), { package: { ecosystem: 'other', name: 'x' }, vulnerable_version_range: null }]),
        advisory('GHSA-cccc-cccc-cccc', [vuln('@openzeppelin/contracts', '< 9.0.0')], { withdrawn_at: '2026-01-01T00:00:00Z' }),
      ],
    })
    const found = await repo(['4.9.0', '5.0.1'])
    assert.deepEqual(calls, [OZ])
    assert.deepEqual(found.map(({ ghsa, range, versions }) => [ghsa, range, versions]), [
      ['GHSA-aaaa-aaaa-aaaa', '>= 4.0.0, < 4.9.3', ['4.9.0']],
      // Its range of none covers every version, as its ranges together do.
      ['GHSA-bbbb-bbbb-bbbb', '', ['4.9.0', '5.0.1']],
    ])
    assert.deepEqual(found[0], {
      ecosystem: 'github', name: 'OpenZeppelin/openzeppelin-contracts', source: 'repository', id: 'GHSA-aaaa-aaaa-aaaa', ghsa: 'GHSA-aaaa-aaaa-aaaa',
      url: 'https://github.com/OpenZeppelin/openzeppelin-contracts/security/advisories/GHSA-aaaa-aaaa-aaaa', aliases: [], title: 'Advisory GHSA-aaaa-aaaa-aaaa', severity: 'high', cwe: [], range: '>= 4.0.0, < 4.9.3', versions: ['4.9.0'],
    })
  })

  it('merges one repository spelled in two cases, under the first spelling', async () => {
    const calls = stubUrls({ [OZ]: [advisory('GHSA-aaaa-aaaa-aaaa', [vuln('@openzeppelin/contracts', '< 5.0.0')])] })
    const found = await advisories([
      { ecosystem: 'github', name: 'OpenZeppelin/openzeppelin-contracts', versions: ['4.9.0'] },
      { ecosystem: 'github', name: 'openzeppelin/OpenZeppelin-Contracts', versions: ['4.8.0'] },
    ], { github })
    assert.deepEqual(calls, [OZ])
    assert.deepEqual(found.map(({ name, url, versions }) => [name, url, versions]), [
      ['OpenZeppelin/openzeppelin-contracts', 'https://github.com/OpenZeppelin/openzeppelin-contracts/security/advisories/GHSA-aaaa-aaaa-aaaa', ['4.8.0', '4.9.0']],
    ])
  })

  it('takes a branch name or 0.0.0 as every version', async () => {
    stubUrls({
      [OZ]: [
        advisory('GHSA-aaaa-aaaa-aaaa', [vuln('@openzeppelin/contracts', '>= 4.0.0, < 4.9.3')]),
        advisory('GHSA-bbbb-bbbb-bbbb', [vuln('@openzeppelin/contracts', '= 5.0.1')]),
      ],
    })
    // A tag or build metadata is still a version, matched as one.
    const found = await repo(['master', 'release/1.x', '0.0.0', 'v4.9.0', '4.9.1+linux', '1.2.3+linux', '5.0.1', '6.0.0'])
    assert.deepEqual(found.map(({ ghsa, versions }) => [ghsa, versions]), [
      ['GHSA-aaaa-aaaa-aaaa', ['0.0.0', '4.9.1+linux', 'master', 'release/1.x', 'v4.9.0']],
      ['GHSA-bbbb-bbbb-bbbb', ['0.0.0', '5.0.1', 'master', 'release/1.x']],
    ])
  })

  it("with details, takes each advisory's text from the listing", async () => {
    const calls = stubUrls({ [OZ]: [advisory('GHSA-aaaa-aaaa-aaaa', [vuln('@openzeppelin/contracts', '< 5.0.0')], { description: 'Reentrancy in ERC777.' })] })
    const found = await advisories([{ ecosystem: 'github', name: 'OpenZeppelin/openzeppelin-contracts', versions: ['4.9.0'] }], { github, details: true })
    assert.deepEqual(found.map(({ id, details }) => [id, details]), [['GHSA-aaaa-aaaa-aaaa', 'Reentrancy in ERC777.']])
    assert.deepEqual(calls, [OZ])
  })

  it('skips a repository gone, and throws on any other failure', async () => {
    stubUrls({ [OZ]: Response.json({ message: 'Not Found' }, { status: 404 }) })
    assert.deepEqual(await repo(['4.9.0']), [])
    stubUrls({ [OZ]: Response.json({ message: 'rate limited' }, { status: 403 }) })
    await assert.rejects(repo(['4.9.0']), { name: 'HttpError', status: 403 })
    stubUrls({ [OZ]: [advisory('GHSA-aaaa-aaaa-aaaa', [{ package: null, vulnerable_version_range: 42 }])] })
    await assert.rejects(repo(['4.9.0']), /advisories: malformed range in GHSA-aaaa-aaaa-aaaa/u)
  })

  it('refuses what is not `owner/name` at a version or branch, before any request', async () => {
    const calls = stubUrls({})
    for (const name of ['openzeppelin-contracts', 'a/b/c', '../x', undefined]) {
      await assert.rejects(advisories([{ ecosystem: 'github', name, versions: ['1.0.0'] }], { github }), /advisories: package\.name must be "owner\/name"/u, String(name))
    }
    for (const version of ['', 'a b', 'x..y', 'main.lock', '-x', ['main'], undefined]) {
      await assert.rejects(repo([version]), /advisories: package\.versions must be a version or a branch name/u, String(version))
    }
    assert.deepEqual(calls, [])
  })
})

describe('soldeer', () => {
  const soldeer = as('soldeer', { github })
  const projectUrl = (name) => `https://api.soldeer.xyz/api/v1/project?project_name=${encodeURIComponent(name)}`
  // Soldeer's answer for a project with that `github_url`, or none without.
  const project = (name, githubUrl) => [projectUrl(name), { data: githubUrl === undefined ? [] : [{ name, github_url: githubUrl }] }]

  it("counts every range the project's repository lists, whichever package, with the repository from Soldeer", async () => {
    const answers = Object.fromEntries([
      project('@openzeppelin-contracts', 'https://github.com/OpenZeppelin/openzeppelin-contracts'),
      project('forge-std', 'https://github.com/foundry-rs/forge-std'),
      project('unlinked', ''),
      project('elsewhere', 'https://gitlab.com/acme/elsewhere'),
      project('not-on-soldeer'),
      [listing('OpenZeppelin/openzeppelin-contracts'), [
        advisory('GHSA-aaaa-aaaa-aaaa', [vuln('@openzeppelin/contracts', '>= 4.0.0, < 4.9.3')]),
        advisory('GHSA-bbbb-bbbb-bbbb', [vuln('@openzeppelin/contracts', '>= 5.0.0, < 5.0.2')]),
      ]],
      [listing('foundry-rs/forge-std'), []],
    ])
    const calls = stubUrls(answers)
    const found = await advisories([
      { ecosystem: 'soldeer', name: '@openzeppelin-contracts', versions: ['5.0.1', '4.9.0', '5.7.0-rc.0'] },
      ...['forge-std', 'unlinked', 'elsewhere', 'not-on-soldeer'].map((name) => ({ ecosystem: 'soldeer', name, versions: ['1.0.0'] })),
    ], { github })
    assert.deepEqual(calls.toSorted(), Object.keys(answers).toSorted())
    assert.deepEqual(found.map(({ name, ghsa, range, versions }) => [name, ghsa, range, versions]), [
      ['@openzeppelin-contracts', 'GHSA-aaaa-aaaa-aaaa', '>= 4.0.0, < 4.9.3', ['4.9.0']],
      ['@openzeppelin-contracts', 'GHSA-bbbb-bbbb-bbbb', '>= 5.0.0, < 5.0.2', ['5.0.1']],
    ])
    assert.deepEqual(found[0], {
      ecosystem: 'soldeer', name: '@openzeppelin-contracts', source: 'repository', id: 'GHSA-aaaa-aaaa-aaaa', ghsa: 'GHSA-aaaa-aaaa-aaaa',
      url: 'https://github.com/OpenZeppelin/openzeppelin-contracts/security/advisories/GHSA-aaaa-aaaa-aaaa', aliases: [], title: 'Advisory GHSA-aaaa-aaaa-aaaa', severity: 'high', cwe: [], range: '>= 4.0.0, < 4.9.3', versions: ['4.9.0'],
    })
  })

  it('asks a repository given without asking Soldeer', async () => {
    const calls = stubUrls({ [listing('acme/fork')]: [advisory('GHSA-aaaa-aaaa-aaaa', [vuln('anything', '< 2.0.0')])] })
    const found = await soldeer([{ name: 'forge-std', version: '1.9.2', github: 'acme/fork' }])
    assert.deepEqual(found.map(({ name, id, versions }) => [name, id, versions]), [['forge-std', 'GHSA-aaaa-aaaa-aaaa', ['1.9.2']]])
    assert.deepEqual(calls, [listing('acme/fork')])
  })

  it("with details, takes each advisory's text from the listing", async () => {
    const calls = stubUrls({ [listing('acme/fork')]: [advisory('GHSA-aaaa-aaaa-aaaa', [vuln('anything', '< 2.0.0')], { description: 'Unchecked call.' })] })
    const found = await soldeer([{ name: 'forge-std', version: '1.9.2', github: 'acme/fork' }], { github, details: true })
    assert.deepEqual(found.map(({ id, details }) => [id, details]), [['GHSA-aaaa-aaaa-aaaa', 'Unchecked call.']])
    assert.deepEqual(calls, [listing('acme/fork')])
  })

  it('takes a version semver cannot read, a bare number or a commit, as every version', async () => {
    stubUrls(Object.fromEntries([
      project('lib', 'https://github.com/acme/lib'),
      [listing('acme/lib'), [advisory('GHSA-aaaa-aaaa-aaaa', [vuln('lib', '>= 1.0.0, < 1.2.0')]), advisory('GHSA-bbbb-bbbb-bbbb', [vuln('lib', '>= 3.0.0')])]],
    ]))
    const commit = '1d9650e951204a0ddce9ff89c32f1997984cef4d'
    const found = await advisories([{ ecosystem: 'soldeer', name: 'lib', versions: ['1.1.0', '1.2.0', 'v1.1.5', '1.0.2-solc-0.8-simulate', '2', commit] }], { github })
    assert.deepEqual(found.map(({ id, versions }) => [id, versions]), [
      ['GHSA-aaaa-aaaa-aaaa', ['1.0.2-solc-0.8-simulate', '1.1.0', commit, '2', 'v1.1.5']],
      ['GHSA-bbbb-bbbb-bbbb', [commit, '2']],
    ])
  })

  it('refuses a malformed name or version, or no GitHub client, before any request', async () => {
    const calls = stubUrls({})
    for (const name of ['ab', 'Forge-std', 'forge-std-', '../x', 'a/b', undefined]) {
      await assert.rejects(soldeer([{ name, version: '1.0.0' }]), /advisories: package\.name must be a Soldeer package name/u, String(name))
    }
    for (const version of ['', '-1', '1.0.0/x', '1 0', ['1.0.0'], undefined]) {
      await assert.rejects(soldeer([{ name: 'forge-std', version }]), /advisories: package\.versions must be letters, digits/u, String(version))
    }
    await assert.rejects(soldeer([{ name: 'forge-std', version: '1.9.2' }], {}), /advisories: soldeer packages need a github client/u)
    assert.deepEqual(calls, [])
  })

  it('throws when Soldeer fails, or answers malformed or about another project', async () => {
    const one = [{ name: 'forge-std', version: '1.9.2' }]
    for (const [answer, error] of [
      [Response.json({ status: 'fail' }, { status: 500 }), { name: 'HttpError', status: 500 }],
      [{ status: 'success' }, /advisories: expected a list of projects from Soldeer for forge-std/u],
      [{ data: {} }, /advisories: expected a list of projects from Soldeer for forge-std/u],
      [{ data: [{ name: 'forge', github_url: 'https://github.com/acme/forge' }] }, /advisories: Soldeer answered for "forge", not forge-std/u],
      [{ data: [null] }, /advisories: Soldeer answered for undefined, not forge-std/u],
    ]) {
      stubUrls({ [projectUrl('forge-std')]: answer })
      await assert.rejects(soldeer(one), error, JSON.stringify(answer))
    }
  })
})
