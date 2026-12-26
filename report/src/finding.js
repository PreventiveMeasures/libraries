// Nothing here reads app state, so a viewer switch is an argument (`displayedSeverity`, `runMetaLine`).

import { fenceRanges, splitHeadingLine, splitUnfenced } from './md-structure.js'
import { SOURCE_LABELS } from './labels.js'
import { canonicalSeverity } from './severity.js'

// Only DeepSec emits the bug tiers. A new tier goes here and in SEVERITIES, which every other list keys off.
export const SEVERITY_ORDER = {
  critical: 6, high: 5, medium: 4, low: 3,
  high_bug: 2, bug: 1, informational: 0,
}
export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'high_bug', 'bug', 'informational']

// `correctedSeverity` is a report's re-rating of `severity`, which the id hashes, so a dedupe keeps each report's
// in `f._correctedByReport`. Displays, counts and sorts read severity through these; ids and dedupe keys, raw.

// An unknown tier would sort as rank 0 under an uncolored badge, so the intrinsic severity stands instead.
function validCorrected(corrected) {
  corrected = canonicalSeverity(corrected)
  return corrected != null && corrected in SEVERITY_ORDER ? corrected : null
}

// No report key: a finding carries its own report's correction. correctedVariants has the divergence.
export function effectiveSeverity(f) {
  return validCorrected(f?.correctedSeverity) ?? canonicalSeverity(f?.severity)
}

export function hasSeverityCorrection(f) {
  const c = validCorrected(f?.correctedSeverity)
  return c != null && c !== canonicalSeverity(f?.severity)
}

// `mode` is the viewer's lens, `state.severityMode`.
export function displayedSeverity(f, mode) {
  return mode === 'original' ? canonicalSeverity(f?.severity) : effectiveSeverity(f)
}

export function correctedVariants(f) {
  const byReport = f?._correctedByReport
  if (!byReport) return null
  const tiers = new Set(Object.values(byReport).map((v) => canonicalSeverity(v?.severity)))
  return tiers.size > 1 ? byReport : null
}

// A second pass's verdict, with its reasoning in `revalidateVerdict` and `revalidateRecommendation` and whose pass
// it was, keyed like `source`, in `revalidateSource`. `revalidation` marks the row that is the pass itself.
export const REVALIDATE_KINDS = ['revalidation', 'refuted', 'unreachable', 'confirmed', 'partial', 'unknown']
const REVALIDATE_SET = new Set(REVALIDATE_KINDS)

// The viewer's `revalidateKind` adds the layer switch. Not case-folded: a document's drifted spelling is folded
// where it is read (parse-deepview-fields.js readRevalidation).
export function revalidateKindOf(f) {
  return REVALIDATE_SET.has(f?.revalidate) ? f.revalidate : ''
}

// The app layer is the code as the application runs it. Callers resolve `source` against the report's marker
// first, and stamp the answer as `isApp`.
export function isAppFinding(f, source = f?.source) {
  return Object.hasOwn(SOURCE_LABELS, source) || revalidateKindOf(f) === 'revalidation'
}

// Apart from the app layer. An external report's finding counts by its original severity, never a correction nor
// its parser's report-level `type: security`.
export function isSecurityFinding(f, source = f?._source ?? f?.source) {
  const external = typeof source === 'string' && source !== '' && source !== 'deepview'
  const analyzer = external ? source : f?.analyzer ?? f?.type ?? f?._analyzer
  return f?.security === true
    || ((analyzer === 'security' || analyzer === 'dependencies') && f?.security !== false)
    || (external && ['critical', 'high', 'medium', 'low'].includes(f?.severity))
}

export function prettyModel(model) {
  if (!model) return model
  return model.replace(/^[^/]+\//u, '').replace(/^claude-/u, '').replaceAll('-', ' ')
}

// `revalidation`: whether the viewer applies the revalidation layer.
export function runMetaLine(f, revalidation = true) {
  const pass = revalidation && revalidateKindOf(f) === 'revalidation' ? 'revalidate' : ''
  return [f?.type, pass, prettyModel(f?.model), f?.effort, f?.exportsMode]
    .filter(Boolean).join(' \u00B7 ')
}

// The markers the analyzer's isolate mode writes (src/isolate.js); one naming another export is context and stays.
// In isolate mode a leading one comes off whatever it names, and first, or the per-name strip could strand its
// `(...): ` lead-in.
export function stripExportMarker(text, f) {
  if (!text) return text
  let result = text
  if (f?.exportsMode === 'isolate') {
    // One level of nested `()`, as in `` (first branch of `bar()`) ``; deeper nesting doesn't match, which leaves
    // the prose whole rather than over-stripping it.
    result = result.replace(/^\((?:[^()]|\([^()]*\))*\): \[export:\s*\w+\] /u, '')
    result = result.replace(/^\[export:\s*\w+\] /u, '')
  }
  const names = [f?.exportName, f?.methodName].filter(Boolean)
    .map((name) => name.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&'))
  // Every marker before any prefix: a `(Foo): ` prefix can sit behind a marker naming the other name
  // (`[export: bar] (Foo): ...`), and the prefix strip only looks at the front of the text.
  for (const name of names) result = result.replaceAll(new RegExp(`\\[export:\\s*${name}\\]\\s*`, 'gu'), '')
  for (const name of names) result = result.replace(new RegExp(`^\\(\`?${name}\`?\\): `, 'u'), '')
  return result
}

export function findingDisplayName(f) {
  const e = f?.exportName
  const m = f?.methodName
  if (e && m && e !== m) return `${e}.${m}`
  return e || m || ''
}

export function firstLine(text) {
  return text ? (text.split('\n').find((line) => line.trim())?.trim() ?? '') : ''
}

function ownTitle(f) {
  return typeof f?.title === 'string' ? f.title.trim() : ''
}

// Every markdown import puts the heading on the description's first line, and a JSON finding's one-paragraph
// description stands in for a name.
export function findingTitle(f) {
  return ownTitle(f) || firstLine(stripExportMarker(f?.description, f))
}

export function splitDescription(f) {
  const text = stripExportMarker(f?.description, f) || ''
  const own = ownTitle(f)
  if (own) {
    const body = text.trim()
    const lines = splitHeadingLine(body)
    return { title: own, body: lines.title === own ? lines.body.replace(/^\s+/u, '') : body }
  }
  const nl = text.indexOf('\n')
  if (nl < 0) return { title: '', body: text }
  // A fence on the first line would render its code as prose. The line alone says so, as codeBlockSegments
  // (format.js) reads it: a fence it opens is a range whether or not anything closes it.
  if (fenceRanges(text.slice(0, nl))[0]?.[0] === 0) return { title: '', body: text }
  const body = text.slice(nl + 1).replace(/^\s+/u, '')
  if (!body) return { title: '', body: text }
  return { title: text.slice(0, nl).trim(), body }
}

export function titledDescription(f) {
  const own = ownTitle(f)
  if (!own) return stripExportMarker(f?.description, f) || ''
  const { body } = splitDescription(f)
  return body ? `${own}\n\n${body}` : own
}

// Every parser writes a narrative field as a `**Label:**` paragraph. Consecutive other paragraphs are one block
// (`label` null), so their spacing survives.
const SECTION_LABEL_RE = /^\*\*([^*\n]+):\*\*[ \t]*/u

// A fence starts a line, so a body opening on one can't follow the label on its own.
export function labelledParagraph(label, body) {
  const [first] = body.split('\n', 1)
  return `**${label}:**${fenceRanges(first).length > 0 ? '\n' : ' '}${body}`
}

// A paragraph under a label `isProse` takes stays in the prose, as it is written.
export function descriptionSections(body, isProse = () => false) {
  const sections = []
  // Blank lines outside a fence only: a snippet's own blank line would tear it in two, leaving each half a bare
  // fence marker.
  for (const para of splitUnfenced(body || '', /\n{2,}/gu)) {
    if (!para.trim()) continue
    const m = SECTION_LABEL_RE.exec(para)
    if (m && !isProse(m[1].trim())) {
      sections.push({ label: m[1].trim(), body: para.slice(m[0].length).trim() })
      continue
    }
    const open = sections.at(-1)
    if (open?.label === null) open.body += `\n\n${para}`
    else sections.push({ label: null, body: para })
  }
  return sections
}

// A `10-20` range prints whole; '?', an import's unknown line, not at all.
export function locationLabel(x) {
  return x?.file && Number.isFinite(parseInt(x.line, 10)) ? `${x.file}:${x.line}` : (x?.file ?? '')
}

// `text` as parse-md.js writes it, or `observation` as a JSON report may call it.
export function evidenceNote(row) {
  const str = (v) => (typeof v === 'string' ? v : '')
  return `${str(row?.observation)}\n${str(row?.text)}`.trim()
}
