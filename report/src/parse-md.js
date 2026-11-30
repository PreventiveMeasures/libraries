// Claude Security's markdown findings (not in the README): `# Title` blocks of optional `## ` sections, a `---`
// line and `**Label:** value` metadata. The site is the `## Location` line, else the first `## Evidence` row.

import { frozenIdBasis } from './parse-md-id.js'
import { normalizeFindingSeverity } from './severity.js'
import { SEVERITIES } from './finding.js'
import { LIST_MARKER_RE, findMdLink, labelledValues, normalizeNewlines, splitHeadingLine, splitUnfenced, unescapeMd } from './md-structure.js'

const VALID_SEVERITIES = new Set([...SEVERITIES, 'informative'])

export function parseMarkdownFindings(content) {
  const text = normalizeNewlines(content).trim()
  // These documents start on an h1; anything else is null, so the caller reports the JSON error instead.
  if (!text.startsWith('# ')) return null

  // Each finding starts at a `# ` line outside fenced code, as a `# comment` in a shell or Python snippet is the
  // snippet's. Empty chunks drop out.
  const findings = splitUnfenced(text, /^# /gmu).slice(1).filter((b) => b.trim()).map(parseBlock).filter(Boolean)
  if (findings.length === 0) return null

  // `source` names the product for the viewer, where an extension can be renamed. `type` is the product's category,
  // as for every source-marked report; a finding's `**Category:**` is its issue class, not its run.
  return { type: 'security', source: 'claude-security', findings }
}

function parseBlock(block) {
  const { title, body } = splitHeadingLine(block)
  if (!title) return null

  const { sectionsText, metaText } = splitBody(body)
  const sections = parseSections(sectionsText)
  const meta = labelledValues(metaText, /\*\*([^:]+):\*\*\s*(.+)/gu)
  const evidence = evidenceRows(sections.evidence || '')
  // `## Location`, else the first `## Evidence` row, the primary site by the format's convention. Every row also
  // lands on `finding.evidence`.
  const { file, line, locationLink } = parseLocation(sections.location || evidence[0]?.ref || '')

  // Medium when missing or unrecognized, so an unparsable finding stays
  // visible rather than dropping out silently.
  const sevRaw = (meta.severity || '').toLowerCase()
  const severity = VALID_SEVERITIES.has(sevRaw) ? sevRaw : 'medium'

  const description = buildDescription(title, sections, evidence.length > 0)

  const finding = { file: file || 'unknown', line, severity, description }
  if (locationLink) finding.location = locationLink
  if (evidence.length > 0) finding.evidence = evidence.map(evidenceEntry)
  // Fields, not description, as a native dump carries them, which render-finding.js can collapse into a <details>.
  // The export writes them as sections that parse-deepview-fields.js narrativeSplit reads back as fields.
  if (sections['reproduction steps']) finding.reproduction = normalizeStepList(sections['reproduction steps'])
  if (sections['recommended fix']) finding.recommendation = sections['recommended fix']
  if (meta.repository) finding.repo = { github: meta.repository }
  // Auxiliary metadata, kept as plain strings: nothing renders these
  // specifically, but the markdown export prints what a finding carries.
  if (meta.branch) finding.branch = meta.branch
  if (meta['date created']) finding.dateCreated = meta['date created']
  if (meta.status) finding.status = meta.status
  // The issue class the report filed it under, as written; not `type`, which names a native dump's analyzer run.
  if (meta.category) finding.category = meta.category
  // The id hashes parse-md-id.js's own frozen parse of the block as the fence-blind split this replaced cut it (at
  // any `# ` line, a snippet's comment too), so a finding keeps the id its triage was stored under. Read that
  // module's header before touching either side.
  const cut = block.indexOf('\n# ')
  const idBasis = frozenIdBasis(cut === -1 ? block : block.slice(0, cut + 1))
  if (idBasis) finding._idBasis = idBasis

  return normalizeFindingSeverity(finding)
}

// The sections half (before the first `---`) and the metadata half
// (from there to the next `---` or the end).
function splitBody(body) {
  const dashRe = /^---\s*$/mu
  const dashMatch = dashRe.exec(body)
  if (!dashMatch) return { sectionsText: body, metaText: '' }
  const sectionsText = body.slice(0, dashMatch.index).trim()
  const rest = body.slice(dashMatch.index + dashMatch[0].length).replace(/^\n/u, '')
  const next = dashRe.exec(rest)
  const metaText = next ? rest.slice(0, next.index) : rest
  return { sectionsText, metaText }
}

// Named sections, split on `## Header`. Whatever precedes the first
// heading is dropped.
function parseSections(sectionsText) {
  const parts = sectionsText.split(/^## /mu).slice(1).map((part) => splitHeadingLine(part))
  return Object.fromEntries(parts.filter((p) => p.title).map((p) => [p.title.toLowerCase(), p.body.trim()]))
}

// A `## Location` line or `## Evidence` row: the file, the line from a `#L` anchor or a `:` suffix (a range kept
// whole, the template's en or em dash as a hyphen), and the url, or else the raw text, which finding-id.js keys off
// without a fileHash; `linked` says which.
function parseLocation(loc) {
  let file = '', line = '?', locationLink = ''
  // findMdLink reads a Next.js path such as `app/(main)/[id]/page.ts`, which a label stopping at `]` misses.
  const link = findMdLink(loc)
  if (link) {
    file = link.label.trim()
    locationLink = link.url.trim()
    const lineFromUrl = locationLink.match(/#L(\d+)(?:-L?(\d+))?/u)
    if (lineFromUrl) line = lineFromUrl[2] ? `${lineFromUrl[1]}-${lineFromUrl[2]}` : lineFromUrl[1]
  } else {
    file = loc.trim()
    locationLink = loc.trim()
  }
  // The path without backticks or markdown escapes, as the displays print it and a blob URL addresses it. The url
  // stays as written: reports don't escape there, and it keys the id.
  file = unescapeMd(file.replaceAll('`', '')).trim()
  // A `:42` or `:10-20` suffix (or with an en or em dash): the line only where the anchor gave none, but shed from
  // the path either way.
  const colonMatch = file.match(/^(.+):(\d+)(?:\s*[-\u2013\u2014]\s*L?(\d+))?$/u)
  if (colonMatch) {
    file = colonMatch[1]
    if (line === '?') line = colonMatch[3] ? `${colonMatch[2]}-${colonMatch[3]}` : colonMatch[2]
  }
  return { file, line, locationLink, linked: link !== null }
}

// `## Reproduction steps` written as one list item: a run-in enumeration (`1. 1) Save 2) Restart`) becomes a line
// per step, numbered as the report numbered them, and a lone step loses its marker. The run-in reading is tried
// behind the item's marker, then at its start; the id reads the raw block, so this moves none.
function normalizeStepList(text) {
  const lines = text.split('\n')
  const at = lines.findIndex((line) => line.trim())
  if (at === -1 || !LIST_MARKER_RE.test(lines[at])) return text
  if (lines.some((line, i) => i !== at && LIST_MARKER_RE.test(line))) return text
  const item = lines[at].replace(/^ */u, '')
  const body = item.replace(LIST_MARKER_RE, '')
  if (!body.trim()) return text
  const steps = runInSteps(body) ?? runInSteps(item)
  // An enumeration neither reading takes apart stays as it was, behind an outer marker (`1. 3) Later 2) Earlier`)
  // or as the item itself (`3) Later 2) Earlier`), whose first number unwrapping would drop.
  if (steps === null && (LIST_MARKER_RE.test(body) || RUN_IN_HEAD_RE.test(item))) return text
  const read = steps === null ? [body]
    : steps.length === 1 ? [steps[0].step]
      : steps.map(({ number, step }) => `${number}. ${step}`)
  lines.splice(at, 1, ...read)
  return lines.join('\n')
}

// A run-in step marker, `2)` between blanks or ends; a number in parens (`curl(1)`, `(2) results`) is none.
const RUN_IN_STEP_RE = /(?:^|[ \t])(\d{1,9})\)(?=[ \t]|$)/gu
// The same marker, asked of a text's own start.
const RUN_IN_HEAD_RE = /^\d{1,9}\)(?=[ \t]|$)/u

// `1) Save 2) Restart` as a step per marker, or null unless the first marker opens the text, the numbers ascend
// (so a cited `RFC 2616) ...` splits nothing) and no marker is empty (a truncated `1) Save 2)`).
function runInSteps(text) {
  const marks = [...text.matchAll(RUN_IN_STEP_RE)]
  if (marks.length === 0 || marks[0].index !== 0) return null
  const steps = []
  for (const [i, mark] of marks.entries()) {
    const number = Number(mark[1])
    if (i > 0 && number <= steps[i - 1].number) return null
    const step = text.slice(mark.index + mark[0].length, marks[i + 1]?.index).trim()
    if (!step) return null
    steps.push({ number, step })
  }
  return steps
}

// `## Evidence` rows: each numbered or bulleted line a reference, the lines under it its note. Without markers, a
// single line or the first line with a link is the one row; other prose is none and stays in the description.
const EVIDENCE_ITEM_RE = /^[ \t]*(?:\d+[.)]|[-*+])\s+/u

function evidenceRows(text) {
  const rows = []
  for (const line of text.split('\n')) {
    if (EVIDENCE_ITEM_RE.test(line)) rows.push({ ref: line.replace(EVIDENCE_ITEM_RE, '').trim(), note: [] })
    else if (rows.length > 0 && line.trim()) rows.at(-1).note.push(line.trim())
  }
  if (rows.length === 0) {
    const bare = text.split('\n').map((l) => l.trim()).filter(Boolean)
    const at = bare.findIndex((l) => findMdLink(l) !== null)
    if (at === -1 && bare.length !== 1) return []
    const refAt = at === -1 ? 0 : at
    rows.push({ ref: bare[refAt], note: bare.filter((_, i) => i !== refAt) })
  }
  return rows.filter((r) => r.ref)
}

// One row as it lands on the finding: `url` only where the row had a link, as the raw-text fallback is an id
// discriminator, not an href for a renderer.
function evidenceEntry({ ref, note }) {
  const { file, line, locationLink, linked } = parseLocation(ref)
  const entry = { file: file || 'unknown', line }
  if (locationLink && linked) entry.url = locationLink
  const text = note.join('\n')
  if (text) entry.text = text
  return entry
}

// The title and sections, each labelled `**Label:**` as every parser writes a narrative field, the rest verbatim.
function buildDescription(title, sections, hasEvidenceRows) {
  const bodyParts = [title]
  if (sections.details) bodyParts.push(sections.details)
  // An Evidence section that parsed into rows is on `finding.evidence`; free prose that parsed into none stays.
  if (sections.evidence && !hasEvidenceRows) bodyParts.push(`**Evidence:**\n${sections.evidence}`)
  if (sections.impact) bodyParts.push(`**Impact:** ${sections.impact}`)
  return bodyParts.join('\n\n')
}
