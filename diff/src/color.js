// Read from the markers alone, so a patch shown by `cat` reads as a diff that ran.

import { CONTEXT_FENCE, CONTEXT_NEW, CONTEXT_OLD, MARKERS, NORMAL_COMMAND, UNIFIED_HUNK, opensHunk } from './markers.js'

// Longest prefix first, so `---` is a file header rather than a removed line. --suppress-blank-empty leaves
// a mark alone on an empty line.
const RULES = {
  unified: [
    [/^--- /u, 'bold'], [/^\+\+\+ /u, 'bold'], [UNIFIED_HUNK, 'cyan'],
    [/^\+/u, 'green'], [/^-/u, 'red'], [/^\\ /u, 'gray'],
  ],
  context: [
    [CONTEXT_FENCE, 'cyan'], [CONTEXT_OLD, 'cyan'], [CONTEXT_NEW, 'cyan'],
    [/^\*{3} /u, 'bold'], [/^--- /u, 'bold'],
    [/^!(?: |$)/u, 'yellow'], [/^\+(?: |$)/u, 'green'], [/^-(?: |$)/u, 'red'],
  ],
  normal: [
    [NORMAL_COMMAND, 'cyan'], [/^<(?: |$)/u, 'red'], [/^>(?: |$)/u, 'green'], [/^---$/u, 'gray'],
  ],
}

const formatOf = (lines) => MARKERS.find((marker) => lines.some((_, i) => opensHunk(marker, lines, i)))?.[0] ?? null

export const diffFormat = (text) => formatOf(text.split('\n'))

export function diffLineStyles(text) {
  const lines = text.split('\n')
  const rules = RULES[formatOf(lines)]
  if (rules === undefined) return null
  return lines.map((line) => rules.find(([pattern]) => pattern.test(line))?.[1] ?? null)
}
