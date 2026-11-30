// What a parsed finding is: the severity it shows, its revalidation stamp and run, its name and body. The viewer
// (format.js re-exports all of it) and write-md.js both read findings through these; nothing here reads app state,
// so a viewer switch is an argument (`displayedSeverity`, `runMetaLine`).

import { fenceRanges, splitHeadingLine, splitUnfenced } from './md-structure.js'
import { SOURCE_LABELS } from './labels.js'
import { canonicalSeverity } from './severity.js'

// Severity rank, higher is more severe: vulnerabilities over the bug tiers only DeepSec emits, informational last.
// A new tier goes here and in SEVERITIES, which every other list keys off.
export const SEVERITY_ORDER = {
  critical: 6, high: 5, medium: 4, low: 3,
  high_bug: 2, bug: 1, informational: 0,
}
// Highest-to-lowest iteration order.
export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'high_bug', 'bug', 'informational']

// `correctedSeverity`, with its `correctedSeverityReason`, is a report's re-rating of `severity`. The id hashes
// `severity`, so a dedupe keeps each report's correction in `f._correctedByReport`. Displays, counts and sorts read
// severity through these helpers; the id and dedupe keys read it raw.

// Only a known tier counts: an unrecognised one would sort to rank 0 and
// render an uncolored badge, so the intrinsic severity stands instead.
function validCorrected(corrected) {
  corrected = canonicalSeverity(corrected)
  return corrected != null && corrected in SEVERITY_ORDER ? corrected : null
}

// The finding's effective severity. It carries its own report's correction, being that report's finding, so no
// report key is needed; divergence across reports comes from correctedVariants.
export function effectiveSeverity(f) {
  return validCorrected(f?.correctedSeverity) ?? canonicalSeverity(f?.severity)
}

// Whether the finding carries a valid correction that changes the tier, which shows the dual badge and the reason.
export function hasSeverityCorrection(f) {
  const c = validCorrected(f?.correctedSeverity)
  return c != null && c !== canonicalSeverity(f?.severity)
}

// Every display, count and sort site reads severity through this with the
// current lens (`state.severityMode`), not off `f.severity`.
export function displayedSeverity(f, mode) {
  return mode === 'original' ? canonicalSeverity(f?.severity) : effectiveSeverity(f)
}

// A deduped survivor's per-report map where the reports disagree (the "varies across reports" hint), else null.
export function correctedVariants(f) {
  const byReport = f?._correctedByReport
  if (!byReport) return null
  const tiers = new Set(Object.values(byReport).map((v) => canonicalSeverity(v?.severity)))
  return tiers.size > 1 ? byReport : null
}

// What a second pass concluded of a finding, its reasoning in `revalidateVerdict` and `revalidateRecommendation`
// and whose pass it was, keyed like `source`, in `revalidateSource`. `revalidation` marks the row that is the pass
// itself; any other value is no stamp.
export const REVALIDATE_KINDS = ['revalidation', 'refuted', 'unreachable', 'confirmed', 'partial', 'unknown']
const REVALIDATE_SET = new Set(REVALIDATE_KINDS)

// The outcome as written, '' for none; the viewer's `revalidateKind` adds the layer switch. Not case-folded: a
// document's drifted spelling is folded where it is read (parse-deepview-fields.js readRevalidation).
export function revalidateKindOf(f) {
  return REVALIDATE_SET.has(f?.revalidate) ? f.revalidate : ''
}

// Whether a finding is on the app layer, the code as the application runs it: another product's finding (a
// SOURCE_LABELS `source`), or the row that is DeepView's revalidation pass. Callers resolve `source` against the
// report's marker first, and stamp the answer as `isApp`.
export function isAppFinding(f, source = f?.source) {
  return Object.hasOwn(SOURCE_LABELS, source) || revalidateKindOf(f) === 'revalidation'
}

// Security involvement, apart from the app layer and any corrected severity. An external report's finding counts by
// its original severity, not its parser's report-level `type: security`; `security: false` opts out of the analyzer
// default only.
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

// The run a finding came from as one line, for every surface that prints one (card, table row, markdown export).
// The revalidation pass's own row adds `revalidate` after its mode while the layer is applied (`revalidation`).
export function runMetaLine(f, revalidation = true) {
  const pass = revalidation && revalidateKindOf(f) === 'revalidation' ? 'revalidate' : ''
  return [f?.type, pass, prettyModel(f?.model), f?.effort, f?.exportsMode]
    .filter(Boolean).join(' \u00B7 ')
}

// Isolate mode's `[export: <name>]` markers and `(<name>): ` lead-ins (src/isolate.js) off the text where they name
// `exportName` or `methodName`; one naming another export is context and stays. In isolate mode a leading one comes
// off whatever it names, and first, or the per-name strip could leave its `(...): ` lead-in stranded.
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

// The export/method location as a label: `exportName.methodName` for a
// class export with a specific method, one name when they agree, '' when
// there is neither.
export function findingDisplayName(f) {
  const e = f?.exportName
  const m = f?.methodName
  if (e && m && e !== m) return `${e}.${m}`
  return e || m || ''
}

export function firstLine(text) {
  return text ? (text.split('\n').find((line) => line.trim())?.trim() ?? '') : ''
}

// The `title` a finding carries, trimmed, or '' when there is none a reader can use.
function ownTitle(f) {
  return typeof f?.title === 'string' ? f.title.trim() : ''
}

// What a finding is called: its `title`, else the first line of its description, where every markdown import puts
// the heading and a JSON finding's one-paragraph description stands in for a name. Every surface names it so.
export function findingTitle(f) {
  return ownTitle(f) || firstLine(stripExportMarker(f?.description, f))
}

// Title and body for a heading-over-body layout: the `title` over the description, less a first line repeating it;
// else the first line over the rest, unless that leaves no body or the text opens on a fence, whose code would
// then render as prose.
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
  // A fence opening at index 0, as codeBlockSegments (format.js) reads it. The first line alone says so: a fence it
  // opens is a range whether or not anything closes it.
  if (fenceRanges(text.slice(0, nl))[0]?.[0] === 0) return { title: '', body: text }
  const body = text.slice(nl + 1).replace(/^\s+/u, '')
  if (!body) return { title: '', body: text }
  return { title: text.slice(0, nl).trim(), body }
}

// The description with the name in front of it, as a format without a `title` field writes it, for the surfaces
// that show one blob per finding rather than a heading over a body.
export function titledDescription(f) {
  const own = ownTitle(f)
  if (!own) return stripExportMarker(f?.description, f) || ''
  const { body } = splitDescription(f)
  return body ? `${own}\n\n${body}` : own
}

// A description body as `[{ label, body }]` in document order: a paragraph opening on `**Label:**` is a section, as
// every parser writes a narrative field, and consecutive other paragraphs are one prose block (`label` null), so
// their spacing survives.
const SECTION_LABEL_RE = /^\*\*([^*\n]+):\*\*[ \t]*/u

export function descriptionSections(body) {
  const sections = []
  // Blank lines outside a fence only: a snippet's own blank line would tear it in two, leaving each half a bare
  // fence marker.
  for (const para of splitUnfenced(body || '', /\n{2,}/gu)) {
    if (!para.trim()) continue
    const m = SECTION_LABEL_RE.exec(para)
    if (m) {
      sections.push({ label: m[1].trim(), body: para.slice(m[0].length).trim() })
      continue
    }
    const open = sections.at(-1)
    if (open?.label === null) open.body += `\n\n${para}`
    else sections.push({ label: null, body: para })
  }
  return sections
}

// `file:line` of a finding or an evidence row, without the line where it isn't a number ('?' on imports), a range
// (`10-20`) whole.
export function locationLabel(x) {
  return Number.isFinite(parseInt(x?.line, 10)) ? `${x.file}:${x.line}` : (x?.file ?? '')
}

// An evidence row's note: `text` as parse-md.js writes it, or `observation` as a JSON report may call it. A row
// with both reads as the observation over the text; non-strings are ignored.
export function evidenceNote(row) {
  const str = (v) => (typeof v === 'string' ? v : '')
  return `${str(row?.observation)}\n${str(row?.text)}`.trim()
}
