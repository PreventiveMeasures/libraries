import { codeSpanEnds, fenceRanges, inFence, normalizeNewlines, readFences } from './md-structure.js'

// What is linked comes from reports and the user's notes, where other schemes are useless (file:) or dangerous
// (javascript:, data:).
export function isHttpUrl(s) {
  if (typeof s !== 'string' || s.length === 0) return false
  const protocol = URL.parse(s)?.protocol
  return protocol === 'http:' || protocol === 'https:'
}

// A line break is any a reader of lines ends one on.
export function oneLine(text) {
  return String(text ?? '').split(/[\n\r\u2028\u2029]/u).map((line) => line.trim()).filter(Boolean).join(' ')
}

// A `|` is escaped in a code span too, where GitHub still reads it as a column break.
export function cell(text) {
  return oneLine(text).replaceAll('|', '\\|')
}

// Padded where the content starts or ends on a backtick, which would otherwise merge with the fence.
export function code(text) {
  const s = String(text ?? '')
  if (s === '') return ''
  const longest = Math.max(0, ...[...s.matchAll(/`+/gu)].map((m) => m[0].length))
  const fence = '`'.repeat(longest + 1)
  const pad = s.startsWith('`') || s.endsWith('`') ? ' ' : ''
  return `${fence}${pad}${s}${pad}${fence}`
}

function outsideCode(text, fn) {
  const spans = codeSpanEnds(text)
  let out = ''
  let from = 0
  for (const [start, end] of [...spans].toReversed()) {
    // A run in a span already passed is that span's code, and one behind a backslash opens none.
    let slashes = start
    while (slashes > from && text[slashes - 1] === '\\') slashes--
    if (start < from || (start - slashes) % 2 === 1) continue
    out += fn(text.slice(from, start)) + text.slice(start, end + 1)
    from = end + 1
  }
  return out + fn(text.slice(from))
}

// Square brackets in a link's text would open a nested link. In code spans, which bind tighter than the brackets, they
// need no escape and would show it.
export function escapeBrackets(text) {
  return outsideCode(String(text ?? ''), (s) => s.replaceAll(/[[\]]/gu, '\\$&'))
}

export function link(label, url) {
  const target = /[\s()<>]/u.test(url) ? `<${url.replaceAll('>', '%3E')}>` : url
  return `[${label}](${target})`
}

// Every renderer links `<url>`; anything else, a ticket number or a note, stays text.
export function autolink(s) {
  return isHttpUrl(s) ? `<${s}>` : String(s ?? '')
}

// Not the tags GFM shows as text (`<script>`), nor one behind a backslash.
const TAG_RE = /(?<!\\)<(?!\/?(?:title|textarea|style|xmp|iframe|noembed|noframes|script|plaintext)[\s/>])\/?[a-z][\da-z-]*(?:\s+[\w:.-]+(?:=(?:"[^"]*"|'[^']*'|[^\s<>"']*))?)*\s*\/?>/giu
// `_` in a word is a character, not emphasis.
const UNDERSCORED_RE = /(?<![\p{L}\p{N}_\\])(__?)(?=[^\s_])(.*?[^\s_\\])\1(?![\p{L}\p{N}_])/gu

// GitHub's heading anchor, which GitLab and most editors read too. It is made of the heading as rendered, so without
// the underscores of `__proto__` or the tag in `Array<string>`, unless they are code; other markup has no character
// an anchor keeps. `taken` holds the anchors the document has handed out.
export function anchorSlug(text, taken) {
  const base = outsideCode(String(text ?? ''), (s) => s.replaceAll(TAG_RE, '').replaceAll(UNDERSCORED_RE, '$2')).toLowerCase()
    .replaceAll(/[^\p{L}\p{N}\p{M}\s_-]/gu, '')
    .replaceAll(/\s/gu, '-')
  let slug = base
  for (let n = 1; taken.has(slug); n++) slug = `${base}-${n}`
  taken.add(slug)
  return slug
}

export function heading(depth, text) {
  return `${'#'.repeat(Math.min(6, Math.max(1, depth)))} ${text}`
}

// Every cell comes escaped by the caller.
export function table(headers, rows, align = []) {
  const delim = headers.map((_, i) => (align[i] === 'right' ? '---:' : '---'))
  return [headers, delim, ...rows].map((r) => `| ${r.join(' | ')} |`).join('\n')
}

// UTC, which a reader can compare with the report's own dates without knowing the exporting machine's zone.
export function formatTimestamp(date) {
  const d = date instanceof Date ? date : new Date(date)
  if (Number.isNaN(d.getTime())) return ''
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`
}

export function plural(n, noun) {
  return `${n} ${n === 1 ? noun : `${noun}s`}`
}

export function joinBlocks(blocks) {
  return blocks.filter((b) => typeof b === 'string' && b.trim()).map((b) => b.trimEnd()).join('\n\n')
}

// A prose line opening on `#`, after any backslashes, is escaped with one more, so neither a renderer nor
// parse-deepview-md.js ends the finding there, and unescapeHeadings takes exactly that one off.
const HEADING_LINE_RE = /^( {0,3})(\\*#)/u

// A fence or HTML block left open is closed, or it would swallow every finding after it. Both are of the page as
// escaped, as unescapeHeadings reads it: an escaped heading is text, which a lone tag, or an item's own paragraph,
// continues.
export function prose(text) {
  const s = normalizeNewlines(text).trim()
  if (!s) return ''
  const { text: escaped, closer } = readFences(s, (line) => line.replace(HEADING_LINE_RE, '$1\\$2'))
  return closer === null ? escaped : `${escaped}\n${closer}`
}

export function unescapeHeadings(s) {
  const text = String(s ?? '')
  const ranges = fenceRanges(text)
  let pos = 0
  return text.split('\n').map((line) => {
    const start = pos
    pos += line.length + 1
    return inFence(ranges, start) ? line : line.replace(/^( {0,3})\\(\\*#)/u, '$1$2')
  }).join('\n')
}

export function indentUnder(marker, text) {
  const pad = ' '.repeat(marker.length)
  return text.split('\n').map((l) => (l ? pad + l : '')).join('\n')
}
