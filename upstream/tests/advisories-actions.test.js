import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import { advisories } from '../advisories.js'
import { createClient } from '../github.js'
import { mapStore } from './cache-store.js'

const BATCH = 'https://api.osv.dev/v1/querybatch'
const VULN = 'https://api.osv.dev/v1/vulns/'
const LIST = 'https://osv-vulnerabilities.storage.googleapis.com/GitHub%20Actions/modified_id.csv'
const SHA = '0e58ed8671d6b60d0890c21b07f8835ace038e67'
const realFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = realFetch
})

const github = createClient({ token: 'test-token' })
const listing = (repo) => `https://api.github.com/repos/${repo}/security-advisories?state=published&per_page=100`
const repo = (name, versions) => ({ ecosystem: 'github', name, versions })

const REFS = /^https:\/\/github\.com\/([^/]+\/[^/]+)\.git\/info\/refs\?service=git-upload-pack$/u
const refsOf = (name) => `https://github.com/${name}.git/info/refs?service=git-upload-pack`
const queried = (calls) => calls.filter(({ url }) => url === BATCH).flatMap(({ body }) => body.queries.map(({ package: { name } }) => name))

// OSV, answering a package-only query with `records`' ids for that name, its
// list of records those of `spelled`, none but where a test is of its names;
// GitHub, each repo's `listings`; and github.com, each repo's ref
// advertisement, served to anyone (200) but where `refs` answers otherwise,
// with a status or an Error to fail with. `calls` is every request, bodies
// parsed, with its headers.
function stubAll({ records = {}, listings = {}, refs = {}, spelled = [] } = {}) {
  const calls = []
  globalThis.fetch = (url, init = {}) => {
    url = String(url)
    const body = init.body && JSON.parse(init.body)
    calls.push({ url, body, headers: init.headers })
    const advertised = REFS.exec(url)?.[1]
    if (advertised !== undefined) {
      const answer = refs[advertised] ?? 200
      if (answer instanceof Error) return Promise.reject(answer)
      return Promise.resolve(new Response(answer === 200 ? '000eversion 2\n0000' : null, { status: answer }))
    }
    if (url === LIST) return Promise.resolve(new Response(spelled.map((id) => `2026-01-01T00:00:00Z,${id}\n`).join('')))
    if (url === BATCH) {
      const ids = (name) => Object.values(records).filter((record) => record.affected.some((entry) => entry.package.name === name)).map(({ id }) => ({ id }))
      return Promise.resolve(Response.json({ results: body.queries.map(({ package: { name } }) => ({ vulns: ids(name) })) }))
    }
    if (url.startsWith(VULN)) return Promise.resolve(Response.json(records[url.slice(VULN.length)]))
    const listed = Object.entries(listings).find(([name]) => url === listing(name))
    return listed ? Promise.resolve(Response.json(listed[1])) : Promise.reject(new Error(`unexpected request: ${url}`))
  }
  return calls
}

// As OSV has tj-actions/changed-files' GHSA-mrrh-fwg8-r2c3: fixed in 46.0.1.
const record = (id, name, ranges, overrides = {}) => ({
  id,
  summary: `Advisory ${id}`,
  aliases: [],
  database_specific: { severity: 'HIGH', cwe_ids: ['CWE-506'] },
  affected: [{ package: { ecosystem: 'GitHub Actions', name }, ranges }],
  ...overrides,
})
const fixedIn = (fixed, introduced = '0') => [{ type: 'ECOSYSTEM', events: [{ introduced }, { fixed }] }]

describe('github, from OSV of GitHub Actions', () => {
  it('asks OSV of each repository as an Action, with no version, and matches its tags as semver, `v` or not', async () => {
    const calls = stubAll({ records: { 'GHSA-mrrh-fwg8-r2c3': record('GHSA-mrrh-fwg8-r2c3', 'tj-actions/changed-files', fixedIn('46.0.1')) }, listings: { 'tj-actions/changed-files': [], 'actions/checkout': [] } })
    const found = await advisories([repo('tj-actions/changed-files', ['v35.7.6', '45.0.0', '46.0.1', 'v47.0.0']), repo('actions/checkout', ['v4'])], { github })
    assert.deepEqual(calls.find(({ url }) => url === BATCH).body.queries, [
      { package: { name: 'actions/checkout', ecosystem: 'GitHub Actions' } },
      { package: { name: 'tj-actions/changed-files', ecosystem: 'GitHub Actions' } },
    ])
    assert.deepEqual(found.map(({ name, source, id, url, malware, versions }) => [name, source, id, url, malware, versions]), [
      ['tj-actions/changed-files', 'osv', 'GHSA-mrrh-fwg8-r2c3', 'https://github.com/advisories/GHSA-mrrh-fwg8-r2c3', true, ['45.0.0', 'v35.7.6']],
    ])
  })

  it('takes a moving tag as its whole line, a commit as any release, and a branch or 0.0.0 as the newest', async () => {
    stubAll({
      records: {
        'GHSA-aaaa-aaaa-aaaa': record('GHSA-aaaa-aaaa-aaaa', 'acme/action', fixedIn('4.2.1', '4.2.0')),
        // Every release, none fixed.
        'GHSA-bbbb-bbbb-bbbb': record('GHSA-bbbb-bbbb-bbbb', 'acme/action', [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }] }]),
        'GHSA-cccc-cccc-cccc': record('GHSA-cccc-cccc-cccc', 'acme/action', [{ type: 'ECOSYSTEM', events: [{ introduced: '1.0.0' }, { last_affected: '1.2' }] }]),
        // Listed versions alone, OSV's other shape.
        'GHSA-dddd-dddd-dddd': record('GHSA-dddd-dddd-dddd', 'acme/action', [], { affected: [{ package: { ecosystem: 'GitHub Actions', name: 'acme/action' }, versions: ['v3.0.0'] }] }),
      },
      listings: { 'acme/action': [] },
    })
    const found = await advisories([repo('acme/action', ['v4', 'v4.1', 'v4.2', 'v1', '1.2.0', '1.2.1', 'v3.0.0', SHA, 'main', '0.0.0'])], { github })
    assert.deepEqual(Object.fromEntries(found.map(({ id, versions }) => [id, versions])), {
      'GHSA-aaaa-aaaa-aaaa': [SHA, 'v4', 'v4.2'],
      'GHSA-bbbb-bbbb-bbbb': ['0.0.0', SHA, '1.2.0', '1.2.1', 'main', 'v1', 'v3.0.0', 'v4', 'v4.1', 'v4.2'],
      // OSV's `1.2` is 1.2.0.
      'GHSA-cccc-cccc-cccc': [SHA, '1.2.0', 'v1'],
      'GHSA-dddd-dddd-dddd': [SHA, 'v3.0.0'],
    })
  })

  it('takes a moving tag as its line against listed versions too, and a listed version as OSV writes it', async () => {
    const listed = (id, versions, ranges = []) => record(id, 'acme/action', ranges, { affected: [{ package: { ecosystem: 'GitHub Actions', name: 'acme/action' }, versions, ranges }] })
    stubAll({
      records: {
        'GHSA-aaaa-aaaa-aaaa': listed('GHSA-aaaa-aaaa-aaaa', ['3.0.0']),
        // Listed beside a range v5's line misses.
        'GHSA-bbbb-bbbb-bbbb': listed('GHSA-bbbb-bbbb-bbbb', ['5.1.0'], fixedIn('2.0.0')),
        // OSV's `1.2` is 1.2.0.
        'GHSA-cccc-cccc-cccc': listed('GHSA-cccc-cccc-cccc', ['v1.2']),
      },
      listings: { 'acme/action': [] },
    })
    const found = await advisories([repo('acme/action', ['v1.2.0', 'v3', 'v3.0', 'v3.0.0', 'v3.1.0', 'v4', 'v5'])], { github })
    assert.deepEqual(found.map(({ id, versions }) => [id, versions]), [
      ['GHSA-aaaa-aaaa-aaaa', ['v3', 'v3.0', 'v3.0.0']],
      ['GHSA-bbbb-bbbb-bbbb', ['v1.2.0', 'v5']],
      ['GHSA-cccc-cccc-cccc', ['v1.2.0']],
    ])
  })

  it("is one row with the repository's own advisory of the same GHSA, and leaves out a withdrawn record", async () => {
    const calls = stubAll({
      records: {
        'GHSA-mrrh-fwg8-r2c3': record('GHSA-mrrh-fwg8-r2c3', 'tj-actions/changed-files', fixedIn('46.0.1')),
        'GHSA-zzzz-zzzz-zzzz': record('GHSA-zzzz-zzzz-zzzz', 'tj-actions/changed-files', fixedIn('99.0.0'), { withdrawn: '2025-04-01T00:00:00Z' }),
      },
      listings: {
        'tj-actions/changed-files': [{ ghsa_id: 'GHSA-mrrh-fwg8-r2c3', state: 'published', summary: 'From the repository', severity: 'critical', vulnerabilities: [{ package: { ecosystem: 'actions', name: 'tj-actions/changed-files' }, vulnerable_version_range: '< 46.0.1' }] }],
      },
    })
    const found = await advisories([repo('tj-actions/changed-files', ['v45.0.0', 'main'])], { github })
    assert.deepEqual(found.map(({ source, id, title, severity, range, versions }) => [source, id, title, severity, range, versions]), [
      // The repository's range takes the branch as every version, as it always has.
      ['osv', 'GHSA-mrrh-fwg8-r2c3', 'Advisory GHSA-mrrh-fwg8-r2c3', 'critical', '< 46.0.1', ['main', 'v45.0.0']],
    ])
    assert.deepEqual(calls.filter(({ url }) => url.startsWith(VULN)).map(({ url }) => url).toSorted(), [`${VULN}GHSA-mrrh-fwg8-r2c3`, `${VULN}GHSA-zzzz-zzzz-zzzz`])
  })

  it('asks OSV by the first spelling of a repository given in two cases, and throws on a malformed answer', async () => {
    const calls = stubAll({ listings: { 'Azure/setup-kubectl': [] } })
    await advisories([repo('Azure/setup-kubectl', ['v3']), repo('azure/Setup-Kubectl', ['v4'])], { github })
    assert.deepEqual(calls.find(({ url }) => url === BATCH).body.queries.map(({ package: { name } }) => name), ['Azure/setup-kubectl'])
    globalThis.fetch = (url) => Promise.resolve(String(url) === BATCH ? Response.json({ results: [{ vulns: [{ id: '../x' }] }] }) : (String(url) === LIST ? new Response('') : Response.json([])))
    await assert.rejects(advisories([repo('acme/action', ['v1'])], { github }), /advisories: malformed OSV result for acme\/action/u)
  })
})

describe('github, by its name in any case', () => {
  // As OSV has sonarqube-scan-action's GHSA-5xq9-5g24-4g6f, its owner in capitals; the `uses:` GitHub takes is in any case.
  const ID = 'GHSA-5xq9-5g24-4g6f'
  const NAME = 'SonarSource/sonarqube-scan-action'
  const ASKED = 'sonarsource/sonarqube-scan-action'
  const answers = { records: { [ID]: record(ID, NAME, fixedIn('6.0.0', '4.0.0')) }, listings: { [ASKED]: [], 'acme/action': [], 'acme/secret': [] }, spelled: [ID] }

  it('asks OSV in its own spelling of a name asked in another case, and answers under the name asked', async () => {
    const calls = stubAll(answers)
    const found = await advisories([repo(ASKED, ['v5.3.0', 'v6.0.0']), repo('acme/action', ['v1'])], { github })
    assert.deepEqual(queried(calls), ['acme/action', NAME])
    assert.deepEqual(found.map(({ name, id, range, versions }) => [name, id, range, versions]), [[ASKED, ID, '>= 4.0.0, < 6.0.0', ['v5.3.0']]])
  })

  it('asks OSV in each of its spellings, where its records have more than one', async () => {
    const OTHER = 'GHSA-aaaa-aaaa-aaaa'
    const calls = stubAll({ ...answers, records: { ...answers.records, [OTHER]: record(OTHER, ASKED, fixedIn('5.4.0')) }, spelled: [ID, OTHER] })
    const found = await advisories([repo(ASKED, ['v5.3.0'])], { github })
    assert.deepEqual(queried(calls), [NAME, ASKED])
    assert.deepEqual(found.map(({ name, id, versions }) => [name, id, versions]).toSorted(), [[ASKED, ID, ['v5.3.0']], [ASKED, OTHER, ['v5.3.0']]])
  })

  it("keeps OSV's spellings 90 minutes, and reads none for a repository asked of its own advisories alone", async () => {
    const store = mapStore()
    const spellings = (calls) => calls.map(({ url }) => url).filter((url) => url === LIST)
    let calls = stubAll(answers)
    await advisories([repo(ASKED, ['v5.3.0'])], { github, cache: store })
    assert.equal(spellings(calls).length, 1)
    calls = stubAll(answers)
    await advisories([repo(ASKED, ['v5.3.0'])], { github, cache: store })
    assert.deepEqual([spellings(calls), queried(calls)], [[], [NAME]])
    calls = stubAll({ ...answers, refs: { 'acme/secret': 404 } })
    await advisories([repo('acme/secret', ['v1']), { ...repo('acme/action', ['v1']), internal: true }], { github })
    assert.deepEqual(spellings(calls), [])
  })
})

describe('github, a moving tag', () => {
  it('is past a fix in the first release of its line, and in a range that ends within it', async () => {
    const NAME = 'acme/action'
    stubAll({
      records: {
        // As tj-actions/branch-names' GHSA-gq52-6phf-x2r6 is fixed in 9.0.0, and dawidd6/action-download-artifact's in `6`.
        'GHSA-aaaa-aaaa-aaaa': record('GHSA-aaaa-aaaa-aaaa', NAME, fixedIn('9.0.0')),
        'GHSA-bbbb-bbbb-bbbb': record('GHSA-bbbb-bbbb-bbbb', NAME, fixedIn('6')),
        'GHSA-cccc-cccc-cccc': record('GHSA-cccc-cccc-cccc', NAME, fixedIn('2.2.0', '2.0.0')),
        'GHSA-dddd-dddd-dddd': record('GHSA-dddd-dddd-dddd', NAME, fixedIn('9.0.1')),
      },
      listings: { [NAME]: [] },
    })
    const found = await advisories([repo(NAME, ['v2', 'v2.1', 'v2.2', 'v6', 'v6.0', 'v8', 'v9', 'v9.0', 'v9.0.0', 'v9.1'])], { github })
    assert.deepEqual(Object.fromEntries(found.map(({ id, versions }) => [id, versions])), {
      'GHSA-aaaa-aaaa-aaaa': ['v2', 'v2.1', 'v2.2', 'v6', 'v6.0', 'v8'],
      'GHSA-bbbb-bbbb-bbbb': ['v2', 'v2.1', 'v2.2'],
      'GHSA-cccc-cccc-cccc': ['v2', 'v2.1'],
      'GHSA-dddd-dddd-dddd': ['v2', 'v2.1', 'v2.2', 'v6', 'v6.0', 'v8', 'v9', 'v9.0', 'v9.0.0'],
    })
  })

  it("is its line against a repository's own ranges too, a branch or a commit still every version", async () => {
    const NAME = 'tj-actions/changed-files'
    const own = (id, range) => ({ ghsa_id: id, state: 'published', summary: `Advisory ${id}`, severity: 'high', vulnerabilities: [{ package: { ecosystem: 'actions', name: NAME }, vulnerable_version_range: range }] })
    // As its GHSA-mrrh-fwg8-r2c3 is; one semver can't read, and one of no range.
    stubAll({ listings: { [NAME]: [own('GHSA-mrrh-fwg8-r2c3', '<= 45.0.7'), own('GHSA-aaaa-aaaa-aaaa', 'all'), own('GHSA-bbbb-bbbb-bbbb', '')] } })
    const LONG = '20260101123456789012'
    const versions = ['v44', 'v45', 'v45.0', 'v45.1', 'v47', 'v47.0', 'v47.0.0', 'main', LONG, SHA]
    const found = await advisories([repo(NAME, versions)], { github })
    assert.deepEqual(Object.fromEntries(found.map(({ id, versions: affected }) => [id, affected.toSorted()])), {
      'GHSA-mrrh-fwg8-r2c3': ['v44', 'v45', 'v45.0', 'main', LONG, SHA].toSorted(),
      'GHSA-aaaa-aaaa-aaaa': versions.toSorted(),
      'GHSA-bbbb-bbbb-bbbb': versions.toSorted(),
    })
  })
})

describe('github, internal', () => {
  it('asks a repository given `internal: true` of its own advisories alone, its name sent to no other source', async () => {
    const own = { ghsa_id: 'GHSA-aaaa-aaaa-aaaa', state: 'published', summary: 'From the repository', severity: 'high', vulnerabilities: [{ package: { ecosystem: 'actions', name: 'acme/secret' }, vulnerable_version_range: '< 2.0.0' }] }
    const calls = stubAll({ records: { 'GHSA-mrrh-fwg8-r2c3': record('GHSA-mrrh-fwg8-r2c3', 'acme/open', fixedIn('2.0.0')) }, listings: { 'acme/open': [], 'acme/secret': [own] } })
    const found = await advisories([repo('acme/open', ['v1.0.0']), { ...repo('acme/secret', ['v1.0.0']), internal: true }], { github })
    assert.deepEqual(calls.filter(({ url }) => url === BATCH).flatMap(({ body }) => body.queries.map(({ package: { name } }) => name)), ['acme/open'])
    assert.deepEqual(found.map(({ name, source, id, versions }) => [name, source, id, versions]), [
      ['acme/open', 'osv', 'GHSA-mrrh-fwg8-r2c3', ['v1.0.0']],
      ['acme/secret', 'repository', 'GHSA-aaaa-aaaa-aaaa', ['v1.0.0']],
    ])
    const alone = stubAll({ listings: { 'acme/secret': [] } })
    await advisories([{ ...repo('acme/secret', ['v1']), internal: true }], { github })
    assert.deepEqual(alone.map(({ url }) => url), [listing('acme/secret')], 'none asked of OSV')
  })

  it('takes a repository as internal where any spelling of it is, and refuses `internal` on another ecosystem', async () => {
    const calls = stubAll({ listings: { 'Acme/Secret': [], 'acme/other': [] } })
    await advisories([repo('Acme/Secret', ['v1']), { ...repo('acme/secret', ['v2']), internal: true }, { ...repo('acme/other', ['v1']), internal: false }], { github })
    assert.deepEqual(calls.filter(({ url }) => url === BATCH).flatMap(({ body }) => body.queries.map(({ package: { name } }) => name)), ['acme/other'])
    await assert.rejects(advisories([{ ecosystem: 'npm', name: 'left-pad', versions: ['1.3.0'], internal: true }]), /only a github package takes package\.internal/u)
    await assert.rejects(advisories([{ ...repo('acme/x', ['v1']), internal: 'yes' }], { github }), /package\.internal must be a boolean/u)
  })
})

describe('github, public or not', () => {
  it('asks OSV only of a repository github.com serves to anyone, asked with no credentials', async () => {
    const calls = stubAll({ records: { 'GHSA-mrrh-fwg8-r2c3': record('GHSA-mrrh-fwg8-r2c3', 'acme/open', fixedIn('2.0.0')) }, listings: { 'acme/open': [], 'acme/secret': [] }, refs: { 'acme/secret': 401 } })
    const found = await advisories([repo('acme/open', ['v1.0.0']), repo('acme/secret', ['v1.0.0'])], { github })
    assert.deepEqual(queried(calls), ['acme/open'], 'the one github.com serves to no one without credentials: its repository alone')
    const advertised = calls.filter(({ url }) => REFS.test(url))
    assert.deepEqual(advertised.map(({ url }) => url), [refsOf('acme/open'), refsOf('acme/secret')])
    for (const { headers } of advertised) assert.deepEqual(headers, { 'Git-Protocol': 'version=2' }, "no credentials, though the client has a token: the client's are never sent")
    assert.ok(calls.some(({ url }) => url === listing('acme/secret')), 'its own advisories asked all the same')
    assert.deepEqual(found.map(({ name, id }) => [name, id]), [['acme/open', 'GHSA-mrrh-fwg8-r2c3']])
  })

  it('takes 401, 404 and a redirect as not public, and throws on any other answer, OSV asked nothing', async () => {
    const hidden = { 'acme/private': 401, 'acme/missing': 404, 'acme/moved': 301, 'acme/moved-too': 308 }
    const calls = stubAll({ listings: Object.fromEntries(['acme/open', ...Object.keys(hidden)].map((name) => [name, []])), refs: hidden })
    await advisories(['acme/open', ...Object.keys(hidden)].map((name) => repo(name, ['v1'])), { github })
    assert.deepEqual(queried(calls), ['acme/open'])
    for (const answer of [403, 429, 500, 503, new TypeError('fetch failed')]) {
      const failed = stubAll({ listings: { 'acme/x': [] }, refs: { 'acme/x': answer } })
      // eslint-disable-next-line no-await-in-loop -- one stub at a time
      await assert.rejects(advisories([repo('acme/x', ['v1'])], { github }), answer instanceof Error ? /fetch failed/u : { name: 'HttpError', status: answer }, String(answer))
      assert.deepEqual(queried(failed), [], `${answer}: OSV asked nothing`)
    }
  })

  it('never asks github.com of a repository given `internal: true`', async () => {
    const calls = stubAll({ listings: { 'acme/secret': [] } })
    await advisories([{ ...repo('acme/secret', ['v1']), internal: true }], { github })
    assert.deepEqual(calls.map(({ url }) => url), [listing('acme/secret')])
  })

  it('keeps that a repository is public a month, by its name in lowercase, and asks again of one not public', async () => {
    const store = mapStore()
    const listings = { 'Acme/Open': [], 'acme/OPEN': [], 'acme/secret': [] }
    const twice = [repo('Acme/Open', ['v1']), repo('acme/secret', ['v1'])]
    stubAll({ listings, refs: { 'acme/secret': 401 } })
    await advisories(twice, { github, cache: store })
    assert.deepEqual(store.get('github/public', 'acme/open'), { at: store.get('github/public', 'acme/open').at, name: 'acme/open', public: true })
    assert.equal(store.get('github/public', 'acme/secret'), undefined, 'one not public is not kept')

    let calls = stubAll({ listings, refs: { 'acme/secret': 401 } })
    await advisories([repo('acme/OPEN', ['v1']), repo('acme/secret', ['v1'])], { github, cache: store })
    assert.deepEqual(calls.filter(({ url }) => REFS.test(url)).map(({ url }) => url), [refsOf('acme/secret')], 'kept, in any spelling')
    assert.deepEqual(queried(calls), ['acme/OPEN'])

    store.set('github/public', 'acme/open', { ...store.get('github/public', 'acme/open'), at: Date.now() - 31 * 24 * 60 * 60 * 1000 })
    calls = stubAll({ listings, refs: { 'Acme/Open': 401, 'acme/secret': 401 } })
    await advisories(twice, { github, cache: store })
    assert.deepEqual(calls.filter(({ url }) => REFS.test(url)).map(({ url }) => url), [refsOf('Acme/Open'), refsOf('acme/secret')], 'a month on, asked again')
    assert.deepEqual(queried(calls), [], 'and, no longer served to anyone, asked of OSV no more')
  })
})
