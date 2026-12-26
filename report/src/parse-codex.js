// Codex Security's CSV export, several scans to a file.

import { normalizeFindingSeverity } from './severity.js'

const REQUIRED_COLUMNS = [
  'finding_url', 'repository', 'title', 'description', 'severity',
  'configured_scan_id', 'relevant_paths',
]

// RFC 4180-ish rows of cells: a quoted field may hold commas, newlines and `""` for a quote.
function parseCsvRows(text) {
  const rows = []
  let row = []
  let field = ''
  let inQuote = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inQuote) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++ }
        else { inQuote = false }
      } else {
        // The run up to the next quote at once: descriptions, always quoted, are most of an export.
        const end = text.indexOf('"', i)
        const stop = end === -1 ? text.length : end
        field += text.slice(i, stop)
        i = stop - 1
      }
    } else if (c === '"') {
      inQuote = true
    } else if (c === ',') {
      row.push(field); field = ''
    } else if (c === '\n' || c === '\r') {
      row.push(field); rows.push(row); row = []; field = ''
      if (c === '\r' && text[i + 1] === '\n') i++
    } else {
      field += c
    }
  }
  if (field !== '' || row.length > 0) { row.push(field); rows.push(row) }
  while (rows.length > 0 && rows.at(-1).length === 1 && rows.at(-1)[0] === '') rows.pop()
  return rows
}

function csvRecords(header, rows) {
  return rows.map((cells) => {
    const record = Object.create(null)
    header.forEach((name, i) => { record[name] = cells[i] ?? '' })
    return record
  })
}

// A byte order mark, as Excel's "CSV UTF-8" starts with, would be part of the first column's name.
export function parseCodexCsvToScans(text) {
  const rows = parseCsvRows(text.replace(/^\uFEFF/u, ''))
  if (rows.length < 2) throw new Error('Codex CSV: empty or missing header row')
  const [header, ...body] = rows
  for (const required of REQUIRED_COLUMNS) {
    if (!header.includes(required)) throw new Error(`Codex CSV: missing required column "${required}"`)
  }

  const byScan = Map.groupBy(csvRecords(header, body).filter((r) => r.configured_scan_id), (r) => r.configured_scan_id)
  if (byScan.size === 0) throw new Error('Codex CSV: no rows with a configured_scan_id')

  const scans = []
  for (const [scanId, records] of byScan) {
    // Refused rather than lumped under one display name.
    const repos = new Set(records.map((r) => r.repository).filter(Boolean))
    if (repos.size > 1) {
      throw new Error(`Codex CSV: scan ${scanId} contains multiple repositories: ${[...repos].join(', ')}`)
    }
    const repo = [...repos][0] || 'unknown-repo'
    // The scan id is `uuid:<github-id>`, of which a person reads the second half.
    const displayName = `${repo}:${scanId.replace(/^[^:]+:/u, '')}`
    scans.push({
      displayName,
      data: { type: 'security', source: 'codex-security', findings: records.map(rowToFinding) },
    })
  }
  return scans
}

function rowToFinding(r) {
  const file = r.relevant_paths.split(' | ').map((s) => s.trim()).find(Boolean) || 'unknown'

  // Title first, as every parser writes it, so the first line names the finding.
  const description = [r.title, r.description].filter(Boolean).join('\n\n')

  const finding = {
    // finding_url is unique per upstream finding, so triage keys off it and survives a reload; the saver takes any
    // non-numeric id, URLs included (triage's client/triage.js).
    id: r.finding_url,
    file,
    // The CSV has no line numbers.
    line: '?',
    severity: (r.severity || 'medium').toLowerCase(),
    description,
    repo: { github: r.repository },
    // No `type`: the CSV has no category, and a synthetic 'security' would print on every run-meta line, telling
    // nothing apart. The report-level one names the document.
  }
  if (r.commit_hash) finding.commitHash = r.commit_hash
  if (r.detected_at) finding.detectedAt = r.detected_at
  if (r.committed_at) finding.committedAt = r.committed_at
  return normalizeFindingSeverity(finding)
}
