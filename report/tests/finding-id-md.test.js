// Finding ids for Claude Security (markdown) imports — the uuid every
// piece of stored triage hangs off (markers, buckets, comments, fixes).
//
// `report/src/parse-md-id.js` derives that fingerprint from its own frozen
// parse of the block, so the RENDERED description is free to change
// without re-keying what a user has triaged. The uuids below are golden
// values (captured from v1.0.0-alpha.10), not something to regenerate
// when a test fails: a failure here means the ids in users' browsers no
// longer match the ones the app derives.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { deriveFindingId } from '../index.js'
import { parseMarkdownFindings } from '../src/parse-md.js'

// The `## Location` shape: bold inside the prose, and a second finding
// carrying no location at all (fingerprinted by file / line —
// 'unknown' / '?').
const LEGACY_REPORT = [
  '# Unsafe deserialization',
  '',
  '## Details',
  'The loader **trusts** input from `config.yml`.',
  '',
  '## Location',
  '[src/load.ts:42](https://github.com/o/r/blob/abc/src/load.ts#L42)',
  '',
  '## Impact',
  'RCE.',
  '',
  '## Reproduction steps',
  'Feed it a crafted file.',
  '',
  '## Recommended fix',
  'Use a safe loader.',
  '',
  '---',
  '**Severity:** critical',
  '**Status:** Open',
  '**Category:** Security',
  '**Repository:** o/r',
  '',
  '# Second finding, no location section',
  '',
  '## Details',
  'Something else.',
  '',
  '---',
  '**Severity:** low',
].join('\n')

const LEGACY_IDS = [
  '9506b995-d8f2-4858-89a3-d51424a50696',
  'a29598b6-024e-49ca-9166-1cacffed2b1a',
]

const findingsOf = (md) => parseMarkdownFindings(md).findings
const idsOf = (md) => Promise.all(findingsOf(md).map((f) => deriveFindingId(f)))

describe('markdown finding ids — the frozen fingerprint', () => {
  it('derives the golden ids', async () => {
    assert.deepEqual(await idsOf(LEGACY_REPORT), LEGACY_IDS)
  })

  it('keys a located finding off the location, an unlocated one off file / line', () => {
    assert.deepEqual(findingsOf(LEGACY_REPORT).map((f) => f._idBasis), [
      {
        severity: 'critical',
        description: 'Unsafe deserialization\n\nThe loader trusts input from `config.yml`.\n\nImpact: RCE.\n\nReproduction: Feed it a crafted file.',
        location: 'https://github.com/o/r/blob/abc/src/load.ts#L42',
      },
      {
        severity: 'low',
        description: 'Second finding, no location section\n\nSomething else.',
        file: 'unknown',
        line: '?',
      },
    ])
  })

  it('fingerprints that description, not the rendered one', async () => {
    const [f] = findingsOf(LEGACY_REPORT)
    // What the card renders today: bold section labels, the report's own
    // emphasis kept. What the id is keyed by: neither.
    assert.match(f.description, /\*\*Impact:\*\* RCE\./u)
    assert.match(f.description, /\*\*trusts\*\*/u)
    // Stand-in for the next rendering change — sections reordered, a
    // label renamed, prose lifted into a field of its own.
    f.description = 'Something a future renderer produced'
    f.recommendation = 'and a different recommendation'
    assert.equal(await deriveFindingId(f), LEGACY_IDS[0])
  })
})

// `## Evidence` is outside the fingerprint's subset of the format, so a
// finding whose only cited site is an evidence row keys off a
// description with no evidence in it, by file 'unknown' / line '?'.
// Evidence data staying out of the hash is the deliberate trade: an id
// that leaves something out is recoverable, an id that moves is not.
describe('markdown finding ids — the `## Evidence` shape', () => {
  const evidenceReport = (ref, note) => [
    '# Prototype pollution in the config merge',
    '',
    '## Details',
    'The loader trusts input.',
    '',
    '## Evidence',
    `1. ${ref}`,
    `   ${note}`,
    '',
    '## Impact',
    'RCE.',
    '',
    '---',
    '**Severity:** critical',
  ].join('\n')

  const LINKED = evidenceReport('[src/a.ts:10](https://example.com/a.ts#L10)', 'The merge loop.')

  // Golden value, captured from v1.0.0-alpha.10.
  const ALPHA_10_ID = '889344d7-2fa6-4482-8506-c540556a1e10'

  it('derives the golden id, evidence excluded, and keeps it when the evidence rows change', async () => {
    assert.deepEqual(await idsOf(LINKED), [ALPHA_10_ID])
    const changed = evidenceReport('[src/b.ts:20](https://example.com/b.ts#L20)', 'A different note.')
    assert.deepEqual(await idsOf(changed), [ALPHA_10_ID])
  })

  it('keys by file `unknown` / line `?`, over a description with no evidence', () => {
    const [f] = findingsOf(LINKED)
    assert.deepEqual(f._idBasis, {
      severity: 'critical',
      description: 'Prototype pollution in the config merge\n\nThe loader trusts input.\n\nImpact: RCE.',
      file: 'unknown',
      line: '?',
    })
    // …while the finding itself resolves the evidence row perfectly well.
    assert.equal(f.file, 'src/a.ts')
    assert.equal(f.location, 'https://example.com/a.ts#L10')
  })
})

// The breadth pin: one document per shape the parser meets, each with
// its golden uuid (captured from v1.0.0-alpha.10). Regenerating a value
// here because a test went red is the one thing this file exists to
// stop — a changed uuid means every marker, bucket, comment and fix a
// user stored against that finding has been orphaned.
const ALPHA_10_GOLDEN = [
  ["location, linked", "# T\n\n## Details\nD **bold**.\n\n## Location\n[src/a.ts:42](https://e.com/a.ts#L42)\n\n## Impact\nI.\n\n---\n**Severity:** high",
    ["1727e7c7-d672-4074-838f-46cc4c1b98c4"]],
  ["location, plain text", "# T\n\n## Location\nsrc/a.ts:42\n\n---\n**Severity:** low",
    ["9fa72e7f-0cf6-469e-b174-e8cd1eac85f5"]],
  ["location, backticked", "# T\n\n## Location\n[`src/a.ts:42`](https://e.com/a.ts)\n\n---\n**Severity:** low",
    ["44e18a79-88c0-4c08-acfc-b6c60aa9c8ed"]],
  ["location, escaped path", "# T\n\n## Location\n[a/b/\\_c\\_c/i.js:1](https://e.com/i.js#L1)\n\n---\n**Severity:** medium",
    ["07c25115-f481-4bad-9847-cae38fab9215"]],
  ["location, range", "# T\n\n## Location\n[src/a.ts:10–20](https://e.com/a.ts#L10-L20)\n\n---\n**Severity:** medium",
    ["bebfed90-182b-4529-ac2f-bb65af378049"]],
  ["no location at all", "# T\n\n## Details\nJust prose.\n\n---\n**Severity:** bug",
    ["027a023b-7cd9-43d1-abab-f74de8aaaa49"]],
  ["evidence, linked rows", "# T\n\n## Details\nD.\n\n## Evidence\n1. [src/a.ts:10](https://e.com/a.ts#L10)\n   note a\n2. [src/b.ts:20](https://e.com/b.ts#L20)\n   note b\n\n## Impact\nI.\n\n---\n**Severity:** critical",
    ["9948df4a-b290-4bf8-89dc-41b3c30a8b46"]],
  ["evidence, unlinked row", "# T\n\n## Evidence\n1. src/a.ts:10\n   note\n\n---\n**Severity:** high",
    ["eeaa24fd-b835-4d44-ad9b-fd00ee155924"]],
  ["evidence + location", "# T\n\n## Location\n[src/loc.ts:5](https://e.com/loc.ts#L5)\n\n## Evidence\n1. [src/ev.ts:10](https://e.com/ev.ts#L10)\n\n---\n**Severity:** high",
    ["3aa0baaf-22b5-4309-8ec5-05e7428c9717"]],
  ["evidence, prose only", "# T\n\n## Evidence\nNothing citable.\nOnly prose.\n\n---\n**Severity:** low",
    ["50fe443c-3ccd-49a8-b262-a493cb86461b"]],
  ["all sections + repro", "# T\n\n## Details\nD.\n\n## Location\n[a.ts:1](https://e.com/a.ts#L1)\n\n## Impact\nI.\n\n## Reproduction steps\nR.\n\n## Recommended fix\nF.\n\n---\n**Severity:** critical\n**Repository:** o/r\n**Branch:** main",
    ["349a9342-61d8-450f-aa0f-21e59986011f"]],
  ["two findings, one doc", "# A\n\n## Location\n[a.ts:1](https://e.com/a.ts#L1)\n\n---\n**Severity:** high\n\n# B\n\n## Location\n[b.ts:2](https://e.com/b.ts#L2)\n\n---\n**Severity:** low",
    ["ab8ef4a8-d80d-4a51-b87a-44e2b363eeb9","b4a0bbc7-acdd-47b1-b65b-5ceae738c9a6"]],
  ["crlf + no severity", "# T\r\n\r\n## Details\r\nD.\r\n\r\n## Location\r\n[a.ts:1](https://e.com/a.ts#L1)\r\n\r\n---\r\n**Status:** Open\r\n",
    ["bba7a8a4-e0e2-474d-9a2f-b60562385868"]],
]

describe('markdown finding ids — the golden table', () => {
  for (const [shape, doc, ids] of ALPHA_10_GOLDEN) {
    it(`keys ${shape} to its golden id`, async () => {
      assert.deepEqual(await idsOf(doc), ids)
    })
  }
})

// The documents the bracket fix was about, pinned by id.
//
// A path like `app/(main)/[id]/index.ts` used to defeat parse-md.js's
// link reader outright: `file` came back as the whole `[…](…)` text,
// `line` as `?`, and an evidence row carried no url. Those findings
// are in users' workspaces with triage hanging off them, so fixing
// what the card SHOWS must not move what the triage is keyed by.
//
// It doesn't, and not by luck: the fingerprint is parse-md-id.js's own
// parse, which is frozen — it reads these documents with exactly the
// same blindness, and keeping that is the point. The uuids below were
// captured from the parser BEFORE the fix, against the two shapes that
// key differently: a `## Location` finding keys off the location (here
// the raw `[…](…)` text, as the frozen parse left it), and an
// evidence-only finding keys off file 'unknown' / line '?', since
// `## Evidence` is outside the frozen subset.
describe('markdown finding ids — a path with brackets and parens', () => {
  const REF = '[a/b/src/app/(main)/c/[id]/index.ts:123–124](https://github.com/org/repo/blob/master/a/b/c/app/%28main%29/c/%5Bid%5D/index.ts#L123-L124)'
  const document = (...sections) => [
    '# Unvalidated id reaches the query',
    '',
    '## Details',
    'The route handler passes the dynamic segment straight through.',
    '',
    ...sections,
    '',
    '---',
    '**Severity:** high',
    '**Status:** Open',
    '**Category:** Security',
    '**Repository:** org/repo',
  ].join('\n')

  // Each with what the fingerprint holds for it — the values the golden
  // uuid is the hash of. Neither moved when the reader learnt to read the
  // link, because neither comes from that reader. The finding itself
  // carries the path, the line and the url the document cited
  // (parse-md.test.js); that is the half that was allowed to move.
  it('keys the `## Location` shape off the raw link text, as the frozen parse left it', async () => {
    const md = document('## Location', REF, '', '## Impact', 'Any caller can read another tenant’s row.')
    assert.deepEqual(await idsOf(md), ['208fc943-543f-492c-8911-880ca0a4439d'])
    assert.equal(findingsOf(md)[0]._idBasis.location, REF)
  })

  it('keys the `## Evidence` shape off no path at all', async () => {
    const md = document('## Evidence', `1. ${REF}`, '   The segment is read here.', `2. ${REF}`, '   And spliced into the query here.')
    assert.deepEqual(await idsOf(md), ['01aa90ee-00c7-45aa-84e9-ced5ba52c00b'])
    const [{ _idBasis: { file, line } }] = findingsOf(md)
    assert.deepEqual({ file, line }, { file: 'unknown', line: '?' })
  })
})

// The reproduction shapes the parser now reads, pinned by id.
//
// A report that writes its whole sequence as one run-in item, and one
// that writes a single step as a one-item list, both reach the card as
// steps a reader can follow. The uuids below were captured from the
// parser BEFORE that reading existed, and the triage they key stays
// where it is — which is not luck: the fingerprint is parse-md-id.js's
// own parse of the raw block, and it reads `Reproduction:` exactly as
// the report wrote it.
describe('markdown finding ids — a run-in reproduction list', () => {
  const REPORT = [
    '# Worker restart replays the queue',
    '',
    '## Details',
    'The queue is drained before the lock is taken.',
    '',
    '## Location',
    '[src/queue.ts:88](https://github.com/o/r/blob/abc/src/queue.ts#L88)',
    '',
    '## Reproduction steps',
    '1. 1) Enqueue a job 2) Restart the worker 3) Watch it run twice',
    '',
    '## Recommended fix',
    'Take the lock first.',
    '',
    '---',
    '**Severity:** high',
    '**Repository:** o/r',
    '',
    '# Single step, written as a list',
    '',
    '## Details',
    'One step is enough to see it.',
    '',
    '## Reproduction steps',
    '1. Open the report with no session cookie.',
    '',
    '---',
    '**Severity:** medium',
  ].join('\n')

  const BEFORE_THE_READING = [
    '57da92f9-a851-46a5-a0bb-922e95fbb74e',
    'ebe8f781-f1ca-4ccd-b256-7f9f9663812f',
  ]

  it('derives the golden ids', async () => {
    assert.deepEqual(await idsOf(REPORT), BEFORE_THE_READING)
  })

  it('keys off the section as the report wrote it, not as the card reads it', () => {
    const [runIn, single] = findingsOf(REPORT)
    assert.equal(runIn.reproduction, '1. Enqueue a job\n2. Restart the worker\n3. Watch it run twice')
    assert.match(
      runIn._idBasis.description,
      /Reproduction: 1\. 1\) Enqueue a job 2\) Restart the worker 3\) Watch it run twice$/u,
    )
    assert.equal(single.reproduction, 'Open the report with no session cookie.')
    assert.match(single._idBasis.description, /Reproduction: 1\. Open the report with no session cookie\.$/u)
  })
})

// A `# ` line inside fenced code — a shell or Python comment — used to
// end the finding there and open a fabricated one under the comment's
// text. The split reads fences now; the ids of the real findings do not
// move. Golden values, captured from the fence-blind parser before that
// change: the finding it cut short, and the one after it.
describe('markdown finding ids — a `# ` line in fenced code', () => {
  const FENCED_REPORT = [
    '# SQL injection in search',
    '',
    '## Details',
    'The query is built by concatenation.',
    '',
    '## Reproduction steps',
    '```sh',
    '# start the server',
    'npm start',
    '```',
    '',
    '---',
    '**Severity:** high',
    '**Status:** Open',
    '**Repository:** acme/app',
    '',
    '# Second finding',
    '',
    '## Details',
    'Plain.',
    '',
    '---',
    '**Severity:** low',
  ].join('\n')

  const FENCE_BLIND_IDS = [
    '94571df6-8414-45bd-a79a-c4fa09f81b60',
    '25610890-0a2c-440c-bc05-f49fecb83a94',
  ]

  it('derives the ids the fence-blind split gave the real findings', async () => {
    assert.deepEqual(await idsOf(FENCED_REPORT), FENCE_BLIND_IDS)
  })

  // The title line is never a cut: the fence-blind split never cut a
  // heading's own text, even one that opens on `# ` again.
  it('keeps the id of a finding whose title opens on `# `', async () => {
    const md = ['# # Title', '', '## Details', '**Bold** detail.', '', '```sh', '# comment', '```', '', '---', '**Severity:** high'].join('\n')
    assert.deepEqual(await idsOf(md), ['32d366c7-6cef-4dbc-af04-7f8a64683b3a'])
  })
})
