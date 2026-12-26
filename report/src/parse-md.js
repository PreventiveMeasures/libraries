// Claude Security's markdown findings (not in the README): `# Title` blocks of optional `## ` sections, a `---`
// line and `**Label:** value` metadata.

import { frozenIdBasis } from './parse-md-id.js'
import { normalizeFindingSeverity } from './severity.js'
import { SEVERITIES, labelledParagraph } from './finding.js'
import { LIST_MARKER_RE, closedFences, findMdLink, inFence, labelledValues, normalizeNewlines, splitHeadingLine, splitUnfenced, unescapeMd, unfencedMatches } from './md-structure.js'

const VALID_SEVERITIES = new Set([...SEVERITIES, 'informative'])

export function parseMarkdownFindings(content) {
  const text = normalizeNewlines(content).trim()
  // These documents start on an h1; anything else is null, so the caller reports the JSON error instead.
  if (!text.startsWith('# ')) return null

  // Outside fenced code, as a `# comment` in a shell or Python snippet is the snippet's.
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
  const meta = labelledValues(metaText, /\*\*([^:*\n]+):\*\*[^\S\n]*(\S.*)/gu)
  const evidence = evidenceRows(sections.evidence || '')
  // The first `## Evidence` row is the primary site by the format's convention.
  const { file, line, locationLink } = parseLocation(sections.location || evidence[0]?.ref || '')

  // Medium, so an unparsable finding stays visible rather than dropping out silently.
  const sevRaw = (meta.severity || '').toLowerCase()
  const severity = VALID_SEVERITIES.has(sevRaw) ? sevRaw : 'medium'

  const description = buildDescription(title, sections, evidence.length > 0)

  const finding = { file: file || 'unknown', line, severity, description }
  if (locationLink) finding.location = locationLink
  if (evidence.length > 0) finding.evidence = evidence.map(evidenceEntry)
  // Fields, not description, as a native dump carries them, which render-finding.js can collapse into a <details>.
  if (sections['reproduction steps']) finding.reproduction = normalizeStepList(sections['reproduction steps'])
  if (sections['recommended fix']) finding.recommendation = sections['recommended fix']
  if (meta.repository) finding.repo = { github: meta.repository }
  // Nothing renders these specifically, but the markdown export prints what a finding carries.
  if (meta.branch) finding.branch = meta.branch
  if (meta['date created']) finding.dateCreated = meta['date created']
  if (meta.status) finding.status = meta.status
  if (meta.category) finding.category = meta.category
  // The id hashes parse-md-id.js's own frozen parse of the block as the fence-blind split this replaced cut it (at
  // any `# ` line, a snippet's comment too), so a finding keeps the id its triage was stored under. Read that
  // module's header before touching either side.
  const cut = block.indexOf('\n# ')
  const idBasis = frozenIdBasis(cut === -1 ? block : block.slice(0, cut + 1))
  if (idBasis) finding._idBasis = idBasis

  return normalizeFindingSeverity(finding)
}

// Outside fenced code, as a `---` opening a quoted YAML file, or a `## ` comment in a script, is the snippet's.
function splitBody(body) {
  const [rule, next] = unfencedMatches(body, /^---\s*$/gmu, closedFences(body))
  if (!rule) return { sectionsText: body, metaText: '' }
  return { sectionsText: body.slice(0, rule.index).trim(), metaText: body.slice(rule.index + rule[0].length, next?.index) }
}

function parseSections(sectionsText) {
  const parts = splitUnfenced(sectionsText, /^## /gmu, closedFences(sectionsText)).slice(1).map((part) => splitHeadingLine(part))
  // Evidence keeps its first line's indent, which tells the items of its list from those under one.
  const trim = (name, body) => (name === 'evidence' ? body.replace(/^\s*\n/u, '').trimEnd() : body.trim())
  return Object.fromEntries(parts.map((p) => [p.title.toLowerCase(), p.body]).filter(([name]) => name).map(([name, body]) => [name, trim(name, body)]))
}

// Without a link the raw text stands in for the url, which finding-id.js keys off without a fileHash.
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
  // A range is kept whole, the template's en or em dash as a hyphen.
  const colonMatch = file.match(/^(.+):(\d+)(?:\s*[-\u2013\u2014]\s*L?(\d+))?$/u)
  if (colonMatch) {
    file = colonMatch[1]
    if (line === '?') line = colonMatch[3] ? `${colonMatch[2]}-${colonMatch[3]}` : colonMatch[2]
  }
  return { file, line, locationLink, linked: link !== null }
}

const indentOf = (line) => /^ */u.exec(line)[0].length

// A run-in enumeration in one list item (`1. 1) Save 2) Restart`) as a line per step. The id reads the raw block,
// so this moves none.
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
  // What the item holds below was indented to its text, which no marker indents now: left there, a snippet's fence
  // is indented code. A line short of that text may be past the item, a snippet of its own with it.
  const margin = LIST_MARKER_RE.exec(lines[at])[0].length
  const rest = lines.slice(at + 1)
  const past = rest.findIndex((line) => line.trim() && indentOf(line) < margin)
  const own = past === -1 ? rest : rest.slice(0, past)
  // One width for all, or a snippet's lines would shift against each other: behind two markers (`1. 1) Run:`) they
  // can be either item's.
  const under = read.length > 1 ? 0 : own.filter((line) => line.trim())
    .reduce((least, line) => Math.min(least, indentOf(line)), lines[at].lastIndexOf(read[0]))
  return [...lines.slice(0, at), ...read, ...own.map((line) => line.slice(Math.min(under, indentOf(line)))), ...rest.slice(own.length)].join('\n')
}

// A run-in step marker, `2)` between blanks or ends; a number in parens (`curl(1)`, `(2) results`) is none.
const RUN_IN_STEP_RE = /(?:^|[ \t])(\d{1,9})\)(?=[ \t]|$)/gu
const RUN_IN_HEAD_RE = /^\d{1,9}\)(?=[ \t]|$)/u

// Null unless the numbers ascend (so a cited `RFC 2616) ...` splits nothing) and no marker is empty (a truncated
// `1) Save 2)`).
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

// Without markers, a single line or the first line with a link is the row; other prose stays in the description.
const EVIDENCE_ITEM_RE = /^([ \t]*)(?:\d+[.)]|[-*+])\s+/u

const width = (s) => s.replaceAll('\t', '    ').length

// An item indented to the row's own text, or a line of a snippet such as a diff, is the row's note.
function evidenceRows(text) {
  const rows = []
  const ranges = closedFences(text)
  let pos = 0
  for (const line of text.split('\n')) {
    const item = inFence(ranges, pos) ? null : EVIDENCE_ITEM_RE.exec(line)
    pos += line.length + 1
    const row = rows.at(-1)
    if (item && !(row && width(item[1]) >= row.indent)) rows.push({ ref: line.slice(item[0].length).trim(), indent: width(item[0]), note: [] })
    else if (row && line.trim()) row.note.push(line.trim())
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

// `url` only where the row had a link: the raw-text fallback is an id discriminator, not an href for a renderer.
function evidenceEntry({ ref, note }) {
  const { file, line, locationLink, linked } = parseLocation(ref)
  const entry = { file: file || 'unknown', line }
  if (locationLink && linked) entry.url = locationLink
  const text = note.join('\n')
  if (text) entry.text = text
  return entry
}

function buildDescription(title, sections, hasEvidenceRows) {
  const bodyParts = [title]
  if (sections.details) bodyParts.push(sections.details)
  if (sections.evidence && !hasEvidenceRows) bodyParts.push(`**Evidence:**\n${sections.evidence.trim()}`)
  if (sections.impact) bodyParts.push(labelledParagraph('Impact', sections.impact))
  return bodyParts.join('\n\n')
}
