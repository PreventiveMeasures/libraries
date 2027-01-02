import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import { HttpError, advisories } from '../advisories.js'
import { BATCH, BULK, GITHUB_API, VULN, byUrl, cvss3, github, listing, osv, repoAdvisory, restoreFetch, stubFetch, stubUrls, urlsOf, vuln } from './advisories-stub.js'
import { mapStore } from './cache-store.js'

afterEach(restoreFetch)

const REGISTRY = 'https://registry.npmjs.org/'
const npm = (name, versions, rest) => ({ ecosystem: 'npm', name, versions, ...rest })
const httpError = (status) => (err) => err instanceof HttpError && err.status === status

// The registry's bulk endpoint alone, answering `bulk`, name -> its rows.
const stubBulk = (bulk) => stubFetch(byUrl({ [BULK]: bulk }))

// `answers` by URL, then the registry, OSV, and GitHub's advisory database,
// which has nothing else. The registry answers `bulk` of the names asked;
// has every package but those `hidden`, each with a latest version but
// those `untagged`; and has any other version of a package in `repos`,
// naming its repository there. `hits` and `records` are as osv takes them.
const GITHUB_ADVISORIES = 'https://raw.githubusercontent.com/github/advisory-database/main/advisories/'
const DOCUMENT = /^https:\/\/registry\.npmjs\.org\/((?:@[^/]+\/)?[^/]+)(?:\/([^/]+))?$/u
function stubNpm({ answers = {}, bulk = {}, hidden = [], untagged = [], repos = {}, hits, records } = {}) {
  const notFound = () => Response.json('Not Found', { status: 404 })
  return stubFetch(byUrl(answers), ({ url, method, body }) => {
    if (url === BULK) return Object.fromEntries(Object.entries(bulk).filter(([name]) => Object.hasOwn(body, name)))
    if (url.startsWith(GITHUB_ADVISORIES)) return notFound()
    const [, name, version] = DOCUMENT.exec(url) ?? []
    if (name === undefined) return undefined
    if (hidden.includes(name)) return notFound()
    if (method === 'HEAD') return new Response(null)
    if (version === 'latest') return untagged.includes(name) ? notFound() : { name, version: '1.0.0' }
    return Object.hasOwn(repos, name) ? { name, version, repository: { url: `git+https://github.com/${repos[name]}.git` } } : notFound()
  }, osv(hits, records))
}

// A row of the registry's, and the page it gives of a GHSA.
const page = (ghsa) => `https://github.com/advisories/${ghsa}`
const row = (overrides = {}) => ({
  id: 1,
  url: page('GHSA-xvch-5gv4-984h'),
  title: 'Prototype Pollution in minimist',
  severity: 'critical',
  vulnerable_versions: '>=1.0.0 <1.2.6',
  cwe: ['CWE-1321'],
  cvss: { score: 9.8, vectorString: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' },
  ...overrides,
})

// The keys of a row that give a CVSS score or vector, or one its text states.
const vectorKeys = (found) => Object.keys(found).filter((key) => /cvss|vector/iu.test(key))

describe('advisories', () => {
  it('refuses a package it cannot take, or options, before any request', async () => {
    const calls = stubFetch()
    const ok = npm('lodash', ['1.0.0'])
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
    await assert.rejects(advisories([{ ecosystem: 'github', name: 'acme/app', versions: ['1.0.0'] }]), /advisories: github packages need a github client/u)
    for (const [options, error] of [
      [{ repoAdvisories: true }, /advisories: repoAdvisories needs a github client/u],
      [{ github: {} }, /advisories: github must be a GitHub client from createClient/u],
      [{ github: { listRepoAdvisories: github.listRepoAdvisories } }, /advisories: github must be a GitHub client from createClient/u],
      [{ gitHub: {} }, /advisories: unknown option gitHub/u],
      [{ details: 'yes' }, /advisories: details must be a boolean/u],
      [{ osv: 'yes' }, /advisories: osv must be a boolean/u],
      [{ githubAliases: 'no' }, /advisories: githubAliases must be a boolean/u],
    ]) {
      await assert.rejects(advisories([ok], options), error, JSON.stringify(options))
    }
    assert.deepEqual(calls, [])
  })

  it('makes no request for no packages', async () => {
    const calls = stubFetch()
    assert.deepEqual(await advisories([]), [])
    assert.deepEqual(calls, [])
  })

  it('takes one repository spelled in two cases as one', async () => {
    stubBulk({})
    assert.deepEqual(await advisories([npm('lodash', ['1.0.0'], { github: 'Lodash/Lodash' }), npm('lodash', ['1.0.0'], { github: 'lodash/lodash' })]), [])
  })
})

describe('npm', () => {
  it('answers one entry per package and range, with the asked versions it covers', async () => {
    const calls = stubBulk({
      minimist: [row({ id: 1, vulnerable_versions: '<0.2.4' }), row({ id: 2 })],
      lodash: [row({ id: 3, url: page('GHSA-35jh-r3h4-6jhm'), title: 'Command Injection in lodash', severity: 'high', vulnerable_versions: '<4.17.21', cwe: undefined, cvss: { score: 0, vectorString: null } })],
    })
    const found = await advisories([
      npm('minimist', ['1.2.0']),
      npm('lodash', ['4.17.21']),
      npm('lodash', ['4.17.15']),
      npm('minimist', ['1.2.0']),
    ])
    assert.deepEqual(calls.map(({ url, method, body }) => ({ url, method, body })), [{ url: BULK, method: 'POST', body: { lodash: ['4.17.15', '4.17.21'], minimist: ['1.2.0'] } }])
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
    const same = { url: page('GHSA-gpvr-g6gh-9mc2'), title: 'No charset', severity: 'moderate' }
    stubBulk({
      jquery: [
        row({ ...same, id: 1, vulnerable_versions: '>=4.0.0 <4.5.0', cwe: ['CWE-79'], cvss: { score: 0 } }),
        row({ ...same, id: 2, vulnerable_versions: '<3.11.0', cwe: ['CWE-79', 'CWE-20'], cvss: { score: 6.1 } }),
        // A range of it covering none asked is in no row.
        row({ ...same, id: 3, vulnerable_versions: '>=9.0.0' }),
      ],
    })
    const found = await advisories([npm('jquery', ['3.10.0', '4.4.0', '4.5.0'])])
    assert.deepEqual(found, [{
      ecosystem: 'npm', name: 'jquery', source: 'registry', id: 'GHSA-gpvr-g6gh-9mc2', ghsa: 'GHSA-gpvr-g6gh-9mc2', url: 'https://github.com/advisories/GHSA-gpvr-g6gh-9mc2', aliases: [],
      title: 'No charset', severity: 'moderate', cvss: 6.1, cwe: ['CWE-79', 'CWE-20'], range: '>=4.0.0 <4.5.0 || <3.11.0', versions: ['3.10.0', '4.4.0'], dosOnly: false,
    }])
  })

  it('takes a GHSA only from a GitHub advisory page, and ids a row without one by the registry, with no page', async () => {
    stubBulk({
      pkg: [
        row({ id: 1, url: 'https://npmjs.com/advisories/1' }),
        row({ id: 2, url: 'https://evil.example/advisories/GHSA-xvch-5gv4-984h' }),
        row({ id: 3, url: 'https://github.com/advisories/GHSA-xvch-5gv4-984h/x' }),
      ],
    })
    const found = await advisories([npm('pkg', ['1.0.0'])])
    assert.deepEqual(found.map(({ id, ghsa, url }) => [id, ghsa, url]), [['npm:1', undefined, undefined], ['npm:2', undefined, undefined], ['npm:3', undefined, undefined]])
  })

  it("with details, answers each GHSA's text from OSV, asked once, and none for a row without a GHSA or one OSV does not have", async () => {
    const text = 'Minimist prior to 1.2.6 and 0.2.4 is vulnerable to Prototype Pollution.'
    const answers = {
      bulk: {
        minimist: [
          row({ id: 1 }),
          row({ id: 2, url: 'https://npmjs.com/advisories/2' }),
          // OSV does not have it yet.
          row({ id: 3, url: page('GHSA-vh95-rmgr-6w4m') }),
          // Covers no version asked: never reported, so never asked about.
          row({ id: 4, url: page('GHSA-35jh-r3h4-6jhm'), vulnerable_versions: '<0.0.1' }),
        ],
        // The same GHSA on another package.
        'minimist-fork': [row({ id: 5 })],
      },
      records: [{ id: 'GHSA-xvch-5gv4-984h', summary: 'Prototype Pollution in minimist', details: text }],
    }
    const packages = [npm('minimist', ['1.2.0']), npm('minimist-fork', ['1.2.0'])]
    let calls = stubNpm(answers)
    const found = await advisories(packages, { details: true })
    assert.deepEqual(urlsOf(calls).toSorted(), [`${VULN}GHSA-vh95-rmgr-6w4m`, `${VULN}GHSA-xvch-5gv4-984h`, BULK])
    assert.deepEqual(found.map(({ name, id, details }) => [name, id, details]), [
      ['minimist', 'GHSA-xvch-5gv4-984h', text],
      ['minimist', 'npm:2', undefined],
      ['minimist', 'GHSA-vh95-rmgr-6w4m', undefined],
      ['minimist-fork', 'GHSA-xvch-5gv4-984h', text],
    ])
    calls = stubNpm(answers)
    assert.ok((await advisories(packages)).every((entry) => !Object.hasOwn(entry, 'details')))
    assert.deepEqual(urlsOf(calls), [BULK])
  })

  it('with details, throws on any other OSV failure, a record not asked for, or text that is not well-formed', async () => {
    for (const [answer, error] of [
      [Response.json({ message: 'x' }, { status: 500 }), httpError(500)],
      [Response.json({ id: 'GHSA-vh95-rmgr-6w4m' }), /advisories: OSV answered for "GHSA-vh95-rmgr-6w4m", not GHSA-xvch-5gv4-984h/u],
      [Response.json({ id: 'GHSA-xvch-5gv4-984h', details: 'a\uD800b' }), /advisories: malformed details in GHSA-xvch-5gv4-984h/u],
    ]) {
      stubNpm({ bulk: { pkg: [row()] }, answers: { [`${VULN}GHSA-xvch-5gv4-984h`]: answer } })
      await assert.rejects(advisories([npm('pkg', ['1.2.0'])], { details: true }), error)
    }
  })

  it('asks for 250 names at a time, in name order', async () => {
    const calls = stubBulk({})
    const names = Array.from({ length: 251 }, (_, i) => `pkg-${String(i).padStart(3, '0')}`)
    assert.deepEqual(await advisories(names.toReversed().map((name) => npm(name, ['1.0.0']))), [])
    assert.deepEqual(calls.map((call) => Object.keys(call.body)), [names.slice(0, 250), names.slice(250)])
  })

  it('refuses a malformed name or version, before any request', async () => {
    const calls = stubFetch()
    for (const name of ['../x', ['lodash'], undefined]) {
      await assert.rejects(advisories([npm('ok', ['1.0.0']), npm(name, ['1.0.0'])]), /advisories: package\.name must be an npm package name/u, JSON.stringify(name))
    }
    for (const version of ['^1.0.0', 'file:../x', '1.0.0+build', 'latest', undefined]) {
      await assert.rejects(advisories([npm('lodash', [version])]), /advisories: package\.versions must be an exact semver version/u, String(version))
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
      // Not well-formed text.
      [{ pkg: [row({ title: 'a\uD800b' })] }, /advisories: malformed advisories for pkg/u],
    ]) {
      stubBulk(answer)
      await assert.rejects(advisories([npm('pkg', ['1.0.0'])]), error, JSON.stringify(answer))
    }
  })

  it('matches ranges as npm audit does: a prerelease inside one, and every version for one semver cannot read', async () => {
    const npmRow = (id, range) => row({ id, url: `https://npmjs.com/advisories/${id}`, vulnerable_versions: range })
    stubBulk({ pkg: [npmRow(1, '<1.2.6'), npmRow(2, 'not a range'), npmRow(3, '>=2.0.0')] })
    const found = await advisories([npm('pkg', ['1.0.0-beta.1', '1.3.0'])])
    assert.deepEqual(found.map(({ id, versions }) => [id, versions]), [['npm:1', ['1.0.0-beta.1']], ['npm:2', ['1.0.0-beta.1', '1.3.0']]])
  })

  it('keeps only what is in its documented shape: a severity word, a score out of 10, a CVSS vector, CWE ids', async () => {
    stubBulk({
      pkg: [
        row({ id: 1, url: 'https://npmjs.com/advisories/1', severity: 'MEDIUM', cvss: { score: 10, vectorString: 'CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N' }, cwe: ['CWE-79', 'NVD-CWE-Other', 'CWE-'] }),
        row({ id: 2, url: 'https://npmjs.com/advisories/2', severity: 'severe', cvss: { score: 11, vectorString: 'CVSS:3.1/AV:N\u001B[2J' } }),
        row({ id: 3, url: 'https://npmjs.com/advisories/3', cvss: { score: -1, vectorString: 7 } }),
      ],
    })
    const found = await advisories([npm('pkg', ['1.2.0'])])
    assert.deepEqual(found.map(({ id, severity, cvss, cvssVector, cwe }) => ({ id, severity, cvss, cvssVector, cwe })), [
      { id: 'npm:1', severity: 'moderate', cvss: 10, cvssVector: 'CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N', cwe: ['CWE-79'] },
      { id: 'npm:2', severity: undefined, cvss: undefined, cvssVector: undefined, cwe: ['CWE-1321'] },
      { id: 'npm:3', severity: 'critical', cvss: undefined, cvssVector: undefined, cwe: ['CWE-1321'] },
    ])
  })

  it('flags malware: an advisory filed under CWE-506, as GitHub files its malware advisories, or titled malware, whatever it is rated; hidden functionality alone is no malware', async () => {
    stubBulk({
      'ua-parser-js': [row({ id: 1, url: page('GHSA-pjwm-rvh2-c87w'), title: 'Embedded malware in ua-parser-js', severity: 'high', vulnerable_versions: '=0.7.29', cwe: ['CWE-506', 'CWE-912'] })],
      '@solana/web3.js': [row({ id: 3, url: page('GHSA-jcxm-7wvp-g6p5'), title: 'Modified package published to npm, containing malware that exfiltrates private key material', severity: 'high', vulnerable_versions: '>=1.95.6 <1.95.8', cwe: ['CWE-200'] })],
      backdoored: [row({ id: 2, url: page('GHSA-2222-3333-4444'), title: 'Hidden debug endpoint', severity: 'moderate', vulnerable_versions: '*', cwe: ['CWE-912'] })],
      // Not the whole word.
      scanner: [row({ id: 4, url: page('GHSA-5555-6666-7777'), title: 'Malwareless mode skips signature checks', severity: 'low', vulnerable_versions: '*', cwe: ['CWE-693'] })],
      minimist: [row()],
    })
    const found = await advisories([npm('ua-parser-js', ['0.7.29']), npm('@solana/web3.js', ['1.95.6']), npm('backdoored', ['1.0.0']), npm('scanner', ['1.0.0']), npm('minimist', ['1.2.5'])])
    assert.deepEqual(found.map(({ name, severity, malware }) => [name, severity, malware]), [
      ['@solana/web3.js', 'high', true], ['backdoored', 'moderate', undefined], ['minimist', 'critical', undefined], ['scanner', 'low', undefined], ['ua-parser-js', 'high', true],
    ], 'its severity as rated')
  })

  it('throws an HttpError for a failed request', async () => {
    stubBulk(Response.json({ error: 'nope' }, { status: 503 }))
    await assert.rejects(advisories([npm('pkg', ['1.0.0'])]), httpError(503))
  })
})

describe('npm, with osv', () => {
  const record = (id, name, summary, aliases = []) => ({ id, summary, aliases, affected: [{ package: { ecosystem: 'npm', name } }] })
  // The URLs asked for a name's latest version.
  const latestAsked = (calls) => urlsOf(calls, REGISTRY).filter((url) => url.endsWith('/latest'))

  it('adds the versions OSV has an advisory of and the registry does not, the malicious packages\' records above all; the rest stay the registry\'s, with OSV\'s ids', async () => {
    const calls = stubNpm({
      bulk: {
        minimist: [row()],
        'event-stream': [row({ id: 2, url: page('GHSA-mh6f-8j2x-4483'), title: 'Critical severity vulnerability that affects event-stream and flatmap-stream', vulnerable_versions: '=3.3.6', cwe: ['CWE-506'], cvss: { score: 0 } })],
      },
      hits: { 'minimist@1.2.5': ['GHSA-xvch-5gv4-984h'], 'event-stream@3.3.6': ['MAL-2018-1'], 'nx@21.5.0': ['MAL-2025-41443'] },
      records: [
        record('GHSA-xvch-5gv4-984h', 'minimist', 'Prototype Pollution in minimist', ['CVE-2021-44906']),
        record('MAL-2018-1', 'event-stream', 'Malicious code in event-stream (npm)', ['GHSA-mh6f-8j2x-4483']),
        record('MAL-2025-41443', 'nx', 'Malicious code in nx (npm)', ['GHSA-cxm3-wv7p-598c']),
      ],
    })
    const found = await advisories([npm('minimist', ['1.2.5', '1.2.6']), npm('event-stream', ['3.3.6']), npm('nx', ['21.4.0', '21.5.0'])], { osv: true })
    assert.deepEqual(found.map(({ source, name, id, aliases, malware, versions }) => ({ source, name, id, aliases, malware, versions })), [
      { source: 'registry', name: 'event-stream', id: 'GHSA-mh6f-8j2x-4483', aliases: ['MAL-2018-1'], malware: true, versions: ['3.3.6'] },
      { source: 'registry', name: 'minimist', id: 'GHSA-xvch-5gv4-984h', aliases: ['CVE-2021-44906'], malware: undefined, versions: ['1.2.5'] },
      { source: 'osv', name: 'nx', id: 'MAL-2025-41443', aliases: ['GHSA-cxm3-wv7p-598c'], malware: true, versions: ['21.5.0'] },
    ])
    assert.deepEqual(found.at(-1), {
      ecosystem: 'npm', name: 'nx', source: 'osv', id: 'MAL-2025-41443', ghsa: 'GHSA-cxm3-wv7p-598c', url: 'https://github.com/advisories/GHSA-cxm3-wv7p-598c',
      aliases: ['GHSA-cxm3-wv7p-598c'], title: 'Malicious code in nx (npm)', cwe: [], malware: true, versions: ['21.5.0'],
    })
    assert.deepEqual(urlsOf(calls, VULN).toSorted(), ['GHSA-xvch-5gv4-984h', 'MAL-2018-1', 'MAL-2025-41443'].map((id) => `${VULN}${id}`), 'each record fetched once')
  })

  it('joins the versions an OSV record covers beyond the registry\'s narrower range for it to the registry\'s row', async () => {
    stubNpm({
      bulk: { nocodb: [row({ url: page('GHSA-96fh-m4r8-6v9v'), vulnerable_versions: '<0.200.0' })] },
      hits: { 'nocodb@0.100.0': ['GHSA-96fh-m4r8-6v9v'], 'nocodb@0.300.0': ['GHSA-96fh-m4r8-6v9v'] },
      records: [record('GHSA-96fh-m4r8-6v9v', 'nocodb', 'NocoDB: Cross-Workspace Integration Use')],
    })
    const found = await advisories([npm('nocodb', ['0.100.0', '0.300.0'])], { osv: true })
    // As hermes-engine's GHSA-f5x2-xv93-4p23: npm's range ends at the last
    // version known affected, OSV's record at the one fixed.
    assert.deepEqual(found.map(({ source, id, range, versions }) => ({ source, id, range, versions })), [
      { source: 'registry', id: 'GHSA-96fh-m4r8-6v9v', range: '<0.200.0', versions: ['0.100.0', '0.300.0'] },
    ])
    // Where npm's range covers none asked, OSV's row stands alone.
    const beyond = await advisories([npm('nocodb', ['0.300.0'])], { osv: true })
    assert.deepEqual(beyond.map(({ source, id, range, versions }) => ({ source, id, range, versions })), [
      { source: 'osv', id: 'GHSA-96fh-m4r8-6v9v', range: undefined, versions: ['0.300.0'] },
    ])
  })

  it('keeps advisories the registry has apart that OSV names as each other\'s aliases, each as rated', async () => {
    // As lodash's GHSA-35jh-r3h4-6jhm and GHSA-r5fr-rjxr-66jc.
    stubNpm({
      bulk: {
        lodash: [
          row({ id: 1, url: page('GHSA-35jh-r3h4-6jhm'), title: 'Command Injection in lodash', vulnerable_versions: '<4.17.21', cvss: { score: 7.2 } }),
          row({ id: 2, url: page('GHSA-r5fr-rjxr-66jc'), title: 'Code Injection via _.template', vulnerable_versions: '>=4.0.0 <=4.17.23', cvss: { score: 8.1 } }),
        ],
      },
      hits: { 'lodash@4.17.20': ['GHSA-35jh-r3h4-6jhm', 'GHSA-r5fr-rjxr-66jc'], 'lodash@4.17.23': ['GHSA-r5fr-rjxr-66jc'] },
      records: [
        record('GHSA-35jh-r3h4-6jhm', 'lodash', 'Command Injection in lodash', ['CVE-2021-23337']),
        record('GHSA-r5fr-rjxr-66jc', 'lodash', 'Code Injection via _.template', ['GHSA-35jh-r3h4-6jhm', 'CVE-2021-23337']),
      ],
    })
    const found = await advisories([npm('lodash', ['4.17.20', '4.17.23'])], { osv: true })
    assert.deepEqual(found.map(({ id, title, cvss, versions }) => [id, title, cvss, versions]), [
      ['GHSA-35jh-r3h4-6jhm', 'Command Injection in lodash', 7.2, ['4.17.20']],
      ['GHSA-r5fr-rjxr-66jc', 'Code Injection via _.template', 8.1, ['4.17.20', '4.17.23']],
    ])
  })

  // path-to-regexp's: GHSA-37ch-88jc-xwx2 of CVE-2026-4867 (< 0.1.13), and
  // GHSA-9wv6-86v2-598j of CVE-2024-45296 (< 0.1.10), which OSV tells as
  // one, each's record naming every id of both, and GitHub's its own CVE.
  const pathToRegexp = [
    {
      ...record('GHSA-37ch-88jc-xwx2', 'path-to-regexp', 'path-to-regexp vulnerable to Regular Expression Denial of Service via multiple route parameters', ['CVE-2024-45296', 'CVE-2026-4867', 'GHSA-9wv6-86v2-598j']),
      published: '2026-03-27T20:04:53Z', modified: '2026-09-10T03:50:36Z', database_specific: { github_reviewed: true },
    },
    {
      ...record('GHSA-9wv6-86v2-598j', 'path-to-regexp', 'path-to-regexp outputs backtracking regular expressions', ['CVE-2024-45296', 'CVE-2026-4867', 'GHSA-37ch-88jc-xwx2']),
      published: '2024-09-09T20:19:15Z', modified: '2026-09-10T03:50:36Z', database_specific: { github_reviewed: true },
    },
  ]
  const GITHUB_37CH = `${GITHUB_ADVISORIES}github-reviewed/2026/03/GHSA-37ch-88jc-xwx2/GHSA-37ch-88jc-xwx2.json`
  const onGithub = {
    [GITHUB_37CH]: { id: 'GHSA-37ch-88jc-xwx2', aliases: ['CVE-2026-4867'] },
    [`${GITHUB_ADVISORIES}github-reviewed/2024/09/GHSA-9wv6-86v2-598j/GHSA-9wv6-86v2-598j.json`]: { id: 'GHSA-9wv6-86v2-598j', aliases: ['CVE-2024-45296'] },
  }
  const registry37ch = row({ url: page('GHSA-37ch-88jc-xwx2'), vulnerable_versions: '<0.1.13' })
  const ids = ({ source, id, aliases, related, versions }) => ({ source, id, aliases, related, versions })

  it('tells a GHSA\'s own ids apart from those of another OSV joins it with, as GitHub\'s record of it tells them, read once a change of the record', async () => {
    const answers = { bulk: { 'path-to-regexp': [registry37ch] }, hits: { 'path-to-regexp@0.1.12': ['GHSA-37ch-88jc-xwx2'] }, records: pathToRegexp, answers: onGithub }
    const cache = mapStore()
    const ask = () => advisories([npm('path-to-regexp', ['0.1.12'])], { osv: true, cache })
    let calls = stubNpm(answers)
    assert.deepEqual((await ask()).map(ids), [
      { source: 'registry', id: 'GHSA-37ch-88jc-xwx2', aliases: ['CVE-2026-4867'], related: ['CVE-2024-45296', 'GHSA-9wv6-86v2-598j'], versions: ['0.1.12'] },
    ], 'its own CVE its alias alone, the 2024 advisory and its CVE related')
    assert.deepEqual(urlsOf(calls, GITHUB_ADVISORIES), [GITHUB_37CH], 'as reviewed, by the month it was published')
    calls = stubNpm(answers)
    await ask()
    assert.deepEqual(urlsOf(calls, GITHUB_ADVISORIES), [], 'kept while the record is as it was')
    calls = stubNpm({ ...answers, records: [{ ...pathToRegexp[0], modified: '2026-10-01T00:00:00Z' }] })
    await ask()
    assert.deepEqual(urlsOf(calls, GITHUB_ADVISORIES), [GITHUB_37CH], 'read again once it changes')
  })

  it('reports a version of advisories OSV joins as one, GitHub\'s records telling them apart, under each, each with its own ids', async () => {
    stubNpm({ hits: { 'path-to-regexp@0.1.7': ['GHSA-37ch-88jc-xwx2', 'GHSA-9wv6-86v2-598j'] }, records: pathToRegexp, answers: onGithub })
    const found = await advisories([npm('path-to-regexp', ['0.1.7'])], { osv: true })
    assert.deepEqual(found.map(ids), [
      { source: 'osv', id: 'GHSA-37ch-88jc-xwx2', aliases: ['CVE-2026-4867'], related: ['CVE-2024-45296', 'GHSA-9wv6-86v2-598j'], versions: ['0.1.7'] },
      { source: 'osv', id: 'GHSA-9wv6-86v2-598j', aliases: ['CVE-2024-45296'], related: ['CVE-2026-4867', 'GHSA-37ch-88jc-xwx2'], versions: ['0.1.7'] },
    ], 'as `npm audit` tells them, rather than one of both')
  })

  it('keeps OSV\'s ids of a GHSA where GitHub has no record of it, and any not a GHSA\'s or a CVE among its aliases', async () => {
    stubNpm({ hits: { 'path-to-regexp@0.1.12': ['GHSA-37ch-88jc-xwx2'] }, records: pathToRegexp })
    const unread = await advisories([npm('path-to-regexp', ['0.1.12'])], { osv: true })
    assert.deepEqual(unread.map(ids), [{ source: 'osv', id: 'GHSA-37ch-88jc-xwx2', aliases: ['CVE-2024-45296', 'CVE-2026-4867', 'GHSA-9wv6-86v2-598j'], related: undefined, versions: ['0.1.12'] }])
    // A malicious package's GHSA, OSV joining it with its MAL- record and another GHSA: malware still.
    stubNpm({
      hits: { 'evil@1.0.0': ['GHSA-aaaa-bbbb-cccc'] },
      records: [{
        ...record('GHSA-aaaa-bbbb-cccc', 'evil', 'Malicious code in evil', ['MAL-2026-1', 'GHSA-dddd-eeee-ffff', 'CVE-2026-0001']),
        published: '2026-01-02T00:00:00Z', modified: '2026-01-03T00:00:00Z', database_specific: { github_reviewed: false },
      }],
      answers: { [`${GITHUB_ADVISORIES}unreviewed/2026/01/GHSA-aaaa-bbbb-cccc/GHSA-aaaa-bbbb-cccc.json`]: { id: 'GHSA-aaaa-bbbb-cccc', aliases: [] } },
    })
    const [malicious] = await advisories([npm('evil', ['1.0.0'])], { osv: true })
    assert.deepEqual([malicious.aliases, malicious.related, malicious.malware], [['MAL-2026-1'], ['GHSA-dddd-eeee-ffff', 'CVE-2026-0001'], true], 'an unreviewed one\'s too')
  })

  it('with `githubAliases: false`, reads no GitHub record, and takes OSV\'s ids and its grouping as OSV tells them', async () => {
    const calls = stubNpm({ hits: { 'path-to-regexp@0.1.7': ['GHSA-37ch-88jc-xwx2', 'GHSA-9wv6-86v2-598j'] }, records: pathToRegexp, answers: onGithub })
    const found = await advisories([npm('path-to-regexp', ['0.1.7'])], { osv: true, githubAliases: false })
    assert.deepEqual(urlsOf(calls, GITHUB_ADVISORIES), [])
    assert.deepEqual(found.map(ids), [
      { source: 'osv', id: 'GHSA-37ch-88jc-xwx2', aliases: ['CVE-2024-45296', 'CVE-2026-4867', 'GHSA-9wv6-86v2-598j'], related: undefined, versions: ['0.1.7'] },
    ], 'one row of both, the other its alias')
  })

  it('with details, gives a registry row the ids of OSV\'s record of its GHSA, told apart as with osv', async () => {
    const answers = {
      bulk: { 'path-to-regexp': [registry37ch], lodash: [row({ url: page('GHSA-35jh-r3h4-6jhm'), vulnerable_versions: '<4.17.21' })] },
      records: [...pathToRegexp, record('GHSA-35jh-r3h4-6jhm', 'lodash', 'Command Injection in lodash', ['CVE-2021-23337'])],
      answers: onGithub,
    }
    const asked = [npm('path-to-regexp', ['0.1.12']), npm('lodash', ['4.17.15'])]
    let calls = stubNpm(answers)
    assert.deepEqual((await advisories(asked, { details: true })).map(ids), [
      { source: 'registry', id: 'GHSA-35jh-r3h4-6jhm', aliases: ['CVE-2021-23337'], related: undefined, versions: ['4.17.15'] },
      { source: 'registry', id: 'GHSA-37ch-88jc-xwx2', aliases: ['CVE-2026-4867'], related: ['CVE-2024-45296', 'GHSA-9wv6-86v2-598j'], versions: ['0.1.12'] },
    ])
    assert.deepEqual(urlsOf(calls, GITHUB_ADVISORIES), [GITHUB_37CH], 'GitHub\'s record read only of one naming another GHSA')
    calls = stubNpm(answers)
    assert.deepEqual((await advisories(asked, { details: true, githubAliases: false })).map(({ aliases }) => aliases), [['CVE-2021-23337'], ['CVE-2024-45296', 'CVE-2026-4867', 'GHSA-9wv6-86v2-598j']])
    assert.deepEqual(urlsOf(calls, GITHUB_ADVISORIES), [], 'and none with `githubAliases: false`')
    // Unasked, the registry's rows have no other id.
    assert.deepEqual((await advisories(asked)).map(({ aliases, related }) => [aliases, related]), [[[], undefined], [[], undefined]])
  })

  it('with details, gives a registry row the text of OSV\'s record of its GHSA read once, and asks OSV for the rest', async () => {
    const calls = stubNpm({
      bulk: { minimist: [row()], lodash: [row({ url: page('GHSA-35jh-r3h4-6jhm'), vulnerable_versions: '<4.17.21' })] },
      hits: { 'minimist@1.2.5': ['GHSA-xvch-5gv4-984h'] },
      records: [
        { ...record('GHSA-xvch-5gv4-984h', 'minimist', 'Prototype Pollution in minimist'), details: 'Text of GHSA-xvch-5gv4-984h' },
        { ...record('GHSA-35jh-r3h4-6jhm', 'lodash', 'Command Injection in lodash'), details: 'Text of GHSA-35jh-r3h4-6jhm' },
      ],
    })
    const found = await advisories([npm('minimist', ['1.2.5']), npm('lodash', ['4.17.15'])], { osv: true, details: true })
    assert.deepEqual(found.map(({ source, id, details }) => ({ source, id, details })), [
      { source: 'registry', id: 'GHSA-35jh-r3h4-6jhm', details: 'Text of GHSA-35jh-r3h4-6jhm' },
      { source: 'registry', id: 'GHSA-xvch-5gv4-984h', details: 'Text of GHSA-xvch-5gv4-984h' },
    ])
    assert.deepEqual(urlsOf(calls, VULN).toSorted(), [`${VULN}GHSA-35jh-r3h4-6jhm`, `${VULN}GHSA-xvch-5gv4-984h`], 'each record read once')
  })

  it('with osv or details, gives a registry row without a vector that of OSV\'s record of it, scored, and leaves one with a vector its own', async () => {
    const V3 = 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H'
    const V4 = 'CVSS:4.0/AV:N/AC:L/AT:P/PR:N/UI:N/VC:N/VI:N/VA:H/SC:N/SI:N/SA:N'
    const answers = {
      bulk: {
        axios: [
          // Scored in CVSS 4.0 alone, as axios's GHSA-c29m-xwm3-cm6r: a score
          // of 0 and no vector. OSV's record gives the vector, which scores 8.2.
          row({ id: 1, url: page('GHSA-c29m-xwm3-cm6r'), vulnerable_versions: '<1.16.0', cvss: { score: 0, vectorString: null } }),
          row({ id: 2, url: page('GHSA-4hjh-wcwx-xvwj'), vulnerable_versions: '<1.12.0', cvss: { score: 7.5, vectorString: V3 } }),
        ],
      },
      hits: { 'axios@1.11.0': ['GHSA-c29m-xwm3-cm6r', 'GHSA-4hjh-wcwx-xvwj'] },
      records: [
        { ...record('GHSA-c29m-xwm3-cm6r', 'axios', 'Axios: ReDoS in fromDataURI'), severity: [{ type: 'CVSS_V4', score: V4 }] },
        // Its own vector stands, whatever OSV's record says.
        { ...record('GHSA-4hjh-wcwx-xvwj', 'axios', 'Axios is vulnerable to DoS attack'), severity: [{ type: 'CVSS_V4', score: V4.replace('VC:N', 'VC:H') }] },
      ],
    }
    for (const [options, scored, read] of [
      [{ details: true }, [8.2, V4], 2],
      [{ osv: true }, [8.2, V4], 2],
      // Unasked, OSV is asked nothing, and the registry's row stays as it is.
      [{}, [undefined, undefined], 0],
    ]) {
      const calls = stubNpm(answers)
      const found = await advisories([npm('axios', ['1.11.0'])], options)
      assert.deepEqual(found.map(({ source, id, cvss, cvssVector }) => [source, id, cvss, cvssVector]), [
        ['registry', 'GHSA-c29m-xwm3-cm6r', ...scored],
        ['registry', 'GHSA-4hjh-wcwx-xvwj', 7.5, V3],
      ], JSON.stringify(options))
      assert.equal(urlsOf(calls, VULN).length, read, JSON.stringify(options))
    }
  })

  it('with osv or details, tells a registry row without a vector by the one its OSV record\'s text states, and gives it no further', async () => {
    for (const options of [{ osv: true }, { osv: true, details: true }, { details: true }]) {
      stubNpm({
        bulk: { axios: [row({ url: page('GHSA-c29m-xwm3-cm6r'), title: 'Denial of Service in axios', vulnerable_versions: '<1.16.0', cwe: [], cvss: { score: 0, vectorString: null } })] },
        hits: { 'axios@1.11.0': ['GHSA-c29m-xwm3-cm6r'] },
        records: [{ ...record('GHSA-c29m-xwm3-cm6r', 'axios', 'Denial of Service in axios'), details: '**CVSS**: 7.5. CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H' }],
      })
      const found = await advisories([npm('axios', ['1.11.0'])], options)
      assert.deepEqual(found.map((each) => [each.source, each.id, each.dosOnly, vectorKeys(each)]), [['registry', 'GHSA-c29m-xwm3-cm6r', true, []]], JSON.stringify(options))
    }
  })

  it('tells OSV of no package whose name the registry serves no one, a private one or another registry\'s; a version it took down, of a name it serves, it does', async () => {
    const answers = {
      hits: { 'flatmap-stream@0.1.1': ['MAL-2025-20690'] },
      records: [record('MAL-2025-20690', 'flatmap-stream', 'Malicious code in flatmap-stream (npm)')],
      hidden: ['@acme/secret', 'internal-only'],
    }
    let calls = stubNpm(answers)
    // Taken down by npm, which keeps its name, and two it has nothing of.
    const found = await advisories([npm('flatmap-stream', ['0.1.1']), npm('@acme/secret', ['1.0.0']), npm('internal-only', ['3.1.4'])], { osv: true })
    assert.deepEqual(calls.filter(({ url }) => url === BATCH).map(({ body }) => body), [{ queries: [{ package: { name: 'flatmap-stream', ecosystem: 'npm' }, version: '0.1.1' }] }])
    assert.deepEqual(found.map(({ name, id }) => [name, id]), [['flatmap-stream', 'MAL-2025-20690']])
    assert.deepEqual(latestAsked(calls).toSorted(), [`${REGISTRY}@acme/secret/latest`, `${REGISTRY}flatmap-stream/latest`, `${REGISTRY}internal-only/latest`], 'an unscoped name asked too')
    assert.deepEqual(urlsOf(calls, BULK), [BULK], 'the registry is asked for every one\'s advisories')
    // No public name: OSV isn't asked.
    calls = stubNpm(answers)
    assert.deepEqual(await advisories([npm('@acme/secret', ['1.0.0'])], { osv: true }), [])
    assert.deepEqual(urlsOf(calls, 'https://api.osv.dev/'), [])
  })

  it('keeps a name found public for a month, and asks again each time of one not found', async () => {
    const cache = mapStore()
    const ask = async () => {
      const calls = stubNpm({ hidden: ['@acme/secret'] })
      await advisories([npm('nx', ['21.4.0']), npm('@acme/secret', ['1.0.0'])], { osv: true, cache })
      return latestAsked(calls).toSorted()
    }
    await ask()
    assert.equal(cache.get('npm/public', 'nx').public, true)
    assert.equal(cache.get('npm/public', '@acme/secret'), undefined, 'one not found is not kept')
    assert.deepEqual(await ask(), [`${REGISTRY}@acme/secret/latest`])
    cache.set('npm/public', 'nx', { ...cache.get('npm/public', 'nx'), at: Date.now() - 31 * 24 * 60 * 60 * 1000 })
    assert.deepEqual(await ask(), [`${REGISTRY}@acme/secret/latest`, `${REGISTRY}nx/latest`], 'a month on, asked again')
  })

  it('takes a name whose latest version the registry doesn\'t answer with, or not for that name, for one served to no one, and goes on', async () => {
    const cache = mapStore()
    for (const [what, latest] of [
      ['401', Response.json({}, { status: 401 })],
      ['403', Response.json({}, { status: 403 })],
      ['503', Response.json({}, { status: 503 })],
      ['a redirect', new Response(null, { status: 301, headers: { location: 'https://evil.example/nx' } })],
      ['no answer', new TypeError('fetch failed')],
      ['another name\'s document', { name: 'other', version: '1.0.0' }],
      ['no JSON', new Response('<html>')],
    ]) {
      const calls = stubNpm({
        bulk: { nx: [row({ url: page('GHSA-cxm3-wv7p-598c'), vulnerable_versions: '=21.5.0' })] },
        hits: { 'nx@21.5.0': ['MAL-2025-41443'] },
        answers: { [`${REGISTRY}nx/latest`]: latest },
      })
      const found = await advisories([npm('nx', ['21.5.0'])], { osv: true, cache })
      assert.deepEqual(found.map(({ source, id }) => [source, id]), [['registry', 'GHSA-cxm3-wv7p-598c']], `${what}: the registry's advisories all the same`)
      assert.deepEqual(urlsOf(calls, BATCH), [], `${what}: OSV not asked`)
    }
    assert.equal(cache.get('npm/public', 'nx'), undefined, 'none kept')
  })

  it('takes a name with no `latest` tag for public where the package\'s document answers a HEAD, and only then asks it', async () => {
    const calls = stubNpm({
      hits: { 'tagless@1.0.0': ['MAL-2025-1'] },
      records: [record('MAL-2025-1', 'tagless', 'Malicious code in tagless (npm)')],
      hidden: ['@acme/secret'],
      untagged: ['tagless'],
    })
    const found = await advisories([npm('tagless', ['1.0.0']), npm('@acme/secret', ['1.0.0']), npm('nx', ['21.4.0'])], { osv: true })
    assert.deepEqual(found.map(({ name, id }) => [name, id]), [['tagless', 'MAL-2025-1']], 'one published with --tag alone, or unpublished whole, asked of OSV')
    assert.deepEqual(calls.filter(({ method }) => method === 'HEAD').map(({ url }) => url).toSorted(), [`${REGISTRY}@acme/secret`, `${REGISTRY}tagless`], 'a HEAD only where its latest version is 404: not for nx')
  })

  it('checks 32 names at once', async () => {
    const calls = stubNpm()
    const { fetch } = globalThis
    let open = 0
    let most = 0
    globalThis.fetch = async (url, init) => {
      if (!url.endsWith('/latest')) return await fetch(url, init)
      most = Math.max(most, ++open)
      await new Promise((resolve) => {
        setTimeout(resolve, 5)
      })
      open--
      return await fetch(url, init)
    }
    await advisories(Array.from({ length: 70 }, (_, i) => npm(`pkg-${i}`, ['1.0.0'])), { osv: true })
    assert.equal(most, 32)
    assert.equal(latestAsked(calls).length, 70)
  })

  it('throws where OSV fails, as for cargo and composer', async () => {
    stubNpm({ answers: { [BATCH]: Response.json({ error: 'nope' }, { status: 503 }) } })
    await assert.rejects(advisories([npm('nx', ['21.5.0'])], { osv: true }), httpError(503))
  })
})

describe('npm, with a GitHub client', () => {
  const options = { github, repoAdvisories: true }
  const MONO = listing('acme/mono')
  const MONO_REPO = `${GITHUB_API}repos/acme/mono`

  it('adds what the repository publishes and the registry does not have, for the packages it is named for', async () => {
    const scored = { severity: 'medium', cwe_ids: ['CWE-79'], cvss_severities: cvss3(6.1, 'CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N') }
    stubNpm({
      bulk: { 'mono-a': [row({ url: page('GHSA-aaaa-aaaa-aaaa'), vulnerable_versions: '<1.0.1' })] },
      repos: { 'mono-a': 'acme/mono', 'mono-b': 'acme/mono' },
      answers: {
        [MONO]: [
          // Reviewed, and the registry's range stops short of 2.0.5, which the
          // repository's newer one covers: 2.0.5 joins the registry's row.
          repoAdvisory('GHSA-aaaa-aaaa-aaaa', [vuln('npm', 'mono-a', '< 3.0.0')], scored),
          // Two disjoint ranges are two entries, and one row.
          repoAdvisory('GHSA-bbbb-bbbb-bbbb', [vuln('npm', 'mono-a', '>= 1.0.0, < 1.2.6'), vuln('npm', 'mono-a', '>= 2.0.0, < 2.1.0'), vuln('npm', 'mono-a', '>= 3.0.0')], scored),
          // Another package in the repo, one not asked, another ecosystem.
          repoAdvisory('GHSA-cccc-cccc-cccc', [vuln('npm', 'mono-b', 'not a range'), vuln('npm', 'mono-c', '< 9.0.0'), vuln('pip', 'mono-a', '< 9.0.0')], { severity: null, cvss_severities: null, cwe_ids: null }),
          repoAdvisory('GHSA-dddd-dddd-dddd', [vuln('npm', 'mono-a', '< 9.0.0')], { withdrawn_at: '2026-01-01T00:00:00Z' }),
        ],
      },
    })
    const found = await advisories([npm('mono-a', ['1.0.0', '2.0.5']), npm('mono-b', ['4.0.0'])], options)
    // The repository's page of its own, which GitHub's database may not have yet.
    assert.deepEqual(found, [
      {
        ecosystem: 'npm', name: 'mono-a', source: 'registry', id: 'GHSA-aaaa-aaaa-aaaa', ghsa: 'GHSA-aaaa-aaaa-aaaa', url: 'https://github.com/advisories/GHSA-aaaa-aaaa-aaaa', aliases: [],
        title: 'Prototype Pollution in minimist', severity: 'critical',
        cvss: 9.8, cvssVector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H', cwe: ['CWE-1321', 'CWE-79'], range: '<1.0.1 || < 3.0.0', versions: ['1.0.0', '2.0.5'], dosOnly: false,
      },
      {
        ecosystem: 'npm', name: 'mono-a', source: 'repository', id: 'GHSA-bbbb-bbbb-bbbb', ghsa: 'GHSA-bbbb-bbbb-bbbb', url: 'https://github.com/acme/mono/security/advisories/GHSA-bbbb-bbbb-bbbb', aliases: [],
        title: 'Advisory GHSA-bbbb-bbbb-bbbb', severity: 'moderate',
        cvss: 6.1, cvssVector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N', cwe: ['CWE-79'], range: '>= 1.0.0, < 1.2.6 || >= 2.0.0, < 2.1.0', versions: ['1.0.0', '2.0.5'], dosOnly: false,
      },
      {
        ecosystem: 'npm', name: 'mono-b', source: 'repository', id: 'GHSA-cccc-cccc-cccc', ghsa: 'GHSA-cccc-cccc-cccc', url: 'https://github.com/acme/mono/security/advisories/GHSA-cccc-cccc-cccc', aliases: [],
        title: 'Advisory GHSA-cccc-cccc-cccc', cwe: [], range: 'not a range', versions: ['4.0.0'],
      },
    ])
  })

  it('tells a denial of service by the vector its text states, where its fields have none, and gives that vector no further', async () => {
    const description = '**CWE**: CWE-770. Allocation of Resources Without Limits or Throttling\n**CVSS**: 7.5. CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H'
    stubNpm({
      repos: { 'mono-a': 'acme/mono' },
      answers: { [MONO]: [repoAdvisory('GHSA-aaaa-aaaa-aaaa', [vuln('npm', 'mono-a', '<= 1.4.30')], { summary: 'Denial of Service via Unbounded Array Index in multipart/form-data Field Names', description })] },
    })
    const [found] = await advisories([npm('mono-a', ['1.4.30'])], options)
    assert.deepEqual([found.dosOnly, vectorKeys(found), Object.hasOwn(found, 'details')], [true, [], false])
    const [told] = await advisories([npm('mono-a', ['1.4.30'])], { ...options, details: true })
    assert.deepEqual([told.dosOnly, vectorKeys(told), told.details], [true, [], description])
  })

  it('gives a registry row without a vector the one its repository\'s text of the same advisory states, there of more versions or not', async () => {
    stubNpm({
      bulk: { 'mono-a': [row({ url: page('GHSA-aaaa-aaaa-aaaa'), title: 'Denial of Service in mono-a', vulnerable_versions: '<1.0.1', cwe: [], cvss: { score: 0, vectorString: null } })] },
      repos: { 'mono-a': 'acme/mono' },
      answers: { [MONO]: [repoAdvisory('GHSA-aaaa-aaaa-aaaa', [vuln('npm', 'mono-a', '< 3.0.0')], { description: '**CVSS**: 7.5. CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H' })] },
    })
    // 1.0.0 alone, the registry's row takes the repository's; with 2.0.5, beyond the registry's range, the two join.
    for (const versions of [['1.0.0'], ['1.0.0', '2.0.5']]) {
      const found = await advisories([npm('mono-a', versions)], options)
      assert.deepEqual(found.map((each) => [each.source, each.versions, each.dosOnly, vectorKeys(each)]), [['registry', versions, true, []]], String(versions))
    }
  })

  it('rates an advisory its repository publishes beyond the registry\'s range as the worse of the two, its highest score with its own vector', async () => {
    stubNpm({
      bulk: { 'mono-a': [row({ url: page('GHSA-aaaa-aaaa-aaaa'), severity: 'moderate', vulnerable_versions: '<1.0.1', cvss: { score: 5.3, vectorString: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:L/I:N/A:N' } })] },
      repos: { 'mono-a': 'acme/mono' },
      answers: { [MONO]: [repoAdvisory('GHSA-aaaa-aaaa-aaaa', [vuln('npm', 'mono-a', '< 3.0.0')], { severity: 'critical', cvss_severities: cvss3(9.8, 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H') })] },
    })
    const found = await advisories([npm('mono-a', ['1.0.0', '2.0.5'])], options)
    assert.deepEqual(found.map(({ source, id, severity, cvss, cvssVector, range, versions }) => [source, id, severity, cvss, cvssVector, range, versions]), [
      ['registry', 'GHSA-aaaa-aaaa-aaaa', 'critical', 9.8, 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H', '<1.0.1 || < 3.0.0', ['1.0.0', '2.0.5']],
    ])
  })

  it("takes a range in words as every version, one of versions alone as each of them, and `=>` as `>=`", async () => {
    const versions = ['1.0.0', '1.4.0', '1.4.1', '1.5.0']
    for (const [range, written, affected] of [
      ['before 1.5.0', 'before 1.5.0', versions],
      ['>= 1.0.0 and later', '>= 1.0.0 and later', versions],
      ['1.4.0, = 1.4.1', '1.4.0, = 1.4.1', ['1.4.0', '1.4.1']],
      ['=> 1.4.0', '>= 1.4.0, < 1.5.0', ['1.4.0', '1.4.1']],
      ['=>= 1.0.0, =< 1.4.0', '>= 1.0.0, <= 1.4.0', ['1.0.0', '1.4.0']],
    ]) {
      stubNpm({ repos: { 'mono-a': 'acme/mono' }, answers: { [MONO]: [repoAdvisory('GHSA-aaaa-aaaa-aaaa', [vuln('npm', 'mono-a', range, '1.5.0')])] } })
      const [found] = await advisories([npm('mono-a', versions)], options)
      assert.deepEqual([found.range, found.versions], [written, affected])
    }
  })

  it('ends a range with no end of its own below the version GitHub names as patched', async () => {
    stubNpm({
      repos: { 'mono-a': 'acme/mono' },
      answers: {
        [MONO]: [
          // As vitest's GHSA-82fw-gwwq-j7x9 gives them: one range ended, one
          // only begun, its fix named apart.
          repoAdvisory('GHSA-aaaa-aaaa-aaaa', [vuln('npm', 'mono-a', '>= 2.1.0, < 4.1.11', '4.1.11'), vuln('npm', 'mono-a', '>= 5.0.0-beta.1', '5.0.0-rc.2')]),
          // No range at all, but a fix; and a fix in more than one version,
          // 5.0.3 in 5.0.1's line, which that ends.
          repoAdvisory('GHSA-bbbb-bbbb-bbbb', [vuln('npm', 'mono-a', '', '5.0.0')]),
          repoAdvisory('GHSA-cccc-cccc-cccc', [vuln('npm', 'mono-a', '>= 5.0.0', '5.0.1, 6.0.0')]),
        ],
      },
    })
    const found = await advisories([npm('mono-a', ['4.1.10', '4.1.11', '5.0.0-beta.3', '5.0.0-rc.2', '5.0.3'])], options)
    assert.deepEqual(found.map(({ id, range, versions }) => [id, range, versions]), [
      ['GHSA-aaaa-aaaa-aaaa', '>= 2.1.0, < 4.1.11 || >= 5.0.0-beta.1, < 5.0.0-rc.2', ['4.1.10', '5.0.0-beta.3']],
      ['GHSA-bbbb-bbbb-bbbb', '< 5.0.0', ['4.1.10', '4.1.11', '5.0.0-beta.3', '5.0.0-rc.2']],
    ])
  })

  it("ends a range below each line its patched versions end, as Next.js's GHSA-ggv3-7p47-pfv8 needs: `>=9.5.0`, patched in 16.1.7 and 15.5.13", async () => {
    stubNpm({
      // GitHub reviewed mono-a's, so the registry has it as two ranges; not
      // yet mono-b's.
      bulk: {
        'mono-a': [
          row({ id: 7, url: page('GHSA-aaaa-aaaa-aaaa'), vulnerable_versions: '>=9.5.0 <15.5.13' }),
          row({ id: 8, url: page('GHSA-aaaa-aaaa-aaaa'), vulnerable_versions: '>=16.0.0-beta.0 <16.1.7' }),
        ],
      },
      repos: { 'mono-a': 'acme/mono', 'mono-b': 'acme/mono' },
      answers: { [MONO]: [repoAdvisory('GHSA-aaaa-aaaa-aaaa', [vuln('npm', 'mono-a', '>=9.5.0', '16.1.7, 15.5.13')]), repoAdvisory('GHSA-bbbb-bbbb-bbbb', [vuln('npm', 'mono-b', '>=9.5.0', '16.1.7, 15.5.13')])] },
    })
    const versions = ['9.4.0', '15.5.12', '15.5.13', '16.0.0-canary.1', '16.1.7', '16.2.5']
    const found = await advisories([npm('mono-a', versions), npm('mono-b', versions)], options)
    // Neither 16.2.5 nor 15.5.13, each in a line a fix ends.
    assert.deepEqual(found.map(({ name, source, id, range, versions: affected }) => [name, source, id, range, affected]), [
      ['mono-a', 'registry', 'GHSA-aaaa-aaaa-aaaa', '>=9.5.0 <15.5.13 || >=16.0.0-beta.0 <16.1.7', ['15.5.12', '16.0.0-canary.1']],
      ['mono-b', 'repository', 'GHSA-bbbb-bbbb-bbbb', '>=9.5.0, < 15.5.13 || >= 16.0.0-0, < 16.1.7', ['15.5.12', '16.0.0-canary.1']],
    ])
  })

  it('ends a range below its patched version only where it is lower bounds alone, below that version', async () => {
    stubNpm({
      repos: { 'mono-a': 'acme/mono' },
      answers: {
        [MONO]: [
          // Fixed below, or at, where the range begins: bounded, none of it.
          repoAdvisory('GHSA-aaaa-aaaa-aaaa', [vuln('npm', 'mono-a', '>= 3.0.0', '2.2.9')]),
          repoAdvisory('GHSA-bbbb-bbbb-bbbb', [vuln('npm', 'mono-a', '>= 3.0.0', '3.0.0')]),
          // Ended already, if not by a `<`.
          repoAdvisory('GHSA-cccc-cccc-cccc', [vuln('npm', 'mono-a', '= 3.1.2', '3.1.2')]),
          repoAdvisory('GHSA-dddd-dddd-dddd', [vuln('npm', 'mono-a', '^3.1.0', '3.1.3')]),
          // Lower bounds alone, partial ones too, fixed above them.
          repoAdvisory('GHSA-eeee-eeee-eeee', [vuln('npm', 'mono-a', '> 3.0.0, >= 3.0.5', '3.1.3'), vuln('npm', 'mono-a', '>= 3', '3.1.0')]),
          // Fixed in the next release: bounded, as 3.1.3-0 is in between.
          repoAdvisory('GHSA-ffff-ffff-ffff', [vuln('npm', 'mono-a', '> 3.1.2', '3.1.3')]),
          // Lower bounds as semver writes them, without a comma; alternatives,
          // which `< 3.1.3` would end only one of, as given.
          repoAdvisory('GHSA-gggg-gggg-gggg', [vuln('npm', 'mono-a', '>= 3.0.0 >= 3.0.5', '3.1.3'), vuln('npm', 'mono-a', '>= 3.2.0 || >= 3.0.0', '3.1.3')]),
          // Lower bounds semver reads as every version.
          repoAdvisory('GHSA-hhhh-hhhh-hhhh', [vuln('npm', 'mono-a', '>= 0', '3.1.3'), vuln('npm', 'mono-a', '>= 0.0.0-0', '3.1.3'), vuln('npm', 'mono-a', '*', '3.1.3')]),
        ],
      },
    })
    const found = await advisories([npm('mono-a', ['3.0.0', '3.1.2', '3.1.3-rc.1', '3.2.0'])], options)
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
    const answers = { repos: { 'mono-a': 'acme/mono', 'mono-b': 'acme/mono' }, answers: { [MONO]: [], [listing('acme/given')]: [] } }
    const packages = [npm('mono-a', ['1.0.0']), npm('mono-b', ['1.0.0']), npm('given', ['1.0.0'], { github: 'acme/given' })]
    let calls = stubNpm(answers)
    assert.deepEqual(await advisories(packages, { github }), [])
    assert.deepEqual(urlsOf(calls), [BULK])
    calls = stubNpm(answers)
    assert.deepEqual(await advisories([...packages, npm('norepo', ['1.0.0'])], options), [])
    assert.deepEqual(urlsOf(calls).toSorted(), [listing('acme/given'), MONO, BULK, `${REGISTRY}mono-a/1.0.0`, `${REGISTRY}mono-b/1.0.0`, `${REGISTRY}norepo/1.0.0`])
  })

  it("takes the repository the newest version asked names, from that version's document", async () => {
    const calls = stubNpm({ repos: { 'mono-a': 'acme/mono' }, answers: { [MONO]: [] } })
    assert.deepEqual(await advisories([npm('mono-a', ['2.0.5', '1.0.0'])], options), [])
    assert.deepEqual(urlsOf(calls), [BULK, `${REGISTRY}mono-a/2.0.5`, MONO])
  })

  it('asks one repository spelled in two cases once', async () => {
    const calls = stubNpm({ answers: { [MONO]: [] } })
    await advisories([npm('mono-a', ['1.0.0'], { github: 'acme/mono' }), npm('mono-b', ['1.0.0'], { github: 'Acme/Mono' })], options)
    assert.deepEqual(urlsOf(calls, GITHUB_API), [MONO])
  })

  it('skips a repository gone or blocked, or redirected anywhere but to a repository by its id, and throws on any other failure', async () => {
    const one = [npm('mono-a', ['1.0.0'], { github: 'acme/mono' })]
    for (const status of [404, 410, 451]) {
      stubNpm({ answers: { [MONO]: Response.json({ message: 'x' }, { status }) } })
      assert.deepEqual(await advisories(one, options), [], String(status))
    }
    // getRepo asked where it leads, and refusing it, whichever redirect it is.
    for (const status of [301, 302, 307, 308]) {
      const elsewhere = new Response('', { status, headers: { location: 'https://example.com/repositories/1' } })
      const calls = stubNpm({ answers: { [MONO]: elsewhere, [MONO_REPO]: elsewhere } })
      assert.deepEqual(await advisories(one, options), [], String(status))
      assert.deepEqual(urlsOf(calls, GITHUB_API), [MONO, MONO_REPO], String(status))
    }
    // Or followed to the repository by its id, which redirects again.
    const moved = new Response('', { status: 301, headers: { location: `${GITHUB_API}repositories/1` } })
    const again = new Response('', { status: 307, headers: { location: `${GITHUB_API}repositories/2` } })
    stubNpm({ answers: { [MONO]: moved, [MONO_REPO]: moved, [`${GITHUB_API}repositories/1`]: again } })
    assert.deepEqual(await advisories(one, options), [])
    for (const status of [403, 500]) {
      stubNpm({ answers: { [MONO]: Response.json({ message: 'x' }, { status }) } })
      await assert.rejects(advisories(one, options), httpError(status), String(status))
    }
    stubNpm({ answers: { [MONO]: [{ ghsa_id: 'GHSA-aaaa-aaaa-aaaa', state: 'draft', summary: 'x' }] } })
    await assert.rejects(advisories(one, options), /advisories: malformed advisory from acme\/mono/u)
  })

  it('lists a repository renamed or transferred by the name GitHub gives it now, its rows on its page there', async () => {
    const BY_ID = `${GITHUB_API}repositories/9`
    const moved = new Response('', { status: 301, headers: { location: BY_ID } })
    const calls = stubNpm({
      repos: { 'mono-a': 'acme/mono' },
      answers: { [MONO]: moved, [MONO_REPO]: moved, [BY_ID]: { id: 9, full_name: 'other/renamed' }, [listing('other/renamed')]: [repoAdvisory('GHSA-aaaa-aaaa-aaaa', [vuln('npm', 'mono-a', '< 3.0.0')])] },
    })
    const found = await advisories([npm('mono-a', ['1.0.0'])], options)
    assert.deepEqual(found.map(({ source, id, url, versions }) => [source, id, url, versions]), [['repository', 'GHSA-aaaa-aaaa-aaaa', 'https://github.com/other/renamed/security/advisories/GHSA-aaaa-aaaa-aaaa', ['1.0.0']]])
    assert.deepEqual(urlsOf(calls, GITHUB_API), [MONO, MONO_REPO, BY_ID, listing('other/renamed')])
  })

  it("with details, takes a repository advisory's text from the listing, asking nothing more", async () => {
    const stub = (description) => stubNpm({
      repos: { 'mono-a': 'acme/mono' },
      answers: {
        [MONO]: [
          repoAdvisory('GHSA-aaaa-aaaa-aaaa', [vuln('npm', 'mono-a', '< 3.0.0')], { description }),
          repoAdvisory('GHSA-bbbb-bbbb-bbbb', [vuln('npm', 'mono-a', '< 3.0.0')], { description: null }),
        ],
      },
    })
    const one = [npm('mono-a', ['1.0.0'])]
    const calls = stub('### Impact\n\nEvery version before 3.0.0.')
    const found = await advisories(one, { ...options, details: true })
    assert.deepEqual(found.map(({ id, details }) => [id, details]), [['GHSA-aaaa-aaaa-aaaa', '### Impact\n\nEvery version before 3.0.0.'], ['GHSA-bbbb-bbbb-bbbb', undefined]])
    assert.deepEqual(urlsOf(calls), [BULK, `${REGISTRY}mono-a/1.0.0`, MONO])
    stub('a\uD800b')
    assert.ok((await advisories(one, options)).every((entry) => !Object.hasOwn(entry, 'details')))
    await assert.rejects(advisories(one, { ...options, details: true }), /advisories: malformed details in GHSA-aaaa-aaaa-aaaa/u)
  })

  it("throws when a package's repository cannot be looked up, and skips one the registry does not have", async () => {
    const one = [npm('mono-a', ['1.0.0'])]
    const DOC = `${REGISTRY}mono-a/1.0.0`
    stubNpm()
    assert.deepEqual(await advisories(one, options), [])
    for (const status of [429, 500]) {
      const calls = stubNpm({ answers: { [DOC]: Response.json({ error: 'x' }, { status }) } })
      await assert.rejects(advisories(one, options), httpError(status), String(status))
      assert.deepEqual(urlsOf(calls), [BULK, DOC])
    }
    stubNpm({ answers: { [DOC]: { name: 'other' } } })
    await assert.rejects(advisories(one, options), /advisories: the registry answered for "other", not mono-a/u)
  })
})

describe('github', () => {
  const OZ = listing('OpenZeppelin/openzeppelin-contracts')
  const repo = (name, versions) => ({ ecosystem: 'github', name, versions })
  const contracts = (range) => vuln('npm', '@openzeppelin/contracts', range)

  it("counts every range a repository's advisories list, whichever package, in one row an advisory", async () => {
    const calls = stubUrls({
      [OZ]: [
        repoAdvisory('GHSA-aaaa-aaaa-aaaa', [contracts('>= 4.0.0, < 4.9.3'), vuln('npm', '@openzeppelin/contracts-upgradeable', '>= 4.0.0, < 4.9.3')]),
        repoAdvisory('GHSA-bbbb-bbbb-bbbb', [contracts('>= 5.0.0, < 5.0.2'), vuln('other', 'x', null)]),
        repoAdvisory('GHSA-cccc-cccc-cccc', [contracts('< 9.0.0')], { withdrawn_at: '2026-01-01T00:00:00Z' }),
      ],
    })
    const found = await advisories([repo('OpenZeppelin/openzeppelin-contracts', ['4.9.0', '5.0.1'])], { github })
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
    const calls = stubUrls({ [OZ]: [repoAdvisory('GHSA-aaaa-aaaa-aaaa', [contracts('< 5.0.0')])] })
    const found = await advisories([repo('OpenZeppelin/openzeppelin-contracts', ['4.9.0']), repo('openzeppelin/OpenZeppelin-Contracts', ['4.8.0'])], { github })
    assert.deepEqual(calls, [OZ])
    assert.deepEqual(found.map(({ name, url, versions }) => [name, url, versions]), [
      ['OpenZeppelin/openzeppelin-contracts', 'https://github.com/OpenZeppelin/openzeppelin-contracts/security/advisories/GHSA-aaaa-aaaa-aaaa', ['4.8.0', '4.9.0']],
    ])
  })

  it('takes a branch name or 0.0.0 as every version', async () => {
    stubUrls({ [OZ]: [repoAdvisory('GHSA-aaaa-aaaa-aaaa', [contracts('>= 4.0.0, < 4.9.3')]), repoAdvisory('GHSA-bbbb-bbbb-bbbb', [contracts('= 5.0.1')])] })
    // A tag or build metadata is still a version, matched as one.
    const found = await advisories([repo('OpenZeppelin/openzeppelin-contracts', ['master', 'release/1.x', '0.0.0', 'v4.9.0', '4.9.1+linux', '1.2.3+linux', '5.0.1', '6.0.0'])], { github })
    assert.deepEqual(found.map(({ ghsa, versions }) => [ghsa, versions]), [
      ['GHSA-aaaa-aaaa-aaaa', ['0.0.0', '4.9.1+linux', 'master', 'release/1.x', 'v4.9.0']],
      ['GHSA-bbbb-bbbb-bbbb', ['0.0.0', '5.0.1', 'master', 'release/1.x']],
    ])
  })

  it('refuses what is not `owner/name` at a version or branch, before any request', async () => {
    const calls = stubUrls({})
    for (const name of ['openzeppelin-contracts', 'a/b/c', '../x', undefined]) {
      await assert.rejects(advisories([repo(name, ['1.0.0'])], { github }), /advisories: package\.name must be "owner\/name"/u, String(name))
    }
    for (const version of ['', 'a b', 'x..y', 'main.lock', '-x', ['main'], undefined]) {
      await assert.rejects(advisories([repo('acme/app', [version])], { github }), /advisories: package\.versions must be a version or a branch name/u, String(version))
    }
    assert.deepEqual(calls, [])
  })
})

describe('soldeer', () => {
  const soldeer = (name, versions, rest) => ({ ecosystem: 'soldeer', name, versions, ...rest })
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
        repoAdvisory('GHSA-aaaa-aaaa-aaaa', [vuln('npm', '@openzeppelin/contracts', '>= 4.0.0, < 4.9.3')]),
        repoAdvisory('GHSA-bbbb-bbbb-bbbb', [vuln('npm', '@openzeppelin/contracts', '>= 5.0.0, < 5.0.2')]),
      ]],
      [listing('foundry-rs/forge-std'), []],
    ])
    const calls = stubUrls(answers)
    const found = await advisories([soldeer('@openzeppelin-contracts', ['5.0.1', '4.9.0', '5.7.0-rc.0']), ...['forge-std', 'unlinked', 'elsewhere', 'not-on-soldeer'].map((name) => soldeer(name, ['1.0.0']))], { github })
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

  it("asks a repository given without asking Soldeer, and with details takes each advisory's text from its listing", async () => {
    const calls = stubUrls({ [listing('acme/fork')]: [repoAdvisory('GHSA-aaaa-aaaa-aaaa', [vuln('npm', 'anything', '< 2.0.0')], { description: 'Unchecked call.' })] })
    const found = await advisories([soldeer('forge-std', ['1.9.2'], { github: 'acme/fork' })], { github, details: true })
    assert.deepEqual(found.map(({ name, id, details, versions }) => [name, id, details, versions]), [['forge-std', 'GHSA-aaaa-aaaa-aaaa', 'Unchecked call.', ['1.9.2']]])
    assert.deepEqual(calls, [listing('acme/fork')])
  })

  it('takes a version semver cannot read, a bare number or a commit, as every version', async () => {
    stubUrls(Object.fromEntries([
      project('lib', 'https://github.com/acme/lib'),
      [listing('acme/lib'), [repoAdvisory('GHSA-aaaa-aaaa-aaaa', [vuln('npm', 'lib', '>= 1.0.0, < 1.2.0')]), repoAdvisory('GHSA-bbbb-bbbb-bbbb', [vuln('npm', 'lib', '>= 3.0.0')])]],
    ]))
    const commit = '1d9650e951204a0ddce9ff89c32f1997984cef4d'
    const found = await advisories([soldeer('lib', ['1.1.0', '1.2.0', 'v1.1.5', '1.0.2-solc-0.8-simulate', '2', commit])], { github })
    assert.deepEqual(found.map(({ id, versions }) => [id, versions]), [
      ['GHSA-aaaa-aaaa-aaaa', ['1.0.2-solc-0.8-simulate', '1.1.0', commit, '2', 'v1.1.5']],
      ['GHSA-bbbb-bbbb-bbbb', [commit, '2']],
    ])
  })

  it('refuses a malformed name or version, or no GitHub client, before any request', async () => {
    const calls = stubUrls({})
    for (const name of ['ab', 'Forge-std', 'forge-std-', '../x', 'a/b', undefined]) {
      await assert.rejects(advisories([soldeer(name, ['1.0.0'])], { github }), /advisories: package\.name must be a Soldeer package name/u, String(name))
    }
    for (const version of ['', '-1', '1.0.0/x', '1 0', ['1.0.0'], undefined]) {
      await assert.rejects(advisories([soldeer('forge-std', [version])], { github }), /advisories: package\.versions must be letters, digits/u, String(version))
    }
    await assert.rejects(advisories([soldeer('forge-std', ['1.9.2'])]), /advisories: soldeer packages need a github client/u)
    assert.deepEqual(calls, [])
  })

  it('throws when Soldeer fails, or answers malformed or about another project', async () => {
    for (const [answer, error] of [
      [Response.json({ status: 'fail' }, { status: 500 }), { name: 'HttpError', status: 500 }],
      [{ status: 'success' }, /advisories: expected a list of projects from Soldeer for forge-std/u],
      [{ data: {} }, /advisories: expected a list of projects from Soldeer for forge-std/u],
      [{ data: [{ name: 'forge', github_url: 'https://github.com/acme/forge' }] }, /advisories: Soldeer answered for "forge", not forge-std/u],
      [{ data: [null] }, /advisories: Soldeer answered for undefined, not forge-std/u],
    ]) {
      stubUrls({ [projectUrl('forge-std')]: answer })
      await assert.rejects(advisories([soldeer('forge-std', ['1.9.2'])], { github }), error, JSON.stringify(answer))
    }
  })
})
