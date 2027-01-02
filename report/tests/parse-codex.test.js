// Codex Security CSV parser — `report/src/parse-codex.js`. Pure function;
// covers the RFC-4180-ish CSV reader (quotes, embedded commas /
// newlines, `""` escaped quotes), per-scan grouping, the
// single-repository-per-scan assertion, and the row → finding mapping.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { parseCodexCsvToScans } from '../index.js'

// A row's columns, in the export's order.
const COLUMNS = {
  finding_url: 'https://example.com/finding/1',
  repository: 'alice/widget',
  repository_url: 'https://github.com/alice/widget',
  title: 'A title',
  description: 'A description',
  severity: 'high',
  status: 'open',
  detected_at: '2026-01-15',
  committed_at: '2025-12-01',
  author_email: '',
  assignee_name: '',
  assignee_email: '',
  has_patch: 'false',
  configured_scan_id: 'scan-uuid:scan-1',
  commit_hash: 'abc1234deadbeef',
  relevant_paths: 'src/main.js',
  resolution_reason: '',
}
const HEADER = Object.keys(COLUMNS).join(',')
const row = (over = {}) => Object.values({ ...COLUMNS, ...over }).join(',')
const csv = (...rows) => `${[HEADER, ...rows].join('\n')}\n`

// What that row reads as, with no column changed.
const SCANS = [{
  displayName: 'alice/widget:scan-1',
  data: {
    type: 'security',
    source: 'codex-security',
    findings: [{
      id: 'https://example.com/finding/1',
      file: 'src/main.js',
      line: '?', // the CSV has no line numbers
      severity: 'high',
      description: 'A title\n\nA description',
      repo: { github: 'alice/widget' },
      commitHash: 'abc1234deadbeef',
      detectedAt: '2026-01-15',
      committedAt: '2025-12-01',
    }],
  },
}]

describe('parseCodexCsvToScans — header validation', () => {
  it('throws on empty input', () => {
    assert.throws(() => parseCodexCsvToScans(''), /empty or missing header/u)
  })

  it('throws "empty or missing header" on a header-only file', () => {
    // `parseCsvRows` strips the trailing-newline phantom row, so a
    // header line with nothing after it parses to a single row →
    // rows.length < 2 → header-error branch.
    assert.throws(() => parseCodexCsvToScans(`${HEADER}\n`), /empty or missing header row/u)
  })

  it('throws "no rows with a configured_scan_id" when every data row lacks one', () => {
    // Need at least 2 rows so the header check passes; the next gate
    // is the per-row scan-id presence check.
    assert.throws(
      () => parseCodexCsvToScans(csv(row({ configured_scan_id: '' }))),
      /no rows with a configured_scan_id/u,
    )
  })

  it('throws when a required column is missing', () => {
    const partial = 'finding_url,repository,title\nx,y,z\n'
    assert.throws(() => parseCodexCsvToScans(partial), /missing required column/u)
  })
})

describe('parseCodexCsvToScans — row → finding mapping', () => {
  it('maps every column a finding keeps', () => {
    assert.deepEqual(parseCodexCsvToScans(csv(row())), SCANS)
  })

  for (const [name, over, field, value] of [
    ['lowercases the severity', { severity: 'CRITICAL' }, 'severity', 'critical'],
    ['defaults severity to "medium" when missing', { severity: '' }, 'severity', 'medium'],
    ['uses just the title when there is no description', { title: 'Only title', description: '' }, 'description', 'Only title'],
    ['uses just the description when there is no title', { title: '', description: 'Only desc' }, 'description', 'Only desc'],
    ['uses the FIRST relevant_path (drops siblings for now)', { relevant_paths: 'src/a.js | src/b.js | src/c.js' }, 'file', 'src/a.js'],
    ['falls back to "unknown" when relevant_paths is empty', { relevant_paths: '' }, 'file', 'unknown'],
    ['handles quoted fields containing commas', { title: '"one, two, three"', description: '"a, b"' }, 'description', 'one, two, three\n\na, b'],
    ['handles `""` escaped quotes inside a quoted field', { title: '"He said ""hello"""' }, 'description', 'He said "hello"\n\nA description'],
    ['handles embedded newlines inside quoted fields', { description: '"line one\nline two"' }, 'description', 'A title\n\nline one\nline two'],
  ]) {
    it(name, () => {
      assert.equal(parseCodexCsvToScans(csv(row(over)))[0].data.findings[0][field], value)
    })
  }

  it('reads past a byte order mark', () => {
    assert.deepEqual(parseCodexCsvToScans(`\uFEFF${csv(row())}`), SCANS)
  })

  it('makes no phantom finding of a second newline at end of file', () => {
    assert.deepEqual(parseCodexCsvToScans(`${csv(row())}\n`), SCANS)
  })

  it('handles \\r\\n line endings', () => {
    assert.deepEqual(parseCodexCsvToScans(csv(row()).replaceAll('\n', '\r\n')), SCANS)
  })
})

describe('parseCodexCsvToScans — multi-scan grouping', () => {
  it('emits one entry per configured_scan_id', () => {
    const scans = parseCodexCsvToScans(csv(
      row({ configured_scan_id: 'p:scan-1', repository: 'org/a' }),
      row({ configured_scan_id: 'p:scan-2', repository: 'org/b' }),
      row({ configured_scan_id: 'p:scan-1', repository: 'org/a' }),
    ))
    assert.deepEqual(scans.map((s) => [s.displayName, s.data.findings.length]), [['org/a:scan-1', 2], ['org/b:scan-2', 1]])
  })

  it('keeps the full id when no `:` is present in configured_scan_id', () => {
    const scans = parseCodexCsvToScans(csv(row({ configured_scan_id: 'noprefix-id' })))
    assert.equal(scans[0].displayName, 'alice/widget:noprefix-id')
  })

  it('throws when one scan spans multiple repositories', () => {
    const csvText = csv(
      row({ configured_scan_id: 'p:scan-1', repository: 'org/a' }),
      row({ configured_scan_id: 'p:scan-1', repository: 'org/b' }),
    )
    assert.throws(() => parseCodexCsvToScans(csvText), /multiple repositories/u)
  })

  it('skips rows with no configured_scan_id', () => {
    assert.deepEqual(parseCodexCsvToScans(csv(row({ configured_scan_id: '' }), row())), SCANS)
  })
})
