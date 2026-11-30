// The findings document the Download button writes: a header saying which selection of which reports it holds,
// a summary, then a section per tier (write-md-finding.js). parse-deepview-md.js reads it back, so a value goes
// on the page in a shape it can take off. `hooks` answer what only the caller knows; each is optional.

import { SEVERITIES, displayedSeverity, locationLabel } from './finding.js'
import { SOURCE_LABELS, severityLabel } from './labels.js'
import { analyzerText, findingHeading, groupSection, repoRef } from './write-md-finding.js'
import { anchorSlug, cell, code, escapeBrackets, formatTimestamp, heading, joinBlocks, link, plural, table } from './md-text.js'

// The first line, which the reader keys on: an HTML comment, invisible rendered. The reader matches the phrase
// only, so a later version can say more after a comma.
export const DOCUMENT_MARKER = '<!-- DeepView findings export -->'

// What a caller can answer about a finding, and what is assumed when
// it doesn't: a report's own link for a location or an evidence row
// still links, nothing else does, and nothing is annotated.
const DEFAULT_HOOKS = {
  annotation: () => null,
  location: (f) => (typeof f?.location === 'string' ? f.location : null),
  evidence: (row) => (typeof row?.url === 'string' ? row.url : null),
  commit: () => null,
  report: () => null,
}

// A finding's producer (`source`, null for the analyzer's own): its own marker, as a re-imported document stamps
// each product's findings, else its report's, by the `report` hook's name where there are several.
function sourceReader(reports, hooks) {
  const own = (f) => (typeof f?.source === 'string' && f.source ? f.source : null)
  if (reports.length === 1) return (f) => own(f) ?? reports[0].source ?? null
  const byName = new Map(reports.map((r) => [r.name, r.source ?? null]))
  return (f) => own(f) ?? byName.get(hooks.report(f)) ?? null
}

// The document's lens and layer, and whether the per-finding analyzer and report lines are written: only where
// they vary, so a single-run report isn't told forty times which run it was.
function buildContext(doc, hooks, cases) {
  const revalidation = doc.view?.revalidation !== false
  const reports = (Array.isArray(doc.reports) ? doc.reports : []).filter((r) => r && typeof r === 'object')
  const sourceOf = sourceReader(reports, hooks)
  const analyzerOf = (f) => analyzerText(f, sourceOf(f), revalidation)
  const analyzers = new Set(cases.map(analyzerOf))
  const names = new Set(cases.map((f) => hooks.report(f)).filter(Boolean))
  return {
    hooks,
    analyzerOf,
    severityMode: doc.view?.severityMode === 'original' ? 'original' : 'corrected',
    revalidation,
    showAnalyzer: analyzers.size > 1,
    showReport: names.size > 1 || reports.length > 1,
    repo: typeof doc.repo === 'string' && doc.repo ? doc.repo : null,
  }
}

// The view the selection was made in, as one line: which triage
// bucket, which severity lens (when the set carries corrections), and
// whether the revalidation pass is applied (when it carries one).
function viewText(view) {
  if (!view) return ''
  const parts = [view.bucket ? `${view.bucket} findings` : 'Live findings']
  if (view.severityMode === 'original') parts.push('original analyzer severities')
  else if (view.severityMode === 'corrected') parts.push('corrected severities')
  if (view.revalidation === false) parts.push('code view \u2014 the revalidation pass is not applied')
  else if (view.revalidation === true) {
    // The app view folds the rows the pass re-rated under its verdict and the detailed one lists them; a caller
    // that tracks neither says only that the layer is applied.
    if (view.revalidationDetail === true) parts.push('detailed app view \u2014 the revalidation pass is applied, with the rows it re-rated')
    else if (view.revalidationDetail === false) parts.push('app view \u2014 the revalidation pass is applied, standing in for the rows it re-rated')
    else parts.push('app view \u2014 the revalidation pass is applied')
  }
  return parts.join(' \u00B7 ')
}

function includedText(counts) {
  if (!counts) return ''
  const included = Number(counts.included) || 0
  const total = Number(counts.total) || 0
  if (total === 0) return 'no findings'
  if (included >= total) return `all ${plural(total, 'finding')}`
  return `${included} of ${plural(total, 'finding')} (${total - included} filtered out)`
}

// What was exported, from where, when, and under which view and filters, `none` said outright. `Analyzer` is left
// out where it would say exactly what `Source` does; the reader takes a single analyzer as every finding's.
function headerList(doc, ctx, cases) {
  const rows = []
  const add = (label, value) => { if (value) rows.push(`- **${label}:** ${value}`) }
  const reports = Array.isArray(doc.reports) ? doc.reports : []
  const sources = [...new Set(reports.map((r) => SOURCE_LABELS[r?.source] ?? '').filter(Boolean))]
  add('Source', sources.join(', '))
  const names = reports.map((r) => r?.name).filter(Boolean)
  add(names.length === 1 ? 'Report' : 'Reports', names.map((n) => code(n)).join(', '))
  add('Workspace', typeof doc.workspace === 'string' ? doc.workspace.trim() : '')
  if (ctx.repo) add('Repository', repoRef(ctx.repo))
  const analyzers = [...new Set(cases.map(ctx.analyzerOf).filter(Boolean))]
  const saidAlready = analyzers.length === sources.length && analyzers.every((a) => sources.includes(a))
  if (analyzers.length > 0 && !saidAlready) add(analyzers.length === 1 ? 'Analyzer' : 'Analyzers', analyzers.join('; '))
  if (doc.generatedAt) add('Exported', formatTimestamp(doc.generatedAt))
  add('View', viewText(doc.view))
  if (Array.isArray(doc.filters)) {
    add('Filters', doc.filters.length > 0 ? doc.filters.map((f) => `${f.label}: ${f.value}`).join(' \u00B7 ') : 'none')
  }
  add('Included', includedText(doc.counts))
  return rows.join('\n')
}

// The groups by the severity their primary case shows, in ladder order with an unknown tier last, as the report
// spelt it, numbered through the document, each with its heading and anchor.
function documentEntries(groups, ctx) {
  const buckets = Map.groupBy(groups, (g) => displayedSeverity(g[0], ctx.severityMode) ?? 'informational')
  const order = [...SEVERITIES, ...[...buckets.keys()].filter((s) => !SEVERITIES.includes(s))]
  const taken = new Set()
  const entries = []
  for (const severity of order) {
    for (const group of buckets.get(severity) ?? []) {
      const number = entries.length + 1
      const title = findingHeading(group[0])
      const headingText = `${number}. ${title}`
      entries.push({ group, number, severity, title, headingText, slug: anchorSlug(headingText, taken) })
    }
  }
  return entries
}

// Findings per tier, in entry order, which is ladder order.
function severityCounts(entries) {
  const counts = new Map()
  for (const e of entries) counts.set(e.severity, (counts.get(e.severity) ?? 0) + 1)
  return counts
}

// What the summary counts of the reader's annotations, in its words.
const ANNOTATION_COUNTS = [
  ['flagged', (a) => a.flagged === true],
  ['colour-marked', (a) => a.color],
  ['commented', (a) => a.comment],
  ['with a fix link', (a) => a.fix],
]

function annotationSummary(entries, ctx) {
  const annotations = entries.flatMap(({ group }) => group.map((f) => ctx.hooks.annotation(f))).filter(Boolean)
  const parts = ANNOTATION_COUNTS.map(([words, has]) => [annotations.filter(has).length, words])
    .filter(([n]) => n > 0).map(([n, words]) => `${n} ${words}`)
  return parts.length > 0 ? `Annotations: ${parts.join(', ')}.` : ''
}

// One row per finding, linked to its section, so a reader sees the whole
// report on one screen and can jump. The confidence column appears only
// when something has a confidence.
function indexTable(entries) {
  const withConfidence = entries.some(({ group }) => group.some((f) => f.confidence != null))
  const headers = ['#', 'Severity', 'Finding', 'Location']
  if (withConfidence) headers.push('Confidence')
  const rows = entries.map((e) => {
    const primary = e.group[0]
    const cases = e.group.length > 1 ? ` (${plural(e.group.length, 'case')})` : ''
    const loc = locationLabel(primary)
    const row = [String(e.number), severityLabel(e.severity), link(cell(escapeBrackets(e.title)), `#${e.slug}`) + cases, loc ? cell(code(loc)) : '']
    if (withConfidence) row.push(primary.confidence == null ? '' : `${primary.confidence}/10`)
    return row
  })
  return table(headers, rows, ['right'])
}

function summaryBlocks(entries, ctx) {
  const blocks = [heading(2, 'Summary')]
  if (entries.length === 0) return [...blocks, 'No findings are included.']
  const rows = [...severityCounts(entries)].map(([s, n]) => [severityLabel(s), String(n)])
  rows.push(['**Total**', `**${entries.length}**`])
  blocks.push(table(['Severity', 'Findings'], rows, ['left', 'right']))
  const notes = annotationSummary(entries, ctx)
  if (notes) blocks.push(notes)
  blocks.push(indexTable(entries))
  return blocks
}

// A `## <Severity> (n)` section per tier present, its findings in the order they came, the caller's sort.
function severitySections(entries, ctx) {
  const counts = severityCounts(entries)
  const blocks = []
  let current = null
  for (const e of entries) {
    if (e.severity !== current) {
      current = e.severity
      blocks.push(heading(2, `${severityLabel(current)} (${counts.get(current)})`))
    }
    blocks.push(groupSection(e.group, ctx, { headingText: e.headingText, depth: 3 }))
  }
  return blocks
}

export function writeMarkdown(doc = {}, hooks = {}) {
  const h = Object.fromEntries(Object.entries(DEFAULT_HOOKS).map(([name, fallback]) => [name, typeof hooks?.[name] === 'function' ? hooks[name] : fallback]))
  const groups = (Array.isArray(doc.groups) ? doc.groups : [])
    .map((g) => (Array.isArray(g) ? g : [g]))
    .map((g) => g.filter((f) => f && typeof f === 'object'))
    .filter((g) => g.length > 0)
  const cases = groups.flat()
  const ctx = buildContext(doc, h, cases)
  const entries = documentEntries(groups, ctx)
  const blocks = [
    DOCUMENT_MARKER,
    heading(1, typeof doc.title === 'string' && doc.title.trim() ? doc.title.trim() : 'Findings'),
    headerList(doc, ctx, cases),
    ...summaryBlocks(entries, ctx),
    ...severitySections(entries, ctx),
  ]
  return `${joinBlocks(blocks)}\n`
}
