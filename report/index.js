import { parseDeepsecFindings } from './src/parse-deepsec.js'
import { parseDeepviewMarkdown } from './src/parse-deepview-md.js'
import { parseGenericMarkdown } from './src/parse-generic-md.js'
import { parseMarkdownFindings } from './src/parse-md.js'
import { parsePioliumFindings } from './src/parse-piolium.js'
import { deriveFindingId } from './src/finding-id.js'
import { normalizeFindingSeverity } from './src/severity.js'

export { parseCodexCsvToScans } from './src/parse-codex.js'
export { parseGenericMarkdownToReports } from './src/parse-generic-md.js'
export { computeFileHash, deriveFindingId, findingId } from './src/finding-id.js'
export { META_FIELDS, inheritReportMeta, repoDirectory, reportRepoGithub } from './src/meta.js'
export { stampSecurityGroups } from './src/security.js'
export { writeMarkdown } from './src/write-md.js'
export { COLOR_LABELS, SEVERITY_LABELS, SOURCE_LABELS, TRIAGE_LABELS, severityLabel } from './src/labels.js'

export {
  REVALIDATE_KINDS, SEVERITIES, SEVERITY_ORDER, correctedVariants, descriptionSections,
  displayedSeverity, effectiveSeverity, evidenceNote, findingDisplayName, findingTitle,
  firstLine, hasSeverityCorrection, isAppFinding, isSecurityFinding, locationLabel, prettyModel, revalidateKindOf,
  runMetaLine, splitDescription, stripExportMarker, titledDescription,
} from './src/finding.js'

// For the triage viewer's own markdown rendering (ui/view/format.js), so it keeps no second, subtly different set.
export { fenceRanges, inFence, unescapeMd } from './src/md-structure.js'
export { isHttpUrl } from './src/md-text.js'

// Tightest guard first: parse-md takes any `# Title` document, so it stays last, and parse-deepsec any with a counted
// tier (`## HIGH (2)`), which Piolium's can have. `format` is the `source` the parser stamps, except for
// 'deepview-md', which carries back the `source` of the producer the document names.
const MARKDOWN_FORMATS = [
  ['deepview-md', parseDeepviewMarkdown],
  ['markdown-generic', parseGenericMarkdown],
  ['piolium', parsePioliumFindings],
  ['deepsec', parseDeepsecFindings],
  ['claude-security', parseMarkdownFindings],
]

// `groups` is a deduplicated dump's, which a caller reading `data.findings` alone misses; each entry is a finding
// or a group of them. Null tells a JSON file that isn't a report from an empty one.
export function reportEntries(data) {
  if (Array.isArray(data?.findings)) return data.findings
  if (Array.isArray(data?.groups)) return data.groups
  return null
}

// `filename` decides only codex, as nothing in a CSV's text says whose it is. Strip a download-duplicate suffix
// (`report (1).csv`) before calling.
export function detectFormat(content, filename) {
  if (typeof filename === 'string' && /\.csv$/iu.test(filename)) return 'codex'
  return readReport(content).format
}

// JSON first: the analyzer's dump is the common case and the only format with a cheap, total test. `reason` is one
// sentence a caller can show as is, and carries the JSON error, as a truncated dump is the usual cause.
export function readReport(content) {
  let jsonError
  try {
    // A byte order mark is no JSON, and a file saved on Windows may start with one.
    const data = JSON.parse(String(content).replace(/^\uFEFF/u, ''))
    if (reportEntries(data)) {
      for (const finding of flattenFindings(reportEntries(data))) normalizeFindingSeverity(finding)
      return { data, format: 'json', reason: null }
    }
    return { data: null, format: null, reason: 'JSON, but not a report: no findings array' }
  } catch (err) {
    jsonError = err
  }
  for (const [format, parse] of MARKDOWN_FORMATS) {
    try {
      const data = parse(content)
      if (data) return { data, format, reason: null }
    } catch (err) {
      if (format !== 'markdown-generic') throw err
      return { data: null, format, reason: err.message }
    }
  }
  return {
    data: null,
    format: null,
    reason: `Not JSON, and not a recognized markdown format. (JSON error: ${jsonError.message})`,
  }
}

// `count` is entries, a deduplicated group counting once, as a file list shows rows.
export function analyzeReport(content) {
  const { data } = readReport(content)
  if (!data) return { count: 0, recognized: false }
  return { count: reportEntries(data).length, source: data.source, recognized: true }
}

function flattenFindings(entries) {
  return entries.flat().filter((f) => f && typeof f === 'object')
}

// Promise.all, as awaiting each in turn would serialise hundreds of digests.
export async function backfillFindingIds(findings) {
  // Managed responses may arrive as already-parsed objects.
  for (const finding of findings) normalizeFindingSeverity(finding)
  const idLess = findings.filter((f) => !f.id)
  if (idLess.length === 0) return
  const derived = await Promise.all(idLess.map(deriveFindingId))
  idLess.forEach((f, i) => { if (derived[i]) f.id = derived[i] })
}

export async function loadFindings(content) {
  const { data, format } = readReport(content)
  if (!data) return null
  const findings = flattenFindings(reportEntries(data))
  await backfillFindingIds(findings)
  return { format, data, findings }
}
