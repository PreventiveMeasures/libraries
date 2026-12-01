// The viewer's export dialog, analyzer dropdown and page header read these too, so none disagrees with the file.

import { canonicalSeverity } from './severity.js'

export const SEVERITY_LABELS = {
  critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low',
  high_bug: 'High bug', bug: 'Bug', informational: 'Informational',
}

export const TRIAGE_LABELS = {
  inprogress: 'In progress', fixed: 'Fixed', invalid: 'Invalid',
  deleted: 'Deleted', ignored: 'Ignored',
}

export const COLOR_LABELS = { red: 'Red', blue: 'Blue', green: 'Green', gray: 'Gray', none: 'Unmarked' }

// The analyzer's own dump carries no `source` marker; its run meta describes it.
export const SOURCE_LABELS = {
  'claude-security': 'Claude Security',
  'codex-security': 'Codex Security',
  'deepsec': 'DeepSec',
  'piolium': 'Piolium',
  'markdown-generic': 'Markdown (generic)',
}

// A report can invent a tier, which prints as itself rather than as a blank.
export function severityLabel(severity) {
  return SEVERITY_LABELS[canonicalSeverity(severity)] ?? String(severity ?? '')
}
