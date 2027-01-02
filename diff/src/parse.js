import { splitRecords } from './compare.js'
import { CONTEXT_FENCE, CONTEXT_NEW, CONTEXT_OLD, MARKERS, NORMAL_COMMAND, UNIFIED_HUNK, opensHunk } from './markers.js'

export class PatchError extends Error {
  constructor(detail, line) {
    super(line === undefined ? detail : `${detail} at line ${line + 1}`)
    this.name = 'PatchError'
    this.line = line
  }
}

// A range starts at the line before it when it covers nothing, else at its first line, counting from one
const rangeStart = (start, count) => (count === 0 ? Number(start) : Number(start) - 1)

// `\ No newline at end of file` is no line of the hunk, but takes the terminator off the one above
const isNoNewline = (line) => line?.startsWith('\\')
const chop = (text) => text.replace(/\n$/u, '')

// A hunk's line at `i`, its text past the `width` its mark takes. --suppress-blank-empty leaves an empty line its
// mark alone, or a context line a bare newline.
function readLine(lines, i, width) {
  const raw = lines[i]
  if (raw === undefined) throw new PatchError('the patch ends inside a hunk', i)
  const [mark, text] = raw === '\n' ? [' ', raw] : [raw[0], raw.slice(raw[1] === '\n' ? 1 : width)]
  return isNoNewline(lines[i + 1]) ? { mark, text: chop(text), next: i + 2 } : { mark, text, next: i + 1 }
}

export function parseDiff(text) {
  const lines = splitRecords(text)
  const files = []
  let names = { old: null, new: null }
  let starred = false
  for (let i = 0; i < lines.length;) {
    const line = lines[i]
    // `***` and `---` name files only as a pair above a context diff, never as the range lines inside one
    const header = fileHeader(line, starred)
    starred = line.startsWith('*** ')
    if (header) {
      names = { ...names, ...header }
      i++
      continue
    }
    const format = MARKERS.find((marker) => opensHunk(marker, lines, i))?.[0]
    if (format === undefined) { i++; continue }
    const hunks = []
    const read = READERS[format]
    for (let hunk = read(lines, i); hunk !== null; hunk = read(lines, i)) {
      hunks.push(hunk.hunk)
      i = hunk.next
    }
    files.push({ old: names.old, new: names.new, format, hunks, blocks: blocksOf(hunks) })
    names = { old: null, new: null }
  }
  return files
}

// `--- a`/`+++ b` above a unified diff, `*** a`/`--- b` above a context one, or `diff --git a/x b/y`
function fileHeader(line, starred) {
  // Prefixes and all: stripping them is -p's job, and -p is the applier's
  const git = /^diff --git (\S+) (\S+)\n?$/u.exec(line)
  if (git) return { old: git[1], new: git[2] }
  if (CONTEXT_OLD.test(line) || CONTEXT_NEW.test(line)) return null
  const m = /^(\*\*\* |--- |\+\+\+ )([^\t\n]*)(?:\t[^\n]*)?(?<!\r)\n?$/u.exec(line)
  if (!m) return null
  const slot = m[1] === '*** ' || (m[1] === '--- ' && !starred) ? 'old' : 'new'
  return { [slot]: m[2] }
}

// The runs of `-` and `+` at one point in a hunk are one block
function blocksOf(hunks) {
  const blocks = []
  for (const hunk of hunks) {
    let a = hunk.oldStart, b = hunk.newStart, block = null
    for (const { tag, text } of hunk.lines) {
      if (tag === ' ') { a++; b++; block = null; continue }
      if (block === null || (tag === '-' && block.insert.length > 0)) {
        block = { a0: a, a1: a, b0: b, b1: b, remove: [], insert: [] }
        blocks.push(block)
      }
      if (tag === '-') { block.a1 = ++a; block.remove.push(text) }
      else { block.b1 = ++b; block.insert.push(text) }
    }
  }
  return blocks
}

function parseUnified(lines, at) {
  const head = UNIFIED_HUNK.exec(lines[at] ?? '')
  if (!head) return null
  const oldCount = Number(head[2] ?? 1)
  const newCount = Number(head[4] ?? 1)
  const hunk = { oldStart: rangeStart(head[1], oldCount), newStart: rangeStart(head[3], newCount), label: head[5] || null, lines: [] }
  let fresh = 0, i = at + 1, old = 0
  while (old < oldCount || fresh < newCount) {
    const { mark: tag, text, next } = readLine(lines, i, 1)
    if (tag !== ' ' && tag !== '-' && tag !== '+') throw new PatchError(`a hunk line begins with ${JSON.stringify(tag)}`, i)
    if (tag !== '+') old++
    if (tag !== '-') fresh++
    if (old > oldCount || fresh > newCount) throw new PatchError('a hunk has more lines than its header says', next - 1)
    hunk.lines.push({ tag, text })
    i = next
  }
  return { hunk, next: i }
}

function parseNormal(lines, at) {
  const head = NORMAL_COMMAND.exec(lines[at] ?? '')
  if (!head) return null
  const [, s1, e1, letter, s2, e2] = head
  const oldCount = letter === 'a' ? 0 : Number(e1 ?? s1) - Number(s1) + 1
  const newCount = letter === 'd' ? 0 : Number(e2 ?? s2) - Number(s2) + 1
  if (oldCount < 0 || newCount < 0) throw new PatchError('a change command counts backwards', at)
  const hunk = { oldStart: letter === 'a' ? Number(s1) : Number(s1) - 1, newStart: letter === 'd' ? Number(s2) : Number(s2) - 1, label: null, lines: [] }
  let i = at + 1
  const side = (count, mark, tag) => {
    for (let n = 0; n < count; n++) {
      const line = readLine(lines, i, 2)
      if (line.mark !== mark) throw new PatchError(`${JSON.stringify(mark)} expected`, i)
      hunk.lines.push({ tag, text: line.text })
      i = line.next
    }
  }
  side(oldCount, '<', '-')
  if (letter === 'c') {
    if (lines[i] !== '---\n') throw new PatchError("'---' expected", i)
    i++
  }
  side(newCount, '>', '+')
  return { hunk, next: i }
}

// A context hunk lists each side apart, leaving one out that has no changes of its own. A side is read for
// the lines its range gives, as patch reads it: what follows the last hunk, a blank line or a mail
// signature, can start like a line of one.
function parseContext(lines, at) {
  const fence = CONTEXT_FENCE.exec(lines[at] ?? '')
  if (!fence) return null
  const oldHead = CONTEXT_OLD.exec(lines[at + 1] ?? '')
  if (!oldHead) throw new PatchError("'*** ' range expected", at + 1)
  // The first side is left out when its range line is followed straight away by the second's
  const oldShown = !CONTEXT_NEW.test(lines[at + 2] ?? '')
  const old = readSide(lines, at + 2, oldShown ? sideCount(oldHead, at + 1) : 0, '-')
  const newHead = CONTEXT_NEW.exec(lines[old.next] ?? '')
  if (!newHead) throw new PatchError("'--- ' range expected", old.next)
  const fresh = readSide(lines, old.next + 1, newShown(lines, old.next, newHead, oldShown, old) ? sideCount(newHead, old.next) : 0, '+')
  // A side left out covers the other side's context lines
  const lhs = old.lines.length === 0 ? fresh.lines.filter((l) => l.tag === ' ') : old.lines
  const rhs = fresh.lines.length === 0 ? old.lines.filter((l) => l.tag === ' ') : fresh.lines
  // `*** 3 ****` is one line or, covering nothing, the line before it: only the line count can say which
  const oldStart = rangeStart(oldHead[1], lhs.length)
  const newStart = rangeStart(newHead[1], rhs.length)
  return { hunk: { oldStart, newStart, label: fence[1] || null, lines: interleave(lhs, rhs) }, next: fresh.next }
}

// `*** 3,5 ****` is three lines, and a side that is printed has one at least, so `*** 3 ****` is one
function sideCount(head, at) {
  const count = head[2] === undefined ? (Number(head[1]) > 0 ? 1 : 0) : Number(head[2]) - Number(head[1]) + 1
  if (count < 0) throw new PatchError('a context range counts backwards', at)
  return count
}

// Left out, the second side would be the first side's context and nothing else. So it is there when the first
// side was left out or changes a line on both sides (`!`), or when its range holds more lines than that
// context. A lone number, covering one line or none, could be either where there is no context; there only
// the next line can say.
function newShown(lines, at, newHead, oldShown, old) {
  if (!oldShown || old.both) return true
  const context = old.lines.filter((l) => l.tag === ' ').length
  if (newHead[2] !== undefined) return sideCount(newHead, at) > context
  return context === 0 && /^[!+][ \n]/u.test(lines[at + 1] ?? '')
}

function readSide(lines, at, count, tag) {
  const out = []
  let both = false, i = at
  while (out.length < count) {
    const { mark, text, next } = readLine(lines, i, 2)
    // One that follows a line is taken with it
    if (mark === '\\') throw new PatchError('a no-newline marker follows no line', i)
    if (mark !== ' ' && mark !== '!' && mark !== '-' && mark !== '+') throw new PatchError(`a hunk line begins with ${JSON.stringify(mark)}`, i)
    if (mark === '!') both = true
    out.push({ tag: mark === ' ' ? ' ' : tag, text })
    i = next
  }
  return { lines: out, next: i, both }
}

function interleave(lhs, rhs) {
  const out = []
  for (let i = 0, j = 0; i < lhs.length || j < rhs.length; i++, j++) {
    while (i < lhs.length && lhs[i].tag !== ' ') out.push(lhs[i++])
    while (j < rhs.length && rhs[j].tag !== ' ') out.push(rhs[j++])
    // A context line each side holds, or the one side that still has any
    const kept = lhs[i] ?? rhs[j]
    if (kept) out.push(kept)
  }
  return out
}

const READERS = { unified: parseUnified, context: parseContext, normal: parseNormal }
