// Each reader is the inverse of a write-md-finding.js writer (readLocation of locationText, and so on).

import { REVALIDATE_KINDS, firstLine, labelledParagraph } from './finding.js'
import { SEVERITY_LABELS, SOURCE_LABELS } from './labels.js'
import { FILE_LINE_RE, codeSpanEnds, fenceRanges, findMdLink, inFence, isCommitHash } from './md-structure.js'
import { isHttpUrl, unescapeHeadings } from './md-text.js'
import { CODE_FIELDS, PLAIN_FIELDS, NARRATIVE as WRITTEN_NARRATIVE, cutHeading } from './write-md-finding.js'

const SEVERITY_KEYS = new Map(Object.entries(SEVERITY_LABELS).map(([k, v]) => [v.toLowerCase(), k]))
const SOURCE_KEYS = new Map(Object.entries(SOURCE_LABELS).map(([k, v]) => [v.toLowerCase(), k]))

// Less the padding md-text.js `code` adds by a backtick.
function spanText(text, [start, end]) {
  let fence = 0
  while (text[start + fence] === '`') fence++
  const inner = text.slice(start + fence, end + 1 - fence)
  if (inner.length > 2 && inner.startsWith(' ') && inner.endsWith(' ')) {
    const unpadded = inner.slice(1, -1)
    if (unpadded.startsWith('`') || unpadded.endsWith('`')) return unpadded
  }
  return inner
}

function codeSpan(s) {
  const text = String(s ?? '')
  const first = [...codeSpanEnds(text)].at(-1)
  return first ? spanText(text, first) : null
}

// Only a link `s` opens with: one further along belongs to something else in the value.
function readLink(s) {
  const link = findMdLink(s)
  return link?.index === 0 ? { label: link.label, url: link.url } : null
}

function autolinkUrl(s) {
  const m = /^<(https?:[^>\s]*)>$/u.exec(s)
  return m ? m[1] : null
}

function fileLine(label) {
  const m = FILE_LINE_RE.exec(label)
  return m ? { file: m[1], line: m[2] } : { file: label, line: '?' }
}

function exportNames(name) {
  const dot = name.indexOf('.')
  return dot > 0 ? { exportName: name.slice(0, dot), methodName: name.slice(dot + 1) } : { exportName: name }
}

// A tier the ladder doesn't know was printed as itself and comes back as itself.
export function tierOf(label) {
  const t = String(label ?? '').trim()
  return SEVERITY_KEYS.get(t.toLowerCase()) ?? t
}

// The link is the report's own `location`, which the card prefers to one it builds.
function readLocation(value) {
  const out = {}
  let s = value
  const named = [...codeSpanEnds(s)].find(([start, end]) => end === s.length - 1 && s.startsWith(' \u00B7 ', start - 3))
  if (named) {
    Object.assign(out, exportNames(spanText(s, named)))
    s = s.slice(0, named[0] - 3)
  }
  const link = readLink(s)
  const label = codeSpan(link ? link.label : s)
  if (label !== null) Object.assign(out, fileLine(label))
  if (link && isHttpUrl(link.url)) out.location = link.url
  return out
}

const CRITICAL_FLAG = ' \u00B7 flagged critical by the analyzer'
const VARIES = ' (varies across reports \u2014 '

// `corrected to` is written under the original lens. The per-report variants are the viewer's bookkeeping of a
// merge, not a field.
function readSeverity(value) {
  const out = {}
  let s = value
  if (s.endsWith(CRITICAL_FLAG)) {
    out.critical = true
    s = s.slice(0, -CRITICAL_FLAG.length)
  }
  const varies = s.indexOf(VARIES)
  if (varies !== -1) s = s.slice(0, varies)
  const m = /^(.*?) \u2014 corrected (from|to) (.*)$/u.exec(s)
  if (m) [out.severity, out.correctedSeverity] = (m[2] === 'from' ? [m[3], m[1]] : [m[1], m[3]]).map(tierOf)
  else out.severity = tierOf(s)
  return out
}

// The closed vocabularies of a run's line (finding.js runMetaLine), which let it be read back word by word.
const EFFORTS = new Set(['max', 'xhigh', 'high', 'medium', 'low', 'minimal', 'manual'])
const IMPORT_MODES = new Set(['list', 'isolate'])

// A model's pretty name carries a version (`opus 5`, `gpt 5.5`) or a family, where a mode (`security`) carries
// neither. Asked only when the line leaves one free word.
function looksLikeModel(word) {
  return /\d/u.test(word) || /^(?:opus|sonnet|haiku|gpt|gemini|fable|mythos|llama|mistral)\b/iu.test(word)
}

export function readAnalyzer(value) {
  const s = value.trim()
  const source = SOURCE_KEYS.get(s.toLowerCase())
  if (source) return { source }
  const run = {}
  const free = []
  for (const word of s.split(' \u00B7 ').map((w) => w.trim()).filter(Boolean)) {
    if (word === 'revalidate' && !run.revalidate) run.revalidate = 'revalidation'
    else if (IMPORT_MODES.has(word) && !run.exportsMode) run.exportsMode = word
    else if (EFFORTS.has(word) && !run.effort) run.effort = word
    else free.push(word)
  }
  if (free.length > 1) [run.type, run.model] = free
  else if (free.length === 1) run[looksLikeModel(free[0]) ? 'model' : 'type'] = free[0]
  return { run }
}

export function readRepository(value) {
  const link = readLink(value)
  if (link) return link.label.trim()
  return autolinkUrl(value) ?? value
}

// A link has the short hash in its label and the whole one at the end of its URL.
function readCommit(value) {
  const link = readLink(value)
  if (link) {
    const tail = link.url.split('/').at(-1) ?? ''
    if (isCommitHash(tail)) return tail
    return codeSpan(link.label) ?? tail
  }
  return codeSpan(value) ?? value
}

function readPackage(value) {
  const s = codeSpan(value) ?? value
  const at = s.lastIndexOf('@')
  return { npm: at > 0 ? { name: s.slice(0, at), version: s.slice(at + 1) } : { name: s } }
}

function readRevalidation(value) {
  const s = value.toLowerCase()
  if (s === 'the revalidation pass itself') return 'revalidation'
  return REVALIDATE_KINDS.includes(s) ? s : undefined
}

// Not read: `Analyzer`, settled for the document at once; the reader's `Triage` and `Fix`, which follow the id in
// the viewer; `Report`, now this file. `priority`'s reader comes last, replacing the plain one. Each value comes
// trimmed, as splitFacts leaves it.
const FACT_READERS = new Map([
  ...[['Category', 'category'], ...PLAIN_FIELDS].map(([label, field]) => [label.toLowerCase(), (f, v) => { f[field] = v }]),
  ...[...CODE_FIELDS, ['Found while analyzing', 'discoveredIn']].map(([label, field]) => [label.toLowerCase(), (f, v) => { f[field] = codeSpan(v) ?? v }]),
  ['location', (f, v) => Object.assign(f, readLocation(v))],
  ['severity', (f, v) => Object.assign(f, readSeverity(v))],
  ['confidence', (f, v) => { const m = /^(\d+(?:\.\d+)?)\/10$/u.exec(v); if (m) f.confidence = Number(m[1]) }],
  ['revalidation', (f, v) => { const kind = readRevalidation(v); if (kind) f.revalidate = kind }],
  ['revalidated by', (f, v) => { if (v) f.revalidateSource = SOURCE_KEYS.get(v.toLowerCase()) ?? v }],
  ['repository', (f, v) => { f.repo = { github: readRepository(v) } }],
  ['introduced in', (f, v) => { f.commitHash = readCommit(v) }],
  ['package', (f, v) => { f.package = readPackage(v) }],
  ['priority', (f, v) => { f.priority = /^-?\d+(?:\.\d+)?$/u.test(v) ? Number(v) : v }],
])

export function applyFact(f, label, value) {
  const read = FACT_READERS.get(label.toLowerCase())
  if (read) read(f, value)
}

export const FACT_RE = /^- \*\*([^*\n]+?):\*\* ?(.*)$/u

// A paragraph before the facts is the case's own title, named apart from its group, only when facts follow it.
export function splitFacts(body) {
  const lines = body.split('\n')
  let i = 0
  const skipBlank = () => { while (i < lines.length && !lines[i].trim()) i++ }
  const readFacts = () => {
    const facts = []
    for (let m; (m = FACT_RE.exec(lines[i] ?? '')) !== null; i++) facts.push([m[1].trim(), m[2].trim()])
    return facts
  }
  skipBlank()
  let facts = readFacts()
  if (facts.length > 0) return { title: '', facts, rest: lines.slice(i).join('\n') }
  const para = []
  while (i < lines.length && lines[i].trim()) para.push(lines[i++])
  skipBlank()
  facts = readFacts()
  if (facts.length === 0) return { title: '', facts, rest: body }
  return { title: unescapeHeadings(para.join('\n').trim()), facts, rest: lines.slice(i).join('\n') }
}

const ITEM_RE = /^(\d+)\. (.*)$/u

export function readEvidence(text) {
  const items = []
  const ranges = fenceRanges(text)
  let pos = 0
  for (const line of text.split('\n')) {
    const m = inFence(ranges, pos) ? null : ITEM_RE.exec(line)
    pos += line.length + 1
    if (m) items.push({ ref: m[2].trim(), indent: m[1].length + 2, note: [] })
    else if (items.length > 0) items.at(-1).note.push(line)
  }
  return items.map((item) => evidenceRow(item))
}

function evidenceRow({ ref, indent, note }) {
  const row = {}
  const link = readLink(ref)
  const auto = autolinkUrl(ref)
  const label = auto === null ? codeSpan(link ? link.label : ref) : null
  if (label !== null) Object.assign(row, fileLine(label))
  const url = link ? link.url : auto
  if (isHttpUrl(url)) row.url = url
  const text = unescapeHeadings(note.map((l) => l.slice(Math.min(indent, /^ */u.exec(l)[0].length))).join('\n').trim())
  if (text) row.text = text
  return row
}

const NARRATIVE = new Map(WRITTEN_NARRATIVE.map(([label, field]) => [label.toLowerCase(), field]))
const NARRATIVE_ORDER = [...NARRATIVE.keys()]

// The writer prints the description's labelled paragraphs, then the fields in NARRATIVE order, so the fields are
// the longest run in that order at the end.
export function narrativeSplit(sections) {
  let start = sections.length
  let last = Infinity
  for (let i = sections.length - 1; i >= 0; i--) {
    const rank = NARRATIVE_ORDER.indexOf(sections[i].label.toLowerCase())
    if (rank === -1 || rank >= last) break
    last = rank
    start = i
  }
  return {
    paragraphs: sections.slice(0, start),
    fields: sections.slice(start).map((s) => [NARRATIVE.get(s.label.toLowerCase()), s.body]),
  }
}

// The heading's text is left out where the lead opens with it, as a name the heading cut short travels.
export function buildDescription(title, lead, paragraphs) {
  const parts = []
  const first = firstLine(lead)
  if (!title || first === title || cutHeading(first) === title) parts.push(lead)
  else parts.push(title, lead)
  for (const { label, body } of paragraphs) parts.push(body ? labelledParagraph(label, body) : `**${label}:**`)
  return parts.filter(Boolean).join('\n\n')
}
