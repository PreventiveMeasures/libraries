// One case of write-md.js's document read back: its facts, evidence and description, each reader the inverse of a
// write-md-finding.js writer (readLocation of locationText, and so on). parse-deepview-md.js reads the structure.

import { REVALIDATE_KINDS, firstLine } from './finding.js'
import { SEVERITY_LABELS, SOURCE_LABELS } from './labels.js'
import { FILE_LINE_RE, fenceRanges, findMdLink, inFence, isCommitHash } from './md-structure.js'
import { isHttpUrl, unescapeHeadings } from './md-text.js'
import { CODE_FIELDS, PLAIN_FIELDS, NARRATIVE as WRITTEN_NARRATIVE } from './write-md-finding.js'

// label (case-folded) -> key, for the words the writer spells the app's
// enumerations with (labels.js).
const SEVERITY_KEYS = new Map(Object.entries(SEVERITY_LABELS).map(([k, v]) => [v.toLowerCase(), k]))
const SOURCE_KEYS = new Map(Object.entries(SOURCE_LABELS).map(([k, v]) => [v.toLowerCase(), k]))

// The content of the first code span in `s`, or null, less the padding md-text.js code adds where the content
// starts or ends on a backtick. Its fence outruns any run inside, so the first run of its length closes it.
function codeSpan(s) {
  const m = /(`+)(.+?)\1(?!`)/u.exec(String(s ?? ''))
  if (!m) return null
  const inner = m[2]
  if (inner.length > 2 && inner.startsWith(' ') && inner.endsWith(' ')) {
    const unpadded = inner.slice(1, -1)
    if (unpadded.startsWith('`') || unpadded.endsWith('`')) return unpadded
  }
  return inner
}

// The link `s` opens with (md-text.js link), or null: one further along belongs to something else in the value.
function readLink(s) {
  const link = findMdLink(s)
  return link?.index === 0 ? { label: link.label, url: link.url } : null
}

// A bare `<url>` autolink (md-text.js autolink), or null.
function autolinkUrl(s) {
  const m = /^<(https?:[^>\s]*)>$/u.exec(s.trim())
  return m ? m[1] : null
}

// `file:line` back into its two fields, the line a number or a `10-20` range, '?' when the label has none
// (finding.js locationLabel).
function fileLine(label) {
  const m = FILE_LINE_RE.exec(label)
  return m ? { file: m[1], line: m[2] } : { file: label, line: '?' }
}

// `exportName.methodName` back into the two names, or the one name
// (finding.js findingDisplayName). A name with no dot is an export.
function exportNames(name) {
  const dot = name.indexOf('.')
  return dot > 0 ? { exportName: name.slice(0, dot), methodName: name.slice(dot + 1) } : { exportName: name }
}

// A tier's key from the word the writer spelt it with; a tier the
// ladder doesn't know was printed as itself and comes back as itself.
export function tierOf(label) {
  const t = String(label ?? '').trim()
  return SEVERITY_KEYS.get(t.toLowerCase()) ?? t
}

// `[`src/a.js:7`](url) \u00B7 `Foo.bar`` (write-md-finding.js locationText): the reference, linked or not,
// and the export it sits in. The link is the report's own `location`, which the card prefers to one it builds.
function readLocation(value) {
  const out = {}
  let s = value.trim()
  const named = / \u00B7 (`+)(.+?)\1$/u.exec(s)
  if (named) {
    Object.assign(out, exportNames(codeSpan(named[0])))
    s = s.slice(0, named.index)
  }
  const link = readLink(s)
  const label = codeSpan(link ? link.label : s)
  if (label !== null) Object.assign(out, fileLine(label))
  if (link && isHttpUrl(link.url)) out.location = link.url
  return out
}

const CRITICAL_FLAG = ' \u00B7 flagged critical by the analyzer'
const VARIES = ' (varies across reports \u2014 '

// severityText back into severity, correctedSeverity (`corrected from`, or `corrected to` under the original
// lens) and critical. The per-report variants are the viewer's bookkeeping of a merge, not a field.
function readSeverity(value) {
  const out = {}
  let s = value.trim()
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
const EFFORTS = new Set(['max', 'xhigh', 'high', 'medium', 'low', 'minimal'])
const IMPORT_MODES = new Set(['list', 'isolate'])

// A model's pretty name carries a version (`opus 5`, `gpt 5.5`) or a family, where a mode (`security`) carries
// neither. Asked only when the line leaves one free word.
function looksLikeModel(word) {
  return /\d/u.test(word) || /^(?:opus|sonnet|haiku|gpt|gemini|fable|mythos|llama|mistral)\b/iu.test(word)
}

// What produced a finding (write-md-finding.js analyzerText): a product's name back into its `source` key, or
// the run's meta line back into the run's fields.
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

// A repository reference (write-md-finding.js repoRef): the slug of a
// github.com link, a bare URL, or the text as it was.
export function readRepository(value) {
  const s = value.trim()
  const link = readLink(s)
  if (link) return link.label.trim()
  return autolinkUrl(s) ?? s
}

// The introducing commit (commitText): linked, the short hash in the
// label and the whole one at the end of the URL; unlinked, the hash in
// a code span.
function readCommit(value) {
  const link = readLink(value.trim())
  if (link) {
    const tail = link.url.split('/').at(-1) ?? ''
    if (isCommitHash(tail)) return tail
    return codeSpan(link.label) ?? tail
  }
  return codeSpan(value) ?? value.trim()
}

// `name@version` in a code span, back into the npm package a
// dependency finding sits in.
function readPackage(value) {
  const s = codeSpan(value) ?? value.trim()
  const at = s.lastIndexOf('@')
  return { npm: at > 0 ? { name: s.slice(0, at), version: s.slice(at + 1) } : { name: s } }
}

// The revalidation stamp (metaList): the pass's own row is named in
// words, a verdict by its kind.
function readRevalidation(value) {
  const s = value.trim().toLowerCase()
  if (s === 'the revalidation pass itself') return 'revalidation'
  return REVALIDATE_KINDS.includes(s) ? s : undefined
}

// The reader of each fact, by its label. Not read: `Analyzer`, settled for the document at once, the reader's
// `Triage` and `Fix`, which follow the id in the viewer, and `Report`, now this file. `priority`'s reader comes
// last, replacing the plain one.
const FACT_READERS = new Map([
  ...[['Category', 'category'], ...PLAIN_FIELDS].map(([label, field]) => [label.toLowerCase(), (f, v) => { f[field] = v }]),
  ...[...CODE_FIELDS, ['Found while analyzing', 'discoveredIn']].map(([label, field]) => [label.toLowerCase(), (f, v) => { f[field] = codeSpan(v) ?? v }]),
  ['location', (f, v) => Object.assign(f, readLocation(v))],
  ['severity', (f, v) => Object.assign(f, readSeverity(v))],
  ['confidence', (f, v) => { const m = /^(\d+(?:\.\d+)?)\/10$/u.exec(v); if (m) f.confidence = Number(m[1]) }],
  ['revalidation', (f, v) => { const kind = readRevalidation(v); if (kind) f.revalidate = kind }],
  ['revalidated by', (f, v) => { const s = v.trim(); if (s) f.revalidateSource = SOURCE_KEYS.get(s.toLowerCase()) ?? s }],
  ['repository', (f, v) => { f.repo = { github: readRepository(v) } }],
  ['introduced in', (f, v) => { f.commitHash = readCommit(v) }],
  ['package', (f, v) => { f.package = readPackage(v) }],
  ['priority', (f, v) => { f.priority = /^-?\d+(?:\.\d+)?$/u.test(v) ? Number(v) : v }],
])

export function applyFact(f, label, value) {
  const read = FACT_READERS.get(label.trim().toLowerCase())
  if (read) read(f, value.trim())
}

export const FACT_RE = /^- \*\*([^*\n]+?):\*\* ?(.*)$/u

// The `- **Label:** value` lines opening a case, and the paragraph before them, the case's own title where it is
// named apart from its group, only when facts follow it.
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

// evidenceList back into `{ file, line, url, text }` rows: each numbered item outside a fence a reference, the
// lines under it, out-dented, its note (`text`, as parse-md.js names it).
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

// The narrative fields the writer gives sections of their own, in its order (write-md-finding.js NARRATIVE),
// after the sections the description's `**Label:**` paragraphs became.
const NARRATIVE = new Map(WRITTEN_NARRATIVE.map(([label, field]) => [label.toLowerCase(), field]))
const NARRATIVE_ORDER = [...NARRATIVE.keys()]

// The sections that were fields: the writer prints the description's labelled paragraphs, then the fields in
// NARRATIVE order, so the fields are the longest run in that order at the end. The rest go back as paragraphs.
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

// The heading's text, unless the lead opens with it (as a name cut short in the heading travels), then the lead
// and the labelled paragraphs.
export function buildDescription(title, lead, paragraphs) {
  const parts = []
  const first = firstLine(lead)
  const cut = title.endsWith('\u2026') ? title.slice(0, -1).trimEnd() : ''
  if (!title || first === title || (cut && first.startsWith(cut))) parts.push(lead)
  else parts.push(title, lead)
  for (const { label, body } of paragraphs) parts.push(body ? `**${label}:** ${body}` : `**${label}:**`)
  return parts.filter(Boolean).join('\n\n')
}
