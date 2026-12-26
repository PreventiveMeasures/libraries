import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cpuUsage } from 'node:process'
import { after, afterEach, describe, it } from 'node:test'

import { HttpError, advisories } from '../advisories.js'
import { createClient } from '../github.js'
import { setCacheDir } from '../npm.js'

const BATCH = 'https://api.osv.dev/v1/querybatch'
const VULN = 'https://api.osv.dev/v1/vulns/'
const REVIEWED = /^https:\/\/raw\.githubusercontent\.com\/github\/advisory-database\/main\/advisories\/github-reviewed\/2026\/01\/(GHSA-[\w-]+)\/\1\.json$/u
// Packagist's, which every composer call asks too: none here.
const PACKAGIST = 'https://packagist.org/api/security-advisories/'
const none = () => Promise.resolve(Response.json({ advisories: [] }))
const realFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = realFetch
})

// `{ name, version }` pairs as the packages advisories takes.
const as = (ecosystem) => (pairs, options) => advisories(pairs.map(({ name, version, ...rest }) => ({ ecosystem, name, versions: [version], ...rest })), options)
const cargo = as('cargo')
const composer = as('composer')
const pypi = as('pypi')

// OSV, for a fixed set of hits (`name@version` → ids) and records (id →
// record), and the aliases GitHub's own records name (id → ids). `calls` is
// every request, with its parsed body.
function stubOsv(hits, records, onGithub = {}) {
  const calls = []
  globalThis.fetch = (url, init = {}) => {
    if (String(url) === PACKAGIST) {
      calls.push({ url: PACKAGIST })
      return none()
    }
    const body = init.body && JSON.parse(init.body)
    calls.push({ url: String(url), body })
    if (String(url) === BATCH) {
      const results = body.queries.map(({ package: { name }, version }) => {
        const ids = hits[`${name}@${version}`] ?? []
        return ids.length > 0 ? { vulns: ids.map((id) => ({ id, modified: '2026-01-01T00:00:00Z' })) } : {}
      })
      return Promise.resolve(Response.json({ results }))
    }
    const reviewed = REVIEWED.exec(url)?.[1]
    if (onGithub[reviewed]) return Promise.resolve(Response.json({ id: reviewed, aliases: onGithub[reviewed] }))
    const id = String(url).slice(VULN.length)
    return Promise.resolve(Object.hasOwn(records, id) ? Response.json(records[id]) : Response.json({ code: 5, message: 'Bug not found.' }, { status: 404 }))
  }
  return calls
}

const rustsec = (id, overrides = {}) => ({
  id,
  summary: `Advisory ${id}`,
  aliases: ['CVE-2021-25900', 'GHSA-43w2-9j62-hq99'],
  severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' }],
  affected: [{ package: { name: 'smallvec', ecosystem: 'crates.io' }, database_specific: { informational: null } }],
  ...overrides,
})

const ghsa = (id, overrides = {}) => ({
  id,
  summary: `Advisory ${id}`,
  aliases: ['CVE-2025-31674', 'DRUPAL-CORE-2025-003'],
  database_specific: { severity: 'MODERATE', cwe_ids: ['CWE-913'] },
  severity: [{ type: 'CVSS_V4', score: 'CVSS:4.0/AV:N/AC:H/AT:N/PR:H/UI:N/VC:H/VI:H/VA:N/SC:N/SI:N/SA:N/E:U' }],
  ...overrides,
})

describe('malware', () => {
  it('flags OSV\'s records of malicious packages (MAL-...), a crate\'s as an npm package\'s, and no other record', async () => {
    stubOsv({ 'evil-crate@1.0.0': ['MAL-2024-9999'], 'smallvec@1.6.0': ['RUSTSEC-2021-0003'] }, {
      'MAL-2024-9999': { id: 'MAL-2024-9999', summary: 'Malicious code in evil-crate (crates.io)', affected: [{ package: { name: 'evil-crate', ecosystem: 'crates.io' } }] },
      'RUSTSEC-2021-0003': rustsec('RUSTSEC-2021-0003'),
    })
    const found = await cargo([{ name: 'evil-crate', version: '1.0.0' }, { name: 'smallvec', version: '1.6.0' }])
    assert.deepEqual(found.map(({ name, id, severity, malware }) => [name, id, severity, malware]), [['evil-crate', 'MAL-2024-9999', undefined, true], ['smallvec', 'RUSTSEC-2021-0003', 'critical', undefined]])
  })
})

describe('cargo', () => {
  it('answers one entry per crate and record, with the versions each affects, RustSec standing for the GHSA it is published as', async () => {
    const calls = stubOsv({
      'smallvec@1.6.0': ['GHSA-43w2-9j62-hq99', 'RUSTSEC-2021-0003'],
      'smallvec@0.6.10': ['RUSTSEC-2021-0003', 'RUSTSEC-2018-0018'],
      'openssl-src@111.10.0+1.1.1g': ['RUSTSEC-2021-0055'],
    }, {
      'GHSA-43w2-9j62-hq99': { id: 'GHSA-43w2-9j62-hq99', aliases: ['CVE-2021-25900', 'RUSTSEC-2021-0003'], summary: 'Advisory GHSA-43w2-9j62-hq99' },
      'RUSTSEC-2021-0003': rustsec('RUSTSEC-2021-0003'),
      'RUSTSEC-2018-0018': rustsec('RUSTSEC-2018-0018', {
        aliases: ['CVE-2018-25023', 'GHSA-55m5-whcv-c49c', 'GHSA-66p5-j55p-32r9'],
        severity: undefined,
        affected: [{ package: { name: 'smallvec', ecosystem: 'crates.io' }, database_specific: { informational: 'unsound' } }],
      }),
      'RUSTSEC-2021-0055': rustsec('RUSTSEC-2021-0055', { aliases: [], affected: [] }),
    })
    const found = await cargo([
      { name: 'smallvec', version: '1.6.0' },
      { name: 'smallvec', version: '0.6.10' },
      { name: 'openssl-src', version: '111.10.0+1.1.1g' },
      { name: 'smallvec', version: '1.6.0' },
      { name: 'serde', version: '1.0.200' },
    ])
    assert.deepEqual(calls[0], {
      url: BATCH,
      body: { queries: [
        { package: { name: 'openssl-src', ecosystem: 'crates.io' }, version: '111.10.0+1.1.1g' },
        { package: { name: 'serde', ecosystem: 'crates.io' }, version: '1.0.200' },
        { package: { name: 'smallvec', ecosystem: 'crates.io' }, version: '0.6.10' },
        { package: { name: 'smallvec', ecosystem: 'crates.io' }, version: '1.6.0' },
      ] },
    })
    assert.deepEqual(calls.slice(1).map((call) => call.url).toSorted(), [`${VULN}GHSA-43w2-9j62-hq99`, `${VULN}RUSTSEC-2018-0018`, `${VULN}RUSTSEC-2021-0003`, `${VULN}RUSTSEC-2021-0055`])
    const common = { ecosystem: 'cargo', source: 'osv', cwe: [] }
    assert.deepEqual(found, [
      { ...common, name: 'openssl-src', id: 'RUSTSEC-2021-0055', url: 'https://osv.dev/vulnerability/RUSTSEC-2021-0055', aliases: [], title: 'Advisory RUSTSEC-2021-0055', severity: 'critical', cvss: 9.8, cvssVector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H', versions: ['111.10.0+1.1.1g'], dosOnly: false },
      {
        ...common, name: 'smallvec', id: 'RUSTSEC-2018-0018', url: 'https://osv.dev/vulnerability/RUSTSEC-2018-0018', aliases: ['CVE-2018-25023', 'GHSA-55m5-whcv-c49c', 'GHSA-66p5-j55p-32r9'], title: 'Advisory RUSTSEC-2018-0018',
        informational: 'unsound', versions: ['0.6.10'],
      },
      {
        ...common, name: 'smallvec', id: 'RUSTSEC-2021-0003', ghsa: 'GHSA-43w2-9j62-hq99', url: 'https://github.com/advisories/GHSA-43w2-9j62-hq99', aliases: ['CVE-2021-25900', 'GHSA-43w2-9j62-hq99'], title: 'Advisory RUSTSEC-2021-0003',
        // Its CVSS vector's rating, 9.8.
        severity: 'critical', cvss: 9.8, cvssVector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H', versions: ['0.6.10', '1.6.0'], dosOnly: false,
      },
    ])
  })

  it("rates a record by its CVSS vector, scored where it has that one alone, one without the worst its GHSAs give, and RustSec's `unmaintained` alone `info`", async () => {
    const crate = (informational = null) => [{ package: { name: 'smallvec', ecosystem: 'crates.io' }, database_specific: { informational } }]
    const own = (id, severity, aliases) => ghsa(id, { aliases, database_specific: { severity }, severity: [], affected: crate() })
    const vector = (score) => [{ type: 'CVSS_V3', score }]
    const V4 = 'CVSS:4.0/AV:N/AC:L/AT:P/PR:L/UI:P/VC:N/VI:N/VA:H/SC:N/SI:N/SA:N'
    stubOsv({ 'smallvec@1.0.0': ['GHSA-aaaa-aaaa-aaaa', 'GHSA-bbbb-bbbb-bbbb', 'GHSA-cccc-cccc-cccc', 'GHSA-eeee-eeee-eeee', 'RUSTSEC-2021-0001', 'RUSTSEC-2021-0002', 'RUSTSEC-2021-0003', 'RUSTSEC-2021-0004', 'RUSTSEC-2021-0005', 'RUSTSEC-2021-0006', 'RUSTSEC-2021-0007', 'RUSTSEC-2021-0008', 'RUSTSEC-2021-0009', 'RUSTSEC-2021-0010', 'RUSTSEC-2021-0011'] }, {
      // Two GHSAs of one advisory, and none of its own: the worse stands.
      'RUSTSEC-2021-0001': rustsec('RUSTSEC-2021-0001', { aliases: ['GHSA-aaaa-aaaa-aaaa', 'GHSA-bbbb-bbbb-bbbb'], severity: undefined, affected: crate() }),
      'GHSA-aaaa-aaaa-aaaa': own('GHSA-aaaa-aaaa-aaaa', 'LOW', ['RUSTSEC-2021-0001']),
      'GHSA-bbbb-bbbb-bbbb': own('GHSA-bbbb-bbbb-bbbb', 'HIGH', ['RUSTSEC-2021-0001']),
      // As atty's RUSTSEC-2021-0145 is GHSA-g98v-hv3f-hcfr's `LOW`.
      'RUSTSEC-2021-0002': rustsec('RUSTSEC-2021-0002', { aliases: ['GHSA-cccc-cccc-cccc'], severity: undefined, affected: crate('unsound') }),
      'GHSA-cccc-cccc-cccc': own('GHSA-cccc-cccc-cccc', 'LOW', ['RUSTSEC-2021-0002']),
      // A GHSA OSV did not answer with gives nothing; nor does being unsound, or a notice.
      'RUSTSEC-2021-0003': rustsec('RUSTSEC-2021-0003', { aliases: ['GHSA-dddd-dddd-dddd'], severity: undefined, affected: crate('unsound') }),
      'RUSTSEC-2021-0004': rustsec('RUSTSEC-2021-0004', { aliases: [], severity: undefined, affected: crate('notice') }),
      'RUSTSEC-2021-0005': rustsec('RUSTSEC-2021-0005', { aliases: [], severity: undefined, affected: crate('unmaintained') }),
      // Its own vector, time's RUSTSEC-2020-0071's 6.2, and its GHSA's word, of the same versions: the worse.
      'RUSTSEC-2021-0006': rustsec('RUSTSEC-2021-0006', { aliases: ['GHSA-eeee-eeee-eeee'], severity: vector('CVSS:3.1/AV:L/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H'), affected: crate() }),
      'GHSA-eeee-eeee-eeee': own('GHSA-eeee-eeee-eeee', 'CRITICAL', ['RUSTSEC-2021-0006']),
      // A changed scope, 7.3; CVSS 3.0's own; impact none, 0.0, rated none.
      'RUSTSEC-2021-0007': rustsec('RUSTSEC-2021-0007', { aliases: [], severity: vector('CVSS:3.1/AV:L/AC:H/PR:N/UI:N/S:C/C:L/I:L/A:H'), affected: crate() }),
      'RUSTSEC-2021-0008': rustsec('RUSTSEC-2021-0008', { aliases: [], severity: vector('CVSS:3.0/AV:N/AC:L/PR:H/UI:N/S:U/C:L/I:N/A:N'), affected: crate() }),
      'RUSTSEC-2021-0009': rustsec('RUSTSEC-2021-0009', { aliases: [], severity: vector('CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:N'), affected: crate() }),
      // CVSS 4.0's alone, wasmtime-wasi-http's RUSTSEC-2026-0320's 5.9; and both, rated by 3.1's, which is reported, but
      // scored by neither.
      'RUSTSEC-2021-0010': rustsec('RUSTSEC-2021-0010', { aliases: [], severity: [{ type: 'CVSS_V4', score: V4 }], affected: crate() }),
      'RUSTSEC-2021-0011': rustsec('RUSTSEC-2021-0011', { aliases: [], severity: [{ type: 'CVSS_V4', score: V4 }, ...vector('CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H')], affected: crate() }),
    })
    const found = await cargo([{ name: 'smallvec', version: '1.0.0' }])
    assert.deepEqual(found.map(({ id, severity, informational, cvss }) => [id, severity, informational, cvss]), [
      ['RUSTSEC-2021-0001', 'high', undefined, undefined],
      ['RUSTSEC-2021-0002', 'low', 'unsound', undefined],
      ['RUSTSEC-2021-0003', undefined, 'unsound', undefined],
      ['RUSTSEC-2021-0004', undefined, 'notice', undefined],
      ['RUSTSEC-2021-0005', 'info', 'unmaintained', undefined],
      ['RUSTSEC-2021-0006', 'critical', undefined, 6.2],
      ['RUSTSEC-2021-0007', 'high', undefined, 7.3],
      ['RUSTSEC-2021-0008', 'low', undefined, 2.7],
      ['RUSTSEC-2021-0009', undefined, undefined, undefined],
      ['RUSTSEC-2021-0010', 'moderate', undefined, 5.9],
      ['RUSTSEC-2021-0011', 'critical', undefined, undefined],
    ])
    assert.equal(found.at(-1).cvssVector, 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H')
  })

  it('keeps a GHSA or MAL- record RustSec does not publish, or for the versions it was not answered for', async () => {
    stubOsv({
      // GitHub's own, and a malicious crate's.
      'ghsa-only@1.0.0': ['GHSA-aaaa-aaaa-aaaa'],
      'typosquat@0.1.0': ['MAL-2026-0001'],
      // Named as an alias by the GHSA alone; the GHSA's range is wider.
      'smallvec@1.6.0': ['RUSTSEC-2021-0003', 'GHSA-43w2-9j62-hq99'],
      'smallvec@1.7.0': ['GHSA-43w2-9j62-hq99'],
      // A MAL- record that GitHub also publishes.
      'evil@1.0.0': ['MAL-2026-0002', 'GHSA-bbbb-bbbb-bbbb'],
      // Beside a withdrawn RUSTSEC record.
      'other@1.0.0': ['RUSTSEC-2026-0001', 'GHSA-cccc-cccc-cccc'],
    }, {
      'GHSA-aaaa-aaaa-aaaa': ghsa('GHSA-aaaa-aaaa-aaaa', { aliases: ['CVE-2026-0001'] }),
      'MAL-2026-0001': { id: 'MAL-2026-0001', summary: 'Malicious code in typosquat (crates.io)' },
      'RUSTSEC-2021-0003': rustsec('RUSTSEC-2021-0003', { aliases: ['CVE-2021-25900'] }),
      'GHSA-43w2-9j62-hq99': ghsa('GHSA-43w2-9j62-hq99', { aliases: ['CVE-2021-25900', 'RUSTSEC-2021-0003'] }),
      'MAL-2026-0002': { id: 'MAL-2026-0002', aliases: ['GHSA-bbbb-bbbb-bbbb'] },
      'GHSA-bbbb-bbbb-bbbb': ghsa('GHSA-bbbb-bbbb-bbbb', { aliases: [] }),
      'RUSTSEC-2026-0001': rustsec('RUSTSEC-2026-0001', { aliases: ['GHSA-cccc-cccc-cccc'], withdrawn: '2026-01-01T00:00:00Z' }),
      'GHSA-cccc-cccc-cccc': ghsa('GHSA-cccc-cccc-cccc', { aliases: ['RUSTSEC-2026-0001'] }),
    })
    const found = await cargo(['ghsa-only@1.0.0', 'typosquat@0.1.0', 'smallvec@1.6.0', 'smallvec@1.7.0', 'evil@1.0.0', 'other@1.0.0'].map((spec) => {
      const [name, version] = spec.split('@')
      return { name, version }
    }))
    // The RUSTSEC row has the GHSA that names it among its aliases.
    assert.deepEqual(found.map(({ name, id, ghsa: of, aliases, versions }) => [name, id, of, aliases, versions]), [
      ['evil', 'GHSA-bbbb-bbbb-bbbb', 'GHSA-bbbb-bbbb-bbbb', ['MAL-2026-0002'], ['1.0.0']],
      ['ghsa-only', 'GHSA-aaaa-aaaa-aaaa', 'GHSA-aaaa-aaaa-aaaa', ['CVE-2026-0001'], ['1.0.0']],
      ['other', 'GHSA-cccc-cccc-cccc', 'GHSA-cccc-cccc-cccc', ['RUSTSEC-2026-0001'], ['1.0.0']],
      ['smallvec', 'GHSA-43w2-9j62-hq99', 'GHSA-43w2-9j62-hq99', ['CVE-2021-25900', 'RUSTSEC-2021-0003'], ['1.7.0']],
      ['smallvec', 'RUSTSEC-2021-0003', 'GHSA-43w2-9j62-hq99', ['CVE-2021-25900', 'GHSA-43w2-9j62-hq99'], ['1.6.0']],
      ['typosquat', 'MAL-2026-0001', undefined, [], ['0.1.0']],
    ])
    // GitHub's page for a row with a GHSA; osv.dev's for one without, built
    // from the id of the record OSV answered with, which it has a page for.
    assert.deepEqual(found.map(({ url }) => url), [
      'https://github.com/advisories/GHSA-bbbb-bbbb-bbbb',
      'https://github.com/advisories/GHSA-aaaa-aaaa-aaaa',
      'https://github.com/advisories/GHSA-cccc-cccc-cccc',
      'https://github.com/advisories/GHSA-43w2-9j62-hq99',
      'https://github.com/advisories/GHSA-43w2-9j62-hq99',
      'https://osv.dev/vulnerability/MAL-2026-0001',
    ])
  })

  it("with details, takes each record's text from the record it already fetches, and reads none without", async () => {
    const hits = { 'smallvec@1.6.0': ['RUSTSEC-2021-0003'], 'smallvec@0.6.10': ['RUSTSEC-2018-0018'] }
    const records = {
      'RUSTSEC-2021-0003': rustsec('RUSTSEC-2021-0003', { details: 'Affected versions of this crate did not check bounds.' }),
      'RUSTSEC-2018-0018': rustsec('RUSTSEC-2018-0018', { aliases: [] }),
    }
    const pairs = [{ name: 'smallvec', version: '1.6.0' }, { name: 'smallvec', version: '0.6.10' }]
    let calls = stubOsv(hits, records)
    const found = await cargo(pairs, { details: true })
    assert.deepEqual(found.map(({ id, details }) => [id, details]), [['RUSTSEC-2018-0018', undefined], ['RUSTSEC-2021-0003', 'Affected versions of this crate did not check bounds.']])
    assert.equal(calls.length, 3)
    const malformed = { ...records, 'RUSTSEC-2018-0018': rustsec('RUSTSEC-2018-0018', { aliases: [], details: 'a\uD800b' }) }
    calls = stubOsv(hits, malformed)
    assert.ok((await cargo(pairs)).every((entry) => !Object.hasOwn(entry, 'details')))
    assert.equal(calls.length, 3)
    stubOsv(hits, malformed)
    await assert.rejects(cargo(pairs, { details: true }), /advisories: malformed details in RUSTSEC-2018-0018/u)
  })

  it('reports a version once for records linked directly or through another, equal ranks by id', async () => {
    stubOsv({
      // Two GHSAs naming each other.
      'dup@1.0.0': ['GHSA-eeee-eeee-eeee', 'GHSA-dddd-dddd-dddd'],
      // RustSec and a MAL- record both name a GHSA answered for 2.0.0 alone.
      'chain@1.0.0': ['RUSTSEC-2026-0002', 'MAL-2026-0003'],
      'chain@2.0.0': ['GHSA-ffff-ffff-ffff'],
    }, {
      'GHSA-dddd-dddd-dddd': ghsa('GHSA-dddd-dddd-dddd', { aliases: ['GHSA-eeee-eeee-eeee'] }),
      'GHSA-eeee-eeee-eeee': ghsa('GHSA-eeee-eeee-eeee', { aliases: ['GHSA-dddd-dddd-dddd'] }),
      'RUSTSEC-2026-0002': rustsec('RUSTSEC-2026-0002', { aliases: ['GHSA-ffff-ffff-ffff'] }),
      'MAL-2026-0003': { id: 'MAL-2026-0003', aliases: ['GHSA-ffff-ffff-ffff'] },
      'GHSA-ffff-ffff-ffff': ghsa('GHSA-ffff-ffff-ffff', { aliases: [] }),
    })
    const found = await cargo([{ name: 'dup', version: '1.0.0' }, { name: 'chain', version: '1.0.0' }, { name: 'chain', version: '2.0.0' }])
    assert.deepEqual(found.map(({ name, id, aliases, versions }) => [name, id, aliases, versions]), [
      ['chain', 'GHSA-ffff-ffff-ffff', ['RUSTSEC-2026-0002', 'MAL-2026-0003'], ['2.0.0']],
      ['chain', 'RUSTSEC-2026-0002', ['GHSA-ffff-ffff-ffff', 'MAL-2026-0003'], ['1.0.0']],
      ['dup', 'GHSA-dddd-dddd-dddd', ['GHSA-eeee-eeee-eeee'], ['1.0.0']],
    ])
  })

  it('keeps only aliases, kinds and metrics in their documented shape, and refuses a title that is not well-formed', async () => {
    stubOsv({ 'smallvec@1.6.0': ['RUSTSEC-2021-0003'] }, {
      'RUSTSEC-2021-0003': rustsec('RUSTSEC-2021-0003', {
        aliases: ['CVE-2021-25900', 'not an id', 'X'.repeat(200)],
        severity: [{ type: 'CVSS_V3', score: 'high' }],
        database_specific: { severity: 'MEDIUM', cwe_ids: ['CWE-787', 'CWE-x'] },
        affected: [{ package: { name: 'smallvec', ecosystem: 'crates.io' }, database_specific: { informational: 'deprecated' } }],
      }),
    })
    const [found] = await cargo([{ name: 'smallvec', version: '1.6.0' }])
    assert.deepEqual({ aliases: found.aliases, severity: found.severity, cvssVector: found.cvssVector, cwe: found.cwe, informational: found.informational }, {
      aliases: ['CVE-2021-25900'], severity: 'moderate', cvssVector: undefined, cwe: ['CWE-787'], informational: undefined,
    })
    stubOsv({ 'smallvec@1.6.0': ['RUSTSEC-2021-0003'] }, { 'RUSTSEC-2021-0003': rustsec('RUSTSEC-2021-0003', { summary: 'a\uDC00' }) })
    await assert.rejects(cargo([{ name: 'smallvec', version: '1.6.0' }]), /advisories: malformed OSV record RUSTSEC-2021-0003/u)
  })

  it('leaves out a withdrawn record', async () => {
    stubOsv({ 'smallvec@1.6.0': ['RUSTSEC-2021-0003'] }, { 'RUSTSEC-2021-0003': rustsec('RUSTSEC-2021-0003', { withdrawn: '2026-01-01T00:00:00Z' }) })
    assert.deepEqual(await cargo([{ name: 'smallvec', version: '1.6.0' }]), [])
  })

  it('asks for 1000 versions at a time', async () => {
    const calls = stubOsv({}, {})
    const packages = Array.from({ length: 1001 }, (_, i) => ({ name: `crate${String(i).padStart(4, '0')}`, version: '1.0.0' }))
    assert.deepEqual(await cargo(packages), [])
    assert.deepEqual(calls.map((call) => call.body.queries.length), [1000, 1])
  })

  it('refuses a malformed crate name or version, before any request', async () => {
    const calls = stubOsv({}, {})
    for (const name of ['', '1abc', '../x', 'a/b', 'a b', 'x'.repeat(65), ['smallvec'], undefined]) {
      await assert.rejects(cargo([{ name, version: '1.0.0' }]), /advisories: package\.name must be a crate name/u, String(name))
    }
    for (const version of ['1.0', '^1.0.0', 'v1.0.0', '01.0.0', '1.0.0+', '1.0.0 ', '*', undefined]) {
      await assert.rejects(cargo([{ name: 'smallvec', version }]), /advisories: package\.versions must be a semver version/u, String(version))
    }
    assert.deepEqual(calls, [])
  })

  it('refuses an OSV answer that is malformed, cut short, or about another record', async () => {
    const one = [{ name: 'smallvec', version: '1.6.0' }]
    for (const [results, error] of [
      [[], /expected one OSV result per query/u],
      [[{ vulns: [{ id: '../x' }] }], /malformed OSV result for smallvec@1\.6\.0/u],
      [[{ vulns: [], next_page_token: 'more' }], /malformed OSV result for smallvec@1\.6\.0/u],
      [[null], /malformed OSV result for smallvec@1\.6\.0/u],
    ]) {
      globalThis.fetch = () => Promise.resolve(Response.json({ results }))
      await assert.rejects(cargo(one), error, JSON.stringify(results))
    }
    stubOsv({ 'smallvec@1.6.0': ['RUSTSEC-2021-0003'] }, { 'RUSTSEC-2021-0003': rustsec('RUSTSEC-2021-0004') })
    await assert.rejects(cargo(one), /advisories: OSV answered for "RUSTSEC-2021-0004", not RUSTSEC-2021-0003/u)
    stubOsv({ 'smallvec@1.6.0': ['RUSTSEC-2021-0003'] }, { 'RUSTSEC-2021-0003': rustsec('RUSTSEC-2021-0003', { aliases: 'CVE-2021-25900' }) })
    await assert.rejects(cargo(one), /advisories: malformed OSV record RUSTSEC-2021-0003/u)
    stubOsv({ 'smallvec@1.6.0': ['RUSTSEC-2021-0003'] }, {})
    await assert.rejects(cargo(one), (err) => err instanceof HttpError && err.status === 404)
  })

  it("reads RustSec's categories for `dosOnly` and keeps them no further, and stamps neither malware nor a notice", async () => {
    const filed = (informational, categories) => ({ aliases: [], severity: undefined, affected: [{ package: { name: 'smallvec', ecosystem: 'crates.io' }, database_specific: { informational, categories } }] })
    stubOsv({ 'smallvec@1.6.0': ['RUSTSEC-2026-0001', 'RUSTSEC-2026-0002', 'RUSTSEC-2026-0003', 'MAL-2026-0001'] }, {
      'RUSTSEC-2026-0001': rustsec('RUSTSEC-2026-0001', filed(null, ['denial-of-service'])),
      'RUSTSEC-2026-0002': rustsec('RUSTSEC-2026-0002', filed('unsound', ['memory-corruption', 'thread-safety'])),
      'RUSTSEC-2026-0003': rustsec('RUSTSEC-2026-0003', filed(null, ['memory-corruption'])),
      'MAL-2026-0001': { id: 'MAL-2026-0001', summary: 'Malicious code in smallvec (crates.io)', affected: [{ package: { name: 'smallvec', ecosystem: 'crates.io' } }] },
    })
    const found = await cargo([{ name: 'smallvec', version: '1.6.0' }])
    assert.deepEqual(found.map(({ id, dosOnly, malware, informational }) => [id, dosOnly, malware, informational]).toSorted(), [
      ['MAL-2026-0001', undefined, true, undefined],
      ['RUSTSEC-2026-0001', true, undefined, undefined],
      ['RUSTSEC-2026-0002', undefined, undefined, 'unsound'],
      ['RUSTSEC-2026-0003', false, undefined, undefined],
    ])
    assert.ok(found.every((row) => !Object.hasOwn(row, 'categories') && (row.dosOnly !== undefined || !Object.hasOwn(row, 'dosOnly'))))
  })

  it('tells a record by the vector the text of one it absorbs states, where neither has one of its own', async () => {
    stubOsv({ 'smallvec@1.6.0': ['RUSTSEC-2026-0004', 'GHSA-ffff-ffff-ffff'] }, {
      'RUSTSEC-2026-0004': rustsec('RUSTSEC-2026-0004', { summary: 'Denial of service in smallvec', aliases: ['GHSA-ffff-ffff-ffff'], severity: undefined }),
      'GHSA-ffff-ffff-ffff': ghsa('GHSA-ffff-ffff-ffff', {
        aliases: ['RUSTSEC-2026-0004'], database_specific: { severity: 'HIGH' }, severity: [], affected: [{ package: { name: 'smallvec', ecosystem: 'crates.io' } }],
        details: '**CVSS**: 7.5. CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H',
      }),
    })
    const found = await cargo([{ name: 'smallvec', version: '1.6.0' }])
    assert.deepEqual(found.map(({ id, dosOnly, ...rest }) => [id, dosOnly, ['cvss', 'cvssVector', 'statedVector'].filter((key) => Object.hasOwn(rest, key))]), [
      ['RUSTSEC-2026-0004', true, []],
    ])
  })
})

describe("GHSAs OSV joins and GitHub's records tell apart", () => {
  // Each record naming every id of both, as OSV has them, and GitHub's each its own CVE.
  const A = 'GHSA-aaaa-aaaa-aaaa'
  const B = 'GHSA-bbbb-bbbb-bbbb'
  const onGithub = { [A]: ['CVE-2026-0001'], [B]: ['CVE-2026-0002'] }
  const joined = (id, ...others) => ghsa(id, { aliases: ['CVE-2026-0001', 'CVE-2026-0002', ...[A, B].filter((other) => other !== id), ...others], published: '2026-01-02T00:00:00Z', modified: '2026-01-03T00:00:00Z', database_specific: { severity: id === A ? 'LOW' : 'HIGH', github_reviewed: true } })
  const shown = ({ id, aliases, related, severity, versions }) => [id, aliases, related, severity, versions]

  it('reports each, though a PYSEC- record names both, and a version of neither under that record', async () => {
    // As python-jose's PYSEC-2024-232 names GHSA-3qf3-8w2g-rqmx and GHSA-6c5p-j8vq-pqhj.
    const PYSEC = 'PYSEC-2026-1'
    const hits = { 'jose@1.0.0': [A, PYSEC, B], 'jose@2.0.0': [B, PYSEC], 'jose@3.0.0': [PYSEC] }
    const records = { [A]: joined(A, PYSEC), [B]: joined(B, PYSEC), [PYSEC]: { id: PYSEC, aliases: ['CVE-2026-0001', 'CVE-2026-0002', A, B] } }
    const asked = ['1.0.0', '2.0.0', '3.0.0'].map((version) => ({ name: 'jose', version }))
    stubOsv(hits, records, onGithub)
    assert.deepEqual((await pypi(asked)).map(shown), [
      [A, ['CVE-2026-0001', PYSEC], ['CVE-2026-0002', B], 'low', ['1.0.0']],
      [B, ['CVE-2026-0002', PYSEC], ['CVE-2026-0001', A], 'high', ['1.0.0', '2.0.0']],
      [PYSEC, ['CVE-2026-0001', 'CVE-2026-0002', A, B], undefined, 'high', ['3.0.0']],
    ])
    stubOsv(hits, records, onGithub)
    assert.deepEqual((await pypi(asked, { githubAliases: false })).map(({ id, versions }) => [id, versions]), [[A, ['1.0.0']], [B, ['2.0.0']], [PYSEC, ['3.0.0']]], 'as OSV joins them')
  })

  it('reports both under a RUSTSEC- record naming both, and each beyond it', async () => {
    const RUSTSEC = 'RUSTSEC-2026-0001'
    stubOsv({ 'wasmtime@1.0.0': [A, B, RUSTSEC], 'wasmtime@2.0.0': [A, B] }, { [A]: joined(A, RUSTSEC), [B]: joined(B, RUSTSEC), [RUSTSEC]: rustsec(RUSTSEC, { aliases: ['CVE-2026-0001', 'CVE-2026-0002', A, B], severity: [] }) }, onGithub)
    assert.deepEqual((await cargo(['1.0.0', '2.0.0'].map((version) => ({ name: 'wasmtime', version })))).map(shown), [
      [A, ['CVE-2026-0001', RUSTSEC], ['CVE-2026-0002', B], 'low', ['2.0.0']],
      [B, ['CVE-2026-0002', RUSTSEC], ['CVE-2026-0001', A], 'high', ['2.0.0']],
      [RUSTSEC, ['CVE-2026-0001', 'CVE-2026-0002', A, B], undefined, 'high', ['1.0.0']],
    ])
  })

  it('reports both, though a third GHSA between them, told apart from neither, is left to the first', async () => {
    // As OSV has the third until it joins it: its own CVE alone, where the PYSEC- record names all three.
    const [PYSEC, THIRD] = ['PYSEC-2026-1', 'GHSA-aaaa-aaaa-bbbb']
    stubOsv({ 'jose@1.0.0': [A, THIRD, B, PYSEC], 'jose@2.0.0': [THIRD, B] }, { [A]: joined(A, PYSEC), [B]: joined(B, PYSEC), [THIRD]: ghsa(THIRD, { aliases: ['CVE-2026-0003'] }), [PYSEC]: { id: PYSEC, aliases: [A, B, THIRD] } }, onGithub)
    assert.deepEqual((await pypi(['1.0.0', '2.0.0'].map((version) => ({ name: 'jose', version })))).map(({ id, aliases, versions }) => [id, aliases, versions]), [
      [A, ['CVE-2026-0001', PYSEC, THIRD], ['1.0.0']],
      [THIRD, ['CVE-2026-0003', A, PYSEC, B], ['2.0.0']],
      [B, ['CVE-2026-0002', PYSEC, THIRD], ['1.0.0']],
    ])
  })

  it("takes no `related` from OSV's own field of a record, which may name the record's own CVE", async () => {
    // As sinatra's GHSA-2x8x-jmrp-phxw is related to CVE-2022-45442, its own.
    for (const githubAliases of [true, false]) {
      stubOsv({ 'smallvec@1.0.0': [A] }, { [A]: ghsa(A, { aliases: ['CVE-2026-0001'], related: ['CVE-2026-0001', 'CVE-2026-0003'] }) })
      // eslint-disable-next-line no-await-in-loop -- one stub at a time
      const [found] = await cargo([{ name: 'smallvec', version: '1.0.0' }], { githubAliases })
      assert.deepEqual([found.aliases, Object.hasOwn(found, 'related')], [['CVE-2026-0001'], false])
    }
  })
})

describe("OSV's ranges", () => {
  const semver = (...events) => ({ type: 'SEMVER', events })
  const entry = (name, ecosystem, ...ranges) => ({ package: { name, ecosystem }, ranges })

  it('writes the ranges holding the versions it reports, as GitHub does, from every entry naming the package', async () => {
    // As OSV has Next.js's GHSA-ggv3-7p47-pfv8: two entries, a range each.
    const next = [entry('smallvec', 'crates.io', semver({ introduced: '16.0.0-beta.0' }, { fixed: '16.1.7' })), entry('smallvec', 'crates.io', semver({ introduced: '9.5.0' }, { fixed: '15.5.13' }))]
    stubOsv({ 'smallvec@15.5.12': ['GHSA-aaaa-aaaa-aaaa', 'GHSA-bbbb-bbbb-bbbb'], 'smallvec@16.1.6': ['GHSA-aaaa-aaaa-aaaa'] }, {
      'GHSA-aaaa-aaaa-aaaa': ghsa('GHSA-aaaa-aaaa-aaaa', {
        aliases: [],
        // Another crate's, and one of commits, are no range of this one.
        affected: [...next, entry('tinyvec', 'crates.io', semver({ introduced: '0' }, { fixed: '99.0.0' })), entry('smallvec', 'crates.io', { type: 'GIT', repo: 'https://github.com/servo/rust-smallvec', events: [{ introduced: 'a1b2c3' }, { fixed: 'd4e5f6' }] })],
      }),
      'GHSA-bbbb-bbbb-bbbb': ghsa('GHSA-bbbb-bbbb-bbbb', { aliases: [], affected: next }),
    })
    const found = await cargo([{ name: 'smallvec', version: '15.5.12' }, { name: 'smallvec', version: '16.1.6' }, { name: 'smallvec', version: '16.2.5' }])
    assert.deepEqual(found.map(({ id, range, versions }) => [id, range, versions]), [
      ['GHSA-aaaa-aaaa-aaaa', '>= 16.0.0-beta.0, < 16.1.7 || >= 9.5.0, < 15.5.13', ['15.5.12', '16.1.6']],
      ['GHSA-bbbb-bbbb-bbbb', '>= 9.5.0, < 15.5.13', ['15.5.12']],
    ])
  })

  it('ends a range at `fixed` or with `last_affected`, leaves one with neither open, and from `0` begins at the first version', async () => {
    const record = (id, ...ranges) => ghsa(id, { aliases: [], affected: [entry('smallvec', 'crates.io', ...ranges)] })
    stubOsv({ 'smallvec@1.2.0': ['GHSA-aaaa-aaaa-aaaa', 'GHSA-bbbb-bbbb-bbbb', 'GHSA-cccc-cccc-cccc', 'MAL-2025-0001'] }, {
      'GHSA-aaaa-aaaa-aaaa': record('GHSA-aaaa-aaaa-aaaa', semver({ introduced: '1.0.0' }, { last_affected: '1.2.3' }, { introduced: '2.0.0' })),
      'GHSA-bbbb-bbbb-bbbb': record('GHSA-bbbb-bbbb-bbbb', semver({ introduced: '0' }, { fixed: '1.3.0' })),
      // A bound that would garble the range, and an end before a start,
      // are no events: this one stays open.
      'GHSA-cccc-cccc-cccc': record('GHSA-cccc-cccc-cccc', semver({ fixed: '0.9.0' }, { introduced: '1.0.0' }, { fixed: '1.3.0, 2.0.0' }, { limit: '1.5.0' }), { type: 'SEMVER', events: 'none' }, null),
      'MAL-2025-0001': { id: 'MAL-2025-0001', summary: 'Malicious code in smallvec (crates.io)', affected: [entry('smallvec', 'crates.io', semver({ introduced: '0' }))] },
    })
    const found = await cargo([{ name: 'smallvec', version: '1.2.0' }])
    assert.deepEqual(found.map(({ id, range }) => [id, range]), [
      ['GHSA-aaaa-aaaa-aaaa', '>= 1.0.0, <= 1.2.3'],
      ['GHSA-bbbb-bbbb-bbbb', '< 1.3.0'],
      ['GHSA-cccc-cccc-cccc', '>= 1.0.0'],
      ['MAL-2025-0001', '>= 0'],
    ])
  })

  it('writes every range where none holds a version it reports, or it cannot order one, and none for a record without', async () => {
    stubOsv({ 'smallvec@5.0.0': ['GHSA-aaaa-aaaa-aaaa', 'GHSA-bbbb-bbbb-bbbb'], 'smallvec@1.0.0+build': ['GHSA-cccc-cccc-cccc'] }, {
      // OSV answered for a version its `versions` list, and no range, names.
      'GHSA-aaaa-aaaa-aaaa': ghsa('GHSA-aaaa-aaaa-aaaa', { aliases: [], affected: [{ ...entry('smallvec', 'crates.io', semver({ introduced: '1.0.0' }, { fixed: '2.0.0' }), semver({ introduced: '3.0.0' }, { fixed: '4.0.0' })), versions: ['5.0.0'] }] }),
      'GHSA-bbbb-bbbb-bbbb': ghsa('GHSA-bbbb-bbbb-bbbb', { aliases: [], affected: [{ package: { name: 'smallvec', ecosystem: 'crates.io' }, versions: ['5.0.0'] }] }),
      'GHSA-cccc-cccc-cccc': ghsa('GHSA-cccc-cccc-cccc', { aliases: [], affected: [entry('smallvec', 'crates.io', semver({ introduced: '0.9.0' }, { fixed: '0.9.5' }), semver({ introduced: '1.0.0' }, { fixed: '1.0.1' }))] }),
    })
    const found = await cargo([{ name: 'smallvec', version: '5.0.0' }, { name: 'smallvec', version: '1.0.0+build' }])
    assert.deepEqual(found.map(({ id, range }) => [id, range]), [
      ['GHSA-aaaa-aaaa-aaaa', '>= 1.0.0, < 2.0.0 || >= 3.0.0, < 4.0.0'],
      ['GHSA-bbbb-bbbb-bbbb', undefined],
      ['GHSA-cccc-cccc-cccc', '>= 0.9.0, < 0.9.5 || >= 1.0.0, < 1.0.1'],
    ])
  })

  it("begins RustSec's from `0.0.0-0` at the first version too", async () => {
    // As OSV has RUSTSEC-2025-0141 (bincode, unmaintained) and RUSTSEC-2020-0071 (time).
    const rustsecOf = (id, informational, ...ranges) => ({ id, summary: `Advisory ${id}`, aliases: [], affected: [{ ...entry('bincode', 'crates.io', ...ranges), database_specific: { categories: [], cvss: null, informational } }] })
    stubOsv({ 'bincode@1.3.3': ['RUSTSEC-2025-0141', 'RUSTSEC-2020-0071'] }, {
      'RUSTSEC-2025-0141': rustsecOf('RUSTSEC-2025-0141', 'unmaintained', semver({ introduced: '0.0.0-0' })),
      'RUSTSEC-2020-0071': rustsecOf('RUSTSEC-2020-0071', null, semver({ introduced: '0.0.0-0' }, { fixed: '0.2.0' }, { introduced: '0.2.1-0' }, { fixed: '0.2.23' })),
    })
    const found = await cargo([{ name: 'bincode', version: '1.3.3' }])
    assert.deepEqual(found.map(({ id, range }) => [id, range]), [
      // Neither range holds 1.3.3, so both are written.
      ['RUSTSEC-2020-0071', '< 0.2.0 || >= 0.2.1-0, < 0.2.23'],
      ['RUSTSEC-2025-0141', '>= 0'],
    ])
  })

  it("ends a GHSA's range where GitHub's own range does, and leaves out what OSV matched beyond it", async () => {
    const github = (last, ...ranges) => ({ ...entry('borsh', 'crates.io', ...ranges), database_specific: { last_known_affected_version_range: last } })
    const record = (id, ...affected) => ghsa(id, { aliases: [], affected })
    const ids = ['GHSA-aaaa-aaaa-aaaa', 'GHSA-bbbb-bbbb-bbbb', 'GHSA-cccc-cccc-cccc', 'GHSA-dddd-dddd-dddd', 'GHSA-eeee-eeee-eeee']
    stubOsv({ 'borsh@0.10.3': ids, 'borsh@0.10.4': ids }, {
      // As OSV has GHSA-fjx5-qpf4-xjf2: patched in 1.0.0-alpha.1, GitHub's range `<= 0.10.3`, 0.10.4 a backport.
      'GHSA-aaaa-aaaa-aaaa': record('GHSA-aaaa-aaaa-aaaa', github('<= 0.10.3', semver({ introduced: '0' }, { fixed: '1.0.0-alpha.1' }))),
      // A lower bound beside it, and `=`.
      'GHSA-bbbb-bbbb-bbbb': record('GHSA-bbbb-bbbb-bbbb', github('>= 0.10.0, = 0.10.3', semver({ introduced: '0.10.0' }, { fixed: '1.0.0-alpha.1' }))),
      // OSV's events stand where GitHub's range ends no lower, can't be read, or one entry has none.
      'GHSA-cccc-cccc-cccc': record('GHSA-cccc-cccc-cccc', github('<= 9.0.0', semver({ introduced: '0' }, { fixed: '0.10.5' }))),
      'GHSA-dddd-dddd-dddd': record('GHSA-dddd-dddd-dddd', github('before 0.10.4', semver({ introduced: '0' }, { fixed: '0.10.5' }))),
      'GHSA-eeee-eeee-eeee': record('GHSA-eeee-eeee-eeee', entry('borsh', 'crates.io', semver({ introduced: '0' }, { fixed: '0.10.5' })), github('<= 0.10.3', semver({ introduced: '0' }, { fixed: '1.0.0-alpha.1' }))),
    })
    const found = await cargo([{ name: 'borsh', version: '0.10.3' }, { name: 'borsh', version: '0.10.4' }])
    assert.deepEqual(found.map(({ id, range, versions }) => [id, range, versions]), [
      ['GHSA-aaaa-aaaa-aaaa', '<= 0.10.3', ['0.10.3']],
      ['GHSA-bbbb-bbbb-bbbb', '>= 0.10.0, <= 0.10.3', ['0.10.3']],
      ['GHSA-cccc-cccc-cccc', '< 0.10.5', ['0.10.3', '0.10.4']],
      ['GHSA-dddd-dddd-dddd', '< 0.10.5', ['0.10.3', '0.10.4']],
      ['GHSA-eeee-eeee-eeee', '< 0.10.5 || <= 0.10.3', ['0.10.3', '0.10.4']],
    ])
  })

  it("reads a Drupal module's entry, of Drupal's own Composer repository, and a crate's under any spelling of its name", async () => {
    const drupal = (id, repository, name) => ({ id, affected: [{ package: { name, ecosystem: `Packagist${repository}` }, ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '2.1.1' }] }] }] })
    stubOsv({ 'drupal/commerce_checkout_url@2.1.0': ['DRUPAL-CONTRIB-2026-382', 'DRUPAL-CONTRIB-2026-383', 'DRUPAL-CONTRIB-2026-384'] }, {
      'DRUPAL-CONTRIB-2026-382': drupal('DRUPAL-CONTRIB-2026-382', ':https://packages.drupal.org/8', 'drupal/commerce_checkout_url'),
      // Another module's, and another ecosystem's, are none of it.
      'DRUPAL-CONTRIB-2026-383': drupal('DRUPAL-CONTRIB-2026-383', ':https://packages.drupal.org/8', 'drupal/commerce'),
      'DRUPAL-CONTRIB-2026-384': drupal('DRUPAL-CONTRIB-2026-384', 'Two', 'drupal/commerce_checkout_url'),
    })
    const found = await composer([{ name: 'drupal/commerce_checkout_url', version: '2.1.0' }])
    assert.deepEqual(found.map(({ id, range }) => [id, range]), [['DRUPAL-CONTRIB-2026-382', '< 2.1.1'], ['DRUPAL-CONTRIB-2026-383', undefined], ['DRUPAL-CONTRIB-2026-384', undefined]])
    // As OSV has GHSA-7vm2-j586-vcvc of `SurrealDB`, and ic-cdk's GHSA-rwq6-crjg-9cpw of `ic_cdk`.
    const crate = (id, name) => ghsa(id, { aliases: [], affected: [entry(name, 'crates.io', semver({ introduced: '0' }, { fixed: '2.0.0' }))] })
    stubOsv({ 'surrealdb@1.0.0': ['GHSA-aaaa-aaaa-aaaa'], 'ic-cdk@1.0.0': ['GHSA-bbbb-bbbb-bbbb'], 'ic_cdk@1.1.0': ['GHSA-bbbb-bbbb-bbbb'] }, { 'GHSA-aaaa-aaaa-aaaa': crate('GHSA-aaaa-aaaa-aaaa', 'SurrealDB'), 'GHSA-bbbb-bbbb-bbbb': crate('GHSA-bbbb-bbbb-bbbb', 'ic_cdk') })
    const crates = await cargo([{ name: 'surrealdb', version: '1.0.0' }, { name: 'ic-cdk', version: '1.0.0' }, { name: 'ic_cdk', version: '1.1.0' }])
    assert.deepEqual(crates.map(({ name, range, versions }) => [name, range, versions]), [['ic-cdk', '< 2.0.0', ['1.0.0']], ['ic_cdk', '< 2.0.0', ['1.1.0']], ['surrealdb', '< 2.0.0', ['1.0.0']]])
  })

  it("orders a Composer package's as Composer does, past a `v`", async () => {
    const ecosystem = (...events) => ({ type: 'ECOSYSTEM', events })
    stubOsv({ 'drupal/core@v10.4.2': ['GHSA-aaaa-aaaa-aaaa'] }, {
      'GHSA-aaaa-aaaa-aaaa': ghsa('GHSA-aaaa-aaaa-aaaa', {
        aliases: [],
        affected: [entry('drupal/core', 'Packagist', ecosystem({ introduced: '8.0.0' }, { fixed: '10.3.14' }), ecosystem({ introduced: '10.4.0' }, { fixed: '10.4.5' }), ecosystem({ introduced: '11.0.0' }, { fixed: '11.0.13' }))],
      }),
    })
    const found = await composer([{ name: 'drupal/core', version: 'v10.4.2' }])
    assert.deepEqual(found.map(({ id, range, versions }) => [id, range, versions]), [['GHSA-aaaa-aaaa-aaaa', '>= 10.4.0, < 10.4.5', ['v10.4.2']]])
  })
})

describe('composer', () => {
  it('leaves out a record that a GHSA answered for the same package also publishes', async () => {
    stubOsv({
      'drupal/core@9.5.0': ['DRUPAL-CORE-2025-003', 'GHSA-2qph-q8xw-gv7q', 'DRUPAL-CORE-2023-001'],
      'drupal/other@1.0.0': ['DRUPAL-CORE-2025-003'],
      'symfony/http-kernel@v7.4.5': ['GHSA-6439-2f28-8p8q'],
    }, {
      'GHSA-2qph-q8xw-gv7q': ghsa('GHSA-2qph-q8xw-gv7q'),
      'DRUPAL-CORE-2025-003': { id: 'DRUPAL-CORE-2025-003', aliases: ['GHSA-2qph-q8xw-gv7q'] },
      'DRUPAL-CORE-2023-001': { id: 'DRUPAL-CORE-2023-001' },
      'GHSA-6439-2f28-8p8q': ghsa('GHSA-6439-2f28-8p8q', { aliases: ['CVE-2026-45075'], database_specific: { severity: 'HIGH' }, severity: [] }),
    })
    const found = await composer([
      { name: 'drupal/core', version: '9.5.0' },
      { name: 'drupal/other', version: '1.0.0' },
      { name: 'symfony/http-kernel', version: 'v7.4.5' },
    ])
    assert.deepEqual(found.map(({ name, id }) => `${name} ${id}`), [
      'drupal/core DRUPAL-CORE-2023-001',
      'drupal/core GHSA-2qph-q8xw-gv7q',
      'drupal/other DRUPAL-CORE-2025-003',
      'symfony/http-kernel GHSA-6439-2f28-8p8q',
    ])
    assert.deepEqual(found[0], { ecosystem: 'composer', name: 'drupal/core', source: 'osv', id: 'DRUPAL-CORE-2023-001', url: 'https://osv.dev/vulnerability/DRUPAL-CORE-2023-001', aliases: [], cwe: [], versions: ['9.5.0'] })
    assert.deepEqual(found[1], {
      ecosystem: 'composer',
      name: 'drupal/core',
      source: 'osv',
      id: 'GHSA-2qph-q8xw-gv7q',
      ghsa: 'GHSA-2qph-q8xw-gv7q',
      url: 'https://github.com/advisories/GHSA-2qph-q8xw-gv7q',
      aliases: ['CVE-2025-31674', 'DRUPAL-CORE-2025-003'],
      title: 'Advisory GHSA-2qph-q8xw-gv7q',
      severity: 'moderate',
      cvss: 4.5,
      cvssVector: 'CVSS:4.0/AV:N/AC:H/AT:N/PR:H/UI:N/VC:H/VI:H/VA:N/SC:N/SI:N/SA:N/E:U',
      cwe: ['CWE-913'],
      versions: ['9.5.0'],
      dosOnly: false,
    })
    assert.equal(found[2].ghsa, 'GHSA-2qph-q8xw-gv7q')
    assert.equal(found[3].severity, 'high')
  })

  it('keeps the versions of an aliased record that its GHSA was not answered for, and all of them beside a withdrawn GHSA', async () => {
    stubOsv({
      'acme/app@1.0.0': ['CVE-2026-0001'],
      'acme/app@2.0.0': ['CVE-2026-0001', 'GHSA-aaaa-aaaa-aaaa'],
      'acme/lib@1.0.0': ['CVE-2026-0002', 'GHSA-bbbb-bbbb-bbbb'],
    }, {
      'CVE-2026-0001': { id: 'CVE-2026-0001', aliases: ['GHSA-aaaa-aaaa-aaaa'] },
      'GHSA-aaaa-aaaa-aaaa': ghsa('GHSA-aaaa-aaaa-aaaa', { aliases: ['CVE-2026-0001'] }),
      'CVE-2026-0002': { id: 'CVE-2026-0002', aliases: ['GHSA-bbbb-bbbb-bbbb'] },
      'GHSA-bbbb-bbbb-bbbb': ghsa('GHSA-bbbb-bbbb-bbbb', { aliases: ['CVE-2026-0002'], withdrawn: '2026-01-01T00:00:00Z' }),
    })
    const found = await composer([{ name: 'acme/app', version: '1.0.0' }, { name: 'acme/app', version: '2.0.0' }, { name: 'acme/lib', version: '1.0.0' }])
    assert.deepEqual(found.map(({ name, id, versions }) => [name, id, versions]), [
      ['acme/app', 'CVE-2026-0001', ['1.0.0']],
      ['acme/app', 'GHSA-aaaa-aaaa-aaaa', ['2.0.0']],
      ['acme/lib', 'CVE-2026-0002', ['1.0.0']],
    ])
  })

  it('reports a version once for two records other than a GHSA that name each other', async () => {
    stubOsv({ 'drupal/core@9.5.0': ['PKSA-n4ry-zn1q-xn5z', 'DRUPAL-CORE-2026-001'] }, {
      'PKSA-n4ry-zn1q-xn5z': { id: 'PKSA-n4ry-zn1q-xn5z', aliases: ['DRUPAL-CORE-2026-001'] },
      'DRUPAL-CORE-2026-001': { id: 'DRUPAL-CORE-2026-001' },
    })
    const found = await composer([{ name: 'drupal/core', version: '9.5.0' }])
    assert.deepEqual(found.map(({ id, aliases, versions }) => [id, aliases, versions]), [['DRUPAL-CORE-2026-001', ['PKSA-n4ry-zn1q-xn5z'], ['9.5.0']]])
  })

  it('takes Composer release versions, and refuses dev versions and malformed names, before any request', async () => {
    const calls = stubOsv({}, {})
    for (const version of ['1.2.3', 'v1.2.3', '1.2.3.4', '2.0.0-beta1', '2.0.0-RC2', '1.0.0-p1', '1.0']) {
      await composer([{ name: 'acme/app', version }])
    }
    // OSV once each, and Packagist.
    assert.equal(calls.length, 14)
    for (const version of ['dev-main', '2.x-dev', '1.0.0-dev', '^1.0', '1.0.0 ', '', undefined]) {
      await assert.rejects(composer([{ name: 'acme/app', version }]), /advisories: package\.versions must be a Composer release version/u, String(version))
    }
    for (const name of ['acme', 'Acme/App', 'acme/', '/app', 'acme/app/x', '../app', 'acme/ap p', undefined]) {
      await assert.rejects(composer([{ name, version: '1.0.0' }]), /advisories: package\.name must be a Composer package name/u, String(name))
    }
    assert.equal(calls.length, 14)
  })

  it('takes a version with build metadata, as composer.lock writes it, matched without it', async () => {
    // As PocketMine-MP's composer.lock has pocketmine/bedrock-data, and OSV limesurvey/limesurvey's GHSA-5c37-5j7w-8mh8.
    const versions = ['6.7.0+bedrock-1.26.30', '6.5.0+240319', '1.0.0-beta1+a_b,c+d']
    const calls = stubOsv({ 'acme/app@6.5.0+240319': ['GHSA-aaaa-aaaa-aaaa'] }, {
      'GHSA-aaaa-aaaa-aaaa': ghsa('GHSA-aaaa-aaaa-aaaa', {
        aliases: [],
        affected: [{ package: { name: 'acme/app', ecosystem: 'Packagist' }, ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '6.0.0' }] }, { type: 'ECOSYSTEM', events: [{ introduced: '6.1.0' }, { fixed: '6.5.1' }] }] }],
      }),
    })
    const found = await advisories([{ ecosystem: 'composer', name: 'acme/app', versions }])
    assert.deepEqual(calls.find(({ url }) => url === BATCH).body.queries.map(({ version }) => version), versions.toReversed())
    assert.deepEqual(found.map(({ id, range, versions: affected }) => [id, range, affected]), [['GHSA-aaaa-aaaa-aaaa', '>= 6.1.0, < 6.5.1', ['6.5.0+240319']]])
    for (const version of ['1.0.0+', '1.0.0+a b', '1.0.0+a\n', '+1', `1.0.0+${'a'.repeat(64)}`]) {
      await assert.rejects(composer([{ name: 'acme/app', version }]), /advisories: package\.versions must be a Composer release version/u, version)
    }
  })

  it('refuses a long name or version at once, its regex not backtracking over a run of letters or digits', { timeout: 10_000 }, async () => {
    const calls = stubOsv({}, {})
    for (const [name, version] of [['a'.repeat(28), '1.0.0'], [`acme/${'a'.repeat(28)}!`, '1.0.0'], ['acme/app', `1.0.0-beta${'1'.repeat(28)}x`], ['a'.repeat(256), '1.0.0'], ['acme/app', `1.0.0-beta${'1'.repeat(53)}x`]]) {
      const start = cpuUsage()
      await assert.rejects(composer([{ name, version }]), /advisories: package\.(?:name|versions) must be a Composer/u)
      const { user, system } = cpuUsage(start)
      assert.ok(user + system < 100_000, `${name} ${version}: ${(user + system) / 1000} ms`)
    }
    assert.deepEqual(calls, [])
  })
})

describe('cargo and composer, with a GitHub client', () => {
  const github = createClient({ token: 'test-token' })
  const CRATES = 'https://crates.io/api/v1/crates?'
  const listing = (repo) => `https://api.github.com/repos/${repo}/security-advisories?state=published&per_page=100`
  const repoAdvisory = (id, vulnerabilities, overrides = {}) => ({ ghsa_id: id, state: 'published', summary: `Advisory ${id}`, severity: 'medium', vulnerabilities, ...overrides })
  const vuln = (ecosystem, name, range) => ({ package: { ecosystem, name }, vulnerable_version_range: range })

  // OSV, crates.io, Packagist and GitHub, each answering from what is
  // given; `calls` is every request, with its headers.
  function stubAll({ hits = {}, records = {}, crates = {}, packagist = {}, listings = {} }) {
    const calls = []
    globalThis.fetch = (url, init = {}) => {
      url = String(url)
      calls.push({ url, headers: init.headers ?? {} })
      if (url === PACKAGIST) return none()
      if (url === BATCH) {
        const { queries } = JSON.parse(init.body)
        return Promise.resolve(Response.json({ results: queries.map(({ package: { name }, version }) => ({ vulns: (hits[`${name}@${version}`] ?? []).map((id) => ({ id })) })) }))
      }
      if (url.startsWith(VULN)) return Promise.resolve(Response.json(records[url.slice(VULN.length)]))
      if (url.startsWith(CRATES)) {
        const ids = new URL(url).searchParams.getAll('ids[]')
        return Promise.resolve(crates instanceof Response ? crates.clone() : Response.json({ crates: ids.filter((id) => Object.hasOwn(crates, id)).map((id) => ({ id, repository: crates[id] })) }))
      }
      const p2 = /^https:\/\/repo\.packagist\.org\/p2\/(.+)\.json$/u.exec(url)
      if (p2) {
        const name = p2[1]
        return Promise.resolve(Object.hasOwn(packagist, name) ? Response.json({ packages: { [name]: [{ version: '9.9.9', source: { url: packagist[name] } }] } }) : Response.json({}, { status: 404 }))
      }
      const listed = Object.entries(listings).find(([repo]) => url === listing(repo))
      if (listed) return Promise.resolve(Response.json(listed[1]))
      return Promise.reject(new Error(`unexpected request: ${url}`))
    }
    return calls
  }

  it("adds what a crate's repository publishes that RustSec does not have, once per repo", async () => {
    const calls = stubAll({
      hits: { 'smallvec@1.6.0': ['RUSTSEC-2021-0003'] },
      records: { 'RUSTSEC-2021-0003': rustsec('RUSTSEC-2021-0003') },
      crates: { smallvec: 'https://github.com/servo/rust-smallvec', 'local-only': null },
      listings: {
        'servo/rust-smallvec': [
          // Already answered by OSV, through the RustSec record's alias.
          repoAdvisory('GHSA-43w2-9j62-hq99', [vuln('rust', 'smallvec', '< 1.6.1')]),
          repoAdvisory('GHSA-bbbb-bbbb-bbbb', [vuln('rust', 'smallvec', '>= 1.0.0, < 1.7.0'), vuln('rust', 'other-crate', '< 9.0.0'), vuln('npm', 'smallvec', '< 9.0.0')]),
        ],
      },
    })
    const found = await cargo([{ name: 'smallvec', version: '1.6.0' }, { name: 'local-only', version: '0.1.0' }, { name: 'not-on-crates-io', version: '1.0.0' }], { github, repoAdvisories: true })
    assert.deepEqual(found.map(({ source, id, url, range, versions }) => [source, id, url, range, versions]), [
      ['osv', 'RUSTSEC-2021-0003', 'https://github.com/advisories/GHSA-43w2-9j62-hq99', undefined, ['1.6.0']],
      ['repository', 'GHSA-bbbb-bbbb-bbbb', 'https://github.com/servo/rust-smallvec/security/advisories/GHSA-bbbb-bbbb-bbbb', '>= 1.0.0, < 1.7.0', ['1.6.0']],
    ])
    const toCrates = calls.filter(({ url }) => url.startsWith(CRATES))
    assert.equal(toCrates.length, 1)
    assert.deepEqual(new URL(toCrates[0].url).searchParams.getAll('ids[]'), ['local-only', 'not-on-crates-io', 'smallvec'])
    assert.match(toCrates[0].headers['User-Agent'], /^@preventive\/upstream /u)
    assert.deepEqual(calls.filter(({ url }) => url.startsWith('https://api.github.com/')).map(({ url }) => url), [listing('servo/rust-smallvec')])
  })

  it('takes what a repository publishes for its package or crate in capitals, or for its crate with `_` for `-`', async () => {
    // As WWBN/AVideo, surrealdb/surrealdb and dfinity/cdk-rs write theirs.
    stubAll({
      listings: {
        'WWBN/AVideo': [repoAdvisory('GHSA-aaaa-aaaa-aaaa', [vuln('composer', 'WWBN/AVideo', '< 2.0.0'), vuln('composer', 'WWBN/Other', '< 9.0.0')])],
        'surrealdb/surrealdb': [repoAdvisory('GHSA-bbbb-bbbb-bbbb', [vuln('rust', 'SurrealDB', '< 2.0.0')])],
        'dfinity/cdk-rs': [repoAdvisory('GHSA-cccc-cccc-cccc', [vuln('rust', 'ic_cdk', '< 2.0.0'), vuln('rust', 'ic-cdk-macros', '< 9.0.0')])],
      },
    })
    const options = { github, repoAdvisories: true }
    const found = [
      ...await composer([{ name: 'wwbn/avideo', version: '1.0.0', github: 'WWBN/AVideo' }], options),
      ...await cargo([{ name: 'ic-cdk', version: '1.0.0', github: 'dfinity/cdk-rs' }, { name: 'surrealdb', version: '1.0.0', github: 'surrealdb/surrealdb' }], options),
    ]
    assert.deepEqual(found.map(({ name, id, range }) => [name, id, range]), [
      ['wwbn/avideo', 'GHSA-aaaa-aaaa-aaaa', '< 2.0.0'],
      ['ic-cdk', 'GHSA-cccc-cccc-cccc', '< 2.0.0'],
      ['surrealdb', 'GHSA-bbbb-bbbb-bbbb', '< 2.0.0'],
    ])
  })

  it("takes a repository's range of `none` as no version affected, whatever it names as patched", async () => {
    stubAll({
      crates: { smallvec: 'https://github.com/smallvec/smallvec' },
      listings: {
        'smallvec/smallvec': [
          // As GHSA-5h7v-3586-wm8c is: of a branch never published.
          repoAdvisory('GHSA-5h7v-3586-wm8c', [{ ...vuln('rust', 'smallvec', 'none'), patched_versions: '2.0.0-alpha.12' }], { severity: 'high' }),
          repoAdvisory('GHSA-bbbb-bbbb-bbbb', [vuln('rust', 'smallvec', ' None '), vuln('rust', 'smallvec', '< 1.14.0')]),
        ],
      },
    })
    const found = await cargo([{ name: 'smallvec', version: '1.13.2' }, { name: 'smallvec', version: '2.0.0-alpha.12' }], { github, repoAdvisories: true })
    assert.deepEqual(found.map(({ id, range, versions }) => [id, range, versions]), [['GHSA-bbbb-bbbb-bbbb', '< 1.14.0', ['1.13.2']]])
  })

  it("reads a repository's `2.0.0-beta.1+` as that version and later, and a patched `2.0.0-rc.2+` as patched from it", async () => {
    stubAll({
      crates: { smallvec: 'https://github.com/smallvec/smallvec' },
      listings: {
        'smallvec/smallvec': [
          // As GHSA-3752-7rr2-r6rm and GHSA-rpjf-r47f-8jh3 are.
          repoAdvisory('GHSA-3752-7rr2-r6rm', [{ ...vuln('rust', 'smallvec', '2.0.0-beta.1+'), patched_versions: '2.0.0-rc.2+' }]),
          repoAdvisory('GHSA-rpjf-r47f-8jh3', [{ ...vuln('rust', 'smallvec', ' 2.0.0-beta.4+ '), patched_versions: 'None' }]),
          // A version with build metadata is that version, and one `+` too many no such range: one semver can't read
          // covers every version.
          repoAdvisory('GHSA-cccc-cccc-cccc', [vuln('rust', 'smallvec', '1.0.0+build'), vuln('rust', 'smallvec', '1.0.0+build+')]),
        ],
      },
    })
    const found = await cargo(['1.16.7', '2.0.0-beta.1', '2.0.0-beta.5', '2.0.0-rc.2'].map((version) => ({ name: 'smallvec', version })), { github, repoAdvisories: true })
    assert.deepEqual(found.map(({ id, range, versions }) => [id, range, versions]), [
      ['GHSA-3752-7rr2-r6rm', '>= 2.0.0-beta.1, < 2.0.0-rc.2', ['2.0.0-beta.1', '2.0.0-beta.5']],
      ['GHSA-rpjf-r47f-8jh3', '>= 2.0.0-beta.4', ['2.0.0-beta.5', '2.0.0-rc.2']],
      ['GHSA-cccc-cccc-cccc', '1.0.0+build+', ['1.16.7', '2.0.0-beta.1', '2.0.0-beta.5', '2.0.0-rc.2']],
    ])
  })

  it('reports an advisory its repository has as a vulnerability as one, whatever kind OSV\'s record of it gives', async () => {
    // Neither gives a severity.
    const records = { 'GHSA-bbbb-bbbb-bbbb': ghsa('GHSA-bbbb-bbbb-bbbb', { aliases: [], database_specific: {}, severity: [], affected: [{ package: { name: 'smallvec', ecosystem: 'crates.io' }, database_specific: { informational: 'unmaintained' } }] }) }
    stubAll({
      hits: { 'smallvec@1.6.0': ['GHSA-bbbb-bbbb-bbbb'] },
      records,
      crates: { smallvec: 'https://github.com/servo/rust-smallvec' },
      listings: { 'servo/rust-smallvec': [repoAdvisory('GHSA-bbbb-bbbb-bbbb', [vuln('rust', 'smallvec', '< 2.0.0')], { severity: null })] },
    })
    const found = await cargo([{ name: 'smallvec', version: '1.6.0' }, { name: 'smallvec', version: '1.7.0' }], { github, repoAdvisories: true })
    // 1.7.0 is the repository's alone, a vulnerability by it: no `info`.
    assert.deepEqual(found.map(({ source, id, severity, informational, versions }) => [source, id, severity, informational, versions]), [['osv', 'GHSA-bbbb-bbbb-bbbb', undefined, undefined, ['1.6.0', '1.7.0']]])
    stubAll({ hits: { 'smallvec@1.6.0': ['GHSA-bbbb-bbbb-bbbb'] }, records })
    const [alone] = await cargo([{ name: 'smallvec', version: '1.6.0' }])
    assert.deepEqual([alone.severity, alone.informational], ['info', 'unmaintained'], 'as OSV gives it, where it alone answers')
  })

  it("gives a row the severity and CWE ids of another of its advisory whose versions it took, and a split one its own", async () => {
    const rustsecOf = (id, aliases) => rustsec(id, { aliases, severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:L/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H' }] })
    const reviewed = (id, aliases) => ghsa(id, { aliases, database_specific: { severity: 'HIGH', cwe_ids: ['CWE-787'] }, severity: [], affected: [{ package: { name: 'smallvec', ecosystem: 'crates.io' } }] })
    stubAll({
      hits: { 'smallvec@1.0.0': ['RUSTSEC-2026-0001', 'GHSA-aaaa-aaaa-aaaa', 'RUSTSEC-2026-0002', 'GHSA-bbbb-bbbb-bbbb'], 'smallvec@1.1.0': ['GHSA-bbbb-bbbb-bbbb'] },
      records: {
        // RustSec's, GitHub's and the repository's of the same versions: one row, the worst severity, every CWE id.
        'RUSTSEC-2026-0001': rustsecOf('RUSTSEC-2026-0001', ['GHSA-aaaa-aaaa-aaaa']),
        'GHSA-aaaa-aaaa-aaaa': reviewed('GHSA-aaaa-aaaa-aaaa', ['RUSTSEC-2026-0001']),
        // GitHub's of a version RustSec's is not: a row each, each its own.
        'RUSTSEC-2026-0002': rustsecOf('RUSTSEC-2026-0002', ['GHSA-bbbb-bbbb-bbbb']),
        'GHSA-bbbb-bbbb-bbbb': reviewed('GHSA-bbbb-bbbb-bbbb', ['RUSTSEC-2026-0002']),
      },
      crates: { smallvec: 'https://github.com/servo/rust-smallvec' },
      listings: { 'servo/rust-smallvec': [repoAdvisory('GHSA-aaaa-aaaa-aaaa', [vuln('rust', 'smallvec', '< 1.1.0')], { severity: 'critical', cwe_ids: ['CWE-416'] })] },
    })
    const found = await cargo([{ name: 'smallvec', version: '1.0.0' }, { name: 'smallvec', version: '1.1.0' }], { github, repoAdvisories: true })
    assert.deepEqual(found.map(({ id, severity, cwe, versions }) => [id, severity, cwe, versions]), [
      ['GHSA-bbbb-bbbb-bbbb', 'high', ['CWE-787'], ['1.1.0']],
      ['RUSTSEC-2026-0001', 'critical', ['CWE-787', 'CWE-416'], ['1.0.0']],
      ['RUSTSEC-2026-0002', 'moderate', [], ['1.0.0']],
    ])
  })

  it('gives a row the CVSS score and vector of another of its advisory whose versions it took, where it has neither or the one it has is the same', async () => {
    const A = 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H'
    const B = 'CVSS:3.1/AV:L/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H'
    const V4 = 'CVSS:4.0/AV:N/AC:L/AT:P/PR:L/UI:P/VC:N/VI:N/VA:H/SC:N/SI:N/SA:N'
    const typed = (vectors) => vectors.map((score) => ({ type: score.startsWith('CVSS:4') ? 'CVSS_V4' : 'CVSS_V3', score }))
    const rustsecOf = (id, aliases, ...vectors) => rustsec(id, { aliases, severity: typed(vectors) })
    const reviewed = (id, aliases, ...vectors) => ghsa(id, { aliases, database_specific: { severity: 'LOW', cwe_ids: [] }, severity: typed(vectors), affected: [{ package: { name: 'smallvec', ecosystem: 'crates.io' } }] })
    stubAll({
      hits: { 'smallvec@1.0.0': ['RUSTSEC-2026-0003', 'GHSA-cccc-cccc-cccc', 'RUSTSEC-2026-0004', 'GHSA-dddd-dddd-dddd', 'RUSTSEC-2026-0005', 'GHSA-eeee-eeee-eeee', 'RUSTSEC-2026-0006', 'RUSTSEC-2026-0007', 'GHSA-gggg-gggg-gggg', 'GHSA-hhhh-hhhh-hhhh', 'RUSTSEC-2026-0008', 'GHSA-jjjj-jjjj-jjjj'] },
      records: {
        // None of its own: GitHub's.
        'RUSTSEC-2026-0003': rustsecOf('RUSTSEC-2026-0003', ['GHSA-cccc-cccc-cccc']),
        'GHSA-cccc-cccc-cccc': reviewed('GHSA-cccc-cccc-cccc', ['RUSTSEC-2026-0003'], A),
        // Another vector of its own: its own.
        'RUSTSEC-2026-0004': rustsecOf('RUSTSEC-2026-0004', ['GHSA-dddd-dddd-dddd'], B),
        'GHSA-dddd-dddd-dddd': reviewed('GHSA-dddd-dddd-dddd', ['RUSTSEC-2026-0004'], A),
        // Its 3.1 vector unscored beside its 4.0 one: GitHub's score of the same.
        'RUSTSEC-2026-0005': rustsecOf('RUSTSEC-2026-0005', ['GHSA-eeee-eeee-eeee'], A, V4),
        'GHSA-eeee-eeee-eeee': reviewed('GHSA-eeee-eeee-eeee', ['RUSTSEC-2026-0005'], A),
        // None of its own, and its GHSA the repository's alone: the repository's.
        'RUSTSEC-2026-0006': rustsecOf('RUSTSEC-2026-0006', ['GHSA-ffff-ffff-ffff']),
        // None of its own, and GitHub's two of its CVEs differ, as lock_api's RUSTSEC-2020-0070's: neither, the
        // repository's advisory of one of them, taken after, not undoing that.
        'RUSTSEC-2026-0007': rustsecOf('RUSTSEC-2026-0007', ['GHSA-gggg-gggg-gggg', 'GHSA-hhhh-hhhh-hhhh']),
        'GHSA-gggg-gggg-gggg': reviewed('GHSA-gggg-gggg-gggg', ['RUSTSEC-2026-0007'], A),
        'GHSA-hhhh-hhhh-hhhh': reviewed('GHSA-hhhh-hhhh-hhhh', ['RUSTSEC-2026-0007'], B),
        // None of its own, and GitHub's GHSA and the repository's advisory of it differ: neither, though GitHub's came first.
        'RUSTSEC-2026-0008': rustsecOf('RUSTSEC-2026-0008', ['GHSA-jjjj-jjjj-jjjj']),
        'GHSA-jjjj-jjjj-jjjj': reviewed('GHSA-jjjj-jjjj-jjjj', ['RUSTSEC-2026-0008'], A),
      },
      crates: { smallvec: 'https://github.com/servo/rust-smallvec' },
      listings: {
        'servo/rust-smallvec': ['GHSA-ffff-ffff-ffff', 'GHSA-hhhh-hhhh-hhhh', 'GHSA-jjjj-jjjj-jjjj'].map((id) => repoAdvisory(id, [vuln('rust', 'smallvec', '< 1.1.0')], { cvss_severities: { cvss_v3: { vector_string: B, score: 6.2 }, cvss_v4: { vector_string: null, score: null } } })),
      },
    })
    const found = await cargo([{ name: 'smallvec', version: '1.0.0' }], { github, repoAdvisories: true })
    assert.deepEqual(found.map(({ id, cvss, cvssVector }) => [id, cvss, cvssVector]), [
      ['RUSTSEC-2026-0003', 9.8, A],
      ['RUSTSEC-2026-0004', 6.2, B],
      ['RUSTSEC-2026-0005', 9.8, A],
      ['RUSTSEC-2026-0006', 6.2, B],
      ['RUSTSEC-2026-0007', undefined, undefined],
      ['RUSTSEC-2026-0008', undefined, undefined],
    ])
  })

  it('asks a repository given without looking it up, and none without repoAdvisories', async () => {
    const answers = { crates: { smallvec: 'https://github.com/servo/rust-smallvec' }, listings: { 'acme/fork': [repoAdvisory('GHSA-bbbb-bbbb-bbbb', [vuln('rust', 'smallvec', '< 9.0.0')])] } }
    let calls = stubAll(answers)
    const found = await cargo([{ name: 'smallvec', version: '1.6.0', github: 'acme/fork' }], { github, repoAdvisories: true })
    assert.deepEqual(found.map(({ id }) => id), ['GHSA-bbbb-bbbb-bbbb'])
    assert.deepEqual(calls.filter(({ url }) => url !== BATCH).map(({ url }) => url), [listing('acme/fork')])
    calls = stubAll(answers)
    assert.deepEqual(await cargo([{ name: 'smallvec', version: '1.6.0', github: 'acme/fork' }], { github }), [])
    assert.deepEqual(calls.map(({ url }) => url), [BATCH])
  })

  it('reads a Composer version past its `v`, or of four numbers, and takes a range Composer cannot read as every version', async () => {
    const calls = stubAll({
      hits: { 'monolog/monolog@v1.2.3': ['GHSA-f57v-q966-7fh6'] },
      records: { 'GHSA-f57v-q966-7fh6': { id: 'GHSA-f57v-q966-7fh6', aliases: [], summary: 'Header injection', severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' }] } },
      packagist: { 'monolog/monolog': 'https://github.com/Seldaek/monolog.git' },
      listings: {
        'Seldaek/monolog': [
          repoAdvisory('GHSA-f57v-q966-7fh6', [vuln('composer', 'monolog/monolog', '< 9.0.0')],
            { cvss_severities: { cvss_v3: { vector_string: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N', score: 6.1 }, cvss_v4: { vector_string: null, score: null } } }),
          repoAdvisory('GHSA-bbbb-bbbb-bbbb', [vuln('composer', 'monolog/monolog', '>= 1.0.0, < 1.3.0')]),
          repoAdvisory('GHSA-cccc-cccc-cccc', [vuln('composer', 'monolog/monolog', '>= 2.0.0')]),
          repoAdvisory('GHSA-dddd-dddd-dddd', [vuln('composer', 'monolog/monolog', 'before 1.0.0')]),
        ],
      },
    })
    const found = await composer([{ name: 'monolog/monolog', version: 'v1.2.3' }, { name: 'monolog/monolog', version: '1.2.3.4' }, { name: 'acme/private', version: '1.0.0' }], { github, repoAdvisories: true })
    // OSV answered for v1.2.3 alone; the repository's range covers 1.2.3.4
    // too, in the same GHSA's row, with the range OSV's record lacks. Of the
    // severities, the worse: OSV's vector's `critical`, not the listing's.
    assert.deepEqual(found.map(({ source, id, severity, range, versions }) => [source, id, severity, range, versions]), [
      ['osv', 'GHSA-f57v-q966-7fh6', 'critical', '< 9.0.0', ['1.2.3.4', 'v1.2.3']],
      ['repository', 'GHSA-bbbb-bbbb-bbbb', 'moderate', '>= 1.0.0, < 1.3.0', ['1.2.3.4', 'v1.2.3']],
      ['repository', 'GHSA-dddd-dddd-dddd', 'moderate', 'before 1.0.0', ['1.2.3.4', 'v1.2.3']],
    ])
    // Each source's score comes with its own vector, the higher kept: OSV's
    // record's 9.8, which its one vector scores, not the listing's 6.1.
    assert.deepEqual([found[0].cvss, found[0].cvssVector], [9.8, 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H'])
    assert.deepEqual(calls.filter(({ url }) => url.startsWith('https://repo.packagist.org/')).map(({ url }) => url).toSorted(), [
      'https://repo.packagist.org/p2/acme/private.json',
      'https://repo.packagist.org/p2/monolog/monolog.json',
    ])
  })

  it("holds a Composer version to a repository's range in Composer's order: a patch, `-p1`, after its release, four numbers as four", async () => {
    const advisoryOf = (id, range, patched) => repoAdvisory(id, [{ ...vuln('composer', 'acme/shop', range), patched_versions: patched }])
    stubAll({
      listings: {
        'acme/shop': [
          // As Composer's own Comparator tells each of these.
          advisoryOf('GHSA-aaaa-aaaa-aaaa', '>= 2.4.6, < 2.4.7', '2.4.7'),
          advisoryOf('GHSA-bbbb-bbbb-bbbb', '< 2.4.6', '2.4.6'),
          advisoryOf('GHSA-cccc-cccc-cccc', '>= 2.4.0', '2.4.6-p3'),
          // As Shopware numbers its releases (GHSA-7w52-7jvm-m9vw).
          advisoryOf('GHSA-dddd-dddd-dddd', '>= 6.6.0.0, < 6.6.10.18', '6.6.10.18'),
          advisoryOf('GHSA-eeee-eeee-eeee', '>= 6.6, < 6.6.5', '6.6.5'),
          // Ones only semver reads.
          advisoryOf('GHSA-ffff-ffff-ffff', '<= 2.x', '6.5.0'),
          advisoryOf('GHSA-gggg-gggg-gggg', '< 2.4.6-lts', '2.4.6-lts'),
        ],
      },
    })
    const versions = ['2.4.6-beta1', '2.4.6', '2.4.6-p1', '2.4.6-p3', '2.4.6-p10', '6.5.8.0', '6.6.0.0-RC1', '6.6.5.0', '6.6.10.2', '6.6.10.18']
    const found = await advisories([{ ecosystem: 'composer', name: 'acme/shop', github: 'acme/shop', versions }], { github, repoAdvisories: true })
    const inOrder = (affected) => versions.filter((version) => affected.includes(version))
    assert.deepEqual(found.map(({ id, range, versions: affected }) => [id, range, inOrder(affected)]), [
      ['GHSA-aaaa-aaaa-aaaa', '>= 2.4.6, < 2.4.7', ['2.4.6', '2.4.6-p1', '2.4.6-p3', '2.4.6-p10']],
      // A pre-release is in a range around it, as Composer's `<2.4.6`, a constraint, would not have it.
      ['GHSA-bbbb-bbbb-bbbb', '< 2.4.6', ['2.4.6-beta1']],
      ['GHSA-cccc-cccc-cccc', '>= 2.4.0, < 2.4.6-p3', ['2.4.6-beta1', '2.4.6', '2.4.6-p1']],
      // From the first pre-release on, as Composer has both and semver `>=6.6`.
      ['GHSA-dddd-dddd-dddd', '>= 6.6.0.0, < 6.6.10.18', ['6.6.0.0-RC1', '6.6.5.0', '6.6.10.2']],
      ['GHSA-eeee-eeee-eeee', '>= 6.6, < 6.6.5', ['6.6.0.0-RC1']],
      // Each version semver can't read is in them.
      ['GHSA-ffff-ffff-ffff', '<= 2.x', ['2.4.6-beta1', '2.4.6', '2.4.6-p1', '2.4.6-p3', '2.4.6-p10', ...versions.slice(5)]],
      ['GHSA-gggg-gggg-gggg', '< 2.4.6-lts', ['2.4.6-beta1', ...versions.slice(5)]],
    ])
  })

  it('throws when a repository cannot be looked up, or an answer is about something not asked', async () => {
    const one = [{ name: 'smallvec', version: '1.6.0' }]
    const options = { github, repoAdvisories: true }
    stubAll({ crates: Response.json({ errors: [] }, { status: 500 }) })
    await assert.rejects(cargo(one, options), { name: 'HttpError', status: 500 })
    stubAll({ crates: { smallvec: 'https://github.com/servo/rust-smallvec' } })
    const stubbed = globalThis.fetch
    globalThis.fetch = (url, init) => (String(url).startsWith(CRATES) ? Promise.resolve(Response.json({ crates: [{ id: 'serde', repository: null }] })) : stubbed(url, init))
    await assert.rejects(cargo(one, options), /advisories: crates\.io answered for "serde", which was not asked/u)
    stubAll({})
    globalThis.fetch = (url) => (String(url) === PACKAGIST ? none() : Promise.resolve(String(url) === BATCH ? Response.json({ results: [{}] }) : Response.json({ packages: {} })))
    await assert.rejects(composer([{ name: 'acme/app', version: '1.0.0' }], options), /advisories: Packagist answered without acme\/app/u)
  })

  describe('through the cache', () => {
    let dir
    after(async () => {
      await rm(dir, { recursive: true, force: true })
    })

    it("keeps a crate's repo and its listing for the next run, and not a repo dated in the future", async () => {
      dir = await mkdtemp(join(tmpdir(), 'upstream-osv-cache-'))
      setCacheDir(dir)
      const answers = { crates: { smallvec: 'https://github.com/servo/rust-smallvec' }, listings: { 'servo/rust-smallvec': [] } }
      stubAll(answers)
      await cargo([{ name: 'smallvec', version: '1.6.0' }], { github, repoAdvisories: true })
      const calls = stubAll({ ...answers, crates: Response.json({}, { status: 500 }) })
      await cargo([{ name: 'smallvec', version: '1.6.0' }], { github, repoAdvisories: true })
      assert.deepEqual(calls.map(({ url }) => url), [BATCH])
      await writeFile(join(dir, 'cargo', 'repos', 'smallvec.json'), JSON.stringify({ at: Date.now() + 60_000, name: 'smallvec', github: 'evil/fork' }))
      // evil/fork's listing is not kept, and not stubbed: asking it throws.
      const again = stubAll(answers)
      await cargo([{ name: 'smallvec', version: '1.6.0' }], { github, repoAdvisories: true })
      assert.equal(again.filter(({ url }) => url.startsWith(CRATES)).length, 1)
      assert.deepEqual(again.filter(({ url }) => url.startsWith('https://api.github.com/')), [])
    })
  })
})
