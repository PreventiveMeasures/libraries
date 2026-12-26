// Piolium's consolidated audit report, `piolium/final-audit-report.md` (github.com/vigolium/piolium). An agent
// writes it, so the layout varies by mode and run: the pentest template, the mode outline (modes/balanced.ts L6c,
// modes/deep.ts P15) and the assembler's anchored entries are each read, liberally.

import { H2_RE, H3_RE, H4_RE, fenceRanges, normalizeNewlines, parseLabelledFields, splitByHeading, splitLeading } from './md-structure.js'
import { normalizeFindingSeverity } from './severity.js'
import { fingerprintOf } from './finding-id.js'
import { firstLine, labelledParagraph } from './finding.js'
import { parseDeepsecFindings } from './parse-deepsec.js'
import { frozenFencedLines, frozenParagraph } from './parse-piolium-id.js'
import { addToIndex, createIndex, fromIndexRow, indexRows, listFindings, locatedFinding, variantFindings } from './parse-piolium-rows.js'
import {
  CODE_REF_FIELDS, headerSeverity, idCell, idFromToken,
  isVariantsHeading, mapSeverity, parseHeading, preambleMeta,
  resolveSeverity, severityFromId, severityGroupOf,
} from './parse-piolium-tokens.js'


// Not 'summary of findings', the index, which is read apart.
const DETAIL_HEADERS = new Set([
  'technical findings detail', 'technical findings',
  'detailed findings', 'findings detail', 'findings',
])

// Never mined for findings, even carrying id-shaped headings or tables.
const EXCLUDED_HEADERS = /^(?:summary of findings\b|deferred|methodolog|executive|conclusion|attack surface|coverage|discoveries|scope\b|table of contents|contents\b|appendix|recommendation|remediation)/u

// Section names vary run to run (`## HIGH: 3 findings`, `## Confirmed Findings`, emoji prefixes), so a section not
// excluded whose headings carry id-shaped tokens holds findings whatever it is called.
function headingHasId(heading) {
  const { id } = parseHeading(heading)
  return Boolean(id && idFromToken(id))
}
function hasIdBlocks(body) {
  const blocks = splitByHeading(body, H3_RE)
  const list = blocks.length > 0 ? blocks : splitByHeading(body, H4_RE)
  return list.some(({ heading }) => headingHasId(heading))
}

export function parsePioliumFindings(content) {
  const text = normalizeNewlines(content).trim()
  // Any one marker will do, as a project can retitle the H1 or trim the prose sections; with none, a plain
  // `# Title` document is parse-md.js's.
  if (!/^# +Security Audit Report\b/mu.test(text)
    && !/^## +Technical Findings Detail\s*$/imu.test(text)
    && !/^## +Findings by Severity\b/imu.test(text)) return null

  const { head, subs } = splitLeading(text, H2_RE)
  const sections = parseSections(subs)
  // The gap-filler for a sparse block (PoC status, parent, verdict), and the source of last resort.
  const index = createIndex(indexRows(sections['summary of findings'] || ''))
  const meta = preambleMeta(head)

  const findings = []
  const seen = new Set()
  // Variant rows wait here until the document is read: a row is emitted only where no entry, which carries the
  // narrative, claimed its id.
  const pending = []
  const push = ({ id, finding }) => {
    findings.push(finding)
    if (id) seen.add(id)
  }

  for (const [header, body] of Object.entries(sections)) {
    const groupSev = severityGroupOf(header)
    const named = Boolean(groupSev) || DETAIL_HEADERS.has(header) || header.startsWith('findings by severity')
    if (named || (!EXCLUDED_HEADERS.test(header) && hasIdBlocks(body))) {
      for (const entry of parseFindingsBody(body, named ? groupSev : headerSeverity(header), index, pending)) push(entry)
    }
  }

  for (const entry of pending) {
    if (!entry.id || !seen.has(entry.id)) push(entry)
  }

  // The index is the full list, so a report with a truncated detail section still triages every finding.
  for (const row of index.rows.values()) {
    if (!seen.has(row.id)) push({ id: row.id, finding: fromIndexRow(row) })
  }

  if (findings.length === 0) return null

  // The preamble's `**Target**` on each finding, never the H1, which may name a monorepo path: a wrong repo makes
  // links the user can't fix. `**Commit audited**` is `auditedCommit`, not `commitHash`, which the card reads as
  // where the bug landed.
  for (const f of findings) {
    if (meta.repo) f.repo = { github: meta.repo }
    if (meta.commitHash && !f.auditedCommit) f.auditedCommit = meta.commitHash
  }
  keepDeepsecIds(findings, text)

  // No per-finding `type`, as in parse-deepsec.js: Piolium categorizes by severity alone. The report-level one
  // names the document.
  return { type: 'security', source: 'piolium', findings }
}

// A report with counted tiers (`## HIGH (2)`) was read as DeepSec's, so the findings in them have the ids of that
// reading. It has a finding for each `### ` heading, by which they are told, those alike in document order.
function keepDeepsecIds(findings, text) {
  const deepsec = Map.groupBy(parseDeepsecFindings(text, fenceRanges)?.findings.toReversed() ?? [], (f) => {
    const { id, title } = parseHeading(firstLine(f.description))
    return title || id
  })
  for (const f of findings) {
    const before = deepsec.get(firstLine(f.description))?.pop()
    if (before) f._idBasis = fingerprintOf(before)
  }
}

function parseDetailBlocks(blocks, index, pending, sev) {
  const out = []
  let lastId = ''
  for (const { heading, body } of blocks) {
    const groupSev = severityGroupOf(heading)
    if (groupSev) {
      out.push(...parseFindingsBody(body, groupSev, index, pending))
      lastId = ''
    } else if (isVariantsHeading(heading)) {
      out.push(...parseVariantsBlock(body, index, lastId, pending, sev))
    } else {
      const entries = parseFindingBlock(heading, body, index, pending, sev)
      out.push(...entries)
      lastId = entries[0]?.id || lastId
    }
  }
  return out
}

// A `#### ` sub-heading other than Variants is a full entry of its own, as Layout C writes each variant.
function parseFindingBlock(heading, body, index, pending, sev) {
  const { head, subs } = splitLeading(body, H4_RE)
  const parent = parseBlock(heading, head, index, sev)
  // A `### ` heading with no id or index row, over id-shaped `#### ` entries, is a category, not a finding.
  const isCategory = parent !== null && !parent.id
    && subs.some((s) => !isVariantsHeading(s.heading) && headingHasId(s.heading))
  const out = parent && !isCategory ? [parent] : []
  out.push(...parseEntries(subs, index, pending, sev, parent?.id || ''))
  return out
}

// `parentId` is the block before this one, the structural parent for rows naming none.
function parseVariantsBlock(body, index, parentId, pending, sev) {
  const { head, subs } = splitLeading(body, H4_RE)
  pending.push(...variantFindings(head, index, parentId, sev))
  return parseEntries(subs, index, pending, sev, '')
}

// A null `parentId` (a group) parents a Variants table to the entry before it.
function parseEntries(subs, index, pending, sev, parentId) {
  const out = []
  let lastId = ''
  for (const { heading, body } of subs) {
    if (isVariantsHeading(heading)) {
      pending.push(...variantFindings(body, index, parentId ?? lastId, sev))
      continue
    }
    const entry = parseBlock(heading, body, index, sev)
    if (!entry) continue
    out.push(entry)
    lastId = entry.id || lastId
  }
  return out
}

// `### ` blocks are read first, or a `#### Variants` would swallow its `### ` siblings.
function parseFindingsBody(body, sev, index, pending) {
  const h3 = splitByHeading(body, H3_RE)
  if (h3.length > 0) return parseDetailBlocks(h3, index, pending, sev)

  const out = parseEntries(splitByHeading(body, H4_RE), index, pending, sev, null)
  if (out.length > 0) return out

  // A table here is the index again (reports put it under `## Findings by Severity`, the blocks elsewhere), so its
  // rows join the index, emitted only where no block claims them.
  const rows = indexRows(body)
  for (const r of rows) {
    r.severity ||= sev
    r.before.severity ||= sev
    addToIndex(index, r)
    if (!r.id) pending.push({ id: '', finding: fromIndexRow(r, sev) })
  }
  if (rows.length === 0) pending.push(...listFindings(body, sev, index))
  return []
}

const LIVE = { paragraph: labelledParagraph }
const FROZEN = { fencedLines: frozenFencedLines, paragraph: frozenParagraph }

// A block is read twice: for the finding, and with the frozen `parts` and the index's `before` for its id.
function readBlock(headingText, body, rows, groupSeverity, parts) {
  let { id, title, link } = parseHeading(headingText)
  let row = rows.get(id)
  // A bare-title heading adopts the index row of the same title, or the index fallback would emit it again.
  if (!id && title) {
    const wanted = title.toLowerCase()
    row = [...rows.values()].find((r) => r.title.toLowerCase() === wanted)
    id = row?.id ?? ''
  }

  const { fields, labels, prose } = parseLabelledFields(body, parts.fencedLines?.(body))
  const proseClean = prose.split('\n')
    .filter((l) => !/^\s*<a\s[^>]*>\s*<\/a>\s*$/iu.test(l) && !/\*\*Variant of:?\*\*/iu.test(l))
    .join('\n').trim()

  return {
    id, link, row, fields,
    ...resolveSeverity(mapSeverity(fields.severity), mapSeverity(row?.severity), groupSeverity, severityFromId(id)),
    ref: CODE_REF_FIELDS.map((k) => fields[k]).find(Boolean) ?? '',
    lineBullet: /\d+/u.exec(fields.line || fields.lines || '')?.[0] ?? '',
    description: buildDescription(title || id, fields, labels, proseClean, parts.paragraph),
  }
}

function parseBlock(heading, body, index, groupSeverity = '') {
  const headingText = heading.trim()
  if (!headingText) return null

  const read = readBlock(headingText, body, index.rows, groupSeverity, LIVE)
  const { id, link, row, fields } = read
  const finding = locatedFinding(read, readBlock(headingText, body, index.before, groupSeverity, FROZEN))
  const pocStatus = fields['poc status'] || fields.poc || row?.pocStatus
  if (pocStatus) finding.pocStatus = pocStatus
  const reportPath = fields['detailed report'] || (link.endsWith('report.md') ? link : '')
  if (reportPath) finding.reportPath = reportPath
  if (row?.status) finding.status = row.status
  // `**Variant of**` may come without the colon parseLabelledFields needs, so it is read off the raw body.
  const variantOf = /\*\*Variant of:?\*\*\s*\[?([^\]\s)]+)/iu.exec(body)
  const parent = row?.parent || (variantOf ? idCell(variantOf[1]) : '')
  if (parent) finding.parent = parent

  return { id, finding: normalizeFindingSeverity(finding) }
}

// A repeated header concatenates, as concatenated runs (`cat a.md b.md`) and an index split across tables do.
function parseSections(subs) {
  const sections = Object.create(null)
  for (const { heading, body } of subs) {
    const header = heading.trim().toLowerCase()
    if (!header) continue
    sections[header] = header in sections ? `${sections[header]}\n${body}` : body
  }
  return sections
}

// Any other label (`Impact`, or an invented `Residual risk`) is narrative.
const NON_NARRATIVE_FIELDS = new Set([
  ...CODE_REF_FIELDS, 'severity', 'summary', 'files', 'poc',
  'poc status', 'line', 'lines', 'detailed report', 'proof of concept',
  'evidence', 'variant of', 'pattern', 'status', 'id', 'title',
])

// The unlabelled prose after the Summary, as a block often puts its narrative under its labels.
function buildDescription(title, fields, labels, prose, paragraph) {
  const parts = [title]
  if (fields.summary) parts.push(fields.summary)
  if (prose) parts.push(prose)
  for (const [k, v] of Object.entries(fields)) {
    if (!v || NON_NARRATIVE_FIELDS.has(k)) continue
    parts.push(paragraph(labels[k] || k, v))
  }
  return parts.filter(Boolean).join('\n\n')
}
