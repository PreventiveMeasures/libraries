import { cellValue, parseCodeRef, stripBold, tableObjects } from './md-structure.js'
import { fingerprintOf } from './finding-id.js'
import { frozenCells, frozenIdBasis, frozenIdCell } from './parse-piolium-id.js'
import { normalizeFindingSeverity } from './severity.js'
import {
  idCell, leadingId, leadingLink, mapSeverity, resolveSeverity, severityFromId, slugTitle,
} from './parse-piolium-tokens.js'

function indexRowOf(obj, idOf) {
  return {
    id: idOf(obj.id),
    title: cellValue(obj.title),
    severity: cellValue(obj.severity),
    pocStatus: cellValue(obj['poc status'] || obj.poc),
    status: cellValue(obj.status),
    parent: idCell(cellValue(obj.parent)),
    location: cellValue(obj.location),
  }
}

// Each with `before`, the row as the ids have it.
export function indexRows(text) {
  const before = tableObjects(text, frozenCells)
  return tableObjects(text).map((obj, i) => ({ ...indexRowOf(obj, idCell), before: indexRowOf(before[i] ?? obj, frozenIdCell) }))
    .filter((row) => row.id || row.title)
}

export function createIndex(rows) {
  const byId = (list) => new Map(list.filter((row) => row.id).map((row) => [row.id, row]))
  return { rows: byId(rows), before: byId(rows.map((row) => row.before)) }
}

// A row already in the index only gets what it leaves empty.
export function addToIndex(index, row) {
  const known = index.rows.get(row.id)
  if (known) for (const key of Object.keys(known)) known[key] ||= row[key]
  else if (row.id) index.rows.set(row.id, row)
  if (row.before.id && !index.before.has(row.before.id)) index.before.set(row.before.id, row.before)
}

function copyRowFields(finding, row) {
  for (const key of ['pocStatus', 'status', 'parent']) if (row?.[key]) finding[key] = row[key]
}

// Without a location, `piolium:<id>`, or two rows alike in title and tier would share a uuid and dedupe to one.
export function fromIndexRow(row, sevFallback) {
  const { severity, identitySeverity } = resolveSeverity(mapSeverity(row.severity), sevFallback, severityFromId(row.id))
  const finding = locatedFinding({ ref: row.location, id: row.id, severity, identitySeverity, description: stripBold(row.title || row.id) })
  if (row.before) finding._idBasis = fromIndexRow(row.before, sevFallback)._idBasis
  copyRowFields(finding, row)
  return normalizeFindingSeverity(finding)
}

// `_idBasis` is parse-piolium-id.js's frozen reading of `ref`, not parseCodeRef's, which may improve: read that
// module's header before touching either.
export function locatedFinding({ ref, lineBullet = '', id, severity, identitySeverity, description }) {
  const { file, line, locationLink } = parseCodeRef(ref)
  const finding = { file: file || 'unknown', line: line === '?' && lineBullet ? lineBullet : line, severity, description }
  if (locationLink) finding.location = locationLink
  else if (finding.file === 'unknown' && id) finding.location = `piolium:${id}`
  finding._idBasis = frozenIdBasis({ severity: identitySeverity, description, ref, lineBullet, id })
  return finding
}

// `No rate limiting on login` is a finding: what there is none of has to be findings, by some name, or a tier.
const NOTHING_RE = /^(?:none\b|n\/a\b|no (?:(?!(?:of|in|on|for|to|from|against)\b)[\w/,-]+ ){0,6}(?:findings?|issues?|vulnerabilit(?:y|ies)|variants?|weakness(?:es)?|bugs?|candidates|risks|problems|exploits|flaws|defects|results|entries|items)\b|no (?:(?:critical|high|medium|low|informational|or|and)\b[\s/,]*)+(?:[.;:(]|$))/iu

// Each item a `[<id>-<slug>](.../report.md)` link or a bold id and a summary, as the mode outline asks.
export function listFindings(body, sev, index) {
  const out = []
  for (const line of body.split('\n')) {
    const m = /^\s{0,3}(?:[-*+]|\d{1,3}[.)])\s(.+)$/u.exec(line)
    if (!m) continue
    let text = m[1].trim()
    if (/^\*\*[^:*]+:\*\*/u.test(text)) continue

    const linked = leadingLink(text)
    const link = linked?.link ?? ''
    if (linked) {
      text = linked.text
    } else {
      const bold = /^\*\*([^*]+)\*\*(?:\s*[:\u2014\u2013-]+)?\s*(\S.*)?$/u.exec(text)
      if (bold) text = bold[2] ? `${bold[1].trim()} ${bold[2].trim()}` : bold[1].trim()
    }
    if (NOTHING_RE.test(text.replaceAll(/[*_`]/gu, ''))) continue

    const lead = leadingId(text)
    const id = lead?.id ?? ''
    let title = text
    if (lead) {
      const slugT = slugTitle(lead.slug)
      title = slugT && lead.rest ? `${slugT}\n\n${lead.rest}` : (lead.rest || slugT || lead.id)
    }

    const row = index.rows.get(id)
    const tiersOf = (r) => resolveSeverity(mapSeverity(r?.severity), sev, severityFromId(id))
    const finding = { file: 'unknown', line: '?', severity: tiersOf(row).severity, description: stripBold(title) }
    if (id) finding.location = `piolium:${id}`
    else if (link) finding.location = link
    if (link.endsWith('report.md')) finding.reportPath = link
    copyRowFields(finding, row)
    finding._idBasis = fingerprintOf({ ...finding, severity: tiersOf(index.before.get(id)).identitySeverity })
    out.push({ id, finding: normalizeFindingSeverity(finding) })
  }
  return out
}

// Registered as index rows, so a variant's own `#### <id>` entry adopts their fields.
export function variantFindings(tableText, index, parentId, sevFallback) {
  const out = []
  for (const row of indexRows(tableText)) {
    if (!row.parent && parentId) row.parent = parentId
    addToIndex(index, row)
    out.push({ id: row.id, finding: fromIndexRow(row, sevFallback) })
  }
  if (out.length > 0) return out
  const items = listFindings(tableText, sevFallback, index)
  if (parentId) for (const { finding } of items) finding.parent ||= parentId
  return items
}
