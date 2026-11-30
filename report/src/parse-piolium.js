// Piolium's consolidated audit report, `piolium/final-audit-report.md` (github.com/vigolium/piolium). An agent
// writes it, so the layout varies by mode and run: the pentest template, the mode outline (modes/balanced.ts L6c,
// modes/deep.ts P15) and the assembler's anchored entries are each read, liberally; the tests hold one of each.

import { H2_RE, H3_RE, H4_RE, normalizeNewlines, parseLabelledFields, splitByHeading, splitLeading, tableObjects } from './md-structure.js'
import { normalizeFindingSeverity } from './severity.js'
import { fromIndexRow, indexRowOf, listFindings, locatedFinding, variantFindings } from './parse-piolium-rows.js'
import {
  CODE_REF_FIELDS, headerSeverity, idCell, idFromToken,
  isVariantsHeading, mapSeverity, parseHeading, preambleMeta,
  resolveSeverity, severityFromId, severityGroupOf,
} from './parse-piolium-tokens.js'


// Section headers whose body holds the findings. Deliberate non-matches:
// 'summary of findings' (the index, read separately), the excluded
// appendices, and the prose/link sections.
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
  // `## Summary of Findings` by id: the gap-filler for a sparse block (PoC status, parent, verdict), and the source
  // of last resort.
  const index = new Map(tableObjects(sections['summary of findings'] || '').map(indexRowOf).filter((row) => row.id).map((row) => [row.id, row]))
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
  const emit = (entries) => { for (const entry of entries) push(entry) }

  for (const [header, body] of Object.entries(sections)) {
    // A findings section: a severity group (`## Critical Findings`), a findings header, or any other section with
    // id-shaped headings, a leading severity word supplying its tier.
    const groupSev = severityGroupOf(header)
    if (groupSev || DETAIL_HEADERS.has(header) || header.startsWith('findings by severity')) {
      emit(parseFindingsBody(body, groupSev, index, pending))
    } else if (!EXCLUDED_HEADERS.test(header) && hasIdBlocks(body)) {
      emit(parseFindingsBody(body, headerSeverity(header), index, pending))
    }
  }

  for (const entry of pending) {
    if (!entry.id || !seen.has(entry.id)) push(entry)
  }

  // Anything the index lists but no block described, from its row alone: the index is the full list, so a report
  // with a truncated detail section still triages every finding.
  for (const row of index.values()) {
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

  // No per-finding `type`, as in parse-deepsec.js: Piolium categorizes by severity alone. The report-level one
  // names the document.
  return { type: 'security', source: 'piolium', findings }
}

// The `### ` blocks of a findings section or section-level severity
// group, tier in `sev`: each a finding, a severity group of its own, or
// a `### Variants` block parented to the block before it.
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

// A `### ` finding block: the head, before any `#### `, is the finding.
// A `#### Variants` sub-heading defers its rows to `pending`; any other
// is a full entry of its own, as Layout C writes each variant.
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

// `### Variants` as its own block: tables defer to pending, `#### <id>`
// sub-blocks are the variants' entries. `parentId` is the block before
// this one, the structural parent for rows naming none.
function parseVariantsBlock(body, index, parentId, pending, sev) {
  const { head, subs } = splitLeading(body, H4_RE)
  pending.push(...variantFindings(head, index, parentId, sev))
  return parseEntries(subs, index, pending, sev, '')
}

// The `#### ` entries under a block or group, each a finding, except that a `#### Variants` table defers its rows
// to `pending`, under `parentId` or, where that is null (a group), the entry before it.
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

// A findings section's or group's body: `### ` blocks, read first or a `#### Variants` would swallow its `### `
// siblings, else `#### ` entries, a table or a list. Prose alone ("None identified.") yields nothing.
function parseFindingsBody(body, sev, index, pending) {
  const h3 = splitByHeading(body, H3_RE)
  if (h3.length > 0) return parseDetailBlocks(h3, index, pending, sev)

  const out = parseEntries(splitByHeading(body, H4_RE), index, pending, sev, null)
  if (out.length > 0) return out

  // A table here is the index again (reports put it under `## Findings by Severity`, the blocks elsewhere), so its
  // rows join the index, emitted only where no block claims them; a row without an id defers to `pending`.
  const rows = tableObjects(body).map(indexRowOf).filter((r) => r.id || r.title)
  for (const r of rows) {
    if (!r.severity && sev) r.severity = sev
    if (r.id && !index.has(r.id)) index.set(r.id, r)
    else if (!r.id) pending.push({ id: '', finding: fromIndexRow(r, sev) })
  }
  if (rows.length === 0) pending.push(...listFindings(body, sev, index))
  return []
}

function parseBlock(heading, body, index, groupSeverity = '') {
  const headingText = heading.trim()
  if (!headingText) return null

  let { id, title, link } = parseHeading(headingText)
  let row = index.get(id)
  // A bare-title heading adopts the index row of the same title, or the index fallback would emit it again.
  if (!id && title) {
    const wanted = title.toLowerCase()
    row = [...index.values()].find((r) => r.title.toLowerCase() === wanted)
    id = row?.id ?? ''
  }

  const { fields, labels, prose } = parseLabelledFields(body)

  // Precedence: the block's own bullet, the index row, the enclosing group, the id's prefix, then medium, where an
  // unknown tier stays visible.
  const { severity, identitySeverity } = resolveSeverity(
    mapSeverity(fields.severity), mapSeverity(row?.severity), groupSeverity, severityFromId(id),
  )

  // A `**Line:**` / `**Lines:**` bullet supplies the line when the
  // reference itself carries none.
  const lineBullet = /\d+/u.exec(fields.line || fields.lines || '')?.[0] ?? ''

  // `**Variant of** [p10-011](#p10-011)` names the parent, colon or not, so it is read off the raw body; it and
  // `<a id>` anchors stay out of the description.
  const variantOf = /\*\*Variant of:?\*\*\s*\[?([^\]\s)]+)/iu.exec(body)
  const proseClean = prose.split('\n')
    .filter((l) => !/^\s*<a\s[^>]*>\s*<\/a>\s*$/iu.test(l) && !/\*\*Variant of:?\*\*/iu.test(l))
    .join('\n').trim()

  const finding = locatedFinding({
    ref: CODE_REF_FIELDS.map((k) => fields[k]).find(Boolean) ?? '', lineBullet, id, severity, identitySeverity,
    description: buildDescription(title || id, fields, labels, proseClean),
  })
  // Provenance, as plain strings an export can cite, as parse-md.js keeps branch and status.
  const pocStatus = fields['poc status'] || fields.poc || row?.pocStatus
  if (pocStatus) finding.pocStatus = pocStatus
  const reportPath = fields['detailed report'] || (link.endsWith('report.md') ? link : '')
  if (reportPath) finding.reportPath = reportPath
  if (row?.status) finding.status = row.status
  const parent = row?.parent || (variantOf ? idCell(variantOf[1]) : '')
  if (parent) finding.parent = parent

  return { id, finding: normalizeFindingSeverity(finding) }
}

// The `## ` sections by case-folded header, null-prototype. A repeated one concatenates, as concatenated runs
// (`cat a.md b.md`) and an index split across tables repeat theirs.
function parseSections(subs) {
  const sections = Object.create(null)
  for (const { heading, body } of subs) {
    const header = heading.trim().toLowerCase()
    if (!header) continue
    sections[header] = header in sections ? `${sections[header]}\n${body}` : body
  }
  return sections
}

// Fields kept out of the description; any other label (`Impact`, or an invented `Residual risk`) is narrative.
const NON_NARRATIVE_FIELDS = new Set([
  ...CODE_REF_FIELDS, 'severity', 'summary', 'files', 'poc',
  'poc status', 'line', 'lines', 'detailed report', 'proof of concept',
  'evidence', 'variant of', 'pattern', 'status', 'id', 'title',
])

// The heading, the Summary label and the unlabelled prose (a block often puts its narrative under its labels),
// then each narrative label as `**Label:** value` in its own spelling.
function buildDescription(title, fields, labels, prose) {
  const parts = [title]
  if (fields.summary) parts.push(fields.summary)
  if (prose) parts.push(prose)
  for (const [k, v] of Object.entries(fields)) {
    if (!v || NON_NARRATIVE_FIELDS.has(k)) continue
    parts.push(`**${labels[k] || k}:** ${v}`)
  }
  return parts.filter(Boolean).join('\n\n')
}
