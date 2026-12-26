// Vercel DeepSec's markdown report (vercel-labs/deepsec, packages/deepsec/src/commands/report.ts): `## TIER (n)`
// sections of `### Title` findings, each a `- **Field:** value` list, then prose and a `**Recommendation:**`.

import { fingerprintOf } from './finding-id.js'
import { labelledValues, normalizeNewlines, readFences, splitHeadingLine, splitUnfenced } from './md-structure.js'
import { frozenIdBasis } from './parse-deepsec-id.js'
import { SEVERITY_WORDS, normalizeFindingSeverity } from './severity.js'

// Split on with the tier captured, it interleaves tiers and content: [preamble, sevA, contentA, sevB, ...].
const SECTION_RE = /^## ([A-Z][A-Z_]*)\s*\(\d+\)\s*\n/mu

// DeepSec's non-vulnerability defects are kept apart. Anything else is medium, where a new tier stays visible.
const TIERS = new Map([...SEVERITY_WORDS, ['HIGH_BUG', 'high_bug'], ['BUG', 'bug']])

// The writer's `~~false positive~~`, or a hand-edited document's backticks and emphasis.
const word = (s) => String(s ?? '').toLowerCase().replaceAll(/[^a-z]+/gu, '')

// DeepSec's self-rated confidence, an enum with no stated meaning, on the app's 0-10 scale (0 refuted, 10
// unscored): the viewer opens on a floor of 6, 7 or 8 (ui filters.js), so high clears them all, medium is the
// lowest, and low is under them but over 0. Evenly spaced, as the floor walks down through the gaps.
const CONFIDENCE = new Map([['high', 8], ['medium', 6], ['low', 4]])

// The verdict outranks the confidence, which the investigate pass wrote before it: a refuted row reads as 0
// whatever that said.
const REVALIDATION = new Map([
  ['confirmed', 'confirmed'],
  ['falsepositive', 'refuted'],
  ['uncertain', 'unknown'],
])

// The writer prints a finding's fields first, a line each. Every bold bullet after them is the report's own.
const FIELDS_RE = /^(?:- \*\*.*(?:\n|$))+/mu

// The writer puts these two on their label's line, so a snippet one opens on, in a list's first item too, has its
// opening fence behind the label, where markdown reads none, and takes the closing one for an opening one. Read without
// the label, and padded to the line's width, as the ranges are of the text as written.
const FENCED_VALUE_RE = /^(?:\*\*Recommendation|- \*\*Reasoning):\*\* (?=(?:(?:[-*+]|\d{1,9}[.)]) +)?(?:`{3}|~{3}))/u

function fencesOf(text) {
  const { ranges, dangling } = readFences(text, (line) => line.replace(FENCED_VALUE_RE, '').padEnd(line.length))
  // One that nothing closes is read as none, as it would take every finding after it.
  return dangling && FENCED_VALUE_RE.test(text.slice(ranges.at(-1)[0])) ? ranges.slice(0, -1) : ranges
}

// What an `INFORMATIVE` tier was read as before the ladder had it.
const identitySeverity = (severity) => (severity === 'informative' ? 'medium' : severity)

// `rangesOf` is for parse-piolium.js, whose ids hang on where markdown's own fences split a text.
export function parseDeepsecFindings(content, rangesOf = fencesOf) {
  const text = normalizeNewlines(content).trim()
  const parts = text.split(SECTION_RE)
  if (parts.length === 1) return null

  const findings = []
  for (let i = 1; i < parts.length; i += 2) {
    const sev = TIERS.get(parts[i].toUpperCase()) ?? 'medium'
    for (const block of splitUnfenced(parts[i + 1], /^### /gmu, rangesOf(parts[i + 1])).slice(1)) {
      const f = parseBlock(block, sev)
      if (!f) continue
      // The fence-blind split this replaced ended a finding at any `### ` line, a snippet's too. Where that cut one
      // short, or parse-deepsec-id.js reads it otherwise, the id stays the one that reading hashed to, so its stored
      // triage stays with it.
      const cut = block.indexOf('\n### ')
      const basis = frozenIdBasis(cut === -1 ? block : block.slice(0, cut + 1), identitySeverity(sev))
      if (JSON.stringify(basis) !== JSON.stringify(fingerprintOf(f))) f._idBasis = basis
      findings.push(f)
    }
  }
  if (findings.length === 0) return null

  // No per-finding `type`, as DeepSec categorizes by severity alone; the report-level one names the document, and
  // ingest.js keeps it off the findings of a source-marked report.
  return { type: 'security', source: 'deepsec', findings }
}

function parseBlock(block, severity) {
  const { title, body: rawBody } = splitHeadingLine(block)
  if (!title) return null
  const text = rawBody.replace(/\n---\s*$/u, '')
  const fields = labelledValues(FIELDS_RE.exec(text)?.[0] ?? '', /^- \*\*([^:*\n]+):\*\*[^\S\n]*(\S.*)$/gmu)
  const body = text.replace(FIELDS_RE, '').trim()

  // A bold inline label in the body, where Claude Security writes a `## Recommended fix` section.
  const recMatch = /^\*\*Recommendation:\*\*\s*/mu.exec(body)
  const prose = recMatch ? body.slice(0, recMatch.index) : body
  const recommendation = recMatch ? body.slice(recMatch.index + recMatch[0].length).trim() : ''

  // `**` stripped, as the renderer escapes HTML and would print the markers.
  const description = prose.replaceAll('**', '').trim()

  // Title first, as parse-md and parse-codex write it, so the table view's first line is the headline.
  const fullDescription = [title, description].filter(Boolean).join('\n\n')

  const file = (fields.file || 'unknown').replace(/^`(.*)`$/u, '$1')
  // The first line only: the renderer takes one `f.line` and links it as `#L<n>`, dropping the rest of `26, 28`.
  const line = (fields.lines || '').split(',').map((s) => s.trim()).find(Boolean) || '?'

  const finding = { file, line, severity, description: fullDescription }
  if (recommendation) finding.recommendation = recommendation.replaceAll('**', '')
  // An unknown word is medium, as a new level should neither drop under the floor nor ride the unscored 10 above
  // every high. A block with no `Confidence:` line rated nothing, and stays unscored.
  if (fields.confidence !== undefined) {
    finding.confidence = CONFIDENCE.get(word(fields.confidence)) ?? CONFIDENCE.get('medium')
  }
  // `Reasoning:` is the pass's remark, not the finding's. The first line only, as for every field; the rest stays
  // in the prose.
  const revalidate = REVALIDATION.get(word(fields.revalidation))
  if (revalidate) {
    finding.revalidate = revalidate
    finding.revalidateSource = 'deepsec'
    if (fields.reasoning) finding.revalidateVerdict = fields.reasoning.replaceAll('**', '')
  }
  if (fields.slug) finding.slug = fields.slug
  return normalizeFindingSeverity(finding, identitySeverity(severity))
}
