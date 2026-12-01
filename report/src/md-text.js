import { fenceRanges, inFence, normalizeNewlines, readFences } from './md-structure.js'

// What is linked comes from reports and the user's notes, where other schemes are useless (file:) or dangerous
// (javascript:, data:).
export function isHttpUrl(s) {
  if (typeof s !== 'string' || s.length === 0) return false
  try {
    const u = new URL(s)
    return u.protocol === 'http:' || u.protocol === 'https:'
  } catch { return false }
}

// A `|` is escaped in a code span too, where GitHub still reads it as a column break.
export function cell(text) {
  return String(text ?? '').replaceAll(/\s*\n\s*/gu, ' ').replaceAll('|', '\\|').trim()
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

// Square brackets in a link's text would open a nested link. Code spans need no escaping, as they bind tighter
// than the brackets, so this is for plain-text labels.
export function escapeBrackets(text) {
  return String(text ?? '').replaceAll(/[[\]]/gu, '\\$&')
}

export function link(label, url) {
  const target = /[\s()<>]/u.test(url) ? `<${url.replaceAll('>', '%3E')}>` : url
  return `[${label}](${target})`
}

// Every renderer links `<url>`; anything else, a ticket number or a note, stays text.
export function autolink(s) {
  return isHttpUrl(s) ? `<${s}>` : String(s ?? '')
}

// GitHub's heading anchor, which GitLab and most editors read too. `taken` holds the anchors the document has
// handed out.
export function anchorSlug(text, taken) {
  const base = String(text ?? '').toLowerCase()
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
  return blocks.filter((b) => typeof b === 'string' && b.trim()).map((b) => b.replace(/\s+$/u, '')).join('\n\n')
}

// A prose line opening on `#`, after any backslashes, is escaped with one more, so neither a renderer nor
// parse-deepview-md.js ends the finding there, and unescapeHeadings takes exactly that one off.
const HEADING_LINE_RE = /^( {0,3})(\\*#)/u

// A fence or HTML block left open is closed, or it would swallow every finding after it. Escaping goes first, as
// the closer reads the page: an escaped heading is text, which a lone tag after it continues.
export function prose(text) {
  const s = normalizeNewlines(text).trim()
  if (!s) return ''
  const escaped = mapProseLines(s, (line) => line.replace(HEADING_LINE_RE, '$1\\$2'))
  const { closer } = readFences(escaped)
  return closer === null ? escaped : `${escaped}\n${closer}`
}

function mapProseLines(s, fn) {
  const ranges = fenceRanges(s)
  let pos = 0
  return s.split('\n').map((line) => {
    const start = pos
    pos += line.length + 1
    return inFence(ranges, start) ? line : fn(line)
  }).join('\n')
}

export function unescapeHeadings(s) {
  return mapProseLines(String(s ?? ''), (line) => line.replace(/^( {0,3})\\(\\*#)/u, '$1$2'))
}

export function indentUnder(marker, text) {
  const pad = ' '.repeat(marker.length)
  return text.split('\n').map((l) => (l ? pad + l : '')).join('\n')
}
