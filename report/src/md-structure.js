// parse-md.js and parse-deepsec.js keep their own, subtly different, section and label readers: ids derive from
// what a parser reads, so folding one in would re-key stored triage unless tests pin it first.

import { fenceRanges, inFence } from './md-fence.js'

export { LIST_MARKER_RE, closedFences, closesFence, fenceRanges, inFence, readFences } from './md-fence.js'

export function normalizeNewlines(text) {
  return String(text ?? '').replaceAll(/\r\n?/gu, '\n')
}

// Shared global instances, as they only reach `matchAll`, which works on a copy.
export const H2_RE = /^## +(.*)$/gmu
export const H3_RE = /^### +(.*)$/gmu
export const H4_RE = /^#### +(.*)$/gmu
export const H5_RE = /^##### +(.*)$/gmu

// A `10-20` line range is kept whole: the displays print it as it is, and link anchors parseInt() it to the start.
export const FILE_LINE_RE = /^(.+):(\d+(?:-\d+)?)$/u

export function isCommitHash(s) {
  return /^[0-9a-f]{7,64}$/iu.test(s)
}

export function unfencedMatches(text, re, ranges = fenceRanges(text)) {
  return [...text.matchAll(re)].filter((m) => !inFence(ranges, m.index))
}

export function splitUnfenced(text, re, ranges = fenceRanges(text)) {
  const marks = unfencedMatches(text, re, ranges)
  return [text.slice(0, marks[0]?.index), ...marks.map((m, i) => text.slice(m.index + m[0].length, marks[i + 1]?.index))]
}

export function splitLeading(body, re) {
  const marks = unfencedMatches(body, re)
  return {
    head: body.slice(0, marks[0]?.index),
    subs: marks.map((m, i) => ({ heading: m[1], body: body.slice(m.index + m[0].length + 1, marks[i + 1]?.index) })),
  }
}

export function splitByHeading(text, re) {
  return splitLeading(text, re).subs
}

export function splitHeadingLine(block) {
  const nl = block.indexOf('\n')
  if (nl === -1) return { title: block.trim(), body: '' }
  return { title: block.slice(0, nl).trim(), body: block.slice(nl + 1) }
}

// A pipe is a cell's own behind a backslash, in a code span too (GFM), and behind an escaped backslash as well, by
// GitHub's renderer, cmark-gfm: `\\|` is how a cell holds the `\|` of a title.
export function tableCells(row) {
  const cells = row.trim().replace(/^\|/u, '').split(/(?<!\\)\|/u)
  if (cells.length > 1 && cells.at(-1) === '') cells.pop()
  return cells.map((c) => c.replaceAll('\\|', '|').trim())
}

// A re-stated header (a concatenated section's) is skipped. The delimiter test is one character class, as a
// `[\s:|-]*\|?\s*$` shape backtracks quadratically on a padded cell.
export function tableObjects(text, cellsOf = tableCells) {
  const rows = text.split('\n').map((line) => line.trim())
    .filter((row) => row.startsWith('|') && !(/^[\s:|-]+$/u.test(row) && row.includes('-')))
    .map((row) => cellsOf(row))
  if (rows.length < 2) return []
  const header = rows[0].map((h) => h.toLowerCase())
  return rows.slice(1)
    .filter((cells) => cells.length !== header.length || cells.some((c, i) => c.toLowerCase() !== header[i]))
    .map((cells) => Object.fromEntries(header.flatMap((name, i) => (name ? [[name, cells[i] ?? '']] : []))))
}

export function labelledValues(text, re) {
  return Object.fromEntries([...text.matchAll(re)].map((m) => [m[1].trim().toLowerCase(), m[2].trim()]))
}

function fencedLines(text) {
  const ranges = fenceRanges(text)
  let pos = 0
  return text.split('\n').map((line) => {
    const start = pos
    pos += line.length + 1
    return inFence(ranges, start)
  })
}

// A value runs to the next label, heading, table row, rule or blank line, so it keeps its wrapped lines but not the
// paragraph under it. `fenced` says of each line whether it is code.
export function parseLabelledFields(body, fenced = fencedLines(body)) {
  const fields = Object.create(null)
  const labels = Object.create(null)
  const proseLines = []
  let keyLabel = ''
  let buf = []
  const setField = (label, value) => {
    const k = label.toLowerCase()
    if (!k || k in fields) return
    fields[k] = value.trim()
    labels[k] = label
  }
  const flush = () => {
    if (keyLabel) setField(keyLabel, buf.join('\n'))
    keyLabel = ''
    buf = []
  }
  const keep = (line) => { (keyLabel ? buf : proseLines).push(line) }
  for (const [i, line] of body.split('\n').entries()) {
    if (fenced[i]) {
      keep(line)
      continue
    }
    if (!line.trim()) {
      if (keyLabel) flush()
      else proseLines.push(line)
      continue
    }
    const label = /^\s*(?:[-*] +)?\*\*([^:*]+):\*\*\s*(\S.*)?$/u.exec(line)
    if (label) {
      flush()
      let k = label[1].trim()
      let rest = label[2] ?? ''
      let seg
      while ((seg = /(?<=\s)[\u00B7\u2022]\s+\*\*([^:*]+):\*\*\s*/u.exec(rest)) !== null) {
        setField(k, rest.slice(0, seg.index))
        k = seg[1].trim()
        rest = rest.slice(seg.index + seg[0].length)
      }
      keyLabel = k
      buf = [rest]
      continue
    }
    if (/^\s*(?:#{1,6} |\||[-=*_]{3,}\s*$)/u.test(line)) { flush(); continue }
    keep(line)
  }
  flush()
  return { fields, labels, prose: proseLines.join('\n').trim() }
}

export function parseCodeRef(raw) {
  let text = (raw || '').trim()
  let locationLink = ''
  // findMdLink reads a Next.js path (`app/(main)/[id]/page.ts`) that a label stopping at the first `]` misses. The
  // id reads that older expression, frozen in parse-piolium-id.js, so this moves no ids.
  const link = findMdLink(text)
  if (link) {
    text = link.label.trim()
    locationLink = link.url.trim()
  }

  // A `#L<n>` anchor on the link is the most reliable line.
  let line = /#L(\d+)/u.exec(locationLink)?.[1] ?? ''

  // A path-shaped backtick span keeps its spaces; a bare path ends at one, as the template appends ` in runHook()`.
  const spans = [...text.matchAll(/`([^`]+)`/gu)].map((m) => m[1].trim())
  const pathish = spans.find((s) => !s.includes('(') && (s.includes('/') || /\.\w/u.test(s)))
  let file = pathish ?? (text.replaceAll('`', '').trim().split(/[\s,]+/u).find(Boolean) || '')
  const frag = /^(.*?)#L(\d+)(?:-L?\d+)?$/u.exec(file)
  if (frag) {
    file = frag[1]
    if (!line) line = frag[2]
  }
  const colon = FILE_LINE_RE.exec(file)
  if (colon) {
    if (!line) line = colon[2]
    return { file: colon[1], line, locationLink }
  }
  return { file, line: line || '?', locationLink }
}

export function stripBold(text) { return text.replaceAll('**', '') }

// Scanned rather than matched, as both halves nest: a label closes at its first `]` (all a path with an unmatched
// bracket has) or where its brackets balance, and counts only before a `(` opening a destination.
export function findMdLink(s) {
  const text = String(s ?? '')
  // Where each reading closes, read once: rescanned per `[`, 50k of `[` with no `]` would be quadratic.
  const labels = balancedLabelEnds(text, codeSpanEnds(text))
  const dests = destinationEnds(text)
  let plain = text.indexOf(']')
  for (let open = text.indexOf('['); open !== -1; open = text.indexOf('[', open + 1)) {
    // Carried forward, as `open` only advances.
    while (plain !== -1 && plain <= open) plain = text.indexOf(']', plain + 1)
    for (const close of [plain, labels.get(open) ?? -1]) {
      // An empty label is none: `![](badge.svg)` ahead of a reference is a badge, the link wanted behind it.
      if (close === -1 || close === open + 1 || text[close + 1] !== '(') continue
      const url = destination(text, close + 1, dests)
      if (url !== null) return { label: text.slice(open + 1, close), url, index: open }
    }
  }
  return null
}

// Escapes and code spans are passed over whole, as markdown reads no brackets in them.
function balancedLabelEnds(text, spans) {
  const ends = new Map()
  const open = []
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (escapes(text, i)) i++
    else if (c === '`') i = spans.get(i) ?? i
    else if (c === '[') open.push(i)
    else if (c === ']' && open.length > 0) ends.set(open.pop(), i)
  }
  return ends
}

// Each backtick run that opens a code span, with the last backtick of the next run of its length, which closes it. The
// last run comes first, as they are read in that order.
// Read backwards, keeping the nearest run of each length, so unmatched runs of growing lengths cost one pass.
export function codeSpanEnds(text) {
  const runs = []
  for (let i = text.indexOf('`'); i !== -1; i = text.indexOf('`', i)) {
    let n = 1
    while (text[i + n] === '`') n++
    runs.push([i, n])
    i += n
  }
  const ends = new Map()
  const nearest = new Map()
  for (let r = runs.length - 1; r >= 0; r--) {
    const [start, length] = runs[r]
    const close = nearest.get(length)
    if (close !== undefined) ends.set(start, close + length - 1)
    nearest.set(length, start)
  }
  return ends
}

const SPACE_RE = /\s/u

// Whitespace ends a bare destination, so it abandons every open `(`.
function destinationEnds(text) {
  const n = text.length
  const nextClose = new Int32Array(n + 1).fill(-1)
  const nextSpace = new Int32Array(n + 1).fill(-1)
  const nextAngle = new Int32Array(n + 1).fill(-1)
  const nextLine = new Int32Array(n + 1).fill(-1)
  for (let i = n - 1; i >= 0; i--) {
    nextClose[i] = text[i] === ')' ? i : nextClose[i + 1]
    nextSpace[i] = SPACE_RE.test(text[i]) ? i : nextSpace[i + 1]
    nextAngle[i] = text[i] === '>' ? i : nextAngle[i + 1]
    nextLine[i] = text[i] === '\n' ? i : nextLine[i + 1]
  }
  const balanced = new Map()
  const open = []
  for (let i = 0; i < n; i++) {
    const c = text[i]
    // Only a character a backslash can escape is hidden: in `[badge](not\ a-url)` the space still ends the
    // destination, so a link behind it is reached.
    if (escapes(text, i)) i++
    else if (nextSpace[i] === i) open.length = 0
    else if (c === '(') open.push(i)
    else if (c === ')' && open.length > 0) balanced.set(open.pop(), i)
  }
  return { balanced, nextClose, nextSpace, nextAngle, nextLine }
}

// An empty destination is none (`[a]()`), while an empty `<>` falls through, read bare.
function destination(text, open, dests) {
  const angled = angleDestination(text, open, dests)
  if (angled) return angled
  const balanced = dests.balanced.get(open)
  if (balanced !== undefined) return balanced > open + 1 ? text.slice(open + 1, balanced) : null
  const flat = dests.nextClose[open + 1]
  const space = dests.nextSpace[open + 1]
  if (flat === -1 || flat === open + 1 || (space !== -1 && space < flat)) return null
  return text.slice(open + 1, flat)
}

// The `<...>` form md-text.js `link` writes when a url can't sit bare.
function angleDestination(text, open, dests) {
  if (text[open + 1] !== '<') return ''
  const close = dests.nextAngle[open + 2]
  const line = dests.nextLine[open + 2]
  if (close === -1 || (line !== -1 && line < close) || text[close + 1] !== ')') return ''
  return text.slice(open + 2, close)
}

// Only ASCII punctuation escapes (CommonMark), so `C:\path` keeps its backslash.
const MD_ESCAPE_RE = /\\([!-/:-@[-`{-~])/gu

const MD_ESCAPABLE = /[!-/:-@[-`{-~]/u

function escapes(text, i) {
  return text[i] === '\\' && MD_ESCAPABLE.test(text[i + 1] ?? '')
}

export function unescapeMd(s) {
  return typeof s === 'string' ? s.replace(MD_ESCAPE_RE, '$1') : s
}

// Ids only: a title can carry square brackets.
export function stripBrackets(s) {
  const m = /^\[(.+)\]$/u.exec(s.trim())
  return m ? m[1].trim() : s.trim()
}

// Table cells use `-`, `--` or an em or en dash for "not applicable".
export function cellValue(s) {
  const v = (s || '').trim()
  return /^[-\u2013\u2014]+$/u.test(v) ? '' : v
}
