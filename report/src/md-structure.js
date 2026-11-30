// Structural markdown for the parsers: fence-aware heading splits, tables, labelled fields, links. parse-md.js and
// parse-deepsec.js keep their own, subtly different, section and label readers: ids derive from what a parser
// reads, so folding one in would re-key stored triage unless tests pin it first.

// The fence reader lives in md-fence.js; its surface is this module's
// too, for the readers that take it from here.
import { fenceRanges, inFence } from './md-fence.js'

export { LIST_MARKER_RE, closesFence, fenceRanges, inFence, readFences } from './md-fence.js'

// Line endings normalised, as every parser reads a line and the writer puts prose on the page.
export function normalizeNewlines(text) {
  return String(text ?? '').replaceAll(/\r\n?/gu, '\n')
}

// The headings the parsers split on, text in capture 1, for splitLeading and splitByHeading. Shared instances, as
// they only reach `matchAll`, which works on a copy.
export const H2_RE = /^## +(.*)$/gmu
export const H3_RE = /^### +(.*)$/gmu
export const H4_RE = /^#### +(.*)$/gmu
export const H5_RE = /^##### +(.*)$/gmu

// `file:line`, the line a number or a `10-20` range kept whole: the displays print it as it is, and link anchors
// parseInt() it to the start.
export const FILE_LINE_RE = /^(.+):(\d+(?:-\d+)?)$/u

// A git hash as a report writes one: short or full, either case.
export function isCommitHash(s) {
  return /^[0-9a-f]{7,64}$/iu.test(s)
}

// The matches of `re` (global, for `matchAll`) outside a fence: the
// heading lines a splitter cuts at, a snippet's own left in it.
function unfencedMatches(text, re) {
  const ranges = fenceRanges(text)
  return [...text.matchAll(re)].filter((m) => !inFence(ranges, m.index))
}

// `text` cut at each match of `re` outside a fence: the text before the first, then what follows each.
export function splitUnfenced(text, re) {
  const marks = unfencedMatches(text, re)
  return [text.slice(0, marks[0]?.index), ...marks.map((m, i) => text.slice(m.index + m[0].length, marks[i + 1]?.index))]
}

// `body` split at every line matching `re` outside a fence: what precedes the first, the enclosing block's own
// body, as `head`, and each heading over the text up to the next as `subs`.
export function splitLeading(body, re) {
  const marks = unfencedMatches(body, re)
  return {
    head: body.slice(0, marks[0]?.index),
    subs: marks.map((m, i) => ({ heading: m[1], body: body.slice(m.index + m[0].length + 1, marks[i + 1]?.index) })),
  }
}

// splitLeading's `subs`: content before the first heading is dropped.
export function splitByHeading(text, re) {
  return splitLeading(text, re).subs
}

// A block split off its `# ` / `### ` marker: heading line and body.
export function splitHeadingLine(block) {
  const nl = block.indexOf('\n')
  if (nl === -1) return { title: block.trim(), body: '' }
  return { title: block.slice(0, nl).trim(), body: block.slice(nl + 1) }
}

// A table's rows as objects keyed by its case-folded headers; other lines, the delimiter row and a re-stated header
// (a concatenated section's) are skipped. The delimiter test is one character class, as a `[\s:|-]*\|?\s*$` shape
// backtracks quadratically on a padded cell.
export function tableObjects(text) {
  const rows = text.split('\n').map((line) => line.trim())
    .filter((row) => row.startsWith('|') && !(/^[\s:|-]+$/u.test(row) && row.includes('-')))
    .map((row) => row.replace(/^\|/u, '').replace(/\|$/u, '').split('|').map((c) => c.trim()))
  if (rows.length < 2) return []
  const header = rows[0].map((h) => h.toLowerCase())
  return rows.slice(1)
    .filter((cells) => cells.length !== header.length || cells.some((c, i) => c.toLowerCase() !== header[i]))
    .map((cells) => Object.fromEntries(header.flatMap((name, i) => (name ? [[name, cells[i] ?? '']] : []))))
}

// `re`'s matches in `text` as `{ label: value }`, trimmed, labels case-folded; a repeated label keeps the last.
export function labelledValues(text, re) {
  return Object.fromEntries([...text.matchAll(re)].map((m) => [m[1].trim().toLowerCase(), m[2].trim()]))
}

// `**Field:** value` lines, bulleted or not and several to a line between U+00B7 or U+2022, keyed case-folded
// (first wins, null-prototype) with their spelling in `labels`; the rest is `prose`. A value runs to the next
// label, heading, table row, rule or blank line, so it keeps its wrapped lines but not the paragraph under it.
export function parseLabelledFields(body) {
  const fields = Object.create(null)
  const labels = Object.create(null)
  const proseLines = []
  let key = null
  let keyLabel = ''
  let buf = []
  let fence = ''
  const setField = (k, label, value) => {
    if (!k || k in fields) return
    fields[k] = value.trim()
    labels[k] = label
  }
  const flush = () => {
    if (key) setField(key, keyLabel, buf.join('\n'))
    key = null
    keyLabel = ''
    buf = []
  }
  // A content line belongs to the open label's value, or to the prose.
  const keep = (line) => { (key ? buf : proseLines).push(line) }
  for (const line of body.split('\n')) {
    // A fence delimiter toggles, and every line up to the closing one
    // (delimiters included) is content, whatever it looks like.
    const fm = /^ {0,3}(```|~~~)/u.exec(line)
    const delimiter = fm !== null && (!fence || fm[1] === fence)
    if (delimiter) fence = fence ? '' : fm[1]
    if (delimiter || fence) {
      keep(line)
      continue
    }
    if (!line.trim()) {
      if (key) flush()
      else proseLines.push(line)
      continue
    }
    const label = /^\s*(?:[-*] +)?\*\*([^:*]+):\*\*\s*(.*)$/u.exec(line)
    if (label) {
      flush()
      let k = label[1].trim()
      let rest = label[2]
      let seg
      while ((seg = /\s+[\u00B7\u2022]\s+\*\*([^:*]+):\*\*\s*/u.exec(rest)) !== null) {
        setField(k.toLowerCase(), k, rest.slice(0, seg.index))
        k = seg[1].trim()
        rest = rest.slice(seg.index + seg[0].length)
      }
      key = k.toLowerCase()
      keyLabel = k
      buf = [rest]
      continue
    }
    // A structural line ends the current value without starting one.
    if (/^\s*(?:#{1,6} |\||[-=*_]{3,}\s*$)/u.test(line)) { flush(); continue }
    keep(line)
  }
  flush()
  return { fields, labels, prose: proseLines.join('\n').trim() }
}

// A prose-ish code reference (`src/a.js:142 in runHook()`, a backticked path, a link to the line) as its path,
// line ('?' for none) and url, which finding-id.js keys off where there is no fileHash.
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

  // A `#L<n>` anchor on the link is the most reliable line, and the start of a `#L88-L95` range.
  let line = /#L(\d+)/u.exec(locationLink)?.[1] ?? ''

  // The first backtick span shaped like a path (a separator or extension, no call parens) is the file, spaces and
  // all, else the first bare token, as the template appends ` in runHook()`. A trailing `#L42` or `:88-95` comes
  // off the path and is the line where the link gave none.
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

// The first inline link in `s` as `{ label, url, index }`, or null. Scanned rather than matched, as both halves
// nest: a label closes at its first `]` (all a path with an unmatched bracket has) or where its brackets balance,
// and counts only before a `(` opening a destination. A backslash hides the character after it.
export function findMdLink(s) {
  const text = String(s ?? '')
  // Where each reading closes, read once: rescanned per `[`, 50k of `[` with no `]` would be quadratic.
  const labels = balancedLabelEnds(text, codeSpanEnds(text))
  const dests = destinationEnds(text)
  let plain = text.indexOf(']')
  for (let open = text.indexOf('['); open !== -1; open = text.indexOf('[', open + 1)) {
    // The first `]` after this `[`. Carried forward, not looked up
    // again: `open` only advances, so this does too.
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

// Each `[` with the `]` that balances it, in one pass. Escapes and code spans are passed over whole, as markdown
// reads no brackets in them.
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

// Each backtick run that opens a code span, with the last backtick of the next run of its length, which closes it.
// Read backwards, keeping the nearest run of each length, so unmatched runs of growing lengths cost one pass.
function codeSpanEnds(text) {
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

// For every position, the next `)`, whitespace, `>` and newline, and for each `(` the `)` that balances it.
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

// The url of the destination opened at `open`, or null: `<...>`, else the run its parens balance, else up to the
// first `)`, none across whitespace. An empty one is none (`[a]()`), while an empty `<>` falls through, read bare.
function destination(text, open, dests) {
  const angled = angleDestination(text, open, dests)
  if (angled) return angled
  const balanced = dests.balanced.get(open)
  if (balanced !== undefined) return balanced > open + 1 ? text.slice(open + 1, balanced) : null
  // Failing that, up to the first `)`, all an unmatched paren leaves.
  const flat = dests.nextClose[open + 1]
  const space = dests.nextSpace[open + 1]
  if (flat === -1 || flat === open + 1 || (space !== -1 && space < flat)) return null
  return text.slice(open + 1, flat)
}

// The `<...>` form md-text.js `link` writes when a url can't sit bare,
// or '' when this destination isn't one.
function angleDestination(text, open, dests) {
  if (text[open + 1] !== '<') return ''
  const close = dests.nextAngle[open + 2]
  const line = dests.nextLine[open + 2]
  if (close === -1 || (line !== -1 && line < close) || text[close + 1] !== ')') return ''
  return text.slice(open + 2, close)
}

// Markdown's backslash escapes (`a/\_b/index.js` escapes emphasis), undone where a value is a name, such as a path.
// Only ASCII punctuation escapes (CommonMark), so `C:\path` keeps its backslash.
const MD_ESCAPE_RE = /\\([!-/:-@[-`{-~])/gu

// The same rule at one position: `\ ` is two characters and `\[` is
// one, which is what keeps a scanner from reading a space as hidden
// where markdown reads it as the whitespace ending a destination.
const MD_ESCAPABLE = /[!-/:-@[-`{-~]/u

function escapes(text, i) {
  return text[i] === '\\' && MD_ESCAPABLE.test(text[i + 1] ?? '')
}

export function unescapeMd(s) {
  return typeof s === 'string' ? s.replace(MD_ESCAPE_RE, '$1') : s
}

// `[X]` as `X`, where the brackets are notation. Ids only: a title can carry square brackets.
export function stripBrackets(s) {
  const m = /^\[(.+)\]$/u.exec(s.trim())
  return m ? m[1].trim() : s.trim()
}

// Table cells use `-`, `--` or an em or en dash for "not applicable".
export function cellValue(s) {
  const v = (s || '').trim()
  return /^[-\u2013\u2014]+$/u.test(v) ? '' : v
}
