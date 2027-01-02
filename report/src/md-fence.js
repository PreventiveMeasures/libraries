// Where fenced code is in markdown, as CommonMark reads it, so no splitter takes a code line for a `## ` heading or
// a `| ` row. That means following list items, which hold fences, and HTML blocks, which hold none.

// A backtick fence's info string holds no backtick, so a line opening on ```x``` is inline code.
const FENCE_RE = /^( *)(`{3,}|~{3,})(.*)$/u
// An ATX heading or a quote interrupts a paragraph, as a thematic break (THEMATIC_RE) does; fences, HTML blocks and
// list markers are asked about apart.
const INTERRUPT_RE = /^ {0,3}(?:#{1,6}(?:[ \t]|$)|>)/u
const THEMATIC_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/u
const SETEXT_RE = /^ {0,3}(?:=+|-+)[ \t]*$/u
// `m[0].length` is the column the item's continuation lines are indented to.
export const LIST_MARKER_RE = /^( *)(?:[-*+]|\d{1,9}[.)]) +(?=\S)/u
// An empty item, whose text, on the lines below, starts a column past the marker.
const EMPTY_ITEM_RE = /^ *(?:[-*+]|\d{1,9}[.)])[ \t]*$/u

// CommonMark's HTML blocks 1 to 6: the opener, the end (a line holding the closer, or a blank line) and the closer.
// A declaration opens on `<!` and any letter since CommonMark 0.30, a capital in GFM's 0.29, so it is closed with a
// comment: that holds the `>` where it is open, and is nothing where `<!doctype` was text.
const BLANK_RE = /^\s*$/u
const HTML_BLOCKS = [
  [/^<(script|pre|textarea|style)(?:\s|>|$)/iu, /<\/(?:script|pre|textarea|style)>/iu, (m) => `</${m[1].toLowerCase()}>`],
  [/^<!--/u, /-->/u, '-->'],
  [/^<\?/u, /\?>/u, '?>'],
  [/^<![A-Za-z]/u, />/u, '<!-- -->'],
  [/^<!\[CDATA\[/u, /\]\]>/u, ']]>'],
  [/^<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|section|search|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:\s|\/?>|$)/iu, BLANK_RE, null],
]
// Block 7, a lone complete tag, which ends at a blank line too but can't interrupt a paragraph.
const HTML_TAG_LINE_RE = /^(?:<[A-Za-z][\dA-Za-z-]*(?:\s+[:A-Z_a-z][\w.:-]*(?:\s*=\s*(?:[^\s"'<=>`]+|'[^']*'|"[^"]*"))?)*\s*\/?>|<\/[A-Za-z][\dA-Za-z-]*\s*>)\s*$/u

// What a line opens, read from its block's margin: `{ fence }`, `{ html, close }`, `{ item }` (the marker's width),
// `true` for another block, null for text. Under an open paragraph only an interrupting block counts, and in its
// own block (`within`) an ordered item must start at 1 and a setext underline makes it a heading.
function opener(rest, paragraph, within = paragraph) {
  const lead = /^ */u.exec(rest)[0].length
  if (lead > 3) return null
  if (within && SETEXT_RE.test(rest)) return true
  const fence = FENCE_RE.exec(rest)
  if (fence && !(fence[2][0] === '`' && fence[3].includes('`'))) return { fence: fence[2] }
  const tag = rest.slice(lead)
  for (const [open, ends, close] of HTML_BLOCKS) {
    const m = open.exec(tag)
    if (m) return { html: ends, close: typeof close === 'function' ? close(m) : close }
  }
  if (!paragraph && HTML_TAG_LINE_RE.test(tag)) return { html: BLANK_RE, close: null }
  const thematic = THEMATIC_RE.test(rest)
  const item = thematic ? null : LIST_MARKER_RE.exec(rest)
  if (item && !(within && /^ *(?:\d*[02-9]|\d+\d)[.)]/u.test(item[0]))) {
    // Five spaces or more after the marker are one, and indented code.
    const gap = / +$/u.exec(item[0])[0].length
    return { item: gap > 4 ? item[0].length - gap + 1 : item[0].length }
  }
  // An empty item can't interrupt a paragraph.
  const empty = thematic || within ? null : EMPTY_ITEM_RE.exec(rest)
  if (empty) return { item: empty[0].trimEnd().length + 1 }
  return thematic || INTERRUPT_RE.test(rest) || null
}

// Fences included, each end exclusive; a dangling fence runs to the end of the text.
export function fenceRanges(text) {
  return readFences(text).ranges
}

// Each list marker on a line costs a read of the rest of it, so thousands were quadratic; past this many, the rest
// is the innermost item's text.
const LINE_ITEMS = 32

// Takes the list markers off `text`, which opens `opens`: the width of each, then the text after them and what that
// opens.
function readItems(text, opens) {
  const widths = []
  while (opens?.item) {
    if (widths.length === LINE_ITEMS) return { widths, text, opens: null }
    widths.push(opens.item)
    text = text.slice(opens.item)
    opens = opener(text, false)
  }
  return { widths, text, opens }
}

function quotedText(line, paragraph) {
  const quote = line.replace(/^(?: {0,3}> ?)+/u, '')
  const { text, opens } = readItems(quote, opener(quote, paragraph))
  return text.trim() !== '' && !opens && /^ */u.exec(text)[0].length < 4
}

// Leaves out a fence nothing closes, to which a splitter would lose the rest of its text.
export function closedFences(text) {
  const { ranges, dangling } = readFences(text)
  return dangling ? ranges.slice(0, -1) : ranges
}

// `closer` is the line that would close a fence or HTML block the text leaves open, at its item's margin, or null.
// `rewrite` changes a line outside fences before it is read, as it can decide whether the next ones are in one; the
// ranges are of the `text` returned.
export function readFences(text, rewrite = (line) => line) {
  const lines = []
  const ranges = []
  // The fence or HTML block that is open, as `opener` gives it, with where its line starts and the margin of the item
  // it sits in, 0 at the top level.
  let open = null
  // Innermost last, each by the column its text starts at.
  const items = []
  // Whether the line before was paragraph text, which a next line of text continues wherever it starts, and whether
  // that paragraph is a quote's, which a line without its `>` only continues lazily.
  let lazy = false
  let quoted = false
  // Whether the line before opened an empty item, which a blank line
  // ends: an item starts with one blank line at most.
  let fresh = false
  let pos = 0
  for (let line of text.split('\n')) {
    const indent = /^ */u.exec(line)[0].length
    // A fence or HTML block in a list item ends with it: a non-blank line left of the item's text has left the
    // item, and is read afresh below, so a snippet missing its closing fence doesn't take the headings after it.
    const left = open?.inside > 0 && line.trim() !== '' && indent < open.inside
    if (left || !open?.fence) line = rewrite(line)
    lines.push(line)
    const start = pos
    pos += line.length + 1
    if (open) {
      // A closing fence sits within three columns of the margin, whatever the opening one's indent, and its run
      // must match, so a ``` in a ~~~ or ```` block is content.
      const closes = open.html ? open.html.test(line) : indent <= open.inside + 3 && closesFence(open.fence, line)
      if (left || closes) {
        if (open.fence) ranges.push([open.start, left ? start - 1 : start + line.length])
        open = null
      }
      if (!left) continue
    }
    // A blank line ends a paragraph and no item: a loose list is still one list.
    if (!line.trim()) {
      if (fresh) items.pop()
      fresh = false
      lazy = false
      continue
    }
    let depth = items.length
    while (depth > 0 && indent < items[depth - 1]) depth--
    let margin = depth > 0 ? items[depth - 1] : 0
    const own = line.slice(margin)
    // Plain text straight under a paragraph continues it, lazily if it starts short of the paragraph's item, and
    // every item stands. Anything else leaves the items it starts short of.
    const first = opener(own, lazy, lazy && depth === items.length && !quoted)
    if (lazy && !first) continue
    items.length = depth
    const { widths, text: rest, opens } = readItems(own, first)
    for (const width of widths) items.push(margin += width)
    fresh = rest.trim() === ''
    if (opens?.fence || (opens?.html && !opens.html.test(rest))) open = { ...opens, start, inside: margin }
    // A quote is read for paragraph text alone: its fences and items aren't followed, so a line short of a quoted
    // item is taken to reach its paragraph.
    const inQuote = lazy && quoted
    quoted = /^ {0,3}>/u.test(rest)
    lazy = quoted ? quotedText(rest, inQuote) : !opens && !fresh && /^ */u.exec(rest)[0].length < 4
  }
  if (open?.fence) ranges.push([open.start, pos - 1])
  const close = open?.fence ?? open?.close
  return { ranges, closer: close ? ' '.repeat(open.inside) + close : null, dangling: Boolean(open?.fence), text: lines.join('\n') }
}

// Indentation is the caller's.
export function closesFence(marker, line) {
  const fence = FENCE_RE.exec(line)
  return fence !== null && fence[2][0] === marker[0] && fence[2].length >= marker.length && !fence[3].trim()
}

// fenceRanges' ranges come sorted and disjoint, each end exclusive: the
// first to end past `index` is the only one that can hold it.
export function inFence(ranges, index) {
  let lo = 0
  let hi = ranges.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (ranges[mid][1] <= index) lo = mid + 1
    else hi = mid
  }
  return lo < ranges.length && index >= ranges[lo][0]
}
