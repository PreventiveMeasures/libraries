import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import { advisories } from '../advisories.js'
import { BATCH, VULN, byUrl, github, listing, listings, osv, queried, repoAdvisory, restoreFetch, stubFetch, urlsOf, vuln } from './advisories-stub.js'
import { mapStore } from './cache-store.js'

afterEach(restoreFetch)

const LIST = 'https://osv-vulnerabilities.storage.googleapis.com/SwiftURL/modified_id.csv'
const swift = (name, versions, rest) => ({ ecosystem: 'swift', name, versions, ...rest })

// The records on OSV's list of SwiftURL's, read for how it spells a name.
const SPELLINGS = ['github.com/vapor/vapor', 'github.com/weichsel/ZIPFoundation'].map((name, i) => ({ id: `GHSA-x${i}`, affected: [{ package: { ecosystem: 'SwiftURL', name } }] }))
// The URLs asked but for those spellings.
const asked = (calls) => urlsOf(calls).filter((url) => url !== LIST && !url.startsWith(`${VULN}GHSA-x`))

// OSV and GitHub: `hits` and `records` as osv takes them, `listings` repo ->
// its listing, and `modified` when OSV's list has each record changed.
const stubAll = ({ hits, records = [], listings: byRepo, modified = '2026-01-01T00:00:00Z' } = {}) => stubFetch(
  byUrl({ [LIST]: new Response(SPELLINGS.map(({ id }) => `${modified},${id}\n`).join('')) }),
  osv(hits, [...SPELLINGS, ...records]),
  listings(byRepo),
)

// As OSV has GitHub's record of vapor's GHSA-gcj9-jj38-hwmc.
const ghsa = (id, overrides = {}) => ({
  id,
  summary: `Advisory ${id}`,
  aliases: ['CVE-2021-21328'],
  database_specific: { severity: 'MODERATE', github_reviewed: true, cwe_ids: ['CWE-400'] },
  severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:L' }],
  affected: [{ package: { name: 'github.com/vapor/vapor', ecosystem: 'SwiftURL', purl: 'pkg:swift/github.com/vapor/vapor' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '4.40.1' }] }] }],
  ...overrides,
})

describe('swift', () => {
  it("asks OSV's SwiftURL of each version, by the repository as it is spelled, and answers its records", async () => {
    const calls = stubAll({
      hits: { 'github.com/vapor/vapor@4.0.0': ['GHSA-gcj9-jj38-hwmc'] },
      records: [ghsa('GHSA-gcj9-jj38-hwmc')],
    })
    const found = await advisories([swift('github.com/vapor/vapor', ['4.40.1', '4.0.0']), swift('github.com/weichsel/ZIPFoundation', ['0.9.19'])])
    assert.deepEqual(calls.find(({ url }) => url === BATCH).body, {
      queries: [
        { package: { name: 'github.com/vapor/vapor', ecosystem: 'SwiftURL' }, version: '4.0.0' },
        { package: { name: 'github.com/vapor/vapor', ecosystem: 'SwiftURL' }, version: '4.40.1' },
        { package: { name: 'github.com/weichsel/ZIPFoundation', ecosystem: 'SwiftURL' }, version: '0.9.19' },
      ],
    })
    assert.deepEqual(asked(calls), [BATCH, `${VULN}GHSA-gcj9-jj38-hwmc`])
    assert.deepEqual(found, [{
      ecosystem: 'swift',
      name: 'github.com/vapor/vapor',
      source: 'osv',
      id: 'GHSA-gcj9-jj38-hwmc',
      ghsa: 'GHSA-gcj9-jj38-hwmc',
      url: 'https://github.com/advisories/GHSA-gcj9-jj38-hwmc',
      aliases: ['CVE-2021-21328'],
      title: 'Advisory GHSA-gcj9-jj38-hwmc',
      severity: 'moderate',
      cvss: 5.3,
      cvssVector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:L',
      cwe: ['CWE-400'],
      // Introduced at `0`: from the first version.
      range: '< 4.40.1',
      versions: ['4.0.0'],
      dosOnly: true,
    }])
  })

  it("refuses a name that is no repository's, and a pin's branch or revision for a version, before any request", async () => {
    const calls = stubAll()
    for (const name of ['https://github.com/vapor/vapor', 'github.com/vapor/vapor.git', 'github.com/vapor/vapor/', 'GitHub.com/vapor/vapor', 'github.com/../vapor', 'git@github.com:vapor/vapor', 'vapor', 'vapor.vapor', '', undefined]) {
      await assert.rejects(advisories([swift(name, ['4.0.0'])]), /advisories: package\.name must be a Swift package's repository/u, String(name))
    }
    for (const version of ['main', '0a5bc04e1b7a9f8c6d3e2a1b0c9d8e7f6a5b4c3d', 'v4.0.0', '4.0', '04.0.0', '4.0.0 ', '', undefined]) {
      await assert.rejects(advisories([swift('github.com/vapor/vapor', [version])]), /advisories: package\.versions must be a version as SwiftPM writes one/u, String(version))
    }
    // An identifier may be empty, as SwiftPM reads a tag; a host other
    // than github.com, and a repository in a group, are names too.
    for (const [name, version] of [['github.com/weichsel/ZIPFoundation', '1.0.0-'], ['gitlab.com/group/sub/project', '1.0.0-beta..1+'], ['github.com/apple/swift-nio', '2.65.0']]) {
      assert.deepEqual(await advisories([swift(name, [version])]), [], name)
    }
    assert.equal(asked(calls).length, 3)
  })

  it('asks OSV in its own spelling of a name asked in another case, and answers under the name asked', async () => {
    const calls = stubAll({ hits: { 'github.com/weichsel/ZIPFoundation@0.9.10': ['GHSA-gcj9-jj38-hwmc'] }, records: [ghsa('GHSA-gcj9-jj38-hwmc')] })
    const found = await advisories([swift('github.com/weichsel/zipfoundation', ['0.9.10']), swift('github.com/acme/Kit', ['1.0.0'])])
    assert.deepEqual(queried(calls), ['github.com/acme/Kit@1.0.0', 'github.com/weichsel/ZIPFoundation@0.9.10'])
    assert.deepEqual(found.map(({ name, id, versions }) => [name, id, versions]), [['github.com/weichsel/zipfoundation', 'GHSA-gcj9-jj38-hwmc', ['0.9.10']]])
  })

  it('takes two spellings of one repository as one package, the first standing', async () => {
    const calls = stubAll({ hits: { 'github.com/vapor/vapor@4.0.0': ['GHSA-gcj9-jj38-hwmc'] }, records: [ghsa('GHSA-gcj9-jj38-hwmc')] })
    const found = await advisories([swift('github.com/Vapor/Vapor', ['4.0.0']), swift('github.com/vapor/vapor', ['4.40.1'])])
    assert.deepEqual(queried(calls), ['github.com/vapor/vapor@4.0.0', 'github.com/vapor/vapor@4.40.1'])
    assert.deepEqual(found.map(({ name, versions }) => [name, versions]), [['github.com/Vapor/Vapor', ['4.0.0']]])
  })

  it("reads OSV's spellings from its list of records, kept 90 minutes, a record read again only once modified", async () => {
    const store = mapStore()
    const ask = () => advisories([swift('github.com/vapor/vapor', ['4.0.0'])], { cache: store })
    let calls = stubAll()
    await ask()
    assert.deepEqual(urlsOf(calls), [LIST, `${VULN}GHSA-x0`, `${VULN}GHSA-x1`, BATCH])
    calls = stubAll()
    await ask()
    assert.deepEqual(urlsOf(calls), [BATCH])
    const stale = () => store.set('osv/names', 'SwiftURL', { ...store.get('osv/names', 'SwiftURL'), at: Date.now() - 91 * 60 * 1000 })
    stale()
    calls = stubAll()
    await ask()
    assert.deepEqual(urlsOf(calls), [LIST, BATCH])
    stale()
    calls = stubAll({ modified: '2026-02-01T00:00:00Z' })
    await ask()
    assert.deepEqual(urlsOf(calls), [LIST, `${VULN}GHSA-x0`, `${VULN}GHSA-x1`, BATCH])
  })

  it("throws on a malformed list of OSV's records", async () => {
    stubFetch(byUrl({ [LIST]: new Response('not,a,list\n') }))
    await assert.rejects(advisories([swift('github.com/vapor/vapor', ['4.0.0'])]), /advisories: malformed list of OSV's SwiftURL records/u)
  })
})

describe('swift, with a GitHub client', () => {
  const options = { github, repoAdvisories: true }

  it("asks a package on github.com's own repository, with no request to find it, for its swift entries naming it, ranges by semver", async () => {
    const calls = stubAll({
      listings: {
        'vapor/vapor': [
          repoAdvisory('GHSA-aaaa-aaaa-aaaa', [vuln('swift', 'github.com/vapor/vapor', '>= 4.0.0, < 4.40.1')]),
          // Another package of the repository, or another ecosystem's, is
          // not this one's.
          repoAdvisory('GHSA-bbbb-bbbb-bbbb', [vuln('swift', 'github.com/vapor/other', '< 9.0.0'), vuln('npm', 'github.com/vapor/vapor', '< 9.0.0')]),
          // A version semver can't read is covered by every range.
          repoAdvisory('GHSA-cccc-cccc-cccc', [vuln('swift', 'github.com/vapor/vapor', '< 1.0.0')]),
          // The package named in any case.
          repoAdvisory('GHSA-dddd-dddd-dddd', [vuln('swift', 'github.com/Vapor/Vapor', '= 4.40.1')]),
        ],
      },
    })
    const found = await advisories([swift('github.com/vapor/vapor', ['4.0.0', '4.40.1', '4.41.0-']), swift('gitlab.com/group/project', ['1.0.0'])], options)
    assert.deepEqual(found.map(({ source, id, url, range, versions }) => [source, id, url, range, versions]), [
      ['repository', 'GHSA-aaaa-aaaa-aaaa', 'https://github.com/vapor/vapor/security/advisories/GHSA-aaaa-aaaa-aaaa', '>= 4.0.0, < 4.40.1', ['4.0.0', '4.41.0-']],
      ['repository', 'GHSA-cccc-cccc-cccc', 'https://github.com/vapor/vapor/security/advisories/GHSA-cccc-cccc-cccc', '< 1.0.0', ['4.41.0-']],
      ['repository', 'GHSA-dddd-dddd-dddd', 'https://github.com/vapor/vapor/security/advisories/GHSA-dddd-dddd-dddd', '= 4.40.1', ['4.40.1', '4.41.0-']],
    ])
    assert.deepEqual(asked(calls), [BATCH, listing('vapor/vapor')])
  })

  it('asks the repository given for a package instead', async () => {
    const calls = stubAll({ listings: { 'acme/fork': [repoAdvisory('GHSA-aaaa-aaaa-aaaa', [vuln('swift', 'gitlab.com/acme/kit', '< 2.0.0')])] } })
    const found = await advisories([swift('gitlab.com/acme/kit', ['1.0.0'], { github: 'acme/fork' })], options)
    assert.deepEqual(found.map(({ id, versions }) => [id, versions]), [['GHSA-aaaa-aaaa-aaaa', ['1.0.0']]])
    assert.deepEqual(asked(calls), [BATCH, listing('acme/fork')])
  })
})
