// Finding ids for Piolium imports — the uuid every piece of stored
// triage hangs off.
//
// `report/src/parse-piolium-id.js` derives that fingerprint from its own
// frozen reading of the finding's reference, so what the CARD shows as a
// file, a line and a link is free to improve without re-keying what a
// user has triaged. The uuids below are golden values, captured from the
// parser before that reading was fixed — not something to regenerate
// when a test fails: a failure here means the ids in users' browsers no
// longer match the ones the app derives.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { deriveFindingId } from '../index.js'
import { parsePioliumFindings } from '../src/parse-piolium.js'

const report = (location) => [
  '# Security Audit Report: example-project',
  '',
  '**Target:** acme/app',
  '**Commit audited:** deadbeef',
  '',
  '## Summary of Findings',
  '',
  '| ID | Title | Severity | PoC Status | Parent |',
  '|----|-------|----------|------------|--------|',
  '| [H1] | Unvalidated id reaches the query | HIGH | blocked | -- |',
  '',
  '## Technical Findings Detail',
  '',
  '### [H1] Unvalidated id reaches the query',
  '',
  `**Location:** ${location}`,
  '**Root Cause:** The route handler trusts the segment.',
  '',
].join('\n')

const first = (location) => parsePioliumFindings(report(location)).findings[0]

// The four readings a reference can get, what each one's id was before
// the link reading could see a bracket, and what of the reference that
// id is the hash of.
const GOLDEN = [
  ['a plain path',
    '[`src/load.ts:42`](https://github.com/acme/app/blob/abc/src/load.ts#L42)',
    'efe26530-1961-4413-bb9f-5723e6d9efe1',
    { location: 'https://github.com/acme/app/blob/abc/src/load.ts#L42' }],
  // No link was found in it then. The whole markdown was the file name —
  // de-backticked, since the old reading fell through to "first whitespace
  // token of the de-backticked text" when its link expression matched
  // nothing.
  ['a Next.js route group',
    '[`app/(main)/[id]/page.ts:12`](https://github.com/acme/app/blob/abc/app/%28main%29/%5Bid%5D/page.ts#L12)',
    '944a5664-d958-4808-bc1b-9a1ee591f0f2',
    { file: '[app/(main)/[id]/page.ts:12](https://github.com/acme/app/blob/abc/app/%28main%29/%5Bid%5D/page.ts#L12)', line: '?' }],
  // Nor in this one, but its backticked path was read.
  ['a dynamic segment',
    '[`src/[id]/route.ts:7`](https://github.com/acme/app/blob/abc/src/%5Bid%5D/route.ts#L7)',
    'cb732d74-98b2-4f9c-8d7a-fb632dae5a37',
    { file: 'src/[id]/route.ts', line: '7' }],
  // The url as the old expression cut it.
  ['a url whose parens were never encoded',
    '[`src/x.ts:3`](https://github.com/acme/app/blob/abc/app/(main)/x.ts#L3)',
    '761f8e4d-1bfc-4df7-8807-cbe17024d6fc',
    { location: 'https://github.com/acme/app/blob/abc/app/(main' }],
]

// What every one of them is hashed with.
const BASIS = {
  severity: 'high',
  description: 'Unvalidated id reaches the query\n\n**Root Cause:** The route handler trusts the segment.',
}

// Three of the four ids keyed off a reading that was WRONG — the whole
// `[…](…)` text as a file name, no link at all, a url cut short at a
// paren — and they keep doing so, because an id that is wrong about a
// path is recoverable and an id that moves is not. The finding itself
// carries what the document cited (parse-piolium.test.js).
describe('piolium finding ids — the frozen fingerprint', () => {
  for (const [name, location, id, reference] of GOLDEN) {
    it(`derives the golden id for ${name}, off the reference as it was read then`, async () => {
      const f = first(location)
      assert.equal(await deriveFindingId(f), id)
      assert.deepEqual(f._idBasis, { ...BASIS, ...reference })
    })
  }

  const table = (...rows) => ['# Security Audit Report: x', '## Summary of Findings', '| ID | Title | Severity | Location |', '|---|---|---|---|', ...rows, ''].join('\n')
  const block = (...body) => ['# Security Audit Report: x', '## Technical Findings Detail', '### [M1] Title', '', ...body].join('\n')
  const at = { file: 'src/a.js', line: '3', severity: 'medium' }
  for (const [name, md, id, fields] of [
    ['a pipe behind one backslash or two', table('| [M1] | Bits `A \\| B` or `C \\\\| D` | HIGH | src/a.js:3 |'),
      'b16f2ada-d732-4bad-8347-c3c7f36872be', { ...at, severity: 'high', description: 'Bits `A | B` or `C \\| D`' }],
    ['an id in emphasis', `${table('| **M1** | Title | HIGH | |')}${block('**File:** src/a.js:3')}`,
      'df1ea761-bf36-492c-9fab-ef88d52882eb', { ...at, severity: 'high', description: 'Title' }],
    ['a location from a second table', `${table('| [M1] | Title | LOW | |')}## Findings by Severity\n### High\n| ID | Location |\n|---|---|\n| [M1] | src/a.js:3 |`,
      'b3c3d180-41a8-49f2-a8e8-ac1d4339ffb8', { ...at, severity: 'low', description: 'Title' }],
    ['a label after inline code, not one in a fence', block('```x``` is called.', '', '````md', '```', '**Severity:** HIGH', '```', '````', '', '**File:** src/a.js:3'),
      '3fcb31ec-f8c5-4d42-a8f0-2ee55c62c0d9', { ...at, description: 'Title\n\n```x``` is called.\n\n````md\n```\n**Severity:** HIGH\n```\n````' }],
    ['a snippet under its label', block('**File:** src/a.js:3', '**Steps:**', '```sh', 'curl /a', '```'),
      'e557b463-907b-451c-a049-9e5eb6c3c414', { ...at, description: 'Title\n\n**Steps:**\n```sh\ncurl /a\n```' }],
  ]) {
    it(`reads ${name}, and keeps the id from when it did not`, async () => {
      const { findings: [{ _idBasis, ...f }, ...rest] } = parsePioliumFindings(md)
      assert.deepEqual([f, ...rest], [fields])
      assert.equal(await deriveFindingId({ _idBasis }), id)
    })
  }

  it('stamps a basis on a finding with no reference, and on one whose reference is not a link', () => {
    assert.deepEqual(first('')._idBasis, { ...BASIS, location: 'piolium:H1' })
    assert.deepEqual(first('src/bare.ts:9')._idBasis, { ...BASIS, file: 'src/bare.ts', line: '9' })
  })
})
