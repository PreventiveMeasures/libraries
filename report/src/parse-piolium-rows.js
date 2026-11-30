// Piolium's table rows and list items as findings, every table reduced to one row shape. parse-piolium.js reads
// the document and its finding blocks.

import { cellValue, parseCodeRef, stripBold, tableObjects } from './md-structure.js'
import { frozenIdBasis } from './parse-piolium-id.js'
import { normalizeFindingSeverity } from './severity.js'
import {
  idCell, leadingId, leadingLink, mapSeverity, resolveSeverity, severityFromId, slugTitle,
} from './parse-piolium-tokens.js'

// A table row in the shape every table here reduces to; the PoC column is `PoC Status` or plain `PoC`.
export function indexRowOf(obj) {
  return {
    id: idCell(obj.id || ''),
    title: cellValue(obj.title),
    severity: cellValue(obj.severity),
    pocStatus: cellValue(obj['poc status'] || obj.poc),
    status: cellValue(obj.status),
    parent: idCell(cellValue(obj.parent || '')),
    location: cellValue(obj.location),
  }
}

// A finding known only from a table row. Its location, where it has none, is `piolium:<id>`, or two rows alike in
// title and tier would share a uuid and dedupe to one.
export function fromIndexRow(row, sevFallback = '') {
  const { severity, identitySeverity } = resolveSeverity(mapSeverity(row.severity), sevFallback, severityFromId(row.id))
  const finding = locatedFinding({ ref: row.location || '', id: row.id, severity, identitySeverity, description: stripBold(row.title || row.id) })
  for (const key of ['pocStatus', 'status', 'parent']) if (row[key]) finding[key] = row[key]
  return normalizeFindingSeverity(finding)
}

// A finding at the code reference `ref`, or at `piolium:<id>` where it has none, its line from `lineBullet` where
// `ref` has none. `_idBasis` is parse-piolium-id.js's frozen reading of `ref`, not parseCodeRef's, which may
// improve: read that module's header before touching either.
export function locatedFinding({ ref, lineBullet = '', id, severity, identitySeverity, description }) {
  const { file, line, locationLink } = parseCodeRef(ref)
  const finding = { file: file || 'unknown', line: line === '?' && lineBullet ? lineBullet : line, severity, description }
  if (locationLink) finding.location = locationLink
  else if (finding.file === 'unknown' && id) finding.location = `piolium:${id}`
  finding._idBasis = frozenIdBasis({ severity: identitySeverity, description, ref, lineBullet, id })
  return finding
}

// Findings as a list, each item a `[<id>-<slug>](.../report.md)` link or a bold id and a summary, as the mode
// outline asks; label bullets and "none" placeholders aren't findings.
export function listFindings(body, sev, index) {
  const out = []
  for (const line of body.split('\n')) {
    const m = /^\s{0,3}(?:[-*+]|\d{1,3}[.)])\s+(.+)$/u.exec(line)
    if (!m) continue
    let text = m[1].trim()
    if (/^\*\*[^:*]+:\*\*/u.test(text)) continue

    // The item leads with a link or a bold token; either way it reads as `<id or title> <summary>` from here.
    const linked = leadingLink(text)
    const link = linked?.link ?? ''
    if (linked) {
      text = linked.text
    } else {
      const bold = /^\*\*([^*]+)\*\*\s*[:\u2014\u2013-]*\s*(.*)$/u.exec(text)
      if (bold) text = bold[2] ? `${bold[1].trim()} ${bold[2].trim()}` : bold[1].trim()
    }
    if (/^(?:none\b|no |n\/a\b)/iu.test(text)) continue

    // An id-led item takes its title from the slug and keeps the
    // summary as its body; anything else is title only.
    const lead = leadingId(text)
    const id = lead?.id ?? ''
    let title = text
    if (lead) {
      const slugT = slugTitle(lead.slug)
      title = slugT && lead.rest ? `${slugT}\n\n${lead.rest}` : (lead.rest || slugT || lead.id)
    }

    const row = index.get(id)
    const { severity, identitySeverity } = resolveSeverity(mapSeverity(row?.severity), sev, severityFromId(id))
    const finding = { file: 'unknown', line: '?', severity, description: stripBold(title) }
    if (id) finding.location = `piolium:${id}`
    else if (link) finding.location = link
    if (link.endsWith('report.md')) finding.reportPath = link
    for (const key of ['pocStatus', 'status', 'parent']) if (row?.[key]) finding[key] = row[key]
    out.push({ id, finding: normalizeFindingSeverity(finding, identitySeverity) })
  }
  return out
}

// Variant rows as findings, parented to the enclosing block where they name none, and registered as index rows,
// so a variant's own `#### <id>` entry adopts their fields. Without a table, a list.
export function variantFindings(tableText, index, parentId, sevFallback = '') {
  const out = []
  for (const obj of tableObjects(tableText)) {
    const row = indexRowOf(obj)
    if (!row.id && !row.title) continue
    if (!row.parent && parentId) row.parent = parentId
    if (row.id && !index.has(row.id)) index.set(row.id, row)
    out.push({ id: row.id, finding: fromIndexRow(row, sevFallback) })
  }
  if (out.length > 0) return out
  const items = listFindings(tableText, sevFallback, index)
  if (parentId) for (const { finding } of items) finding.parent ||= parentId
  return items
}
