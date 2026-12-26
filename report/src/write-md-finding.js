import { correctedVariants, descriptionSections, displayedSeverity, effectiveSeverity, evidenceNote, findingDisplayName, findingTitle, firstLine, hasSeverityCorrection, labelledParagraph, locationLabel, revalidateKindOf, runMetaLine, splitDescription, stripExportMarker } from './finding.js'
import { COLOR_LABELS, SOURCE_LABELS, TRIAGE_LABELS, severityLabel } from './labels.js'
import { autolink, code, heading, indentUnder, isHttpUrl, joinBlocks, link, oneLine, plural, prose } from './md-text.js'
import { isRepoSlug } from './meta.js'
import { normalizeNewlines } from './md-structure.js'

// A heading has to fit on a line, and a JSON finding with a one-paragraph description is named by it. Past this
// it is cut, and the body carries the whole name (descriptionBlocks).
const HEADING_MAX = 120

// Not through an emoji: half of its surrogate pair is no text.
export function cutHeading(title) {
  if (title.length <= HEADING_MAX) return title
  return `${title.slice(0, HEADING_MAX - 1).replace(/[\uD800-\uDBFF]$/u, '').trimEnd()}\u2026`
}

export function findingHeading(f) {
  return cutHeading(oneLine(findingTitle(f)) || locationLabel(f) || 'Untitled finding')
}

export function repoRef(repo) {
  const s = String(repo ?? '').trim()
  if (isHttpUrl(s)) return autolink(s)
  return isRepoSlug(s) ? link(s, `https://github.com/${s}`) : s
}

// A report's `**Category:**` is not its analyzer and gets a line of its own.
export function analyzerText(f, source, revalidation) {
  if (source) return SOURCE_LABELS[source] ?? String(source)
  return runMetaLine(f, revalidation)
}

// In the card's order; `pass` fields are written only with the revalidation layer.
export const NARRATIVE = [
  ['Impact', 'impact', false],
  ['Reproduction', 'reproduction', false],
  ['Recommendation', 'recommendation', false],
  ['Confidence reasoning', 'confidenceReason', false],
  ['Revalidation verdict', 'revalidateVerdict', true],
  ['Revalidation recommendation', 'revalidateRecommendation', true],
]

// The plain facts a report may attach, under the names the reports use.
export const PLAIN_FIELDS = [
  ['Status', 'status'], ['Branch', 'branch'], ['Date created', 'dateCreated'],
  ['Detected at', 'detectedAt'], ['Committed at', 'committedAt'],
  ['PoC status', 'pocStatus'], ['Variant of', 'parent'], ['Slug', 'slug'],
  ['Priority', 'priority'],
]
// And those set in code, being paths or hashes, the id last.
export const CODE_FIELDS = [['Detailed report', 'reportPath'], ['Commit audited', 'auditedCommit'], ['ID', 'id']]

// A fact is one line of the list, so a value with line breaks (a wrapped Piolium bullet) is reflowed onto one, as
// the break would end the list.
function plainValue(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : ''
  return typeof v === 'string' ? oneLine(v) : ''
}

function proseValue(v) {
  return typeof v === 'string' ? v.trim() : ''
}

// A corrected finding's other value goes beside it, as the document has no toggle.
function severityText(f, ctx) {
  const original = ctx.severityMode === 'original'
  let text = severityLabel(displayedSeverity(f, ctx.severityMode))
  if (hasSeverityCorrection(f)) {
    text += original
      ? ` \u2014 corrected to ${severityLabel(effectiveSeverity(f))}`
      : ` \u2014 corrected from ${severityLabel(f.severity)}`
  }
  const variants = correctedVariants(f)
  if (variants) {
    const list = Object.entries(variants).map(([r, v]) => `${r || 'this report'}: ${severityLabel(v?.severity)}`)
    text += ` (varies across reports \u2014 ${list.join('; ')})`
  }
  if (f.critical === true) text += ' \u00B7 flagged critical by the analyzer'
  return text
}

function locationText(f, ctx) {
  const label = locationLabel(f)
  if (!label) return ''
  const url = ctx.hooks.location(f)
  const ref = isHttpUrl(url) ? link(code(label), url) : code(label)
  const name = findingDisplayName(f)
  return name ? `${ref} \u00B7 ${code(name)}` : ref
}

function triageText(a) {
  if (!a) return ''
  const parts = []
  const bucket = TRIAGE_LABELS[a.triage] ?? (a.ignored ? TRIAGE_LABELS.ignored : '')
  if (bucket) parts.push(bucket)
  if (a.color) parts.push(`${COLOR_LABELS[a.color] ?? a.color} mark`)
  if (a.flagged === true) parts.push('Flagged')
  return parts.join(' \u00B7 ')
}

function commitText(f, ctx) {
  const hash = plainValue(f.commitHash)
  if (!hash) return ''
  const url = ctx.hooks.commit(f)
  return isHttpUrl(url) ? link(code(hash.slice(0, 7)), url) : code(hash)
}

// In the card's order; parse-deepview-md.js keys stored triage off the id.
function metaList(f, ctx, annotation) {
  const rows = []
  const add = (label, value) => { if (value) rows.push(`- **${label}:** ${value}`) }
  add('Location', locationText(f, ctx))
  add('Severity', severityText(f, ctx))
  if (f.confidence != null) add('Confidence', `${f.confidence}/10`)
  if (ctx.showAnalyzer) add('Analyzer', ctx.analyzerOf(f))
  add('Category', plainValue(f.category))
  const kind = ctx.revalidation ? revalidateKindOf(f) : ''
  if (kind) add('Revalidation', kind === 'revalidation' ? 'the revalidation pass itself' : kind)
  const by = plainValue(f.revalidateSource)
  if (kind) add('Revalidated by', SOURCE_LABELS[by] ?? by)
  add('Triage', triageText(annotation))
  if (annotation?.fix) add('Fix', autolink(String(annotation.fix).trim()))
  if (ctx.showReport) add('Report', code(ctx.hooks.report(f) ?? ''))
  const repo = plainValue(f.repo?.github)
  if (repo && repo !== ctx.repo) add('Repository', repoRef(repo))
  add('Introduced in', commitText(f, ctx))
  const found = plainValue(f.discoveredIn)
  if (found && found !== String(f.file ?? '').trim()) add('Found while analyzing', code(found))
  const npm = f.package?.npm
  const pkg = plainValue(npm?.name)
  if (pkg) add('Package', code(plainValue(npm.version) ? `${pkg}@${plainValue(npm.version)}` : pkg))
  for (const [label, field] of PLAIN_FIELDS) add(label, plainValue(f[field]))
  for (const [label, field] of CODE_FIELDS) add(label, code(plainValue(f[field])))
  return rows.join('\n')
}

function section(depth, label, text) {
  const body = prose(text)
  return body ? `${heading(depth, label)}\n\n${body}` : heading(depth, label)
}

// A loose list, or a note would reflow onto its reference's line.
function evidenceList(f, ctx) {
  const rows = Array.isArray(f.evidence) ? f.evidence : []
  return rows.map((row, i) => {
    const marker = `${i + 1}. `
    const label = locationLabel(row)
    const url = ctx.hooks.evidence(row, f, i)
    let ref = ''
    if (label) ref = isHttpUrl(url) ? link(code(label), url) : code(label)
    else if (isHttpUrl(url)) ref = autolink(url)
    const note = prose(evidenceNote(row))
    const head = marker + (ref || '(no reference)')
    return note ? `${head}\n\n${indentUnder(marker, note)}` : head
  }).join('\n\n')
}

// Sections parse-deepview-md.js reads as something else than the description's.
export const OWN_SECTIONS = new Set(['evidence', 'severity correction', 'comment'])
export const CASE_RE = /^Case \d+ of \d+(?:\s|$)/u

// The description's sections, with a paragraph under one of those labels left in its prose.
function writtenSections(body) {
  const sections = []
  for (const { label, body: text } of descriptionSections(body)) {
    const own = label !== null && (OWN_SECTIONS.has(label.toLowerCase()) || CASE_RE.test(label))
    const s = own ? { label: null, body: labelledParagraph(label, text) } : { label, body: text }
    const last = sections.at(-1)
    if (s.label === null && last?.label === null) last.body += `\n\n${s.body}`
    else sections.push(s)
  }
  return sections
}

// Each `**Label:**` paragraph gets a section, as a field does, so a report that wrote them into its prose reads
// like one that wrote fields.
function descriptionBlocks(f, ctx, depth) {
  const split = splitDescription(f)
  // The paragraph split below reads blank lines, and a `\r\n\r\n` a JSON report wrote is not one to it.
  const body = normalizeNewlines(split.body)
  // A one-line description is the heading, not repeated, unless the heading cut it (HEADING_MAX): then the body
  // opens on the whole name, where the file's reader finds it.
  const title = oneLine(findingTitle(f))
  const cut = title.length > HEADING_MAX
  const stutter = !cut && !split.title && oneLine(body) === title
  const carried = cut && firstLine(body) !== title ? `${title}\n\n${body}` : body
  const sections = writtenSections(stutter ? '' : carried)
  const firstLabel = sections.findIndex((s) => s.label !== null)
  const blocks = sections.map((s) => (s.label === null ? prose(s.body) : section(depth, s.label, s.body)))
  const evidence = evidenceList(f, ctx)
  if (evidence) blocks.splice(firstLabel === -1 ? blocks.length : firstLabel, 0, `${heading(depth, 'Evidence')}\n\n${evidence}`)
  return blocks
}

// The reader's comment comes last: it is about the finding rather than part of it.
function caseBlocks(f, ctx, depth) {
  const annotation = ctx.hooks.annotation(f)
  const blocks = [metaList(f, ctx, annotation), ...descriptionBlocks(f, ctx, depth)]
  for (const [label, field, pass] of NARRATIVE) {
    if (pass && !ctx.revalidation) continue
    const raw = f[field]
    const value = typeof raw === 'string' ? stripExportMarker(raw, f) : ''
    if (value.trim()) blocks.push(section(depth, label, value))
  }
  if (hasSeverityCorrection(f) && proseValue(f.correctedSeverityReason)) {
    blocks.push(section(depth, 'Severity correction', f.correctedSeverityReason))
  }
  const comment = proseValue(annotation?.comment)
  if (comment) blocks.push(section(depth, 'Comment', comment))
  return blocks
}

export function groupSection(group, ctx, { headingText, depth }) {
  const blocks = [heading(depth, headingText)]
  if (group.length === 1) return joinBlocks([...blocks, ...caseBlocks(group[0], ctx, depth + 1)])
  const reports = [...new Set(group.map((f) => ctx.hooks.report(f)).filter(Boolean))]
  const from = reports.length > 1 ? ` \u2014 reported in ${reports.map((r) => code(r)).join(', ')}` : ''
  blocks.push(`${plural(group.length, 'case')} of this finding${from}.`)
  const groupTitle = oneLine(findingTitle(group[0]))
  group.forEach((f, i) => {
    const loc = locationLabel(f)
    blocks.push(heading(depth + 1, `Case ${i + 1} of ${group.length}${loc ? ` \u2014 ${code(loc)}` : ''}`))
    const own = oneLine(findingTitle(f))
    if (own && own !== groupTitle) blocks.push(prose(own))
    blocks.push(...caseBlocks(f, ctx, depth + 2))
  })
  return joinBlocks(blocks)
}
