import { cellValue, parseCodeRef, stripBold, tableObjects } from './md-structure.js'
import { fingerprintOf } from './finding-id.js'
import { frozenCells, frozenIdBasis, frozenIdCell } from './parse-piolium-id.js'
import { normalizeFindingSeverity } from './severity.js'
import {
  idCell, leadingId, leadingLink, mapSeverity, resolveSeverity, severityFromId, slugTitle,
} from './parse-piolium-tokens.js'

function rowOf(obj, idOf) {
  return {
    id: idOf(obj.id || ''),
    title: cellValue(obj.title),
    severity: cellValue(obj.severity),
    pocStatus: cellValue(obj['poc status'] || obj.poc),
    status: cellValue(obj.status),
    parent: idCell(cellValue(obj.parent || '')),
    location: cellValue(obj.location),
  }
}

// `before` is the row as the ids have it (parse-piolium-id.js).
export function indexRows(text) {
  const before = tableObjects(text, frozenCells)
  return tableObjects(text).map((obj, i) => ({ ...rowOf(obj, idCell), before: rowOf(before[i] ?? obj, frozenIdCell) }))
    .filter((row) => row.id || row.title)
}

// `rows` by id, and `before` the same of what each row has as its `before`.
export function createIndex(rows) {
  const byId = (list) => new Map(list.filter((row) => row.id).map((row) => [row.id, row]))
  return { rows: byId(rows), before: byId(rows.map((row) => row.before)) }
}

// A row the index has already only fills what that one leaves empty.
export function addToIndex(index, row) {
  const known = index.rows.get(row.id)
  if (known) for (const key of Object.keys(known)) known[key] ||= row[key]
  else if (row.id) index.rows.set(row.id, row)
  const { before } = row
  if (before.id && !index.before.has(before.id)) index.before.set(before.id, before)
}

function readRow(row, sevFallback) {
  const tiers = resolveSeverity(mapSeverity(row.severity), sevFallback, severityFromId(row.id))
  return { ...tiers, ref: row.location || '', id: row.id, description: stripBold(row.title || row.id) }
}

// Without a location, `piolium:<id>`, or two rows alike in title and tier would share a uuid and dedupe to one.
export function fromIndexRow(row, sevFallback = '') {
  const finding = locatedFinding(readRow(row, sevFallback), readRow(row.before, sevFallback))
  for (const key of ['pocStatus', 'status', 'parent']) if (row[key]) finding[key] = row[key]
  return normalizeFindingSeverity(finding)
}

// `_idBasis` is parse-piolium-id.js's frozen reading, of `before`, not parseCodeRef's of `ref`, which may improve:
// read that module's header before touching either.
export function locatedFinding({ ref, lineBullet = '', id, severity, description }, before) {
  const { file, line, locationLink } = parseCodeRef(ref)
  const finding = { file: file || 'unknown', line: line === '?' && lineBullet ? lineBullet : line, severity, description }
  if (locationLink) finding.location = locationLink
  else if (finding.file === 'unknown' && id) finding.location = `piolium:${id}`
  finding._idBasis = frozenIdBasis({ ...before, severity: before.identitySeverity })
  return finding
}

// An item that says a tier has nothing. A title can open on "No" too (`No rate limiting on login`), so what there is
// none of decides: findings, by some name, or the tier alone.
const NOTHING_RE = /^(?:none\b|n\/a\b|no (?:(?!(?:on|in|of|for|to|from|against|before|when|lets|allows)\b)[\w/,-]+ ){0,6}(?:findings?|issues?|vulnerabilit(?:y|ies)|variants?|weakness(?:es)?|bugs?|candidates|risks|problems|exploits|flaws|defects|results|entries|items)\b|no (?:(?:critical|high|medium|low|informational|or|and|severity)\b[\s/,-]*)+(?:[.;:(]|$))/iu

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
    if (!linked && NOTHING_RE.test(text.replaceAll(/[*_`]/gu, ''))) continue

    const lead = leadingId(text)
    const id = lead?.id ?? ''
    let title = text
    if (lead) {
      const slugT = slugTitle(lead.slug)
      title = slugT && lead.rest ? `${slugT}\n\n${lead.rest}` : (lead.rest || slugT || lead.id)
    }

    const row = index.rows.get(id)
    const tierOf = (r) => resolveSeverity(mapSeverity(r?.severity), sev, severityFromId(id))
    const { severity } = tierOf(row)
    const { identitySeverity } = tierOf(index.before.get(id))
    const finding = { file: 'unknown', line: '?', severity, description: stripBold(title) }
    if (id) finding.location = `piolium:${id}`
    else if (link) finding.location = link
    if (link.endsWith('report.md')) finding.reportPath = link
    for (const key of ['pocStatus', 'status', 'parent']) if (row?.[key]) finding[key] = row[key]
    if (identitySeverity !== severity) finding._idBasis = fingerprintOf({ ...finding, severity: identitySeverity })
    out.push({ id, finding: normalizeFindingSeverity(finding) })
  }
  return out
}

// Registered as index rows, so a variant's own `#### <id>` entry adopts their fields.
export function variantFindings(tableText, index, parentId, sevFallback = '') {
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
