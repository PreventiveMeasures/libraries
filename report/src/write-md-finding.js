// One finding as markdown, under the heading write-md.js hands in: its facts as a labelled list, any a report
// attached included, then its narrative, a section per field. A dedup group is one heading with a case per member.

import { correctedVariants, descriptionSections, displayedSeverity, effectiveSeverity, evidenceNote, findingDisplayName, findingTitle, firstLine, hasSeverityCorrection, locationLabel, revalidateKindOf, runMetaLine, splitDescription, stripExportMarker } from './finding.js'
import { COLOR_LABELS, SOURCE_LABELS, TRIAGE_LABELS, severityLabel } from './labels.js'
import { autolink, code, heading, indentUnder, isHttpUrl, joinBlocks, link, plural, prose } from './md-text.js'
import { isRepoSlug } from './meta.js'
import { normalizeNewlines } from './md-structure.js'

// A heading has to fit on a line, and a JSON finding with a one-paragraph description is named by it. Past this
// it is cut, and the body carries the whole name (descriptionBlocks).
const HEADING_MAX = 120

export function findingHeading(f) {
  const title = findingTitle(f) || locationLabel(f) || 'Untitled finding'
  return title.length > HEADING_MAX ? `${title.slice(0, HEADING_MAX - 1).trimEnd()}\u2026` : title
}

// A repository as a link: a github.com slug to github.com, a URL to itself; anything else as the text it is.
export function repoRef(repo) {
  const s = String(repo ?? '').trim()
  if (isHttpUrl(s)) return autolink(s)
  return isRepoSlug(s) ? link(s, `https://github.com/${s}`) : s
}

// What produced the finding: a product's name, or the analyzer's run (finding.js runMetaLine). A report's
// `**Category:**` is not its analyzer and gets a line of its own.
export function analyzerText(f, source, revalidation) {
  if (source) return SOURCE_LABELS[source] ?? String(source)
  return runMetaLine(f, revalidation)
}

// The narrative fields beyond the description, `[heading, field, pass]` in the card's order; the pass's own two
// are written only with the revalidation layer.
export const NARRATIVE = [
  ['Impact', 'impact', false],
  ['Reproduction', 'reproduction', false],
  ['Recommendation', 'recommendation', false],
  ['Confidence reasoning', 'confidenceReason', false],
  ['Revalidation verdict', 'revalidateVerdict', true],
  ['Revalidation recommendation', 'revalidateRecommendation', true],
]

// The plain facts a report may attach, `[label, field]`, under the names the reports use; strings and numbers only.
export const PLAIN_FIELDS = [
  ['Status', 'status'], ['Branch', 'branch'], ['Date created', 'dateCreated'],
  ['Detected at', 'detectedAt'], ['Committed at', 'committedAt'],
  ['PoC status', 'pocStatus'], ['Variant of', 'parent'], ['Slug', 'slug'],
  ['Priority', 'priority'],
]
// And those set in code, being paths or hashes, the id last.
export const CODE_FIELDS = [['Detailed report', 'reportPath'], ['Commit audited', 'auditedCommit'], ['ID', 'id']]

// A fact is one line of the list, so a value with line breaks (a wrapped Piolium bullet) is reflowed onto one, as
// the break would end the list. Prose keeps its lines (proseValue).
function plainValue(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : ''
  return typeof v === 'string' ? v.replaceAll(/\s*\n\s*/gu, ' ').trim() : ''
}

function proseValue(v) {
  return typeof v === 'string' ? v.trim() : ''
}

// The severity under the reader's lens, with a corrected finding's other value beside it, as the document has no
// toggle, and the per-report divergence a workspace merge can carry.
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

// What the reader did with the finding, on one line: its triage bucket (or the per-report ignore), colour mark
// and flag.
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

// The facts under a finding's heading, in the card's order, then what the report attached, then the id, which
// parse-deepview-md.js keys stored triage off. A line is written only when its fact is there.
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
  // Whose pass it was, as a producer is spelt here (an unknown key as itself), written only under the stamp.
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

// The evidence as a loose numbered list, or a note would reflow onto its reference's line: each reference, linked
// where the caller can, over its note.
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

// The description's lead, the evidence, then each `**Label:**` paragraph as a section, as the fields get one, so a
// report that wrote them into its prose reads like one that wrote fields.
function descriptionBlocks(f, ctx, depth) {
  const split = splitDescription(f)
  // Line endings first: the paragraph split below reads blank lines,
  // and a `\r\n\r\n` a JSON report wrote is not one to it.
  const body = normalizeNewlines(split.body)
  // A one-line description is the heading, not repeated, unless the heading cut it (HEADING_MAX): then the body
  // opens on the whole name, where the file's reader finds it.
  const title = findingTitle(f)
  const cut = title.length > HEADING_MAX
  const stutter = !cut && !split.title && body.trim() === title
  const carried = cut && firstLine(body) !== title ? `${title}\n\n${body}` : body
  const sections = descriptionSections(stutter ? '' : carried)
  const firstLabel = sections.findIndex((s) => s.label !== null)
  const lead = firstLabel === -1 ? sections : sections.slice(0, firstLabel)
  const rest = firstLabel === -1 ? [] : sections.slice(firstLabel)
  const blocks = lead.map((s) => prose(s.body))
  const evidence = evidenceList(f, ctx)
  if (evidence) blocks.push(`${heading(depth, 'Evidence')}\n\n${evidence}`)
  for (const s of rest) blocks.push(s.label === null ? prose(s.body) : section(depth, s.label, s.body))
  return blocks
}

// Everything under one case's heading: the facts, the description, the narrative sections, then the reader's
// comment, which is about the finding rather than part of it.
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

// A group under its heading: one case straight under it, or a numbered, located heading per case, a case named
// apart from the group saying so under it.
export function groupSection(group, ctx, { headingText, depth }) {
  const blocks = [heading(depth, headingText)]
  if (group.length === 1) return joinBlocks([...blocks, ...caseBlocks(group[0], ctx, depth + 1)])
  const reports = [...new Set(group.map((f) => ctx.hooks.report(f)).filter(Boolean))]
  const from = reports.length > 1 ? ` \u2014 reported in ${reports.map((r) => code(r)).join(', ')}` : ''
  blocks.push(`${plural(group.length, 'case')} of this finding${from}.`)
  const groupTitle = findingTitle(group[0])
  group.forEach((f, i) => {
    const loc = locationLabel(f)
    blocks.push(heading(depth + 1, `Case ${i + 1} of ${group.length}${loc ? ` \u2014 ${code(loc)}` : ''}`))
    const own = findingTitle(f)
    if (own && own !== groupTitle) blocks.push(prose(own))
    blocks.push(...caseBlocks(f, ctx, depth + 2))
  })
  return joinBlocks(blocks)
}
