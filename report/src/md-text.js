// Markdown for the writer (write-md.js): the escaping a value needs where it lands, GitHub's heading anchors,
// tables, the header's formatters. md-structure.js is the reading side.

import { fenceRanges, inFence, normalizeNewlines, readFences } from './md-structure.js'

// Whether `s` parses as an http or https URL. What is linked comes from reports and the user's notes, where other
// schemes are useless (file:) or dangerous (javascript:, data:); the viewer gates its links on this too.
export function isHttpUrl(s) {
  if (typeof s !== 'string' || s.length === 0) return false
  try {
    const u = new URL(s)
    return u.protocol === 'http:' || u.protocol === 'https:'
  } catch { return false }
}

// One line of a table cell: newlines collapse to spaces, and a `|` is escaped, in a code span too, where GitHub
// still reads it as a column break.
export function cell(text) {
  return String(text ?? '').replaceAll(/\s*\n\s*/gu, ' ').replaceAll('|', '\\|').trim()
}

// Inline code, fenced with one backtick more than the longest run inside it, and padded with a space where the
// content starts or ends on one, so it can't merge with its fence.
export function code(text) {
  const s = String(text ?? '')
  if (s === '') return ''
  const longest = Math.max(0, ...[...s.matchAll(/`+/gu)].map((m) => m[0].length))
  const fence = '`'.repeat(longest + 1)
  const pad = s.startsWith('`') || s.endsWith('`') ? ' ' : ''
  return `${fence}${pad}${s}${pad}${fence}`
}

// Square brackets in a link's text would open a nested link. Code spans need no escaping, as they bind tighter
// than the brackets, so this is for plain-text labels.
export function escapeBrackets(text) {
  return String(text ?? '').replaceAll(/[[\]]/gu, '\\$&')
}

// `[label](url)`. The URL goes in angle brackets when it carries a
// character that would end the destination early.
export function link(label, url) {
  const target = /[\s()<>]/u.test(url) ? `<${url.replaceAll('>', '%3E')}>` : url
  return `[${label}](${target})`
}

// A bare URL as an autolink (`<url>`), which every renderer links; anything else, a ticket number or a note, as
// the text it is.
export function autolink(s) {
  return isHttpUrl(s) ? `<${s}>` : String(s ?? '')
}

// GitHub's heading anchor, which GitLab and most editors read too: lower-cased, punctuation dropped, spaces to
// hyphens, `-N` on a repeat. `taken` holds the anchors the document has handed out.
export function anchorSlug(text, taken) {
  const base = String(text ?? '').toLowerCase()
    .replaceAll(/[^\p{L}\p{N}\p{M}\s_-]/gu, '')
    .replaceAll(/\s/gu, '-')
  let slug = base
  for (let n = 1; taken.has(slug); n++) slug = `${base}-${n}`
  taken.add(slug)
  return slug
}

// A heading at `depth`, clamped to markdown's six levels.
export function heading(depth, text) {
  return `${'#'.repeat(Math.min(6, Math.max(1, depth)))} ${text}`
}

// A table from a header row and rows, every cell already escaped by the
// caller. `align[i]` is 'right' for a numeric column; the delimiter row
// carries it.
export function table(headers, rows, align = []) {
  const delim = headers.map((_, i) => (align[i] === 'right' ? '---:' : '---'))
  return [headers, delim, ...rows].map((r) => `| ${r.join(' | ')} |`).join('\n')
}

// `2026-09-05 14:02 UTC`, a moment a reader can compare with the report's own dates without knowing the exporting
// machine's zone.
export function formatTimestamp(date) {
  const d = date instanceof Date ? date : new Date(date)
  if (Number.isNaN(d.getTime())) return ''
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`
}

export function plural(n, noun) {
  return `${n} ${n === 1 ? noun : `${noun}s`}`
}

// Blocks joined by one blank line, empty ones dropped and trailing whitespace trimmed, so no block adds a second
// break of its own.
export function joinBlocks(blocks) {
  return blocks.filter((b) => typeof b === 'string' && b.trim()).map((b) => b.replace(/\s+$/u, '')).join('\n\n')
}

// A prose line opening on `#`, after any backslashes, is escaped with one more, so neither a renderer nor
// parse-deepview-md.js ends the finding there, and unescapeHeadings takes exactly that one off.
const HEADING_LINE_RE = /^( {0,3})(\\*#)/u

// A report's markdown as it lands on the page: newlines normalised, trimmed, heading lines escaped, then a fence
// or HTML block left open closed at its item's margin, or it would swallow every finding after it. Escaping goes
// first, as the closer reads the page: an escaped heading is text, which a lone tag after it continues.
export function prose(text) {
  const s = normalizeNewlines(text).trim()
  if (!s) return ''
  const escaped = mapProseLines(s, (line) => line.replace(HEADING_LINE_RE, '$1\\$2'))
  const { closer } = readFences(escaped)
  return closer === null ? escaped : `${escaped}\n${closer}`
}

// `fn` over every line of `s` outside a fence, in place.
function mapProseLines(s, fn) {
  const ranges = fenceRanges(s)
  let pos = 0
  return s.split('\n').map((line) => {
    const start = pos
    pos += line.length + 1
    return inFence(ranges, start) ? line : fn(line)
  }).join('\n')
}

// The inverse, for the reader: one backslash off a line that opens on
// backslashes before a `#`.
export function unescapeHeadings(s) {
  return mapProseLines(String(s ?? ''), (line) => line.replace(/^( {0,3})\\(\\*#)/u, '$1$2'))
}

// Continuation lines indented to a list item's content column, so
// markdown reads them as the item's own. Blank lines stay empty.
export function indentUnder(marker, text) {
  const pad = ' '.repeat(marker.length)
  return text.split('\n').map((l) => (l ? pad + l : '')).join('\n')
}
