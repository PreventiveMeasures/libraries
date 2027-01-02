// Piolium markdown findings parser — `report/src/parse-piolium.js`. Pure
// function; covers the format guard, the pentest-template layout
// (`## Technical Findings Detail` → `### [ID] Title`), the mode
// pipelines' `## Findings by Severity` layout (severity groups holding
// `#### ` blocks / tables / link lists), severity precedence (bullet →
// index row → group → id prefix), `Key Code Reference` file/line
// extraction, the `#### Variants` sub-table, the `## Summary of
// Findings` fallback, fenced-code-block handling, repeated sections,
// and the sections that must NOT become findings.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { parsePioliumFindings } from '../src/parse-piolium.js'

// What a report reads as, but for what its ids are hashed from
// (finding-id-piolium.test.js).
function read(md) {
  const data = parsePioliumFindings(md)
  for (const f of data.findings) delete f._idBasis
  return data
}

// Minimal but realistic report: the H1 + prose sections piolium's
// assembler always writes, an index table, and one detail block.
function build({ title = 'example-project', index, detail } = {}) {
  const parts = [
    `# Security Audit Report: ${title}`, '=========================================', '',
    '## Executive Summary', '---------------------', 'One paragraph of prose.', '',
    '## Methodology Summary', '-----------------------',
    '- **Static Analysis:** CodeQL and Semgrep Pro', '',
  ]
  if (index) parts.push('## Summary of Findings', '----------------------', '', index, '')
  if (detail) parts.push('## Technical Findings Detail', '---------------------------', '', detail, '')
  parts.push('## Conclusion', '-------------', 'Final assessment.', '')
  return parts.join('\n')
}

const indexTable = (...rows) => [
  '| ID | Title | Severity | PoC Status | Parent |',
  '|----|-------|----------|------------|--------|',
  ...rows,
].join('\n')

const INDEX = indexTable('| [C1] | Command injection in the build hook | CRITICAL | executed | -- |')

const DETAIL = [
  '### [C1] Command injection in the build hook',
  '- **Severity:** CRITICAL',
  '- **Summary:** The build hook shells out with an unsanitized branch name.',
  '- **Impact:** Any user who can open a PR gains code execution on CI.',
  '- **Root Cause:** String interpolation into `exec` instead of `execFile` args.',
  '- **Key Code Reference:** src/build/hook.js:142 in runHook()',
  '- **PoC Status:** executed',
  '- **Detailed Report:** piolium/findings/C1-command-injection/report.md',
  '- **Proof of Concept:** piolium/findings/C1-command-injection/poc.py',
  '- **Evidence:** piolium/findings/C1-command-injection/evidence/',
].join('\n')

// What that detail block reads as.
const HOOK = {
  file: 'src/build/hook.js',
  line: '142',
  severity: 'critical',
  description: [
    'Command injection in the build hook',
    'The build hook shells out with an unsanitized branch name.',
    '**Impact:** Any user who can open a PR gains code execution on CI.',
    '**Root Cause:** String interpolation into `exec` instead of `execFile` args.',
  ].join('\n\n'),
  pocStatus: 'executed',
  reportPath: 'piolium/findings/C1-command-injection/report.md',
}

// The findings of that report with these lines for its detail section, and
// of a bare H1 over these lines.
const detailed = (...lines) => read(build({ detail: lines.join('\n') })).findings
const reported = (...lines) => read(['# Security Audit Report: x', '', ...lines].join('\n')).findings

// A finding cited by this one line.
const assertCited = (line, at) => {
  assert.deepEqual(detailed('### [H1] Title', line), [{ ...at, severity: 'high', description: 'Title' }])
}

describe('parsePioliumFindings — format guard', () => {
  it('returns null for input with neither marker', () => {
    assert.equal(parsePioliumFindings(''), null)
    assert.equal(parsePioliumFindings('plain text'), null)
    assert.equal(parsePioliumFindings('# Some other report\n\n## Details\n\nbody'), null)
  })

  it('does not claim a Claude Security markdown document', () => {
    // parse-md.js owns any h1-led doc; piolium must fall through so the
    // chain reaches it.
    const md = [
      '# SQL injection in the login form',
      '',
      '## Details',
      'Unparameterized query.',
      '',
      '---',
      '**Severity:** high',
      '**Category:** security',
    ].join('\n')
    assert.equal(parsePioliumFindings(md), null)
  })

  it('accepts the H1 marker alone, over the index as the only finding source', () => {
    // `## Methodology Summary` uses the same `- **Label:** value` shape
    // a finding body does; only `### ` blocks inside the detail section
    // are findings. A `--` cell is an empty one: no parent.
    assert.deepEqual(read(build({ index: INDEX })).findings, [
      { file: 'unknown', line: '?', severity: 'critical', description: 'Command injection in the build hook', location: 'piolium:C1', pocStatus: 'executed' },
    ])
  })

  it('accepts the detail-section marker alone (retitled H1)', () => {
    assert.deepEqual(read(`# Audit of example-project\n\n## Technical Findings Detail\n\n${DETAIL}`).findings, [HOOK])
  })

  it('accepts the Findings by Severity marker alone', () => {
    assert.deepEqual(read('# Audit of my-repo\n\n## Findings by Severity\n\n### High\n- [H1-idor](findings/H1-idor/report.md): IDOR.'), {
      type: 'security',
      source: 'piolium',
      findings: [{ file: 'unknown', line: '?', severity: 'high', description: 'idor\n\nIDOR.', location: 'piolium:H1', reportPath: 'findings/H1-idor/report.md' }],
    })
  })

  it('returns null when the markers are present but nothing parses', () => {
    assert.equal(parsePioliumFindings(build()), null)
  })

  it('normalizes \\r\\n line endings', () => {
    assert.deepEqual(read(build({ index: INDEX, detail: DETAIL }).replaceAll('\n', '\r\n')).findings, [HOOK])
  })
})

describe('parsePioliumFindings — detail blocks', () => {
  it('maps the documented bullet fields onto one finding, whose index row adds none', () => {
    // No per-finding type: severity is the only category. No id either —
    // derivation fingerprints them at ingest. `C1` is report-local: two
    // projects both have one, so using it as the finding id would collide
    // across reports.
    assert.deepEqual(read(build({ index: INDEX, detail: DETAIL })), { type: 'security', source: 'piolium', findings: [HOOK] })
  })

  it('keeps inline bold for the renderer', () => {
    // renderHighlighted renders `**…**` spans as real <strong> emphasis
    // (asterisks dropped there), and markdown-export emits markdown —
    // so the source's own emphasis survives instead of being stripped.
    assert.equal(detailed('### [H1] Title', '- **Summary:** A **very** bad bug.')[0].description, 'Title\n\nA **very** bad bug.')
  })

  it('keeps a wrapped bullet value across its continuation lines', () => {
    const [f] = detailed(
      '### [H1] Title',
      '- **Summary:** first line',
      '  continues here',
      '- **PoC Status:** executed',
    )
    assert.equal(f.description, 'Title\n\nfirst line\n  continues here')
    assert.equal(f.pocStatus, 'executed')
  })

  it('parses every finding in the section, at unknown / ? with no code reference', () => {
    assert.deepEqual(detailed(
      '### [C1] First', '- **Severity:** CRITICAL', '',
      '### [H1] Second', '- **Severity:** HIGH', '',
      '### [M1] Third', '- **Severity:** MEDIUM',
    ), [
      { file: 'unknown', line: '?', severity: 'critical', description: 'First', location: 'piolium:C1' },
      { file: 'unknown', line: '?', severity: 'high', description: 'Second', location: 'piolium:H1' },
      { file: 'unknown', line: '?', severity: 'medium', description: 'Third', location: 'piolium:M1' },
    ])
  })

  it('accepts an unbracketed heading as a bare title', () => {
    assert.deepEqual(detailed('### Command injection', '- **Severity:** HIGH', '- **Summary:** Body'), [
      { file: 'unknown', line: '?', severity: 'high', description: 'Command injection\n\nBody' },
    ])
  })

  it('a Summary label and a trailing paragraph both reach the description', () => {
    const [f] = detailed('### [H1] Title', '- **Summary:** One-liner.', '', 'Longer paragraph with the details.')
    assert.equal(f.description, 'Title\n\nOne-liner.\n\nLonger paragraph with the details.')
  })

  it('does not mistake a finding title starting with a tier word for a group', () => {
    const [f] = detailed('### High memory usage in the parser', '- **Severity:** LOW')
    assert.equal(f.severity, 'low')
    assert.equal(f.description, 'High memory usage in the parser')
  })
})

describe('parsePioliumFindings — severity precedence', () => {
  for (const [src, want] of [
    ['CRITICAL', 'critical'],
    ['HIGH', 'high'],
    ['MEDIUM', 'medium'],
    ['LOW', 'low'],
    ['INFO', 'informational'],
    ['INFORMATIONAL', 'informational'],
    ['High', 'high'], // case-insensitive
  ]) {
    it(`maps ${src} to ${want}`, () => {
      assert.equal(detailed('### [X1] Title', `- **Severity:** ${src}`)[0].severity, want)
    })
  }

  it('falls back to the index row when the bullet is missing', () => {
    const index = [
      '| ID | Title | Severity | Status |',
      '|----|-------|----------|--------|',
      '| [Q9] | Odd id | CRITICAL | VALID |',
    ].join('\n')
    const detail = '### [Q9] Odd id\n- **Summary:** no severity bullet here'
    assert.equal(read(build({ index, detail })).findings[0].severity, 'critical')
  })

  it('falls back to the id prefix when neither names a severity, the lite scheme\'s dashed ids too', () => {
    assert.equal(detailed('### [H7] Title', '- **Summary:** body')[0].severity, 'high')
    assert.equal(detailed('### [H-001] Title', '- **Summary:** body')[0].severity, 'high')
  })

  it('does not read a bare leading letter as a severity prefix', () => {
    // CVE-2024-1234 starts with C but is not a piolium id — it must not
    // grade as critical.
    const index = [
      '| ID | Title | Severity |',
      '|----|-------|----------|',
      '| CVE-2024-1234 | Something | ??? |',
    ].join('\n')
    assert.equal(read(build({ index })).findings[0].severity, 'medium')
  })

  it('reads the tier from the first token of a wrapped Severity bullet', () => {
    // parseFields keeps continuation lines on a bullet value; the tier
    // must still match when a parenthetical wraps under it.
    const [f] = detailed(
      '### [SEC-001] Cmd inj',
      '- **Severity:** CRITICAL',
      '  (raised after the PoC confirmed unauthenticated reachability)',
    )
    assert.equal(f.severity, 'critical')
  })

  it('defaults to medium for an unrecognized tier and id', () => {
    assert.equal(detailed('### [Q1] Title', '- **Severity:** spicy')[0].severity, 'medium')
  })
})

describe('parsePioliumFindings — code reference', () => {
  for (const [name, line, at] of [
    ['splits a trailing :line off the path',
      '- **Key Code Reference:** src/a/b.js:42', { file: 'src/a/b.js', line: '42' }],
    // Displays print `file:60-90` verbatim; link anchors parseInt() the
    // range down to its start line.
    ['keeps a line range whole and sheds it from the path',
      '- **Key Code Reference:** src/api/invoices.js:88-95 in getInvoice()', { file: 'src/api/invoices.js', line: '88-95' }],
    ['drops the function qualifier the template appends',
      '- **Key Code Reference:** src/a/b.js:42 in handleRequest()', { file: 'src/a/b.js', line: '42' }],
    ['strips backticks',
      '- **Key Code Reference:** `src/a/b.js:42`', { file: 'src/a/b.js', line: '42' }],
    ['takes the line from a #L anchor and keeps the URL as location',
      '- **Key Code Reference:** [src/a/b.js](https://github.com/o/r/blob/main/src/a/b.js#L99)',
      { file: 'src/a/b.js', line: '99', location: 'https://github.com/o/r/blob/main/src/a/b.js#L99' }],
    ['prefers the #L anchor over a :line suffix on the link text',
      '- **Key Code Reference:** [src/a/b.js:7](https://github.com/o/r/blob/main/src/a/b.js#L99)',
      { file: 'src/a/b.js', line: '99', location: 'https://github.com/o/r/blob/main/src/a/b.js#L99' }],
    ['leaves the line unknown when the path carries none',
      '- **Key Code Reference:** src/a/b.js', { file: 'src/a/b.js', line: '?' }],
    ['accepts Location as an alias for Key Code Reference',
      '- **Location:** src/a/b.js:12', { file: 'src/a/b.js', line: '12' }],
    ['accepts the **Key code:** shorthand',
      '**Key code:** `src/a/b.js:12`', { file: 'src/a/b.js', line: '12' }],
    ['picks the first path-shaped backtick span out of prose',
      '- **Key Code Reference:** see `src/api/pay.js:9` and `src/api/refund.js:12`', { file: 'src/api/pay.js', line: '9' }],
    ['a backticked function qualifier does not beat a bare path',
      '- **Key Code Reference:** src/a.js:142 in `runHook()`', { file: 'src/a.js', line: '142' }],
    ['reads a #L fragment glued to a backticked path',
      '- **Key Code Reference:** `src/b.js#L42`', { file: 'src/b.js', line: '42' }],
    // The backticks exist precisely to delimit paths with spaces — the
    // chain tail after the span is prose, not part of the path.
    ['a backticked path with spaces stays whole',
      '- **Key Code Reference:** `long path/sub dir/file.js:1234` (bar), `:1423` (foo), `:10-20` (`fn` text)',
      { file: 'long path/sub dir/file.js', line: '1234' }],
  ]) {
    it(name, () => assertCited(line, at))
  }
})

// Paths a Next.js tree is full of — `app/(main)/[id]/page.ts` — cited
// the way this format cites any reference. Read with a link expression
// whose label stops at the first `]`, none of them matched: the whole
// `[…](…)` text became the file name, or the path came back off its
// code span with the url dropped. The id keeps the old reading, frozen
// (finding-id-piolium.test.js).
describe('parsePioliumFindings — references with brackets and parens', () => {
  for (const [name, line, at] of [
    ['reads a route group and a dynamic segment',
      '**Location:** [`app/(main)/[id]/page.ts:12`](https://github.com/o/r/blob/abc/app/%28main%29/%5Bid%5D/page.ts#L12)',
      { file: 'app/(main)/[id]/page.ts', line: '12', location: 'https://github.com/o/r/blob/abc/app/%28main%29/%5Bid%5D/page.ts#L12' }],
    // The path read correctly even before, off its code span — the url
    // was what went missing, because the link expression never matched.
    ['keeps the url of a reference whose path carries a bracket',
      '**Location:** [`src/[id]/route.ts:7`](https://github.com/o/r/blob/abc/src/%5Bid%5D/route.ts#L7)',
      { file: 'src/[id]/route.ts', line: '7', location: 'https://github.com/o/r/blob/abc/src/%5Bid%5D/route.ts#L7' }],
    ['keeps a url whose own parens were never encoded',
      '**Location:** [`src/x.ts:3`](https://github.com/o/r/blob/abc/app/(main)/x.ts#L3)',
      { file: 'src/x.ts', line: '3', location: 'https://github.com/o/r/blob/abc/app/(main)/x.ts#L3' }],
    ['takes the angle-bracket form too',
      '**Location:** [`src/[...slug]/page.ts:9`](<https://github.com/o/r/blob/abc/src/[...slug]/page.ts#L9>)',
      { file: 'src/[...slug]/page.ts', line: '9', location: 'https://github.com/o/r/blob/abc/src/[...slug]/page.ts#L9' }],
    ['still reads a reference that is not a link at all',
      '**Location:** `app/(main)/[id]/page.ts:12`', { file: 'app/(main)/[id]/page.ts', line: '12' }],
  ]) {
    it(name, () => assertCited(line, at))
  }
})

describe('parsePioliumFindings — variants', () => {
  const detail = [
    '### [C1] Parent finding',
    '- **Severity:** CRITICAL',
    '- **Key Code Reference:** src/parent.js:10',
    '',
    '#### Variants',
    '',
    '| ID | Title | Severity | Location | PoC Status |',
    '|----|-------|----------|----------|------------|',
    '| [H2] | IDOR variant on invoices | HIGH | src/api/invoices.js:88 | executed |',
    '| [M3] | IDOR variant on receipts | MEDIUM | src/api/receipts.js:12 | theoretical |',
  ].join('\n')

  it('surfaces variant rows as findings of their own, under the block that holds them', () => {
    // No index at all: the `#### Variants` table's position under [C1]
    // states the relationship structurally.
    assert.deepEqual(detailed(detail), [
      { file: 'src/parent.js', line: '10', severity: 'critical', description: 'Parent finding' },
      { file: 'src/api/invoices.js', line: '88', severity: 'high', description: 'IDOR variant on invoices', pocStatus: 'executed', parent: 'C1' },
      { file: 'src/api/receipts.js', line: '12', severity: 'medium', description: 'IDOR variant on receipts', pocStatus: 'theoretical', parent: 'C1' },
    ])
  })

  it('records the parent link from the index table, with a block of its own or without', () => {
    const index = indexTable(
      '| [C1] | Parent finding | CRITICAL | executed | -- |',
      '| [H2] | IDOR variant on invoices | HIGH | executed | C1 |',
      '| [M3] | IDOR variant on receipts | MEDIUM | theoretical | C1 |',
    )
    const blocks = '### [C1] Parent finding\n\n### [H2] IDOR variant on invoices'
    assert.deepEqual(read(build({ index, detail: blocks })).findings.map((f) => f.parent), [undefined, 'C1', 'C1'])
  })

  it('keeps the structural parent when the index lacks a Parent column', () => {
    const index = [
      '| ID | Title | Severity | Status |',
      '|----|-------|----------|--------|',
      '| [C1] | Parent finding | CRITICAL | VALID |',
      '| [H2] | IDOR variant on invoices | HIGH | VALID |',
    ].join('\n')
    assert.deepEqual(read(build({ index, detail })).findings.map((f) => f.parent), [undefined, 'C1', 'C1'])
  })

  it('stops the variant table at the next heading', () => {
    const { findings } = read([
      '## Technical Findings Detail',
      '',
      '### [C1] Parent',
      '',
      '#### Variants',
      '',
      '| ID | Title | Severity | Location | PoC Status |',
      '|----|-------|----------|----------|------------|',
      '| [H2] | Variant | HIGH | src/v.js:1 | executed |',
      '',
      '## Deferred Findings (triage skip)',
      '',
      '| Slug | Original Severity | Triage Reason |',
      '|------|-------------------|---------------|',
      '| noisy-log | LOW | below the PoC bar |',
    ].join('\n'))
    assert.deepEqual(findings.map((f) => f.description), ['Parent', 'Variant'])
  })

  it('a ### Variants sibling block parents to the preceding finding', () => {
    assert.deepEqual(reported(
      '## Technical Findings Detail',
      '',
      '### [C1] Hook injection',
      '- **Severity:** CRITICAL',
      '- **Key Code Reference:** src/h.js:2',
      '',
      '### Variants',
      '',
      '| ID | Title | Severity | Location | PoC Status |',
      '|----|-------|----------|----------|------------|',
      '| [H2] | Variant | HIGH | src/v.js:1 | executed |',
    ), [
      { file: 'src/h.js', line: '2', severity: 'critical', description: 'Hook injection' },
      { file: 'src/v.js', line: '1', severity: 'high', description: 'Variant', pocStatus: 'executed', parent: 'C1' },
    ])
  })

  it('a variant with its own entry is emitted once, from the entry', () => {
    // Layout C: anchored draft-phase ids, `**Key code:**` chains,
    // `**PoC:**` / `**Files:**` labels, and each variant present BOTH
    // as a table row and as a full `#### <id>` entry.
    assert.deepEqual(reported(
      '## Technical Findings Detail',
      '',
      '<a id="p10-011"></a>',
      '### p10-011 — Prototype pollution in config merge',
      '',
      '- **Severity:** HIGH',
      '- **Summary:** Recursive merge copies proto keys.',
      '- **Impact:** Any config consumer gains attacker-set properties.',
      '- **Root cause:** No key filtering in mergeDeep.',
      '- **Key code:** `src/config/merge.js:20` (`mergeDeep`) → `src/config/load.js:600` → `src/boot.js` (`applyConfig`)',
      '- **PoC:** executed (application chain driven against real modules)',
      '- **Files:** poc/merge-poc.js, poc/payload.json',
      '',
      '#### Variants',
      '',
      '| ID | Title | Severity | Location | PoC |',
      '|----|-------|----------|----------|-----|',
      '| [p12-001](#p12-001) | Pollution via CLI overrides | MEDIUM | `src/cli/args.js:50-60` | executed |',
      '',
      '<a id="p12-001"></a>',
      '#### p12-001 — Pollution via CLI overrides',
      '- **Variant of** [p10-011](#p10-011) · **Pattern** `proto-merge`',
      '- **Summary:** CLI overrides reach the same merge.',
      '- **Key code:** `src/cli/args.js:50-60` → `parseArgs` → `mergeDeep`',
      '- **PoC:** executed',
    ), [
      // First backticked path of the chain, and not one of the `**Files:**`
      // attachments; draft-phase id recognized.
      {
        file: 'src/config/merge.js',
        line: '20',
        severity: 'high',
        description: 'Prototype pollution in config merge\n\nRecursive merge copies proto keys.\n\n**Impact:** Any config consumer gains attacker-set properties.\n\n**Root cause:** No key filtering in mergeDeep.',
        pocStatus: 'executed (application chain driven against real modules)',
      },
      // The entry wins over the table row (one finding, not two, and no
      // finding titled "Variants"); it adopts the row's severity and the
      // structural parent, and the `**Variant of**` chrome plus the
      // `<a id>` anchors stay out of the description.
      {
        file: 'src/cli/args.js',
        line: '50-60',
        severity: 'medium',
        description: 'Pollution via CLI overrides\n\nCLI overrides reach the same merge.',
        pocStatus: 'executed',
        parent: 'P10-011',
      },
    ])
  })
})

describe('parsePioliumFindings — summary-of-findings index', () => {
  it('emits findings the detail section never describes', () => {
    // Truncated detail section: the index is authoritative, so M1 must
    // still reach triage rather than being silently lost.
    const index = `${INDEX}\n| [M1] | Weak JWT validation | MEDIUM | theoretical | -- |`
    assert.deepEqual(read(build({ index, detail: DETAIL })).findings, [
      HOOK,
      { file: 'unknown', line: '?', severity: 'medium', description: 'Weak JWT validation', location: 'piolium:M1', pocStatus: 'theoretical' },
    ])
  })

  it('keeps the Status column from the older four-column table', () => {
    const index = [
      '| ID | Title | Severity | Status |',
      '|----|-------|----------|--------|',
      '| [H1] | A finding | HIGH | VALID |',
    ].join('\n')
    assert.deepEqual(read(build({ index })).findings, [
      { file: 'unknown', line: '?', severity: 'high', description: 'A finding', location: 'piolium:H1', status: 'VALID' },
    ])
  })

  it('an unbracketed heading adopts its index row instead of double-emitting', () => {
    // parseBlock returns no id for a bare-title heading; without the
    // title-match adoption the index fallback would emit the same
    // finding a second time (with different file/line, so ingest's
    // dedupe could never merge the two).
    const index = indexTable('| [C1] | Command injection | CRITICAL | executed | -- |')
    const detail = '### Command injection\n- **Key Code Reference:** src/a.js:1'
    assert.deepEqual(read(build({ index, detail })).findings, [
      { file: 'src/a.js', line: '1', severity: 'critical', description: 'Command injection', pocStatus: 'executed' },
    ])
  })

  it('gives index-only findings distinct fingerprints via a location token', () => {
    // Same title + tier + the shared unknown/? placeholders would
    // otherwise derive the SAME finding uuid, and ingest's dedupe would
    // silently swallow all but the first — the report id is the only
    // discriminator the row carries.
    const index = indexTable(
      '| [M1] | Missing authorization check | MEDIUM | executed | -- |',
      '| [M2] | Missing authorization check | MEDIUM | theoretical | -- |',
    )
    assert.deepEqual(read(build({ index })).findings.map((f) => f.location), ['piolium:M1', 'piolium:M2'])
  })
})

describe('parsePioliumFindings — fenced code blocks', () => {
  it('a ## line inside a fence stays in its bullet value, and does not end the findings section', () => {
    // Piolium inlines PoC snippets; a shell comment at column 0 used to
    // truncate `## Technical Findings Detail` and silently drop every
    // finding after the fence.
    const findings = detailed(
      '### [C1] First',
      '- **Severity:** CRITICAL',
      '- **Summary:** x',
      '',
      '```sh',
      '## reproduce',
      'curl x',
      '```',
      '',
      '### [H1] Second',
      '- **Severity:** HIGH',
      '',
      '### [M1] Third',
      '- **Severity:** MEDIUM',
    )
    assert.deepEqual(findings.map((f) => [f.severity, f.description]), [
      ['critical', 'First\n\nx\n\n```sh\n## reproduce\ncurl x\n```'],
      ['high', 'Second'],
      ['medium', 'Third'],
    ])
  })

  it('a ### line inside a fence does not fabricate a finding', () => {
    const findings = detailed(
      '### [C1] Only finding',
      '- **Severity:** CRITICAL',
      '- **Summary:** body',
      '',
      '```',
      '### not a finding',
      '```',
    )
    assert.deepEqual(findings.map((f) => f.description), ['Only finding\n\nbody\n\n```\n### not a finding\n```'])
  })

  it('an unterminated fence runs to the end of the input', () => {
    assert.equal(detailed('### [C1] Only finding', '- **Severity:** CRITICAL', '', '```', '### swallowed').length, 1)
  })

  it('a ~~~ line inside a backtick fence stays content', () => {
    const findings = detailed(
      '### [C1] First',
      '- **Severity:** CRITICAL',
      '',
      '```',
      '~~~',
      '### still fenced',
      '```',
      '',
      '### [H1] Second',
      '- **Severity:** HIGH',
    )
    assert.deepEqual(findings.map((f) => f.severity), ['critical', 'high'])
  })
})

describe('parsePioliumFindings — repeated sections', () => {
  it('concatenated audit runs keep the findings of both', () => {
    // `cat a.md b.md > all.md` used to be last-write-wins on the
    // repeated `## Technical Findings Detail` header, silently losing
    // the first run's findings.
    const findings = reported(
      '## Technical Findings Detail',
      '',
      '### [C1] alpha finding',
      '- **Severity:** CRITICAL',
      '- **Key Code Reference:** alpha/hook.js:1',
      '',
      '# Security Audit Report: beta',
      '',
      '## Technical Findings Detail',
      '',
      '### [H1] beta finding',
      '- **Severity:** HIGH',
      '- **Key Code Reference:** beta/fetch.js:2',
    )
    assert.deepEqual(findings.map((f) => [f.severity, f.file]), [['critical', 'alpha/hook.js'], ['high', 'beta/fetch.js']])
  })

  it('reads every table of a repeated index, skipping re-stated header rows', () => {
    const findings = reported(
      '## Summary of Findings',
      '',
      indexTable('| [C1] | First | CRITICAL | executed | -- |'),
      '',
      '## Summary of Findings',
      '',
      indexTable('| [H1] | Second | HIGH | executed | -- |'),
    )
    assert.deepEqual(findings.map((f) => f.description), ['First', 'Second'])
  })
})

describe('parsePioliumFindings — Findings by Severity layout', () => {
  // The mode pipelines (balanced L6c, deep P15) task the assembler with
  // "Findings by Severity (with links to per-finding report.md)",
  // referencing findings "by their <id>-<slug> directory name" — a
  // different layout from the pentest template above. The exact
  // rendering inside each severity group is the composing agent's
  // choice, so all three observed forms are covered: #### blocks,
  // link/bullet lists, and tables.

  it('parses the balanced-mode shape: groups with #### blocks and link lists', () => {
    assert.deepEqual(reported(
      '## Executive Summary',
      'The audit found one critical and two high issues.',
      '',
      '## Findings by Severity',
      '',
      '### Critical',
      '',
      '#### [C1-command-injection](findings/C1-command-injection/report.md)',
      '',
      'The build hook shells out with an unsanitized branch name.',
      '',
      '**Impact:** RCE on the CI runner.',
      '',
      '### High',
      '',
      '- [H1-idor-invoices](findings/H1-idor-invoices/report.md): IDOR on the invoices endpoint.',
      '- [H2-path-traversal](findings/H2-path-traversal/report.md) — Path traversal in the extractor.',
      '',
      '### Low',
      '',
      'None identified.',
      '',
      '## Attack Surface Summary',
      '',
      '- [recon](piolium/attack-surface/lite-recon.md)',
      '',
      '## Coverage Gaps',
      '',
      '- Payment flows were not exercised.',
      '',
      '## Methodology Notes',
      '',
      'Static analysis plus manual probing.',
    ), [
      // Title recovered from the <id>-<slug> directory name; prose body
      // and the Impact label folded into the description.
      {
        file: 'unknown',
        line: '?',
        severity: 'critical',
        description: 'command injection\n\nThe build hook shells out with an unsanitized branch name.\n\n**Impact:** RCE on the CI runner.',
        location: 'piolium:C1',
        reportPath: 'findings/C1-command-injection/report.md',
      },
      { file: 'unknown', line: '?', severity: 'high', description: 'idor invoices\n\nIDOR on the invoices endpoint.', location: 'piolium:H1', reportPath: 'findings/H1-idor-invoices/report.md' },
      { file: 'unknown', line: '?', severity: 'high', description: 'path traversal\n\nPath traversal in the extractor.', location: 'piolium:H2', reportPath: 'findings/H2-path-traversal/report.md' },
      // "None identified." placeholder and the Attack Surface / Coverage
      // Gaps link lists must not become findings.
    ])
  })

  it('reads counted groups and id-prefixed #### headings', () => {
    assert.deepEqual(reported(
      '## Findings by Severity',
      '',
      '### HIGH (2)',
      '',
      '#### H1: Weak session tokens',
      '- **Severity:** High',
      '- **Key Code Reference:** src/auth/session.js:33',
      '',
      '#### H-002-jwt-audience',
      'Tokens are accepted for any audience.',
      '',
      '### MEDIUM (1)',
      '',
      '#### [M1] Verbose errors',
      '**File:** src/http/errors.js:9',
    ), [
      { file: 'src/auth/session.js', line: '33', severity: 'high', description: 'Weak session tokens' },
      // Group severity carries when the block names none; slug title +
      // prose body.
      { file: 'unknown', line: '?', severity: 'high', description: 'jwt audience\n\nTokens are accepted for any audience.', location: 'piolium:H-002' },
      // Un-bulleted `**File:**` label still resolves the code reference.
      { file: 'src/http/errors.js', line: '9', severity: 'medium', description: 'Verbose errors' },
    ])
  })

  it('reads a table inside a group, inheriting the group severity', () => {
    assert.deepEqual(reported(
      '## Findings by Severity',
      '',
      '### Medium',
      '',
      '| ID | Title | Location |',
      '|----|-------|----------|',
      '| [M1] | Verbose error responses | src/http/errors.js:9 |',
    ), [{ file: 'src/http/errors.js', line: '9', severity: 'medium', description: 'Verbose error responses' }])
  })

  it('takes a list item opening on "No" for a finding, unless it says there is none', () => {
    const titles = ['No authentication on the admin API', 'No validation of findings']
    const none = ['No findings.', 'No high, medium or low-severity issues were confirmed.', 'No **HIGH** candidates survived.', 'No critical or high.']
    const findings = reported('## Findings by Severity', '', '### High', '', ...[...titles, ...none].map((item) => `- ${item}`))
    assert.deepEqual(findings.map((f) => f.description), titles)
  })

  for (const [name, section] of [
    ['accepts a severity group promoted to the section level', '## Critical Findings'],
    ['accepts #### findings directly under a findings section', '## Findings'],
  ]) {
    it(name, () => {
      assert.deepEqual(reported(section, '', '#### [C1] Hook injection', '- **Key Code Reference:** src/h.js:2'), [
        { file: 'src/h.js', line: '2', severity: 'critical', description: 'Hook injection' },
      ])
    })
  }

  it('labels first, summary paragraph after — the paragraph reaches the description', () => {
    // A `**Key code:** …` line must not swallow the paragraph under it:
    // a blank line ends a label's value, and the trailing prose is the
    // finding's narrative.
    assert.deepEqual(reported(
      '## Findings by Severity',
      '',
      '### Critical',
      '',
      '#### [C1] Command injection',
      '',
      '**Severity:** Critical',
      '**Key code:** `src/build/hook.js:142`',
      '',
      'The build hook shells out with an unsanitized branch name.',
    ), [{
      file: 'src/build/hook.js',
      line: '142',
      severity: 'critical',
      description: 'Command injection\n\nThe build hook shells out with an unsanitized branch name.',
    }])
  })

  it('a #### Variants sub-heading inside a group is not a finding', () => {
    // Table variants are DEFERRED (the real reports also write each
    // variant as its own entry, which wins) — an unclaimed row is
    // emitted after all blocks.
    assert.deepEqual(reported(
      '## Findings by Severity',
      '',
      '### Critical',
      '',
      '#### [C1] Hook injection',
      '**Key code:** `src/h.js:2`',
      '',
      '#### Variants',
      '',
      '| ID | Title | Severity | Location | PoC Status |',
      '|----|-------|----------|----------|------------|',
      '| [H2] | Variant on invoices | HIGH | src/api.js:5 | executed |',
      '',
      '### High',
      '',
      '#### [H9] Other',
      '**Key code:** `src/o.js:1`',
    ), [
      { file: 'src/h.js', line: '2', severity: 'critical', description: 'Hook injection' },
      { file: 'src/o.js', line: '1', severity: 'high', description: 'Other' },
      { file: 'src/api.js', line: '5', severity: 'high', description: 'Variant on invoices', pocStatus: 'executed', parent: 'C1' },
    ])
  })

  it('index rows still fill gaps for grouped findings', () => {
    assert.deepEqual(reported(
      '## Summary of Findings',
      '',
      indexTable(
        '| [C1] | Command injection | CRITICAL | executed | -- |',
        '| [M9] | Index-only finding | MEDIUM | theoretical | -- |',
      ),
      '',
      '## Findings by Severity',
      '',
      '### Critical',
      '',
      '- [C1-command-injection](findings/C1-command-injection/report.md): Command injection.',
    ), [
      // The grouped list entry adopts its index row's PoC status; the
      // index-only row still lands via the fallback.
      { file: 'unknown', line: '?', severity: 'critical', description: 'command injection\n\nCommand injection.', location: 'piolium:C1', reportPath: 'findings/C1-command-injection/report.md', pocStatus: 'executed' },
      { file: 'unknown', line: '?', severity: 'medium', description: 'Index-only finding', location: 'piolium:M9', pocStatus: 'theoretical' },
    ])
  })
})

describe('parsePioliumFindings — section-level severity groups with full blocks', () => {
  it('### blocks under ## HIGH parse fully even when one holds #### Variants', () => {
    // The real deep-mode reports group full `### <id> — Title` blocks
    // under bare `## <SEVERITY>` sections. `### ` must win over `#### `
    // there — splitting the section at #### first let one block's
    // `#### Variants` swallow every `### ` sibling, degrading them all
    // to bare index rows (title-only, file unknown).
    assert.deepEqual(reported(
      '## Summary of Findings',
      '',
      '| ID | Title | Severity |',
      '|----|-------|----------|',
      '| [p10-001](#p10-001) | Title | HIGH |',
      '| [p10-002](#p10-002) | Title 2 | HIGH |',
      '',
      '---',
      '',
      '## HIGH',
      '',
      '<a id="p10-001"></a>',
      '### p10-001 — Title',
      '',
      '- **Severity:** HIGH (downgraded from CRITICAL)',
      '- **Summary:** Description',
      '- **Impact:** We need this',
      '- **Root cause:** Also this',
      '- **Key code:** `long path/sub dir/file.js:1234` (bar), `:1423` (foo), `:10-20` (`fn` text)',
      '- **PoC:** executed — details',
      '- **Files:** ignore',
      '',
      '#### Variants',
      '',
      '| ID | Title | Severity | Location | PoC |',
      '|----|-------|----------|----------|-----|',
      '| [p12-001](#p12-001) | Var | MEDIUM | `a.js:5` | executed |',
      '',
      '<a id="p10-002"></a>',
      '### p10-002 — Title 2',
      '',
      '- **Severity:** HIGH',
      '- **Summary:** Second description',
    ), [
      // Severity parenthetical ("downgraded from CRITICAL") doesn't break
      // the tier; the full narrative survives; the spaced path is whole.
      {
        file: 'long path/sub dir/file.js',
        line: '1234',
        severity: 'high',
        description: 'Title\n\nDescription\n\n**Impact:** We need this\n\n**Root cause:** Also this',
        pocStatus: 'executed — details',
      },
      { file: 'unknown', line: '?', severity: 'high', description: 'Title 2\n\nSecond description', location: 'piolium:P10-002' },
      // The variant row still lands, parented to its block, without
      // disturbing the sibling.
      { file: 'a.js', line: '5', severity: 'medium', description: 'Var', pocStatus: 'executed', parent: 'P10-001' },
    ])
  })
})

describe('parsePioliumFindings — both forms, once', () => {
  it('an index table under Findings by Severity plus full blocks emits each finding once', () => {
    // The real reports put the overview table under `## Findings by
    // Severity` and the full blocks under bare `## <SEVERITY>`
    // sections. Emitting the rows eagerly double-reported every
    // finding: a bare title-only row plus the full block. The table is
    // the INDEX — blocks adopt its PoC / parent, and only ids no block
    // claimed fall back to a row.
    assert.deepEqual(reported(
      '## Findings by Severity',
      '',
      '| ID | Title | Severity | PoC | Parent |',
      '|----|-------|----------|-----|--------|',
      '| [p10-001](#p10-001) | Title | HIGH | executed | — |',
      '| [p13-004](#p13-004) | Only in the table | MEDIUM | theoretical | — |',
      '',
      '---',
      '',
      '## HIGH',
      '',
      '<a id="p10-001"></a>',
      '### p10-001 — Title',
      '',
      '- **Summary:** Description',
      '- **Key code:** `src/a.js:12`',
    ), [
      // The block form wins, fully parsed, adopting the row's severity
      // and PoC status; the em-dash Parent placeholder stays empty.
      { file: 'src/a.js', line: '12', severity: 'high', description: 'Title\n\nDescription', pocStatus: 'executed' },
      // A row no block claimed still lands, from the index fallback.
      { file: 'unknown', line: '?', severity: 'medium', description: 'Only in the table', location: 'piolium:P13-004', pocStatus: 'theoretical' },
    ])
  })

  for (const header of [
    '## HIGH — 3 findings', '## 🔴 HIGH', '## HIGH:',
    '## Confirmed Findings', '## Detailed Technical Findings',
  ]) {
    it(`content-detected sections: id blocks under the unrecognized \`${header}\` parse fully`, () => {
      assert.deepEqual(reported(
        header,
        '',
        '### p10-001 — Title',
        '',
        '- **Severity:** HIGH (downgraded from CRITICAL)',
        '- **Summary:** Description',
        '- **Key code:** `src/a.js:12`',
      ), [{ file: 'src/a.js', line: '12', severity: 'high', description: 'Title\n\nDescription' }])
    })
  }

  it('a leading severity word on an unrecognized header supplies the tier', () => {
    const [f] = reported('## MEDIUM — remaining findings', '', '### p10-009 — Title', '- **Summary:** No severity bullet here.')
    assert.equal(f.severity, 'medium')
  })
})

describe('parsePioliumFindings — sections that are not findings', () => {
  it('ignores the deferred-findings appendix', () => {
    assert.deepEqual(read([
      build({ index: INDEX, detail: DETAIL }),
      '## Deferred Findings (triage skip)',
      '',
      '| Slug | Original Severity | Triage Reason |',
      '|------|-------------------|---------------|',
      '| verbose-errors | LOW | below the PoC investment bar |',
      '| noisy-log | LOW | not attacker-reachable |',
    ].join('\n')).findings, [HOOK])
  })

  it('excluded sections are never mined for findings', () => {
    // Methodology / recommendations may reference finding ids in
    // id-shaped headings without BEING findings.
    const findings = reported(
      '## Technical Findings Detail',
      '',
      '### [C1] Real finding',
      '- **Severity:** CRITICAL',
      '',
      '## Recommendations',
      '',
      '### p10-001 — Fix the build hook first',
      'Prose about remediation order.',
    )
    assert.deepEqual(findings.map((f) => f.description), ['Real finding'])
  })

  // Id-shaped `### ` headings that are not findings: a recap of an
  // indexed finding, an audit phase. The report reads exactly as it
  // does without them, and the table beside them is still the index.
  it('nor are the index, scope and contents sections', () => {
    const blocks = [
      '### [C1] Command injection in the build hook',
      'Exploitable from any fork.',
      '',
      '### p10-001 — Build pipeline',
      '- **Severity:** HIGH',
      '- **Key code:** `ci/build.yml:1`',
    ].join('\n')
    const withSection = (header) => `${build({ index: INDEX, detail: DETAIL })}\n## ${header}\n\n${blocks}\n`

    // Under a header the content-based fallback accepts, the same
    // blocks are two more findings.
    assert.equal(read(withSection('Confirmed Findings')).findings.length, 3)

    for (const [header, md] of [
      ['Summary of Findings', build({ index: `${INDEX}\n\n${blocks}`, detail: DETAIL })],
      ['Scope', withSection('Scope')],
      ['Scope and Methodology', withSection('Scope and Methodology')],
      ['Contents', withSection('Contents')],
    ]) {
      assert.deepEqual(read(md).findings, [HOOK], header)
    }
  })

  it('a category heading over id entries is not a finding', () => {
    const findings = reported(
      '## Findings',
      '',
      '### Category name',
      '',
      '<a id="p10-015"></a>',
      '#### p10-015 — Title B',
      '',
      '- **Severity:** MEDIUM',
      '- **Summary:** Entry summary',
      '- **Key code:** `src/b.js:7`',
      '',
      '### Second category',
      '',
      '#### p10-016 — Title C',
      '',
      '- **Severity:** LOW',
      '- **Summary:** Another entry',
    )
    assert.deepEqual(findings.map((f) => f.description), ['Title B\n\nEntry summary', 'Title C\n\nAnother entry'])
  })
})

describe('parsePioliumFindings — retained-LOW blocks', () => {
  it('parses the compound label line, novel narrative labels, and line range', () => {
    assert.deepEqual(reported(
      '## LOW (retained for the record)',
      '',
      '<a id="p10-012"></a>',
      '### p10-012 — Title',
      '',
      '- **Severity:** LOW (originally HIGH; prose) · **PoC:** blocked',
      '- **Summary:** Title',
      '- **Why it is not HIGH:** Prose, keep',
      '- **Residual risk:** Prose, keep',
      '- **Productive by-product:** Prose, keep',
      '- **Key code:** `file.js:60-90`',
    ), [{
      // Ranges are kept whole in `line`.
      file: 'file.js',
      line: '60-90',
      // `**Severity:** … · **PoC:** …` — two labels on one line, split at
      // the middle dot; the parenthetical does not break the tier.
      severity: 'low',
      pocStatus: 'blocked',
      // Freely invented narrative labels stay in the description, in
      // document order, with their ORIGINAL casing, kept bold.
      description: 'Title\n\nTitle\n\n**Why it is not HIGH:** Prose, keep\n\n**Residual risk:** Prose, keep\n\n**Productive by-product:** Prose, keep',
    }])
  })
})

describe('parsePioliumFindings — preamble metadata', () => {
  const BODY = [
    '## Technical Findings Detail',
    '',
    '### [C1] First',
    '- **Severity:** CRITICAL',
    '',
    '### [H1] Second',
    '- **Severity:** HIGH',
  ].join('\n')

  it('stamps the Target repo and audited commit on every finding', () => {
    const findings = reported(
      '**Target** `acme/widgets` (the widget service)',
      '**Commit audited** `aab61ce6f2d1e9b1c58a9c1e772c1237e2c9d411` (HEAD at audit start)',
      '**Audit ID** `2026-08-13T20:16:36.982Z` · **Mode** deep (17-phase) · **Report assembled** Stage 15',
      '',
      BODY,
    )
    // Deliberately NOT commitHash — the card renders that field as
    // "introduced in <commit>", and the scan commit says where the
    // audit ran, not where the bug landed.
    const stamp = { repo: { github: 'acme/widgets' }, auditedCommit: 'aab61ce6f2d1e9b1c58a9c1e772c1237e2c9d411' }
    assert.deepEqual(findings, [
      { file: 'unknown', line: '?', severity: 'critical', description: 'First', location: 'piolium:C1', ...stamp },
      { file: 'unknown', line: '?', severity: 'high', description: 'Second', location: 'piolium:H1', ...stamp },
    ])
    // Own object per finding — downstream mutates f.repo copies.
    assert.notEqual(findings[0].repo, findings[1].repo)
  })

  it('ignores a Target that is not an owner/repo slug', () => {
    for (const target of ['the payment service', '`packages/core/api`', '`a/b/c`']) {
      assert.equal(reported(`**Target** ${target}`, '', BODY)[0].repo, undefined, target)
    }
  })

  it('ignores an elided or non-hex commit', () => {
    assert.equal(reported('**Commit audited** `00...11` (prose)', '', BODY)[0].auditedCommit, undefined)
  })

  it('never invents a repo from the H1 project name', () => {
    // Deliberate: "Security Audit Report: <project>" holds a monorepo
    // path (`packages/core`) or free-text label as easily as an
    // owner/repo slug, the two are syntactically indistinguishable, and
    // a wrong repo.github beats the user-editable repo chip in fileUrl —
    // dead source links the user could not correct. The repo chip is
    // the supported way to attach one.
    for (const title of ['PreventiveMeasures/triage', 'packages/core', 'Acme Payments API']) {
      assert.deepEqual(read(build({ title, detail: DETAIL })).findings, [HOOK], title)
    }
  })
})
