// `report/index.js` — the report library's public surface. The parsers
// under `report/` each have their own suite; this one pins the door in
// front of them: which format wins for a given document, what counts
// as a report at all, what each entry point hands back, and that the
// whole read path (recognise → flatten → id) works in one call.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { analyzeReport, backfillFindingIds, detectFormat, loadFindings, readReport, repoDirectory, reportEntries, reportRepoGithub, writeMarkdown } from '../index.js'
import { CLAUDE_SECURITY, DEEPSEC, PIOLIUM, finding } from './helpers.js'

const JSON_REPORT = JSON.stringify({
  type: 'security',
  findings: [
    { file: 'src/a.js', line: '10', severity: 'high', description: 'One' },
    { file: 'src/b.js', line: '20', severity: 'low', description: 'Two' },
  ],
})

const UUID_RE = /^[0-9a-f-]{36}$/u

describe('readReport — dispatch', () => {
  it('takes JSON first, with no reason to give', () => {
    const { data, format, reason } = readReport(JSON_REPORT)
    assert.equal(format, 'json')
    assert.equal(reason, null)
    assert.equal(data.findings.length, 2)
    assert.equal(readReport(`\uFEFF${JSON_REPORT}`).format, 'json')
  })

  it('takes a pre-deduplicated dump off `groups`', () => {
    const { data, format } = readReport(JSON.stringify({ groups: [[{ description: 'a' }]] }))
    assert.equal(format, 'json')
    assert.equal(data.groups.length, 1)
  })

  it('recognises each markdown producer by name, as the parser marks its output', () => {
    for (const [md, name] of [[CLAUDE_SECURITY, 'claude-security'], [DEEPSEC, 'deepsec'], [PIOLIUM, 'piolium']]) {
      const { data, format } = readReport(md)
      assert.equal(format, name)
      assert.equal(data.source, name)
    }
  })

  // The ids are golden, from when a counted tier made the report DeepSec's.
  it('takes a Piolium report with counted tiers as Piolium\'s, its ids as they were', async () => {
    const { format, findings } = await loadFindings([
      '# Security Audit Report: x', '', '## HIGH (2)', '',
      '### p10-001 — Title', '', '- **Key code:** `src/a.js:12`', '', '**Recommendation:** ```js', 'escape(x)', '',
      '### Title', '', '- **File:** `src/b.js`', '', '```js', 'run(x)', '```',
    ].join('\n'))
    assert.equal(format, 'piolium')
    assert.deepEqual(findings.map((f) => [f.file, f.id]), [
      ['src/a.js', '1947d5b9-05ca-4767-a88e-904032d53e1b'], ['src/b.js', '6db8699a-3b96-4c8c-8990-b23919a3135e'],
    ])
  })

  // The document the library writes is a format of its own, marked
  // on its first line — ahead of the chain, since it is h1-led
  // markdown like a Claude Security report — but the findings in it
  // came from whichever producer it names, and that is the `source`
  // they carry back.
  it('takes its own document back, as the producer it names', () => {
    const { data, format } = readReport(CLAUDE_SECURITY)
    const md = writeMarkdown({ title: 't', reports: [{ name: 'a.md', source: data.source }], groups: data.findings.map((f) => [f]) })
    assert.ok(md.startsWith('<!-- DeepView findings export'))
    const back = readReport(md)
    assert.equal(back.format, 'deepview-md')
    assert.equal(back.data.source, format)
    assert.deepEqual(back.data.findings.map((f) => [f.file, f.location]), [
      ['src/config/load.ts', 'https://github.com/acme/app/blob/abc/src/config/load.ts#L42'],
      ['src/b.ts', 'https://github.com/acme/app/blob/abc/src/b.ts#L7'],
    ])
    // Without the marker the same text is nobody's — the `# t` title
    // line is what parse-md keys on, and it comes after.
    const unmarked = md.replace(/^<!--[^\n]*-->\n\n/u, '')
    assert.equal(readReport(unmarked).format, 'claude-security', 'h1-led markdown falls through to parse-md')
  })

  it('says why when nothing recognises the text', () => {
    const { data, format, reason } = readReport('not a report at all')
    assert.equal(data, null)
    assert.equal(format, null)
    assert.match(reason, /not a recognized markdown format/u)
  })

  it('quotes the JSON error for a malformed dump', () => {
    // The common failure: a truncated analyzer dump. It is not markdown
    // either, so the reason leans on the parse error.
    const { data, reason } = readReport('{"findings": [{"file": "a.js"')
    assert.equal(data, null)
    assert.match(reason, /JSON error: /u)
  })

  // A JSON file is a report only when it carries a findings (or groups)
  // array; anything else that parses is some other JSON file, not an
  // empty report — and the reason says which of the two it hit.
  it('does not take valid JSON without a findings array as a report', () => {
    for (const text of ['{"hello": "world"}', '[]', '{"findings": "nope"}', '{"findings": {"a": 1}}']) {
      const { data, format, reason } = readReport(text)
      assert.equal(data, null, text)
      assert.equal(format, null, text)
      assert.match(reason, /not a report/u)
    }
  })
})

describe('detectFormat', () => {
  it('names the producer', () => {
    assert.equal(detectFormat(JSON_REPORT), 'json')
    assert.equal(detectFormat(CLAUDE_SECURITY), 'claude-security')
    assert.equal(detectFormat(writeMarkdown({ groups: [[{ severity: 'low', description: 'x' }]] })), 'deepview-md')
    assert.equal(detectFormat('nope'), null)
  })

  // Codex is the format the content doesn't name — its export is a
  // CSV — so the filename decides it, and only it.
  it('takes a .csv filename as codex, whatever the content', () => {
    const csv = 'finding_url,repository,title\nx,y,z\n'
    assert.equal(detectFormat(csv, 'export.csv'), 'codex')
    assert.equal(detectFormat(csv, 'EXPORT.CSV'), 'codex')
    assert.equal(detectFormat(csv, 'scans/acme (1).csv'), 'codex')
    // No filename: a CSV's content names nothing.
    assert.equal(detectFormat(csv), null)
  })

  it('lets the content name every other format', () => {
    assert.equal(detectFormat(JSON_REPORT, 'findings.md'), 'json')
    assert.equal(detectFormat(CLAUDE_SECURITY, 'report.txt'), 'claude-security')
    assert.equal(detectFormat('nope', 'report.md'), null)
  })
})

describe('analyzeReport — entries and producer, nothing else', () => {
  it('counts JSON entries and reports no source for a native dump', () => {
    assert.deepEqual(analyzeReport(JSON_REPORT), { count: 2, source: undefined, recognized: true })
  })

  it('counts an ENTRY, not the findings a grouped entry holds', () => {
    const grouped = JSON.stringify({ findings: [[{ description: 'a' }, { description: 'b' }]] })
    assert.equal(analyzeReport(grouped).count, 1)
  })

  it('counts markdown findings and names their producer', () => {
    assert.deepEqual(analyzeReport(CLAUDE_SECURITY), { count: 2, source: 'claude-security', recognized: true })
    assert.deepEqual(analyzeReport(DEEPSEC), { count: 2, source: 'deepsec', recognized: true })
    assert.deepEqual(analyzeReport(PIOLIUM), { count: 1, source: 'piolium', recognized: true })
  })

  it('counts a pre-deduplicated dump by its groups', () => {
    assert.equal(analyzeReport(JSON.stringify({ groups: [[{ description: 'a' }], { description: 'b' }] })).count, 2)
  })

  it('reports nothing recognisable, valid JSON with no findings[] included, as unrecognised', () => {
    for (const text of ['plain prose', '{"hello": "world"}', '[]']) {
      assert.deepEqual(analyzeReport(text), { count: 0, recognized: false }, text)
    }
  })
})

describe('backfillFindingIds', () => {
  it('fills in the missing ids and leaves the existing ones alone', async () => {
    const findings = [
      { severity: 'high', description: 'One', file: 'a.js', line: '1' },
      { id: 'already-set', severity: 'low', description: 'Two', file: 'b.js', line: '2' },
    ]
    await backfillFindingIds(findings)
    assert.match(findings[0].id, UUID_RE)
    assert.equal(findings[1].id, 'already-set')
  })
})

describe('loadFindings — the whole read path', () => {
  it('recognises, flattens and ids in one call', async () => {
    const report = await loadFindings(JSON_REPORT)
    assert.equal(report.format, 'json')
    assert.equal(report.data.type, 'security')
    assert.equal(report.findings.length, 2)
    for (const f of report.findings) assert.match(f.id, UUID_RE)
  })

  it('carries the markdown producer through as the format and the source', async () => {
    const report = await loadFindings(CLAUDE_SECURITY)
    assert.equal(report.format, 'claude-security')
    assert.equal(report.data.source, 'claude-security')
    assert.equal(report.findings[0].file, 'src/config/load.ts')
  })

  it('flattens grouped entries and drops what is not a finding', async () => {
    const report = await loadFindings(JSON.stringify({
      findings: [{ description: 'a' }, [{ description: 'b' }, { description: 'c' }], null, 'stray', [null]],
    }))
    assert.deepEqual(report.findings.map((f) => f.description), ['a', 'b', 'c'])
  })

  it('reads a pre-grouped dump off `groups`', async () => {
    const report = await loadFindings(JSON.stringify({
      groups: [[{ severity: 'high', description: 'One', file: 'a.js', line: '1' }]],
    }))
    assert.equal(report.findings.length, 1)
  })

  it('hands the findings back as the parser\'s own objects', async () => {
    const report = await loadFindings(JSON_REPORT)
    assert.equal(report.findings[0], report.data.findings[0])
  })

  it('returns null for anything that is not a report', async () => {
    assert.equal(await loadFindings('plain prose'), null)
    assert.equal(await loadFindings('{"hello": "world"}'), null)
  })
})

// The entry list under whichever of the two names a report files it —
// what a caller that has to KEEP the grouping reads, in place of
// `data.findings`, which is empty for every report that arrives
// deduplicated (the viewer's ingest is that caller).
describe('reportEntries — the entries, either way a report names them', () => {
  it('reads a report\'s entries off `findings` or `groups`', () => {
    assert.deepEqual(reportEntries({ findings: [{ description: 'a' }] }), [{ description: 'a' }])
    assert.deepEqual(reportEntries({ groups: [[{ description: 'a' }, { description: 'b' }]] }), [[{ description: 'a' }, { description: 'b' }]])
    assert.deepEqual(reportEntries({ findings: [], groups: [[{ description: 'a' }]] }), [], '`findings` wins when a report carries both')
  })

  it('is null for anything that carries neither as an array', () => {
    for (const data of [null, undefined, {}, { findings: 'nope' }, { groups: { a: 1 } }, 'text']) {
      assert.equal(reportEntries(data), null, JSON.stringify(data) ?? String(data))
    }
  })

  // The document the library writes files an entry of several cases
  // under `groups`, the way a deduplicated dump does — which is what a
  // caller reading `data.findings` alone loses.
  it('finds the entries of a re-imported export that merged a finding\'s cases', () => {
    const md = writeMarkdown({
      reports: [{ name: 'a.md', source: 'claude-security' }, { name: 'b.md', source: 'claude-security' }],
      groups: [[finding({ id: 'g1' }), finding({ id: 'g2' })]],
    }, { report: (f) => (f.id === 'g1' ? 'a.md' : 'b.md') })
    const { data } = readReport(md)
    assert.equal(data.findings, undefined, 'the entry is a group, so it is not on `findings`')
    assert.deepEqual(reportEntries(data).map((entry) => entry.map((f) => f.id)), [['g1', 'g2']])
    assert.equal(analyzeReport(md).count, 1, 'one entry, two cases')
  })
})

describe('readReport — a run of markup is read once', () => {
  const run = (unit) => unit.repeat(32_768 / unit.length)
  const deepview = (tier, location) => readReport(`<!-- DeepView findings export -->\n\n## ${tier}\n\n### 1. T\n\n- **Location:** ${location}`)
  const piolium = (...lines) => readReport(['# Security Audit Report: x', '## Technical Findings Detail', '### [H1] T', ...lines].join('\n'))
  for (const [name, read] of Object.entries({
    'asterisks in Claude Security metadata': () => readReport(`# T\n---\n${run('*')}`),
    'brackets in its location': () => readReport(`# T\n## Location\n${run('[')}`),
    'backticks in a DeepView location': () => deepview('High', `${run('`')}x`),
    'dots and backticks there': () => deepview('High', `${run(` \u00B7 ${'`'.repeat(125)}`)}x`),
    'spaces in a DeepView tier': () => deepview(`a${run(' ')}x`, '`a.js`'),
    'blank lines in a Piolium report': () => readReport(`# Security Audit Report: x${run('\n')}x`),
    'dashes in a Piolium heading': () => piolium(`### ${run('-')}x`),
    'brackets in a Piolium reference': () => piolium(`**File:** ${run('[')}`),
    'spaces behind a Piolium label': () => piolium(`**File:**${run(' ')}x\u2028y`),
    'slashes in a repository': () => repoDirectory({ directory: `a${run('/')}b` }),
    'slashes in its name': () => reportRepoGithub({ repo: { github: `a${run('/')}b` } }) ?? true,
  })) {
    it(name, () => {
      const started = process.cpuUsage()
      assert.ok(read())
      const { user, system } = process.cpuUsage(started)
      assert.ok(user + system < 200_000, `${user + system}us of CPU`)
    })
  }
})
