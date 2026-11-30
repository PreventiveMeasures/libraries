// The reader for write-md.js's document, so an export reads back with each finding's id and fields, as `groups`
// where an entry has cases. The marker line is the guard; a document of no findings is still its report. Neither
// the reader's annotations nor the header's account of the export (view, filters, counts) come back.

import { locationLabel } from './finding.js'
import { H2_RE, H3_RE, H4_RE, H5_RE, normalizeNewlines, splitByHeading, splitLeading } from './md-structure.js'
import { FACT_RE, applyFact, buildDescription, narrativeSplit, readAnalyzer, readEvidence, readRepository, splitFacts, tierOf } from './parse-deepview-fields.js'
import { unescapeHeadings } from './md-text.js'
import { normalizeFindingSeverity } from './severity.js'

const MARKER_RE = /^<!--\s*DeepView findings export\b[^>]*-->/u
const CASE_RE = /^Case \d+ of \d+(?:\s|$)/u
// A fact line anywhere in the header list.
const HEADER_FACT_RE = new RegExp(FACT_RE.source, 'gmu')

// The sections under a case that are not the description's own nor a
// narrative field: the evidence rows, the correction's reason, and the
// reader's comment.
const OWN_SECTIONS = new Set(['evidence', 'severity correction', 'comment'])

export function parseDeepviewMarkdown(content) {
  const text = normalizeNewlines(content).trim()
  if (!MARKER_RE.test(text)) return null
  const { head, subs } = splitLeading(text, H2_RE)
  const entries = []
  for (const { heading, body } of subs) {
    if (heading.trim().toLowerCase() === 'summary') continue
    const tier = sectionTier(heading)
    for (const block of splitByHeading(body, H3_RE)) entries.push(readEntry(block, tier))
  }
  return assemble(readHeader(head), entries)
}

// `High (2)` -> 'high'. A section named after no tier passes its name
// through as printed; the fact line under each finding is authoritative.
function sectionTier(heading) {
  const m = /^(.*?)\s*\(\d+\)\s*$/u.exec(heading.trim())
  return tierOf(m ? m[1] : heading)
}

// The header list: the products the reports came from, the analyzers
// named, the repository. The rest describes the export, not the findings.
function readHeader(head) {
  const facts = new Map()
  for (const m of head.matchAll(HEADER_FACT_RE)) {
    const key = m[1].trim().toLowerCase()
    if (!facts.has(key)) facts.set(key, m[2].trim())
  }
  return {
    sources: (facts.get('source') ?? '').split(',').map((s) => readAnalyzer(s).source).filter(Boolean),
    analyzers: (facts.get('analyzer') ?? facts.get('analyzers') ?? '').split(';').map((s) => s.trim()).filter(Boolean),
    repo: facts.has('repository') ? readRepository(facts.get('repository')) : '',
  }
}

// One `### N. <finding>` block: a finding, or one with a case per
// `#### Case i of n` under it.
function readEntry({ heading, body }, tier) {
  const title = heading.trim().replace(/^\d+\.\s+/u, '')
  const cases = splitByHeading(body, H4_RE).filter((s) => CASE_RE.test(s.heading.trim()))
  if (cases.length === 0) return [readCase(body, H4_RE, title, tier)]
  return cases.map((s) => readCase(s.body, H5_RE, title, tier))
}

// One case's text into a finding: the facts, the description its lead
// and sections add up to, the evidence, the narrative fields. The
// Analyzer fact rides beside it for `assemble` to settle report-level.
function readCase(body, sectionRe, entryTitle, tier) {
  const { title, facts, rest } = splitFacts(body)
  // Its sections, `#### ` under a finding's heading and `##### ` under a case's, outside fences only, so such a
  // line in a snippet stays there.
  const { head, subs } = splitLeading(rest, sectionRe)
  const sections = subs.map((s) => ({ label: s.heading.trim(), body: s.body.trim() }))
  const f = { file: 'unknown', line: '?' }
  let analyzer = null
  for (const [label, value] of facts) {
    if (label.trim().toLowerCase() === 'analyzer') analyzer = readAnalyzer(value)
    else applyFact(f, label, value)
  }
  if (!f.severity) f.severity = tier || 'medium'
  // A finding the writer could only head by its location, or by nothing
  // at all, had no name; its description is what the lead says.
  const name = title || entryTitle
  const named = name !== 'Untitled finding' && name !== locationLabel(f)
  const own = sections.filter((s) => !OWN_SECTIONS.has(s.label.toLowerCase()))
    .map((s) => ({ label: s.label, body: unescapeHeadings(s.body) }))
  const { paragraphs, fields } = narrativeSplit(own)
  f.description = buildDescription(named ? name : '', unescapeHeadings(head.trim()), paragraphs)
  const evidence = sections.filter((s) => s.label.toLowerCase() === 'evidence').flatMap((s) => readEvidence(s.body))
  if (evidence.length > 0) f.evidence = evidence
  for (const [field, value] of fields) f[field] = value
  const reason = sections.find((s) => s.label.toLowerCase() === 'severity correction')
  if (reason?.body) f.correctedSeverityReason = unescapeHeadings(reason.body)
  return { finding: normalizeFindingSeverity(f), analyzer }
}

// The report's producer and run, from the per-finding Analyzer facts (a product all cases share is the report's,
// a run or another product its finding's), else from the header's one analyzer or its Source.
function settleAnalyzers(header, cases) {
  const out = { source: null, run: {} }
  if (cases.some((c) => c.analyzer !== null)) {
    const sources = new Set(cases.map((c) => c.analyzer?.source ?? null))
    if (sources.size === 1 && !sources.has(null)) [out.source] = sources
    for (const c of cases) {
      if (c.analyzer?.run) Object.assign(c.finding, c.analyzer.run)
      else if (c.analyzer?.source && !out.source) c.finding.source = c.analyzer.source
    }
    return out
  }
  const one = header.analyzers.length === 1 ? readAnalyzer(header.analyzers[0]) : null
  if (one?.source) out.source = one.source
  else if (one?.run) out.run = one.run
  else if (header.analyzers.length === 0 && header.sources.length === 1) [out.source] = header.sources
  return out
}

// The report: what the header and findings agree on at the top, then the
// findings, grouped only where an entry had cases.
function assemble(header, entries) {
  const cases = entries.flat()
  const { source, run } = settleAnalyzers(header, cases)
  const data = {}
  // `type` is the run's, else the one mode every finding names (a deduplicated dump's header), else 'security' for
  // a product's report.
  const modes = new Set(cases.map((c) => c.finding.type).filter(Boolean))
  const type = run.type ?? (modes.size === 1 ? [...modes][0] : null) ?? (source ? 'security' : null)
  if (type) data.type = type
  if (source) data.source = source
  for (const key of ['model', 'effort', 'exportsMode']) if (run[key]) data[key] = run[key]
  if (header.repo) data.repo = { github: header.repo }
  const groups = entries.map((entry) => entry.map((c) => c.finding))
  if (groups.every((g) => g.length === 1)) data.findings = groups.flat()
  else data.groups = groups
  return data
}
