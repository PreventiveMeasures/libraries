// `report/src/write-md.js` — the findings document the Download button
// writes. Pure: findings in (the parsers' own objects), a document out.
//
// Pinned here: the header that says what the file is and — the part a
// reader can't otherwise know — under which view and filters it was
// made; the summary and index; that every field a finding carries
// lands on the page, in every format the report library reads; and
// the layout rules markdown needs to render it as intended (loose
// evidence lists, closed fences, escaped table cells, anchors).

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { parseCodexCsvToScans, writeMarkdown } from '../index.js'
import { anchorSlug, cell, code, formatTimestamp, indentUnder, link, prose, unescapeHeadings } from '../src/md-text.js'
import { tableCells } from '../src/md-structure.js'
import { DOCUMENT_MARKER } from '../src/write-md.js'
import { parseDeepsecFindings } from '../src/parse-deepsec.js'
import { parseMarkdownFindings } from '../src/parse-md.js'
import { parsePioliumFindings } from '../src/parse-piolium.js'
import { CLAUDE_SECURITY, CODEX, DEEPSEC, PIOLIUM, doc, finding } from './helpers.js'

// The document of one finding.
const page = (extra, header, hooks) => writeMarkdown(doc([[finding(extra)]], header), hooks)

// Every `- **Label:** value` line's value, and the first one's.
const lines = (md, label) => [...md.matchAll(new RegExp(`^- \\*\\*${label}:\\*\\* (.*)$`, 'gmu'))].map((m) => m[1])
const line = (md, label) => lines(md, label)[0] ?? null
const headings = (md, prefix) => md.split('\n').filter((text) => text.startsWith(prefix))
// The document from its first finding on, and the facts of the plain one.
const sections = (md) => md.slice(md.indexOf('\n### ') + 1)
const FACTS = '- **Location:** `src/a.js:7`\n- **Severity:** High\n- **ID:** `f1`'

describe('writeMarkdown — the whole document', () => {
  it('writes the golden two-finding document', () => {
    const md = writeMarkdown(doc([
      [finding({ confidence: 8, title: 'Token comparison is not constant-time', description: 'The token is compared with `==`.', impact: 'Timing oracle.', recommendation: 'Use `timingSafeEqual`.' })],
      [finding({ id: 'f2', file: 'src/b.js', line: '?', severity: 'low', description: 'Verbose error' })],
    ], { generatedAt: '2026-09-05T14:02:00Z' }))
    assert.equal(md, [
      '<!-- DeepView findings export -->',
      '',
      '# r',
      '',
      '- **Report:** `r.json`',
      '- **Exported:** 2026-09-05 14:02 UTC',
      '- **View:** Live findings',
      '- **Filters:** none',
      '- **Included:** all 2 findings',
      '',
      '## Summary',
      '',
      '| Severity | Findings |',
      '| --- | ---: |',
      '| High | 1 |',
      '| Low | 1 |',
      '| **Total** | **2** |',
      '',
      '| # | Severity | Finding | Location | Confidence |',
      '| ---: | --- | --- | --- | --- |',
      '| 1 | High | [Token comparison is not constant-time](#1-token-comparison-is-not-constant-time) | `src/a.js:7` | 8/10 |',
      '| 2 | Low | [Verbose error](#2-verbose-error) | `src/b.js` |  |',
      '',
      '## High (1)',
      '',
      '### 1. Token comparison is not constant-time',
      '',
      '- **Location:** `src/a.js:7`',
      '- **Severity:** High',
      '- **Confidence:** 8/10',
      '- **ID:** `f1`',
      '',
      'The token is compared with `==`.',
      '',
      '#### Impact',
      '',
      'Timing oracle.',
      '',
      '#### Recommendation',
      '',
      'Use `timingSafeEqual`.',
      '',
      '## Low (1)',
      '',
      '### 2. Verbose error',
      '',
      '- **Location:** `src/b.js`',
      '- **Severity:** Low',
      '- **ID:** `f2`',
      '',
    ].join('\n'))
  })

  it('takes an empty document, and what is not a finding', () => {
    assert.equal(writeMarkdown(), '<!-- DeepView findings export -->\n\n# Findings\n\n## Summary\n\nNo findings are included.\n')
    const md = writeMarkdown({ groups: [null, [], ['stray', null], finding()] })
    assert.equal(headings(md, '### ').length, 1, 'a bare finding is a one-case group; junk is dropped')
  })
})

describe('writeMarkdown — the header', () => {
  it('names the sources, reports, workspace and repository', () => {
    const md = page({}, {
      reports: [{ name: 'a.md', source: 'claude-security' }, { name: 'b.md', source: 'deepsec' }, { name: 'c.json', source: null }],
      workspace: 'Q3 audit',
      repo: 'acme/app',
    })
    assert.equal(line(md, 'Source'), 'Claude Security, DeepSec')
    assert.equal(line(md, 'Reports'), '`a.md`, `b.md`, `c.json`')
    assert.equal(line(md, 'Workspace'), 'Q3 audit')
    assert.equal(line(md, 'Repository'), '[acme/app](https://github.com/acme/app)')
  })

  it('links a repository given as a URL as itself', () => {
    assert.equal(line(page({}, { repo: 'https://gitlab.example/acme/app' }), 'Repository'), '<https://gitlab.example/acme/app>')
  })

  it('names the product as the analyzer of its findings, once', () => {
    // A report from Claude Security is one analyzer — the product —
    // however its findings are filed; the Source line says so, and an
    // analyzer line would only say it again. What each finding was
    // filed under is its category, on a line of its own.
    const md = writeMarkdown(doc([
      [finding({ category: 'insufficient verification of data authenticity' })],
      [finding({ id: 'f2', category: 'Security' })],
    ], { reports: [{ name: 'a.md', source: 'claude-security' }] }))
    assert.equal(line(md, 'Source'), 'Claude Security')
    assert.equal(line(md, 'Analyzer'), null)
    assert.equal(line(md, 'Analyzers'), null)
    assert.deepEqual(lines(md, 'Category'), ['insufficient verification of data authenticity', 'Security'])
  })

  it('names the one product the included findings came from when the loaded reports came from more', () => {
    // A workspace of two products, filtered down to one: the Source line
    // still names both reports, so the analyzer line has to say which
    // one the findings are from — or the reader could not tell.
    const md = page({}, {
      reports: [{ name: 'a.md', source: 'claude-security' }, { name: 'b.md', source: 'deepsec' }],
    }, { report: () => 'b.md' })
    assert.equal(line(md, 'Source'), 'Claude Security, DeepSec')
    assert.equal(line(md, 'Analyzer'), 'DeepSec')
  })

  it('takes the product a finding names for itself over its report\'s', () => {
    // A re-imported mixed document stamps `source` on a product's
    // findings (parse-deepview-md.js); the report they now sit in has
    // none, and the document must not lose them a second time.
    const md = writeMarkdown(doc([[finding({ source: 'claude-security' })], [finding({ id: 'f2', type: 'security' })]]))
    assert.equal(line(md, 'Analyzers'), 'Claude Security; security')
    assert.deepEqual(lines(md, 'Analyzer'), ['Claude Security', 'security'])
  })

  it('lists the product beside the analyzer\'s runs in a mixed document, and names each finding\'s', () => {
    const md = writeMarkdown(doc([[finding()], [finding({ id: 'f2', type: 'security', model: 'opus-5' })]], {
      reports: [{ name: 'a.md', source: 'deepsec' }, { name: 'b.json', source: null }],
    }), { report: (f) => (f.id === 'f1' ? 'a.md' : 'b.json') })
    assert.equal(line(md, 'Source'), 'DeepSec')
    assert.equal(line(md, 'Analyzers'), 'DeepSec; security · opus 5')
    assert.deepEqual(lines(md, 'Analyzer'), ['DeepSec', 'security · opus 5'])
  })

  it('names the analyzer run, on the findings only where it varies', () => {
    const same = writeMarkdown(doc([
      [finding({ type: 'security', model: 'anthropic/claude-opus-5', effort: 'max' })],
      [finding({ id: 'f2', type: 'security', model: 'claude-opus-5', effort: 'max' })],
    ]))
    assert.deepEqual(lines(same, 'Analyzer'), ['security · opus 5 · max'], 'the header names it once')
    const varies = writeMarkdown(doc([
      [finding({ type: 'security', model: 'claude-opus-5' })],
      [finding({ id: 'f2', type: 'correctness', model: 'gpt-5.5' })],
      [finding({ id: 'f3', type: 'correctness' })],
    ]))
    assert.equal(line(varies, 'Analyzers'), 'security · opus 5; correctness · gpt 5.5; correctness', 'the header lists the runs')
    assert.deepEqual(lines(varies, 'Analyzer'), ['security · opus 5', 'correctness · gpt 5.5', 'correctness'], 'and each finding names its own')
  })

  it('says which view the selection was made in', () => {
    for (const [view, text] of [
      [{ bucket: null }, 'Live findings'],
      [{ bucket: 'Deleted' }, 'Deleted findings'],
      [{ bucket: null, severityMode: 'original' }, 'Live findings · original analyzer severities'],
      [{ bucket: null, severityMode: 'corrected' }, 'Live findings · corrected severities'],
      [{ bucket: null, revalidation: false }, 'Live findings · code view — the revalidation pass is not applied'],
      [{ bucket: null, revalidation: true }, 'Live findings · app view — the revalidation pass is applied'],
      // A caller that says nothing about the view gets no line.
      [undefined, null],
    ]) assert.equal(line(page({}, { view }), 'View'), text)
  })

  it('puts the applied filters and the counts in the header', () => {
    const md = page({}, {
      filters: [{ label: 'Severity', value: 'Critical, High' }, { label: 'Confidence', value: '≥ 5' }],
      counts: { included: 12, total: 40 },
    })
    assert.equal(line(md, 'Filters'), 'Severity: Critical, High · Confidence: ≥ 5')
    assert.equal(line(md, 'Included'), '12 of 40 findings (28 filtered out)')
  })

  it('says outright when nothing is filtered, and when nothing is left', () => {
    assert.equal(line(page(), 'Filters'), 'none')
    assert.equal(line(page(), 'Included'), 'all 1 finding')
    assert.equal(line(writeMarkdown(doc([])), 'Included'), 'no findings')
    assert.equal(line(writeMarkdown(doc([], { counts: { included: 0, total: 3 } })), 'Included'), '0 of 3 findings (3 filtered out)')
    // Without a filter list there is nothing to describe, so no line
    // rather than a misleading "none".
    assert.equal(line(page({}, { filters: undefined }), 'Filters'), null)
  })

  it('stamps the export time in UTC', () => {
    assert.equal(line(page({}, { generatedAt: new Date(Date.UTC(2026, 0, 2, 3, 4, 5)) }), 'Exported'), '2026-01-02 03:04 UTC')
    assert.equal(line(page({}, { generatedAt: 'not a date' }), 'Exported'), null)
  })
})

describe('writeMarkdown — summary and index', () => {
  it('orders the severity table down the ladder, unknown tiers last', () => {
    const md = writeMarkdown(doc([
      [finding({ severity: 'low' })],
      [finding({ id: 'f2', severity: 'critical' })],
      [finding({ id: 'f3', severity: 'weird' })],
      [finding({ id: 'f4', severity: 'high_bug' })],
      [finding({ id: 'f5' })],
    ]))
    assert.deepEqual(headings(md, '## '), ['## Summary', '## Critical (1)', '## High (1)', '## Low (1)', '## High bug (1)', '## weird (1)'])
    assert.match(md, /\| Critical \| 1 \|\n\| High \| 1 \|\n\| Low \| 1 \|\n\| High bug \| 1 \|\n\| weird \| 1 \|\n\| \*\*Total\*\* \| \*\*5\*\* \|/u)
    assert.deepEqual(headings(md, '### ').map((h) => h.slice(0, 6)), ['### 1.', '### 2.', '### 3.', '### 4.', '### 5.'], 'numbered through the document')
  })

  it('buckets a finding with no severity as informational', () => {
    assert.deepEqual(headings(page({ severity: undefined }), '## '), ['## Summary', '## Informational (1)'])
  })

  it('links every index row to its section, with the anchor GitHub gives the heading', () => {
    const md = page({ title: 'SQL injection in `getUser()` [C1]' })
    assert.ok(md.includes('| 1 | High | [SQL injection in `getUser()` \\[C1\\]](#1-sql-injection-in-getuser-c1) | `src/a.js:7` |'), md)
    assert.deepEqual(headings(md, '### '), ['### 1. SQL injection in `getUser()` [C1]'])
  })

  it('keeps a title with a pipe or a line break on one table row', () => {
    const md = page({ title: 'a | b\nc' })
    assert.ok(md.includes('[a \\| b c](#1-a--b-c)'), md)
    assert.deepEqual(headings(md, '### '), ['### 1. a | b c'])
  })

  it('escapes a title\'s brackets where they aren\'t code', () => {
    const md = page({ title: 'Read `buf[i]` in [C1] ``a[`]`` \\`b](https://evil.example)`' })
    assert.ok(md.includes('| [Read `buf[i]` in \\[C1\\] ``a[`]`` \\`b\\](https://evil.example)`](#'), md)
  })

  it('shows the confidence column only when something has a confidence', () => {
    assert.doesNotMatch(page(), /\| Confidence \|/u)
    assert.match(page({ confidence: 0 }), /\| Confidence \|\n.*\n\| 1 \| High \| .* \| 0\/10 \|/u)
  })

  it('counts the cases of a group in its index row', () => {
    const md = writeMarkdown(doc([[finding(), finding({ id: 'f2', line: 9 })]]))
    assert.match(md, /\(#1-token-comparison-is-not-constant-time\) \(2 cases\) \| `src\/a\.js:7` \|/u)
  })

  it('tallies the annotations the reader made', () => {
    const marks = { f1: { flagged: true, color: 'red', comment: 'c', fix: 'x' }, f2: { color: 'blue' } }
    const md = writeMarkdown(doc([[finding()], [finding({ id: 'f2' })], [finding({ id: 'f3' })]]), { annotation: (f) => marks[f.id] ?? null })
    assert.ok(md.includes('\nAnnotations: 1 flagged, 2 colour-marked, 1 commented, 1 with a fix link.\n'), md)
    assert.doesNotMatch(page(), /Annotations:/u)
  })
})

describe('writeMarkdown — a finding\'s facts', () => {
  it('marks the document, and stamps each finding\'s id last', () => {
    const md = page({ status: 'Open', description: 'Title\n\nBody.' })
    assert.ok(md.startsWith(`${DOCUMENT_MARKER}\n\n# r\n`))
    assert.match(md, /- \*\*Status:\*\* Open\n- \*\*ID:\*\* `f1`\n\nBody\./u)
    assert.equal(line(page({ id: undefined }), 'ID'), null)
  })

  it('keeps a fact on one line, and a section\'s prose on its lines', () => {
    const md = page({ pocStatus: 'executed (blocked by\n  the WAF)', branch: ' main\n' }, {}, { annotation: () => ({ comment: 'One.\n\nTwo.' }) })
    assert.equal(line(md, 'PoC status'), 'executed (blocked by the WAF)')
    assert.equal(line(md, 'Branch'), 'main')
    assert.ok(md.endsWith('#### Comment\n\nOne.\n\nTwo.\n'), md)
  })

  it('links the location through the hook, and names the export', () => {
    const md = page({ exportName: 'Foo', methodName: 'bar' }, {}, { location: () => 'https://x.test/a.js#L7' })
    assert.equal(line(md, 'Location'), '[`src/a.js:7`](https://x.test/a.js#L7) · `Foo.bar`')
  })

  it('links a location the report itself linked when no hook answers', () => {
    assert.equal(line(page({ location: 'https://x.test/a.js#L7' }), 'Location'), '[`src/a.js:7`](https://x.test/a.js#L7)')
    assert.equal(line(page({ location: 'piolium:C1' }), 'Location'), '`src/a.js:7`')
    assert.equal(line(page({ line: '10-20' }), 'Location'), '`src/a.js:10-20`')
  })

  it('writes both severities of a corrected finding, whichever lens is on', () => {
    const f = { severity: 'medium', correctedSeverity: 'high', correctedSeverityReason: 'Reachable unauthenticated.' }
    const corrected = page(f)
    assert.equal(line(corrected, 'Severity'), 'High — corrected from Medium')
    assert.ok(corrected.includes('## High (1)'))
    assert.ok(corrected.includes('#### Severity correction\n\nReachable unauthenticated.'))
    const original = page(f, { view: { severityMode: 'original' } })
    assert.equal(line(original, 'Severity'), 'Medium — corrected to High')
    assert.ok(original.includes('## Medium (1)'))
  })

  it('ignores a correction that names no known tier', () => {
    const md = page({ correctedSeverity: 'severe', correctedSeverityReason: 'x' })
    assert.equal(line(md, 'Severity'), 'High')
    assert.doesNotMatch(md, /Severity correction/u)
  })

  it('notes a correction that varies across reports, and the analyzer\'s critical flag', () => {
    const md = page({
      critical: true,
      correctedSeverity: 'critical',
      _correctedByReport: { 'a.json': { severity: 'critical' }, 'b.json': { severity: 'high' } },
    })
    assert.equal(line(md, 'Severity'), 'Critical — corrected from High (varies across reports — a.json: Critical; b.json: High) · flagged critical by the analyzer')
  })

  it('stamps the revalidation outcome, and the pass\'s own row', () => {
    const md = writeMarkdown(doc([[finding({ revalidate: 'refuted' })], [finding({ id: 'f2', revalidate: 'revalidation' })]]))
    assert.deepEqual(lines(md, 'Revalidation'), ['refuted', 'the revalidation pass itself'])
    for (const bad of ['maybe', 'Refuted ']) {
      assert.equal(line(page({ revalidate: bad }), 'Revalidation'), null, `${bad} is no stamp`)
    }
  })

  it('names whose pass a stamp came from, where it wasn\'t the report\'s own', () => {
    const by = (extra, view) => line(page(extra, { view }), 'Revalidated by')
    assert.equal(by({ revalidate: 'refuted', revalidateSource: 'deepsec' }), 'DeepSec', 'the product, in the words the document spells one with')
    assert.equal(by({ revalidate: 'refuted', revalidateSource: 'acme' }), 'acme', 'a key the labels don\'t know prints as itself')
    assert.equal(by({ revalidate: 'refuted' }), null, 'the report\'s own pass needs no naming')
    assert.equal(by({ revalidateSource: 'deepsec' }), null, 'an owner with no verdict under it is no fact')
    assert.equal(by({ revalidate: 'refuted', revalidateSource: 'deepsec' }, { revalidation: false }), null, 'and it goes with the layer')
  })

  it('takes the revalidation layer off with the view', () => {
    const f = finding({ type: 'security', revalidate: 'refuted', revalidateVerdict: 'Not reachable.', revalidateRecommendation: 'Drop it.' })
    const on = writeMarkdown(doc([[f]]))
    assert.ok(on.includes('#### Revalidation verdict\n\nNot reachable.\n\n#### Revalidation recommendation\n\nDrop it.\n'), on)
    const off = writeMarkdown(doc([[f], [finding({ id: 'f2', type: 'security', revalidate: 'revalidation' })]], { view: { revalidation: false } }))
    assert.doesNotMatch(off, /Revalidation|Not reachable|Drop it|revalidate/u)
  })

  it('writes what the reader did with the finding', () => {
    const annotation = () => ({ triage: 'inprogress', color: 'red', flagged: true, fix: 'https://github.com/o/r/pull/42', comment: 'Confirmed on staging.\n\nSee the ticket.' })
    const md = page({}, {}, { annotation })
    assert.equal(line(md, 'Triage'), 'In progress · Red mark · Flagged')
    assert.equal(line(md, 'Fix'), '<https://github.com/o/r/pull/42>')
    assert.ok(md.endsWith('#### Comment\n\nConfirmed on staging.\n\nSee the ticket.\n'), md)
  })

  it('takes a per-report ignore as the triage state, and a fix that is not a URL as text', () => {
    const md = page({}, {}, { annotation: () => ({ ignored: true, fix: 'internal ticket #42' }) })
    assert.equal(line(md, 'Triage'), 'Ignored')
    assert.equal(line(md, 'Fix'), 'internal ticket #42')
    assert.equal(line(page({}, {}, { annotation: () => ({ flagged: false }) }), 'Triage'), null)
  })

  it('names each case\'s report only when the document spans several', () => {
    assert.deepEqual(lines(page({}, {}, { report: () => 'r.json' }), 'Report'), ['`r.json`'], 'the header line')
    const two = writeMarkdown(doc([[finding()], [finding({ id: 'f2' })]], { reports: [{ name: 'a.json' }, { name: 'b.json' }] }), { report: (f) => (f.id === 'f1' ? 'a.json' : 'b.json') })
    assert.deepEqual(lines(two, 'Report'), ['`a.json`', '`b.json`'])
  })

  it('names a finding\'s own repository when it is not the document\'s', () => {
    const md = writeMarkdown(doc([
      [finding({ repo: { github: 'acme/app' } })],
      [finding({ id: 'f2', file: 'node_modules/left-pad/index.js', repo: { github: 'left-pad/left-pad' } })],
    ], { repo: 'acme/app' }))
    assert.deepEqual(lines(md, 'Repository'), ['[acme/app](https://github.com/acme/app)', '[left-pad/left-pad](https://github.com/left-pad/left-pad)'], 'the header and the dependency finding')
  })

  it('links the introducing commit through the hook, or prints the hash', () => {
    const f = { commitHash: 'abc1234deadbeef' }
    assert.equal(line(page(f, {}, { commit: () => 'https://github.com/o/r/commit/abc1234deadbeef' }), 'Introduced in'), '[`abc1234`](https://github.com/o/r/commit/abc1234deadbeef)')
    assert.equal(line(page(f), 'Introduced in'), '`abc1234deadbeef`')
  })

  it('writes the provenance a report attached', () => {
    const md = page({
      description: 'Title',
      discoveredIn: 'src/routes.js', package: { npm: { name: 'acme-db', version: '2.1.0' } },
      status: 'Open', branch: 'main', dateCreated: '2026-08-30', detectedAt: '2026-01-15', committedAt: '2025-12-01',
      pocStatus: 'executed', parent: 'C1', slug: 'rule-slug', priority: 7,
      reportPath: 'piolium/findings/C1/report.md', auditedCommit: 'deadbeef',
    })
    assert.equal(sections(md), [
      '### 1. Title', '',
      '- **Location:** `src/a.js:7`', '- **Severity:** High',
      '- **Found while analyzing:** `src/routes.js`', '- **Package:** `acme-db@2.1.0`',
      '- **Status:** Open', '- **Branch:** main', '- **Date created:** 2026-08-30', '- **Detected at:** 2026-01-15', '- **Committed at:** 2025-12-01',
      '- **PoC status:** executed', '- **Variant of:** C1', '- **Slug:** rule-slug', '- **Priority:** 7',
      '- **Detailed report:** `piolium/findings/C1/report.md`', '- **Commit audited:** `deadbeef`', '- **ID:** `f1`', '',
    ].join('\n'))
  })

  it('leaves out what a finding does not carry, or carries as something else', () => {
    const md = page({ description: 'Title', discoveredIn: 'src/a.js', package: { npm: {} }, status: { open: true }, priority: NaN })
    assert.equal(sections(md), `### 1. Title\n\n${FACTS}\n`)
  })
})

describe('writeMarkdown — a finding\'s narrative', () => {
  it('lifts the first line into the heading and writes the rest as the body', () => {
    const md = page({ description: 'Shell injection\n\nThe worker pool forwards arguments to a shell.' })
    assert.equal(sections(md), `### 1. Shell injection\n\n${FACTS}\n\nThe worker pool forwards arguments to a shell.\n`)
  })

  it('does not repeat a one-line description under the heading it became', () => {
    assert.equal(sections(page({ description: 'One line only.' })), `### 1. One line only.\n\n${FACTS}\n`)
  })

  it('keeps a description whose one line was too long for the heading', () => {
    const long = `A ${'very '.repeat(40)}long single-line description.`
    const cut = `### 1. A ${'very '.repeat(23)}ve…\n\n${FACTS}\n\n`
    assert.equal(sections(page({ description: long })), `${cut}${long}\n`)
    // The body opens on the whole name when there is one under it, and
    // when the name is a title field too.
    assert.equal(sections(page({ description: `${long}\n\nThe body.` })), `${cut}${long}\n\nThe body.\n`)
    assert.equal(sections(page({ title: long, description: 'The body.' })), `${cut}${long}\n\nThe body.\n`)
    assert.ok(page({ title: `${'A'.repeat(118)}\u{1F600} and more` }).isWellFormed())
  })

  it('keeps a description that opens on a fence whole', () => {
    const description = '```ts\nconst a = 1\n```\n\nProse under it.'
    assert.equal(sections(page({ description })), `### 1. \`\`\`ts\n\n${FACTS}\n\n${description}\n`)
  })

  it('does not repeat a title the description opens with', () => {
    assert.equal(sections(page({ title: 'A title', description: 'A title\n\nThe body.' })), `### 1. A title\n\n${FACTS}\n\nThe body.\n`)
  })

  it('gives the labelled sections a report wrote their own headings, after the evidence', () => {
    const md = page({
      title: 'A title',
      description: 'Lead.\n\nMore lead.\n\n**Impact:** Boom.\n\nA trailing note.\n\n**Root Cause:** Merge.',
      evidence: [{ file: 'src/a.js', line: 7 }],
    })
    assert.equal(sections(md), [
      '### 1. A title', '', FACTS, '',
      'Lead.', '', 'More lead.', '',
      '#### Evidence', '', '1. `src/a.js:7`', '',
      '#### Impact', '', 'Boom.', '',
      'A trailing note.', '',
      '#### Root Cause', '', 'Merge.', '',
    ].join('\n'))
  })

  it('writes the evidence as a loose list, each note its own paragraph under its reference', () => {
    const md = page({ description: 'Title', evidence: [
      { file: 'src/a.js', line: '10-20', url: 'https://x.test/a.js#L10-L20', text: 'Tainted here.' },
      { file: 'src/b.js', line: '?', observation: 'Reads the file.\nTwo lines.' },
      { url: 'https://x.test/c.js' },
      { text: 'A note with no reference' },
    ] }, {}, { evidence: (row, f, i) => (i === 1 ? 'https://x.test/b.js' : (row.url ?? null)) })
    assert.equal(sections(md), [
      '### 1. Title', '', FACTS, '',
      '#### Evidence', '',
      '1. [`src/a.js:10-20`](https://x.test/a.js#L10-L20)', '', '   Tainted here.', '',
      '2. [`src/b.js`](https://x.test/b.js)', '', '   Reads the file.', '   Two lines.', '',
      '3. <https://x.test/c.js>', '',
      '4. (no reference)', '', '   A note with no reference', '',
    ].join('\n'))
  })

  it('writes every narrative field as a section, in the card\'s order', () => {
    const md = page({
      impact: 'i', reproduction: 'r', recommendation: 'rec', confidenceReason: 'cr',
      revalidate: 'confirmed', revalidateVerdict: 'rv', revalidateRecommendation: 'rr',
      correctedSeverity: 'critical', correctedSeverityReason: 'sc',
    }, {}, { annotation: () => ({ comment: 'c' }) })
    assert.deepEqual(headings(md, '#### '), [
      '#### Impact', '#### Reproduction', '#### Recommendation', '#### Confidence reasoning',
      '#### Revalidation verdict', '#### Revalidation recommendation', '#### Severity correction', '#### Comment',
    ])
  })

  it('strips the export markers the isolate pipeline injects', () => {
    const md = page({
      exportName: 'getUser', exportsMode: 'isolate',
      description: '[export: getUser] The id is interpolated.',
      impact: '[export: getUser] Every row.',
    })
    assert.deepEqual(headings(md, '### '), ['### 1. The id is interpolated.'])
    assert.ok(md.endsWith('\n#### Impact\n\nEvery row.\n'), md)
  })

  it('escapes a line of prose that would read as a heading, outside fences', () => {
    const md = writeMarkdown(doc([
      [finding({ description: 'Title\n\n## Internal detail\n\nsecret text\n\n### Deeper\n\n```md\n## in a fence\n```\n\n\\# already escaped', impact: '#### not a section' })],
      [finding({ id: 'f2', description: 'Next.' })],
    ]))
    assert.ok(sections(md).startsWith(`### 1. Title\n\n${FACTS}\n\n\\## Internal detail\n\nsecret text\n\n\\### Deeper\n\n\`\`\`md\n## in a fence\n\`\`\`\n\n\\\\# already escaped\n\n#### Impact\n\n\\#### not a section\n\n### 2. Next.\n`), md)
  })

  it('closes a fence a report left open, and normalises line endings', () => {
    const md = writeMarkdown(doc([
      [finding({ description: 'Lead.\r\n\r\nBody line.\r\n\r\n**Impact:** Boom.\r\n\r\n```js\r\nrun()' })],
      [finding({ id: 'f2', description: 'Next.' })],
    ]))
    assert.doesNotMatch(md, /\r/u)
    assert.ok(sections(md).startsWith(`### 1. Lead.\n\n${FACTS}\n\nBody line.\n\n#### Impact\n\nBoom.\n\n\`\`\`js\nrun()\n\`\`\`\n\n### 2. Next.\n`), md)
  })
})

describe('writeMarkdown — a group of cases', () => {
  it('writes one heading with a case under it per member', () => {
    const md = writeMarkdown(doc([[
      finding({ description: 'Prototype pollution\n\nFirst run.', impact: 'i1' }),
      finding({ id: 'f2', line: 9, description: 'Prototype pollution\n\nSecond run.', impact: 'i2' }),
    ]]), { report: (f) => (f.id === 'f1' ? 'a.json' : 'b.json') })
    assert.equal(sections(md), [
      '### 1. Prototype pollution', '',
      '2 cases of this finding — reported in `a.json`, `b.json`.', '',
      '#### Case 1 of 2 — `src/a.js:7`', '',
      '- **Location:** `src/a.js:7`', '- **Severity:** High', '- **Report:** `a.json`', '- **ID:** `f1`', '',
      'First run.', '', '##### Impact', '', 'i1', '',
      '#### Case 2 of 2 — `src/a.js:9`', '',
      '- **Location:** `src/a.js:9`', '- **Severity:** High', '- **Report:** `b.json`', '- **ID:** `f2`', '',
      'Second run.', '', '##### Impact', '', 'i2', '',
    ].join('\n'))
  })

  it('notes a case named differently from its group', () => {
    const md = writeMarkdown(doc([[finding({ description: 'The name' }), finding({ id: 'f2', description: 'Another name' })]]))
    assert.equal(sections(md), [
      '### 1. The name', '', '2 cases of this finding.', '',
      '#### Case 1 of 2 — `src/a.js:7`', '', FACTS, '',
      '#### Case 2 of 2 — `src/a.js:7`', '', 'Another name', '', FACTS.replace('f1', 'f2'), '',
    ].join('\n'))
  })
})

// Every format the report library reads, written back out: the fields
// each parser preserves land on the page.
describe('writeMarkdown — every format the library reads', () => {
  it('claude-security markdown', () => {
    const md = writeMarkdown(doc([[parseMarkdownFindings(CLAUDE_SECURITY).findings[0]]], { reports: [{ name: 'a.md', source: 'claude-security' }] }))
    assert.equal(line(md, 'Source'), 'Claude Security')
    assert.equal(line(md, 'Analyzer'), null, 'the product is the analyzer, and the Source line has it')
    assert.equal(sections(md), [
      '### 1. Unsafe deserialization in the config loader', '',
      '- **Location:** [`src/config/load.ts:42`](https://github.com/acme/app/blob/abc/src/config/load.ts#L42)',
      '- **Severity:** Critical',
      '- **Category:** insufficient verification of data authenticity',
      '- **Repository:** [acme/app](https://github.com/acme/app)',
      '- **Status:** Open',
      '- **Branch:** main',
      '- **Date created:** 2026-08-30', '',
      'The loader trusts input.', '',
      '#### Evidence', '',
      '1. [`src/config/load.ts:42`](https://github.com/acme/app/blob/abc/src/config/load.ts#L42)', '',
      '   The tainted string reaches `yaml.load` here.', '',
      '#### Impact', '', 'Remote code execution.', '',
      '#### Reproduction', '', '1. Write a YAML file.', '2. Run the app.', '',
      '#### Recommendation', '', 'Use `safeLoad`.', '',
    ].join('\n'))
  })

  it('deepsec markdown', () => {
    const md = writeMarkdown(doc([[parseDeepsecFindings(DEEPSEC).findings[0]]]))
    assert.equal(sections(md), [
      '### 1. Unsafe regex', '',
      '- **Location:** `src/x.js:26`', '- **Severity:** High', '- **Confidence:** 8/10', '- **Slug:** unsafe-regex', '',
      'A catastrophic backtracking pattern.', '',
      '#### Recommendation', '', 'Anchor the pattern.', '',
    ].join('\n'))
  })

  it('piolium markdown', () => {
    const md = writeMarkdown(doc([[parsePioliumFindings(PIOLIUM).findings[0]]]))
    assert.equal(sections(md), [
      '### 1. Command injection in the build hook', '',
      '- **Location:** `src/build/hook.js:142`',
      '- **Severity:** Critical',
      '- **Repository:** [acme/app](https://github.com/acme/app)',
      '- **PoC status:** executed',
      '- **Detailed report:** `piolium/findings/C1-command-injection/report.md`',
      '- **Commit audited:** `deadbeef`', '',
      'The build hook shells out with an unsanitized branch name.', '',
      '#### Impact', '', 'Any user who can open a PR gains code execution on CI.', '',
      '#### Root Cause', '', 'String interpolation into `exec`.', '',
    ].join('\n'))
  })

  it('codex csv', () => {
    const scan = parseCodexCsvToScans(CODEX)[0]
    const md = writeMarkdown(doc([[scan.data.findings[0]]], { reports: [{ name: `${scan.displayName}.codex`, source: scan.data.source }] }),
      { commit: (f) => `https://github.com/${f.repo.github}/commit/${f.commitHash}` })
    assert.equal(line(md, 'Source'), 'Codex Security')
    assert.equal(line(md, 'Analyzer'), null)
    assert.equal(sections(md), [
      '### 1. A title', '',
      '- **Location:** `src/main.js`',
      '- **Severity:** High',
      '- **Repository:** [alice/widget](https://github.com/alice/widget)',
      '- **Introduced in:** [`abc1234`](https://github.com/alice/widget/commit/abc1234deadbeef)',
      '- **Detected at:** 2026-01-15',
      '- **Committed at:** 2025-12-01',
      '- **ID:** `https://example.com/finding/1`', '',
      'A description, with a comma.', '',
    ].join('\n'))
  })
})

describe('md-text helpers', () => {
  it('escapes a table cell and quotes code', () => {
    assert.equal(cell('a | b\n  c'), 'a \\| b c')
    assert.deepEqual(tableCells(`| ${cell('`a \\| b` c')} | d |`), ['`a \\| b` c', 'd'])
    assert.equal(code('src/a.js'), '`src/a.js`')
    assert.equal(code('a `b` c'), '``a `b` c``')
    assert.equal(code('`tick'), '`` `tick ``')
    assert.equal(code(''), '')
  })

  it('links, putting an awkward destination in angle brackets', () => {
    assert.equal(link('x', 'https://a.test/b'), '[x](https://a.test/b)')
    assert.equal(link('x', 'https://a.test/b c)'), '[x](<https://a.test/b c)>)')
  })

  it('makes GitHub\'s anchors, numbered on a repeat', () => {
    const taken = new Set()
    assert.equal(anchorSlug('1. SQL injection in `getUser()` [C1]', taken), '1-sql-injection-in-getuser-c1')
    assert.equal(anchorSlug('Über café_ok', taken), 'über-café_ok')
    assert.equal(anchorSlug('Twice', taken), 'twice')
    assert.equal(anchorSlug('Twice', taken), 'twice-1')
    assert.equal(anchorSlug('Twice', taken), 'twice-2')
    // Of the rendered text: emphasis and tags aren't in it, code and the tags GFM shows as text are.
    assert.equal(anchorSlug('__proto__ `__proto__` foo__bar__ Array<string> `Array<string>` Map<K, V>', taken), 'proto-__proto__-foo__bar__-array-arraystring-mapk-v')
    assert.equal(anchorSlug('<script> <iframe src=x> \\<b> <img alt="a b">', taken), 'script-iframe-srcx-b-')
  })

  it('closes a dangling fence with its own marker, and leaves closed ones alone', () => {
    assert.equal(prose('```js\nrun()'), '```js\nrun()\n```')
    assert.equal(prose('~~~\nrun()\n```'), '~~~\nrun()\n```\n~~~')
    assert.equal(prose('text\n\n````\nrun()'), 'text\n\n````\nrun()\n````')
    assert.equal(prose('```js\nrun()\n```'), '```js\nrun()\n```')
    // A ``` example closed inside a ```` block leaves the ```` open: the
    // close is the opener's run, or the next finding goes under the fence.
    assert.equal(prose('````md\n```sh\nx\n```'), '````md\n```sh\nx\n```\n````')
    // Closed at the opener's indent: a fence in a list item closes inside
    // it, where a closer at the margin would end the item and open anew.
    assert.equal(prose('1. Run:\n\n   ```sh\n   curl'), '1. Run:\n\n   ```sh\n   curl\n   ```')
    // Unindented prose after an indented code block has left the list, so
    // the fence after it is the document's — open, and closed here.
    assert.equal(prose('- item\n\n      indented code\nprose\n   ```sh\ncurl'), '- item\n\n      indented code\nprose\n   ```sh\ncurl\n```')
    // An HTML block a line can end is closed too, at its item's margin.
    assert.equal(prose('<!--\nhidden'), '<!--\nhidden\n-->')
    // A declaration with a comment, which ends it where it is open
    // (CommonMark 0.30+) and is nothing where it is text (GFM, 0.29).
    assert.equal(prose('x\n\n<!doctype html'), 'x\n\n<!doctype html\n<!-- -->')
    assert.equal(prose('  - <pre>\n    x'), '- <pre>\n    x\n  </pre>')
    // Closed as the page reads it, after the escape: an escaped heading is
    // text, which the lone tag continues, so the <?php opens a block.
    assert.equal(prose('x\n   ## in item\n<a href="x">\n<?php'), 'x\n   \\## in item\n<a href="x">\n<?php\n?>')
    // A lone tag continues the quoted item's text, so the fence after it
    // opens — and is closed.
    assert.equal(prose('> 2. quoted\n<custom-tag>\n````'), '> 2. quoted\n<custom-tag>\n````\n````')
    // Inline code opening a line opens no fence, so there is none to close.
    assert.equal(prose('```x``` is inline\n## h'), '```x``` is inline\n\\## h')
    assert.equal(prose('  plain  '), 'plain')
    assert.equal(prose(null), '')
  })

  it('escapes heading lines in prose, and takes the escape back off', () => {
    assert.equal(prose('## a\n  ### b\n#c\n\\## d\ntext # e'), '\\## a\n  \\### b\n\\#c\n\\\\## d\ntext # e')
    assert.equal(prose('```\n## a\n```'), '```\n## a\n```')
    assert.equal(prose('````md\n```sh\n## a\n```\n````'), '````md\n```sh\n## a\n```\n````')
    for (const text of ['## a\n\n\\## b\n\n\\\\# c', '```\n## a\n```\n#### b', 'plain']) {
      assert.equal(unescapeHeadings(prose(text)), text)
    }
  })

  it('indents continuation lines to the marker, blank lines empty', () => {
    assert.equal(indentUnder('10. ', 'a\n\nb'), '    a\n\n    b')
  })

  it('formats a timestamp in UTC', () => {
    assert.equal(formatTimestamp('2026-09-05T14:02:59.999Z'), '2026-09-05 14:02 UTC')
    assert.equal(formatTimestamp('nope'), '')
  })
})
