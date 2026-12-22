import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import { advisories } from '../advisories.js'
import { dosOnly, vectorStatedIn } from '../src/advisories/dos-only.js'

const realFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = realFetch
})

const V3 = (impact) => `CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/${impact}`
const AVAILABILITY = V3('C:N/I:N/A:H')
const V4 = (impact) => `CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/${impact}`

// That `dosOnly` tells each the same, naming the one it doesn't.
function tells(expected, cases) {
  for (const advisory of cases) assert.equal(dosOnly(advisory), expected, JSON.stringify(advisory))
}

describe('dosOnly', () => {
  it('is true where two of an availability-only vector, a CWE of a denial of service and a title saying so agree', () => {
    tells(true, [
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
    ])
  })

  it('is undefined where only one of them tells, a title least of all', () => {
    tells(undefined, [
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
    ])
  })

  it('is false where its vector or its title names another impact, whatever else says otherwise', () => {
    tells(false, [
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
    ])
  })

  it('takes a CWE of another impact for one where nothing says it is a denial of service, and is undefined where something does', () => {
    tells(false, [{ cwe: ['CWE-79', 'CWE-20'], title: 'No charset' }, { cwe: ['CWE-1321'], title: 'Advisory GHSA-aaaa-aaaa-aaaa' }])
    tells(undefined, [
      // The CWE names the means, the vector and title the impact.
      { cvssVector: AVAILABILITY, cwe: ['CWE-400', 'CWE-502'], title: 'Denial of Service Vulnerability in React Server Components' },
      { cvssVector: AVAILABILITY, cwe: ['CWE-1321', 'CWE-754'], title: 'Axios is Vulnerable to Denial of Service via __proto__ Key in mergeConfig' },
      { cvssVector: AVAILABILITY, cwe: ['CWE-306', 'CWE-400'] },
      { cwe: ['CWE-787'], title: 'Denial of Service in a parser' },
    ])
  })

  it('is undefined where a crash may be more: a memory fault, a contract or chain, a limit on guesses, a Solidity package', () => {
    tells(undefined, [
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
    ])
    tells(true, [
      { ecosystem: 'npm', cvssVector: AVAILABILITY, cwe: ['CWE-400'] },
      // A rate limit that is not of authentication.
      { cvssVector: AVAILABILITY, cwe: ['CWE-770'], title: 'express-rate-limit: IPv4-mapped IPv6 addresses bypass per-client rate limiting' },
    ])
  })

  it('takes a NULL dereference on npm for a TypeError, unless its title or text tells native code', () => {
    const qs = { cvssVector: V3('C:N/I:N/A:L'), cwe: ['CWE-476'], title: 'qs has a remotely triggerable DoS: qs.stringify crashes with TypeError on null/undefined entries' }
    tells(true, [{ ecosystem: 'npm', ...qs }, { ecosystem: 'npm', ...qs, details: 'The process throws a TypeError and exits.' }])
    tells(undefined, [
      qs,
      { ecosystem: 'PyPI', ...qs },
      { ecosystem: 'npm', ...qs, details: 'The native addon dereferences a NULL pointer, which ends in a segfault.' },
      { ecosystem: 'npm', cvssVector: AVAILABILITY, cwe: ['CWE-476'], title: 'Muhammara has a NULL pointer dereference in LZWDecode filter, a DoS' },
      { ecosystem: 'npm', cvssVector: AVAILABILITY, cwe: ['CWE-476', 'CWE-690'], title: 'Denial of Service in PDFDocumentHandler.cpp' },
    ])
  })

  it("is undefined for an npm advisory known by CWE-400 and that CWE's name alone, as GitHub filed prototype pollution", () => {
    const placeholder = { ecosystem: 'npm', cvssVector: AVAILABILITY, cwe: ['CWE-400'], title: 'Uncontrolled Resource Consumption in json-bigint' }
    tells(undefined, [placeholder])
    tells(true, [
      { ...placeholder, cwe: ['CWE-400', 'CWE-1333'] },
      { ...placeholder, title: 'Denial of Service in json-bigint' },
      { ...placeholder, ecosystem: 'pypi' },
    ])
  })

  it('takes an npm CWE-400 placeholder for a DoS where its text names one, and no pollution, contract or chain', () => {
    const placeholder = { ecosystem: 'npm', cvssVector: AVAILABILITY, cwe: ['CWE-400'], title: 'Uncontrolled Resource Consumption in trim-newlines' }
    tells(true, [{ ...placeholder, details: 'trim-newlines is vulnerable to Regular Expression Denial of Service (ReDoS) via the end() method.' }])
    tells(undefined, [
      { ...placeholder, details: 'Prototype pollution in json-bigint may lead to a denial-of-service (DoS) attack.' },
      { ...placeholder, details: 'Looping over every holder lets anyone exhaust the gas of a transfer: a denial of service of the contract.' },
      { ...placeholder, details: 'This is not a denial of service: memory grows only with the input.' },
      { ...placeholder, details: 'Memory grows with the input.' },
    ])
  })

  it('on npm, counts a crash or a mishandled exception, which elsewhere may be a memory fault', () => {
    const crash = { cvssVector: AVAILABILITY, cwe: ['CWE-20'], title: 'Invalid push request payload crashes Parse Server' }
    const mishandled = { cvssVector: AVAILABILITY, cwe: ['CWE-755'], title: 'Improper exception handling in Aedes' }
    const uncaught = { cvssVector: AVAILABILITY, cwe: ['CWE-754'], title: 'Uncaught Exception in mercurius' }
    const exit = { cwe: ['CWE-703'], title: 'Malformed input terminates the process in http-proxy' }
    const lost = { cvssVector: AVAILABILITY, title: 'Apache SkyWalking NodeJS Agent can lose availability if header includes illegal SkyWalking header' }
    tells(true, [crash, mishandled, uncaught, exit, lost].map((advisory) => ({ ecosystem: 'npm', ...advisory })))
    // Availability alone says nothing: matrix-js-sdk's beacon events also corrupt the data it presents.
    const issues = { ecosystem: 'npm', cvssVector: V3('C:N/I:N/A:L'), cwe: ['CWE-20'], title: 'Improper beacon events in matrix-js-sdk can result in availability issues' }
    tells(undefined, [issues, { ...issues, title: 'Beacon events crash matrix-js-sdk', details: 'It can appear to operate normally but be excluding or corrupting runtime data presented to the consumer.' }])
    tells(undefined, [crash, mishandled, uncaught, exit].flatMap((advisory) => [advisory, { ecosystem: 'PyPI', ...advisory }, { ecosystem: 'crates.io', ...advisory }]))
    // Still in doubt where its title or text tells a memory fault.
    tells(undefined, [
      { ecosystem: 'npm', ...crash, title: 'Heap overflow crashes Parse Server' },
      { ecosystem: 'npm', ...crash, details: 'The native addon then ends in a segfault.' },
    ])
  })

  it('counts a hang, stall, freeze or soft lock in any ecosystem, not `Object.freeze`', () => {
    tells(true, [
      { ecosystem: 'PyPI', cvssVector: AVAILABILITY, title: 'Open WebUI: Any authenticated user can hang the server via a cyclic chat message history' },
      { ecosystem: 'crates.io', cvssVector: V4('VC:N/VI:N/VA:L/SC:N/SI:N/SA:N'), title: 'Lists of zero-sized types consume no hostcall fuel; guest can stall host' },
      { ecosystem: 'npm', cvssVector: AVAILABILITY, title: 'matrix-js-sdk will freeze when a user sets a room with itself as its predecessor' },
      { ecosystem: 'npm', cvssVector: AVAILABILITY, title: 'Directus is soft-locked by providing a string value to random string util' },
    ])
    tells(undefined, [{ ecosystem: 'npm', cvssVector: AVAILABILITY, title: 'vm2: vm.freeze()/vm.readonly() bypass via accessor descriptor' }])
  })

  it('is undefined where its text names an impact on data, prototype pollution, a 51% attack, a memory fault, a CWE of another impact or brute force, and does not deny it', () => {
    const told = { cvssVector: AVAILABILITY, cwe: ['CWE-400'], title: 'Denial of Service in http-proxy-agent' }
    tells(true, [told])
    tells(undefined, [
      'Versions of `http-proxy-agent` before 2.1.0 are vulnerable to denial of service and uninitialized memory leak when unsanitized options are passed to `Buffer`.',
      'This issue causes a remote Denial of Service, and can lead to Information Disclosure through uncaught exceptions.',
      'An attacker who can influence the cookie name (e.g., via prototype pollution of `xsrfCookieName`) can freeze the tab.',
      'Remote attackers may be able to conduct a 51% attack against the Nervos CKB blockchain by triggering an inability to allocate memory.',
      'Additionally, with the ability to bypass rate limiting, it also allows attackers to more easily execute brute force attacks.',
      'An attacker could split failed hook-auth attempts across both address forms and effectively double the brute-force budget.',
      'By providing some specific integer values (like 0) to the size function, it is possible to obtain a Segmentation fault error, leading to the process crash.',
      'A secondary parser-differential (CWE-436) exists because `tar(1)` truncates the path at the first `NUL`.',
      // A denial of something else.
      'An unauthenticated attacker can trigger memory corruption without user interaction.',
      'Not only denial of service but also information disclosure is possible.',
      'There is no authentication, and the parser leaks uninitialized memory.',
      'An attacker with no privileges can read uninitialized memory.',
      'Memory corruption that does not need authentication follows.',
      // Memory corruption, code execution, and brute force past a protection.
      'The problem causes a denial of service and a buffer overflow.',
      'A crafted length leads to an out-of-bounds write.',
      'The vulnerability allows arbitrary code execution.',
      'An attacker can execute arbitrary commands, leading to RCE.',
      'The bypass allows brute force attacks against password-protected accounts.',
      'Bypassing the brute force protection allows unlimited guesses.',
      'By abusing insufficient brute-forcing defenses in the token exchange protocol, an attacker could disrupt transactions.',
    ].map((details) => ({ ...told, details })))
    tells(true, [
      'No code execution, no data exposure.',
      'There is no confidentiality or integrity impact, and no prototype pollution.',
      'The real impact is resource burn rather than data exposure.',
      'Memory corruption is not possible, as the crate forbids `unsafe` code.',
      'Memory corruption and code execution were not demonstrated.',
      'This is limited to a denial-of-service and cannot lead to memory corruption.',
      'This is distinct from `GHSA-45rm-2893-5f49` (prototype property leak, CWE-200).',
      '- NOT claimed: exponential blowup, memory corruption, or code execution.',
      'The issue is not known to allow code execution by itself.',
      'The issue does not expose stored data, modify existing events, or allow code execution.',
      'Restrict the ability of untrusted users to execute arbitrary queries.',
      'No memory unsafety: safe Rust turns the out-of-bounds read into a bounds-checked panic.',
      'No buffer overflow occurs.',
      // GitHub's advisory template, left in.
      '_Short summary of the problem. For example: An unsafe deserialization vulnerability allows any unauthenticated user to execute arbitrary code on the server._',
      'This is not the same issue as the JSONC comment re-scan advisory (GHSA-hqr4-qq8f-hg3x) or the Assembler prototype pollution advisory (GHSA-mjw6-4jj6-33hc).',
      // Brute force as what a protection keeps out.
      'The purpose of this parameter is to intentionally slow down the key derivation function in order to make password brute-force and dictionary attacks more expensive.',
      'Because Kirby comes with a built-in brute force protection, the impact is limited to 10 failed logins from each IP address.',
      'Brute-force protection per account is preserved.',
      // A sentence wrapped over lines, its denial on the first.
      'This results in a denial of service. No key material,\nplaintext, or memory corruption occurs.',
      // A CWE of a denial of service.
      '**CWE-400 — Uncontrolled Resource Consumption**',
      // A memory leak of the kind that exhausts it.
      'Calling `fetch(url)` without consuming the body will lead to a memory leak.\n\n```js\nleak(Object.prototype) // pollution?\n```',
    ].map((details) => ({ ...told, details })))
    // Never false by its text alone.
    tells(undefined, [{ cwe: ['CWE-400'], details: 'Prototype pollution.' }])
  })

  it('reads a long text in time of its length, whatever its author wrote', () => {
    const told = { cvssVector: AVAILABILITY, cwe: ['CWE-400'], title: 'Denial of Service in pkg' }
    const start = performance.now()
    tells(true, ['no pollution ', 'no CWE-79 ', 'memory corruption was not '].map((denied) => ({ ...told, details: denied.repeat(800) })))
    // A denial sought in all the text before each match took seconds.
    assert.ok(performance.now() - start < 1000)
  })

  it("takes RustSec's `denial-of-service` alone for one, and any other category for another impact", () => {
    tells(true, [{ categories: ['denial-of-service'] }, { categories: ['denial-of-service'], title: 'Advisory RUSTSEC-2021-0001' }])
    tells(false, [
      { categories: ['denial-of-service', 'memory-corruption'], cvssVector: AVAILABILITY, cwe: ['CWE-400'] },
      { categories: ['thread-safety'], cvssVector: AVAILABILITY },
      // Its vector, where it disagrees, outweighs it.
      { categories: ['denial-of-service'], cvssVector: V3('C:H/I:H/A:H') },
    ])
  })

  it('takes the vector its text states where it has none of its own', () => {
    const title = 'Denial of Service via Unbounded Array Index in multipart/form-data Field Names'
    tells(true, [{ statedVector: AVAILABILITY, title }, { statedVector: V4('VC:N/VI:N/VA:H/SC:N/SI:N/SA:N'), cwe: ['CWE-770'] }])
    tells(false, [{ statedVector: V3('C:N/I:H/A:H'), cwe: ['CWE-20'] }, { cvssVector: V3('C:H/I:N/A:N'), statedVector: AVAILABILITY, title }])
    tells(undefined, [{ title }])
  })

  it('reads one 3.x vector from a text, else one 4.0', () => {
    const v4 = V4('VC:N/VI:N/VA:H/SC:N/SI:N/SA:N')
    for (const [text, vector] of [
      [`**CVSS**: 7.5. ${AVAILABILITY}`, AVAILABILITY],
      [`Scored \`${AVAILABILITY}\` (and ${AVAILABILITY} again).`, AVAILABILITY],
      [`CVSS v4: ${v4}\nCVSS v3.1: ${AVAILABILITY}`, AVAILABILITY],
      [`Was ${V3('C:H/I:H/A:H')}, now ${AVAILABILITY}. In 4.0, ${v4}.`, v4],
      [`Was ${V3('C:H/I:H/A:H')}, now ${AVAILABILITY}.`, undefined],
      ['CVSS: 7.5 (High)', undefined],
      ['CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H/A:H', undefined],
      [undefined, undefined],
    ]) {
      assert.equal(vectorStatedIn(text), vector, text)
    }
  })

  it('is undefined for a RustSec notice, no vulnerability', () => {
    tells(undefined, [
      { informational: 'unsound', categories: ['memory-corruption'] },
      { informational: 'unmaintained', cvssVector: AVAILABILITY, cwe: ['CWE-400'] },
    ])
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
})
