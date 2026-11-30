// Vercel DeepSec's markdown report (vercel-labs/deepsec, packages/deepsec/src/commands/report.ts): `## TIER (n)`
// sections of `### Title` findings, each a `- **Field:** value` list, then prose and a `**Recommendation:**`.

import { fingerprintOf } from './finding-id.js'
import { labelledValues, normalizeNewlines, splitHeadingLine, splitUnfenced } from './md-structure.js'
import { SEVERITY_WORDS, normalizeFindingSeverity } from './severity.js'

// The `## SEVERITY (n)` header that marks a DeepSec document. Splitting
// on it with the tier captured interleaves tiers and content:
// [preamble, sevA, contentA, sevB, ...].
const SECTION_RE = /^## ([A-Z][A-Z_]*)\s*\(\d+\)\s*\n/mu

// DeepSec's tiers, its non-vulnerability defects (HIGH_BUG, BUG) kept apart so they are counted apart. Anything
// else is medium, where a new tier stays visible.
const TIERS = new Map([...SEVERITY_WORDS, ['HIGH_BUG', 'high_bug'], ['BUG', 'bug']])

// A field's value as the word it names, whatever punctuation it arrived in: the writer's `~~false positive~~`, or
// a hand-edited document's backticks and emphasis.
const word = (s) => String(s ?? '').toLowerCase().replaceAll(/[^a-z]+/gu, '')

// DeepSec's self-rated confidence, an enum with no stated meaning, on the app's 0-10 scale (0 refuted, 10
// unscored): the viewer opens on a floor of 6, 7 or 8 (ui filters.js), so high clears them all, medium is the
// lowest, and low is under them but over 0. Evenly spaced, as the floor walks down through the gaps.
const CONFIDENCE = new Map([['high', 8], ['medium', 6], ['low', 4]])

// DeepSec's revalidation verdict as its writer spells it, onto finding.js REVALIDATE_KINDS. It outranks the
// confidence, which the investigate pass wrote before it: a refuted row reads as 0 whatever that said.
const REVALIDATION = new Map([
  ['confirmed', 'confirmed'],
  ['falsepositive', 'refuted'],
  ['uncertain', 'unknown'],
])

export function parseDeepsecFindings(content) {
  const text = normalizeNewlines(content).trim()
  const parts = text.split(SECTION_RE)
  if (parts.length === 1) return null

  const findings = []
  for (let i = 1; i < parts.length; i += 2) {
    const sev = TIERS.get(parts[i].toUpperCase()) ?? 'medium'
    // Each finding runs from its `### ` line to the next one outside fenced code, a snippet's being the snippet's.
    // What precedes the first is shed.
    for (const block of splitUnfenced(parts[i + 1], /^### /gmu).slice(1)) {
      const f = parseBlock(block, sev)
      if (!f) continue
      // The fence-blind split this replaced ended a finding at any `### ` line, a snippet's too: where it cut one
      // short, the id stays the one that shorter finding hashed to, so its stored triage stays with it.
      const cut = block.indexOf('\n### ')
      if (cut !== -1) f._idBasis = fingerprintOf(parseBlock(block.slice(0, cut + 1), sev))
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
  // The `---` separator after each finding in a section is shed.
  const body = rawBody.replace(/\n---\s*$/u, '').trim()

  const fields = labelledValues(body, /^- \*\*([^:*]+):\*\*\s*(.+)$/gmu)

  // A bold inline label in the body, where Claude Security writes a `## Recommended fix` section.
  const recMatch = /^\*\*Recommendation:\*\*\s*/mu.exec(body)
  const prose = recMatch ? body.slice(0, recMatch.index) : body
  const recommendation = recMatch ? body.slice(recMatch.index + recMatch[0].length).trim() : ''

  // Prose without the bullets, `**bold**` stripped, as the renderer escapes HTML and would print the markers.
  const description = prose
    .split('\n')
    .filter((line) => !/^\s*- \*\*/u.test(line))
    .join('\n')
    .replaceAll('**', '')
    .trim()

  // Title first, as parse-md and parse-codex write it, so the table
  // view's first line is the headline.
  const fullDescription = [title, description].filter(Boolean).join('\n\n')

  // The path arrives backticked (`path/file.js`); the backticks are
  // notation, not part of it.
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
  // The revalidation verdict, and the `Reasoning:` under it as the pass's remark: the line is the pass's, not the
  // finding's. The first line only, as for every field; the rest stays in the prose.
  const revalidate = REVALIDATION.get(word(fields.revalidation))
  if (revalidate) {
    finding.revalidate = revalidate
    finding.revalidateSource = 'deepsec'
    if (fields.reasoning) finding.revalidateVerdict = fields.reasoning.replaceAll('**', '')
  }
  if (fields.slug) finding.slug = fields.slug
  return normalizeFindingSeverity(finding, severity === 'informative' ? 'medium' : severity)
}
