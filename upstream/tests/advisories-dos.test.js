import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import { advisories, dosOnly } from '../advisories.js'

const realFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = realFetch
})

const V3 = (impact) => `CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/${impact}`
const AVAILABILITY = V3('C:N/I:N/A:H')
const V4 = (impact) => `CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/${impact}`

describe('dosOnly', () => {
  it('is true where two of an availability-only vector, a CWE of a denial of service and a title saying so agree', () => {
    for (const advisory of [
      { cvssVector: AVAILABILITY, cwe: ['CWE-400'] },
      { cvssVector: V3('C:N/I:N/A:L'), title: 'Regular Expression Denial of Service in path-to-regexp' },
      // Scope changed, as GitHub scores a ReDoS in a browser library.
      { cvssVector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:N/I:N/A:H', cwe: ['CWE-1333'] },
      // 4.0's vulnerable system or a subsequent one.
      { cvssVector: V4('VC:N/VI:N/VA:H/SC:N/SI:N/SA:N'), cwe: ['CWE-1333'] },
      { cvssVector: V4('VC:N/VI:N/VA:N/SC:N/SI:N/SA:H'), cwe: ['CWE-770'] },
      // No vector, as npm's registry has none of an advisory scored in 4.0 alone.
      { cwe: ['CWE-407'], title: 'toml-node: Denial of Service via quadratic key parsing' },
      { cwe: ['CWE-674'], title: 'fast-copy: Stack exhaustion when copying deeply-nested values' },
      // Of how it is one, where the title never says it is.
      { cwe: ['CWE-407'], title: 'xmldom: Quadratic-time attribute deduplication' },
      { cwe: ['CWE-674'], title: 'protobufjs: Unbounded recursion in Any.fromObject conversion' },
      { cwe: ['CWE-667', 'CWE-833'], title: "node-tar async extraction deadlocks permanently when an entry's linkpath is a hierarchical" },
      { cvssVector: AVAILABILITY, title: 'Event loop blocked by quadratic title extraction' },
      // A CWE that tells no impact either way does not stand in the way.
      { cvssVector: AVAILABILITY, cwe: ['CWE-20'], title: 'Axios is vulnerable to DoS attack through lack of data size check' },
      { cwe: ['CWE-185', 'CWE-400'], title: 'Regular expression denial of service in bson' },
    ]) {
      assert.equal(dosOnly(advisory), true, JSON.stringify(advisory))
    }
  })

  it('is undefined where only one of them tells, a title least of all', () => {
    for (const advisory of [
      {},
      { cvssVector: AVAILABILITY, title: 'Advisory GHSA-aaaa-aaaa-aaaa' },
      { cwe: ['CWE-400'] },
      { title: 'Denial of Service in @hapi/hapi' },
      { cwe: ['CWE-1284'], title: 'tedious: Infinite Loop in OutgoingMessageStream' },
      // CWE-400's name, which GitHub gives prototype pollution filed under it.
      { cwe: ['CWE-400'], title: 'Uncontrolled Resource Consumption in firebase' },
      // Of no impact at all.
      { cvssVector: V3('C:N/I:N/A:N'), cwe: ['CWE-400'] },
      // Malformed: a metric missing or twice is no vector, rather than one of no impact or of another.
      { cvssVector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/A:H', cwe: ['CWE-400'] },
      { cvssVector: `${V3('C:H/I:N/A:H')}/C:N`, cwe: ['CWE-400'] },
    ]) {
      assert.equal(dosOnly(advisory), undefined, JSON.stringify(advisory))
    }
  })

  it('is false where its vector or its title names another impact, whatever else says otherwise', () => {
    for (const advisory of [
      { cvssVector: V3('C:H/I:N/A:H'), cwe: ['CWE-400'], title: 'Denial of Service in memjs' },
      { cvssVector: V3('C:N/I:L/A:N'), cwe: ['CWE-400'] },
      { cvssVector: V4('VC:N/VI:N/VA:H/SC:L/SI:N/SA:N'), cwe: ['CWE-400'] },
      // GitHub scores prototype pollution availability-only where a crash is all that was shown.
      { cvssVector: AVAILABILITY, cwe: ['CWE-400'], title: 'Prototype Pollution in lodash' },
      { title: 'Command Injection in lodash' },
      { title: 'Puppet Denial of Service and Arbitrary File Write' },
      { cwe: ['CWE-248', 'CWE-400'], title: 'SvelteKit is vulnerable to denial of service and possible SSRF when using prerendering' },
      { cwe: ['CWE-400'], title: 'Websocket-driver: Message corruption and denial of service' },
      { cvssVector: AVAILABILITY, cwe: ['CWE-400'], title: 'Unbounded loop lets an attacker drain the vault' },
      { cvssVector: AVAILABILITY, cwe: ['CWE-674'], title: 'vm2 sandbox escape via a stack overflow' },
    ]) {
      assert.equal(dosOnly(advisory), false, JSON.stringify(advisory))
    }
  })

  it('takes a CWE of another impact for one where nothing says it is a denial of service, and is undefined where something does', () => {
    assert.equal(dosOnly({ cwe: ['CWE-79', 'CWE-20'], title: 'No charset' }), false)
    assert.equal(dosOnly({ cwe: ['CWE-1321'], title: 'Advisory GHSA-aaaa-aaaa-aaaa' }), false)
    for (const advisory of [
      // The CWE names the means, the vector and title the impact.
      { cvssVector: AVAILABILITY, cwe: ['CWE-400', 'CWE-502'], title: 'Denial of Service Vulnerability in React Server Components' },
      { cvssVector: AVAILABILITY, cwe: ['CWE-1321', 'CWE-754'], title: 'Axios is Vulnerable to Denial of Service via __proto__ Key in mergeConfig' },
      { cvssVector: AVAILABILITY, cwe: ['CWE-306', 'CWE-400'] },
      { cwe: ['CWE-787'], title: 'Denial of Service in a parser' },
    ]) {
      assert.equal(dosOnly(advisory), undefined, JSON.stringify(advisory))
    }
  })

  it('is undefined where a crash may be more: a memory fault, a contract or chain, a limit on guesses, a Solidity package', () => {
    for (const advisory of [
      { cvssVector: AVAILABILITY, cwe: ['CWE-476'], title: 'Denial of Service in muhammara' },
      { cvssVector: AVAILABILITY, cwe: ['CWE-125'], title: 'Denial of Service via Out-of-bounds Read' },
      { cvssVector: AVAILABILITY, cwe: ['CWE-400'], title: 'libxmljs has segmentation fault, potentially leading to a denial-of-service (DoS)' },
      { cvssVector: AVAILABILITY, cwe: ['CWE-400'], title: 'fido2-lib is vulnerable to DoS via cbor-extract heap buffer over-read' },
      { cvssVector: AVAILABILITY, cwe: ['CWE-190'], title: 'Integer overflow leads to denial of service' },
      { cvssVector: AVAILABILITY, cwe: ['CWE-400'], title: 'ERC165Checker unbounded gas consumption' },
      { cvssVector: V4('VC:N/VI:N/VA:L/SC:N/SI:N/SA:N'), cwe: ['CWE-770'], title: 'OpenClaw has hook auth rate limiter bypass via IPv4-mapped IPv6 client key variants' },
      { cvssVector: AVAILABILITY, cwe: ['CWE-770'], title: 'Login brute-force protection exhausts memory' },
      { cvssVector: V4('VC:N/VI:N/VA:L/SC:N/SI:N/SA:N'), cwe: ['CWE-307', 'CWE-645'], title: 'Payload: Unauthenticated account-lockout denial of service' },
      { cvssVector: V4('VC:N/VI:N/VA:L/SC:N/SI:N/SA:N'), cwe: ['CWE-1333'], title: 'OpenClaw has ReDoS and regex injection via unescaped Feishu mention metadata in RegExp construction' },
      { cvssVector: V4('VC:N/VI:N/VA:H/SC:N/SI:N/SA:N'), cwe: ['CWE-835', 'CWE-1335'], title: 'ts-asn1-der has Incorrect DER Encoding of Numbers Leading to Denial of Service and Incorrect Value Representation' },
      { ecosystem: 'soldeer', cvssVector: AVAILABILITY, cwe: ['CWE-400'] },
    ]) {
      assert.equal(dosOnly(advisory), undefined, JSON.stringify(advisory))
    }
    assert.equal(dosOnly({ ecosystem: 'npm', cvssVector: AVAILABILITY, cwe: ['CWE-400'] }), true)
    // A rate limit that is not of authentication.
    assert.equal(dosOnly({ cvssVector: AVAILABILITY, cwe: ['CWE-770'], title: 'express-rate-limit: IPv4-mapped IPv6 addresses bypass per-client rate limiting' }), true)
  })

  it("is undefined for an npm advisory known by CWE-400 and that CWE's name alone, as GitHub filed prototype pollution", () => {
    const placeholder = { cvssVector: AVAILABILITY, cwe: ['CWE-400'], title: 'Uncontrolled Resource Consumption in json-bigint' }
    assert.equal(dosOnly({ ecosystem: 'npm', ...placeholder }), undefined)
    assert.equal(dosOnly({ ecosystem: 'npm', ...placeholder, cwe: ['CWE-400', 'CWE-1333'] }), true)
    assert.equal(dosOnly({ ecosystem: 'npm', ...placeholder, title: 'Denial of Service in json-bigint' }), true)
    assert.equal(dosOnly({ ecosystem: 'pypi', ...placeholder }), true)
  })

  it('is undefined where its text names an impact on data, prototype pollution, a 51% attack, a memory fault, a CWE of another impact or brute force, and does not deny it', () => {
    const told = { cvssVector: AVAILABILITY, cwe: ['CWE-400'], title: 'Denial of Service in http-proxy-agent' }
    assert.equal(dosOnly(told), true)
    for (const details of [
      'Versions of `http-proxy-agent` before 2.1.0 are vulnerable to denial of service and uninitialized memory leak when unsanitized options are passed to `Buffer`.',
      'This issue causes a remote Denial of Service, and can lead to Information Disclosure through uncaught exceptions.',
      'An attacker who can influence the cookie name (e.g., via prototype pollution of `xsrfCookieName`) can freeze the tab.',
      'Remote attackers may be able to conduct a 51% attack against the Nervos CKB blockchain by triggering an inability to allocate memory.',
      'Additionally, with the ability to bypass rate limiting, it also allows attackers to more easily execute brute force attacks.',
      'An attacker could split failed hook-auth attempts across both address forms and effectively double the brute-force budget.',
      'By providing some specific integer values (like 0) to the size function, it is possible to obtain a Segmentation fault error, leading to the process crash.',
      'A secondary parser-differential (CWE-436) exists because `tar(1)` truncates the path at the first `NUL`.',
    ]) {
      assert.equal(dosOnly({ ...told, details }), undefined, details)
    }
    for (const details of [
      'No code execution, no data exposure.',
      'There is no confidentiality or integrity impact, and no prototype pollution.',
      'The real impact is resource burn rather than data exposure.',
      // Brute force as what a protection keeps out.
      'The purpose of this parameter is to intentionally slow down the key derivation function in order to make password brute-force and dictionary attacks more expensive.',
      'Because Kirby comes with a built-in brute force protection, the impact is limited to 10 failed logins from each IP address.',
      // A sentence wrapped over lines, its denial on the first.
      'This results in a denial of service. No key material,\nplaintext, or memory corruption occurs.',
      // A CWE of a denial of service.
      '**CWE-400 — Uncontrolled Resource Consumption**',
      // A memory leak of the kind that exhausts it.
      'Calling `fetch(url)` without consuming the body will lead to a memory leak.\n\n```js\nleak(Object.prototype) // pollution?\n```',
    ]) {
      assert.equal(dosOnly({ ...told, details }), true, details)
    }
    // Never false by its text alone.
    assert.equal(dosOnly({ cwe: ['CWE-400'], details: 'Prototype pollution.' }), undefined)
  })

  it("takes RustSec's `denial-of-service` alone for one, and any other category for another impact", () => {
    assert.equal(dosOnly({ categories: ['denial-of-service'] }), true)
    assert.equal(dosOnly({ categories: ['denial-of-service'], title: 'Advisory RUSTSEC-2021-0001' }), true)
    assert.equal(dosOnly({ categories: ['denial-of-service', 'memory-corruption'], cvssVector: AVAILABILITY, cwe: ['CWE-400'] }), false)
    assert.equal(dosOnly({ categories: ['thread-safety'], cvssVector: AVAILABILITY }), false)
    // Its vector, where it disagrees, outweighs it.
    assert.equal(dosOnly({ categories: ['denial-of-service'], cvssVector: V3('C:H/I:H/A:H') }), false)
  })
})

describe('advisories', () => {
  it("stamps npm registry rows, with or without a vector, and leaves one that isn't told unstamped", async () => {
    const row = (id, ghsa, overrides) => ({ id, url: `https://github.com/advisories/GHSA-${ghsa}`, severity: 'high', vulnerable_versions: '<2.0.0', cwe: [], cvss: { score: 0, vectorString: null }, ...overrides })
    globalThis.fetch = () => Promise.resolve(Response.json({
      pkg: [
        row(1, 'aaaa-aaaa-aaaa', { title: 'path-to-regexp outputs backtracking regular expressions', cwe: ['CWE-1333'], cvss: { score: 7.5, vectorString: AVAILABILITY } }),
        // Scored in CVSS 4.0 alone, of which the registry gives no vector.
        row(2, 'bbbb-bbbb-bbbb', { title: 'Regular Expression Denial of Service in pkg', cwe: ['CWE-1333'] }),
        row(3, 'cccc-cccc-cccc', { title: 'Denial of Service in pkg' }),
        row(4, 'dddd-dddd-dddd', { title: 'Prototype Pollution in pkg', cwe: ['CWE-1321'], cvss: { score: 7.5, vectorString: AVAILABILITY } }),
      ],
    }))
    const found = await advisories([{ ecosystem: 'npm', name: 'pkg', versions: ['1.0.0'] }])
    assert.deepEqual(found.map(({ id, dosOnly: told }) => [id, told]), [
      ['GHSA-aaaa-aaaa-aaaa', true],
      ['GHSA-bbbb-bbbb-bbbb', true],
      ['GHSA-cccc-cccc-cccc', undefined],
      ['GHSA-dddd-dddd-dddd', false],
    ])
    assert.ok(!Object.hasOwn(found[2], 'dosOnly'))
  })

  it('with details, leaves unstamped what its text puts in doubt', async () => {
    const VULN = 'https://api.osv.dev/v1/vulns/'
    const text = 'Versions of `http-proxy-agent` before 2.1.0 are vulnerable to denial of service and uninitialized memory leak when unsanitized options are passed to `Buffer`.'
    globalThis.fetch = (url) => (String(url).startsWith(VULN)
      ? Promise.resolve(Response.json({ id: 'GHSA-8w57-jfpm-945m', summary: 'Denial of Service in http-proxy-agent', details: text }))
      : Promise.resolve(Response.json({ 'http-proxy-agent': [{ id: 1, url: 'https://github.com/advisories/GHSA-8w57-jfpm-945m', title: 'Denial of Service in http-proxy-agent', severity: 'high',
        vulnerable_versions: '<2.1.0', cwe: ['CWE-400'], cvss: { score: 0, vectorString: null } }] })))
    const asked = [{ ecosystem: 'npm', name: 'http-proxy-agent', versions: ['2.0.0'] }]
    assert.equal((await advisories(asked))[0].dosOnly, true)
    const [found] = await advisories(asked, { details: true })
    assert.equal(found.details, text)
    assert.ok(!Object.hasOwn(found, 'dosOnly'))
  })

  it("reads RustSec's categories for it and keeps them no further, and stamps neither malware nor RustSec's notices", async () => {
    const BATCH = 'https://api.osv.dev/v1/querybatch'
    const VULN = 'https://api.osv.dev/v1/vulns/'
    const entry = (informational, categories) => [{ package: { name: 'crate', ecosystem: 'crates.io' }, database_specific: { informational, categories } }]
    const records = {
      'RUSTSEC-2026-0001': { id: 'RUSTSEC-2026-0001', summary: 'Parsing a crafted header panics', affected: entry(null, ['denial-of-service']) },
      'RUSTSEC-2026-0002': { id: 'RUSTSEC-2026-0002', summary: 'Data race in a Send impl', affected: entry('unsound', ['memory-corruption', 'thread-safety']) },
      'RUSTSEC-2026-0003': { id: 'RUSTSEC-2026-0003', summary: 'Use-after-free in an iterator', affected: entry(null, ['memory-corruption']) },
      'MAL-2026-0001': { id: 'MAL-2026-0001', summary: 'Malicious code in crate (crates.io)', affected: [{ package: { name: 'crate', ecosystem: 'crates.io' } }] },
    }
    globalThis.fetch = (url, init = {}) => {
      if (String(url) === BATCH) return Promise.resolve(Response.json({ results: JSON.parse(init.body).queries.map(() => ({ vulns: Object.keys(records).map((id) => ({ id, modified: '2026-01-01T00:00:00Z' })) })) }))
      return Promise.resolve(Response.json(records[String(url).slice(VULN.length)]))
    }
    const found = await advisories([{ ecosystem: 'cargo', name: 'crate', versions: ['1.0.0'] }])
    assert.deepEqual(found.map(({ id, dosOnly: told, malware, informational }) => [id, told, malware, informational]).toSorted(), [
      ['MAL-2026-0001', undefined, true, undefined],
      ['RUSTSEC-2026-0001', true, undefined, undefined],
      ['RUSTSEC-2026-0002', undefined, undefined, 'unsound'],
      ['RUSTSEC-2026-0003', false, undefined, undefined],
    ])
    assert.ok(found.every((row) => !Object.hasOwn(row, 'categories') && (row.dosOnly !== undefined || !Object.hasOwn(row, 'dosOnly'))))
  })
})
