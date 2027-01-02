import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import { advisories } from '../advisories.js'
import { ACTIONS_LIST, BATCH, REFS, VULN, github, listing, listings, osv, queried, repoAdvisory, restoreFetch, stubFetch, urlsOf, vuln } from './advisories-stub.js'
import { mapStore } from './cache-store.js'

afterEach(restoreFetch)

const SHA = '0e58ed8671d6b60d0890c21b07f8835ace038e67'
const repo = (name, versions, rest) => ({ ecosystem: 'github', name, versions, ...rest })
const refsOf = (name) => `https://github.com/${name}.git/info/refs?service=git-upload-pack`

// OSV, with `records`, each a hit of the Action it affects; GitHub, each
// repo's listing; and github.com, each repo's ref advertisement, served to
// anyone (200) but where `refs` answers otherwise, with a status or an
// Error to fail with.
function stubAll({ records = [], listings: byRepo, refs = {}, spelled } = {}) {
  const hits = {}
  for (const { id, affected: [{ package: { name } }] } of records) (hits[name] ??= []).push(id)
  return stubFetch(osv(hits, records, spelled), listings(byRepo), ({ url }) => {
    const name = REFS.exec(url)?.[1]
    if (name === undefined) return undefined
    const answer = refs[name] ?? 200
    return answer instanceof Error ? answer : new Response(answer === 200 ? '000eversion 2\n0000' : null, { status: answer })
  })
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
    const calls = stubAll({ records: [record('GHSA-mrrh-fwg8-r2c3', 'tj-actions/changed-files', fixedIn('46.0.1'))], listings: { 'tj-actions/changed-files': [], 'actions/checkout': [] } })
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
      records: [
        record('GHSA-aaaa-aaaa-aaaa', 'acme/action', fixedIn('4.2.1', '4.2.0')),
        // Every release, none fixed.
        record('GHSA-bbbb-bbbb-bbbb', 'acme/action', [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }] }]),
        record('GHSA-cccc-cccc-cccc', 'acme/action', [{ type: 'ECOSYSTEM', events: [{ introduced: '1.0.0' }, { last_affected: '1.2' }] }]),
        // Listed versions alone, OSV's other shape.
        record('GHSA-dddd-dddd-dddd', 'acme/action', [], { affected: [{ package: { ecosystem: 'GitHub Actions', name: 'acme/action' }, versions: ['v3.0.0'] }] }),
      ],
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
      records: [
        listed('GHSA-aaaa-aaaa-aaaa', ['3.0.0']),
        // Listed beside a range v5's line misses.
        listed('GHSA-bbbb-bbbb-bbbb', ['5.1.0'], fixedIn('2.0.0')),
        // OSV's `1.2` is 1.2.0.
        listed('GHSA-cccc-cccc-cccc', ['v1.2']),
      ],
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
      records: [
        record('GHSA-mrrh-fwg8-r2c3', 'tj-actions/changed-files', fixedIn('46.0.1')),
        record('GHSA-zzzz-zzzz-zzzz', 'tj-actions/changed-files', fixedIn('99.0.0'), { withdrawn: '2025-04-01T00:00:00Z' }),
      ],
      listings: {
        'tj-actions/changed-files': [repoAdvisory('GHSA-mrrh-fwg8-r2c3', [vuln('actions', 'tj-actions/changed-files', '< 46.0.1')], { summary: 'From the repository', severity: 'critical' })],
      },
    })
    const found = await advisories([repo('tj-actions/changed-files', ['v45.0.0', 'main'])], { github })
    assert.deepEqual(found.map(({ source, id, title, severity, range, versions }) => [source, id, title, severity, range, versions]), [
      // The repository's range takes the branch as every version, as it always has.
      ['osv', 'GHSA-mrrh-fwg8-r2c3', 'Advisory GHSA-mrrh-fwg8-r2c3', 'critical', '< 46.0.1', ['main', 'v45.0.0']],
    ])
    assert.deepEqual(urlsOf(calls, VULN).toSorted(), [`${VULN}GHSA-mrrh-fwg8-r2c3`, `${VULN}GHSA-zzzz-zzzz-zzzz`])
  })

  it('asks OSV by the first spelling of a repository given in two cases, and throws on a malformed answer', async () => {
    const calls = stubAll({ listings: { 'Azure/setup-kubectl': [] } })
    await advisories([repo('Azure/setup-kubectl', ['v3']), repo('azure/Setup-Kubectl', ['v4'])], { github })
    assert.deepEqual(queried(calls), ['Azure/setup-kubectl'])
    stubFetch(({ url }) => (url === BATCH ? { results: [{ vulns: [{ id: '../x' }] }] } : (url === ACTIONS_LIST ? new Response('') : [])))
    await assert.rejects(advisories([repo('acme/action', ['v1'])], { github }), /advisories: malformed OSV result for acme\/action/u)
  })
})

describe('github, as OSV spells it and as a moving tag', () => {
  it("asks OSV by each spelling its records have of a name, and answers by the name asked", async () => {
    const [ID, OTHER] = ['GHSA-5xq9-5g24-4g6f', 'GHSA-aaaa-aaaa-aaaa']
    const calls = stubAll({
      records: [record(ID, 'SonarSource/scan', fixedIn('6.0.0')), record(OTHER, 'sonarsource/scan', fixedIn('5.4.0'))],
      listings: { 'sonarsource/Scan': [] },
      spelled: [ID, OTHER],
    })
    const found = await advisories([repo('sonarsource/Scan', ['v5.3.0'])], { github })
    assert.deepEqual(queried(calls), ['SonarSource/scan', 'sonarsource/scan'])
    assert.deepEqual(found.map(({ name, id, range }) => [name, id, range]), [['sonarsource/Scan', ID, '< 6.0.0'], ['sonarsource/Scan', OTHER, '< 5.4.0']])
  })

  it("takes a moving tag as the releases of its line alone, in its repository's own ranges too", async () => {
    stubAll({
      records: [record('GHSA-aaaa-aaaa-aaaa', 'acme/action', fixedIn('9.0.0'))],
      listings: { 'acme/action': [repoAdvisory('GHSA-bbbb-bbbb-bbbb', [vuln('actions', 'acme/action', '<= 8.0.7')])] },
    })
    // Longer than any number semver takes.
    const DATE = '20260101123456789012'
    const found = await advisories([repo('acme/action', [DATE, 'main', 'v8', 'v8.1', 'v9'])], { github })
    assert.deepEqual(found.map(({ id, versions }) => [id, versions]), [['GHSA-aaaa-aaaa-aaaa', ['v8', 'v8.1']], ['GHSA-bbbb-bbbb-bbbb', [DATE, 'main', 'v8']]])
  })
})

describe('github, internal', () => {
  it('asks a repository given `internal: true` of its own advisories alone, its name sent to no other source', async () => {
    const calls = stubAll({
      records: [record('GHSA-mrrh-fwg8-r2c3', 'acme/open', fixedIn('2.0.0'))],
      listings: { 'acme/open': [], 'acme/secret': [repoAdvisory('GHSA-aaaa-aaaa-aaaa', [vuln('actions', 'acme/secret', '< 2.0.0')])] },
    })
    const found = await advisories([repo('acme/open', ['v1.0.0']), repo('acme/secret', ['v1.0.0'], { internal: true })], { github })
    assert.deepEqual(queried(calls), ['acme/open'])
    assert.deepEqual(found.map(({ name, source, id, versions }) => [name, source, id, versions]), [
      ['acme/open', 'osv', 'GHSA-mrrh-fwg8-r2c3', ['v1.0.0']],
      ['acme/secret', 'repository', 'GHSA-aaaa-aaaa-aaaa', ['v1.0.0']],
    ])
    const alone = stubAll({ listings: { 'acme/secret': [] } })
    await advisories([repo('acme/secret', ['v1'], { internal: true })], { github })
    assert.deepEqual(urlsOf(alone), [listing('acme/secret')], 'none asked of OSV, nor of github.com')
  })

  it('takes a repository as internal where any spelling of it is, and refuses `internal` on another ecosystem', async () => {
    const calls = stubAll({ listings: { 'Acme/Secret': [], 'acme/other': [] } })
    await advisories([repo('Acme/Secret', ['v1']), repo('acme/secret', ['v2'], { internal: true }), repo('acme/other', ['v1'], { internal: false })], { github })
    assert.deepEqual(queried(calls), ['acme/other'])
    await assert.rejects(advisories([{ ecosystem: 'npm', name: 'left-pad', versions: ['1.3.0'], internal: true }]), /only a github package takes package\.internal/u)
    await assert.rejects(advisories([repo('acme/x', ['v1'], { internal: 'yes' })], { github }), /package\.internal must be a boolean/u)
  })
})

describe('github, public or not', () => {
  it('asks OSV only of a repository github.com serves to anyone, asked with no credentials', async () => {
    const calls = stubAll({ records: [record('GHSA-mrrh-fwg8-r2c3', 'acme/open', fixedIn('2.0.0'))], listings: { 'acme/open': [], 'acme/secret': [] }, refs: { 'acme/secret': 401 } })
    const found = await advisories([repo('acme/open', ['v1.0.0']), repo('acme/secret', ['v1.0.0'])], { github })
    assert.deepEqual(queried(calls), ['acme/open'], 'the one github.com serves to no one without credentials: its repository alone')
    assert.deepEqual(calls.filter(({ url }) => REFS.test(url)).map(({ url, headers }) => [url, headers]), [
      [refsOf('acme/open'), { 'Git-Protocol': 'version=2' }],
      [refsOf('acme/secret'), { 'Git-Protocol': 'version=2' }],
    ], "no credentials, though the client has a token: the client's are never sent")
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

  it('keeps that a repository is public a month, by its name in lowercase, and asks again of one not public', async () => {
    const store = mapStore()
    const answers = { listings: { 'Acme/Open': [], 'acme/OPEN': [], 'acme/secret': [] }, refs: { 'acme/secret': 401 } }
    const twice = [repo('Acme/Open', ['v1']), repo('acme/secret', ['v1'])]
    stubAll(answers)
    await advisories(twice, { github, cache: store })
    assert.deepEqual(store.get('github/public', 'acme/open'), { at: store.get('github/public', 'acme/open').at, name: 'acme/open', public: true })
    assert.equal(store.get('github/public', 'acme/secret'), undefined, 'one not public is not kept')

    let calls = stubAll(answers)
    await advisories([repo('acme/OPEN', ['v1']), repo('acme/secret', ['v1'])], { github, cache: store })
    assert.deepEqual(urlsOf(calls, 'https://github.com/'), [refsOf('acme/secret')], 'kept, in any spelling')
    assert.deepEqual(queried(calls), ['acme/OPEN'])

    store.set('github/public', 'acme/open', { ...store.get('github/public', 'acme/open'), at: Date.now() - 31 * 24 * 60 * 60 * 1000 })
    calls = stubAll({ ...answers, refs: { 'Acme/Open': 401, 'acme/secret': 401 } })
    await advisories(twice, { github, cache: store })
    assert.deepEqual(urlsOf(calls, 'https://github.com/'), [refsOf('Acme/Open'), refsOf('acme/secret')], 'a month on, asked again')
    assert.deepEqual(queried(calls), [], 'and, no longer served to anyone, asked of OSV no more')
  })
})
