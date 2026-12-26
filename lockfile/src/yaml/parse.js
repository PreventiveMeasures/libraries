// The subset of YAML pnpm writes lockfiles in, plus comments: block and flow collections, plain and quoted scalars,
// `|` block scalars, and `? key` for a key over 1024 characters.

import { hex } from '../excerpt.js'
import { MAX_LINE, UNWRITTEN } from '../lines.js'
import { YamlError, excerpt } from './error.js'
import { parseInline, readKey, setKey } from './scalar.js'
import { anchored, checkExpanded, closingQuote, noTab, readAlias, readAnchor, readFlowLines, readPlainLines, readQuotedLines } from './workflow.js'

const MAX_DEPTH = 64
// A tab is let through to the parser, to be read in a block scalar's text alone (workflow.js noTab).
const WORKFLOW_UNWRITTEN = new RegExp(`(?!\t)${UNWRITTEN.source}`, 'u')

export function parseYaml(text, options) {
  const docs = parseYamlStream(text, options)
  if (docs.length !== 1) throw new YamlError(`expected a single document, found ${docs.length}`)
  return docs[0]
}

function readOptions(options) {
  if (options === null || typeof options !== 'object') throw new TypeError('expected an options object')
  const unknown = Object.keys(options).find((key) => key !== 'workflow' && key !== 'lines')
  if (unknown !== undefined) throw new TypeError(`unknown option ${unknown}`)
  const { workflow = false, lines } = options
  if (typeof workflow !== 'boolean') throw new TypeError('expected workflow to be a boolean')
  if (lines !== undefined && !(lines instanceof WeakMap)) throw new TypeError('expected lines to be a WeakMap')
  return { workflow, lines }
}

export function parseYamlStream(text, options = {}) {
  if (typeof text !== 'string') throw new TypeError('expected a string')
  const doc = { text, pos: 0, number: -1, line: undefined, ...readOptions(options), anchors: null, open: null, aliased: false }
  if (doc.workflow) doc.advance = () => advance(doc)
  advance(doc)
  const docs = []
  skipMarker(doc)
  do docs.push(parseDocument(doc)); while (skipMarker(doc))
  return docs
}

function skipMarker(doc) {
  if (peek(doc) !== undefined || doc.line === undefined) return false
  advance(doc)
  return true
}

function parseDocument(doc) {
  const first = peek(doc)
  if (first === undefined) throw new YamlError('empty document', doc.line?.number)
  if (first.indent !== 0) throw new YamlError('the document does not start at column 0', first.number)
  if (doc.workflow) Object.assign(doc, { anchors: new Map(), open: new Set(), aliased: false })
  const value = parseNode(doc, 0, 0)
  if (doc.aliased) checkExpanded(value)
  if (peek(doc) !== undefined) throw new YamlError('unexpected content after the document', doc.line.number)
  if (typeof value !== 'object' || value === null) throw new YamlError('the document is a lone scalar, not a mapping or a sequence', first.number)
  return value
}

// Lines are read only as the parser gets to them, so what a text costs in
// memory is what the document holds, not an object for each of its lines.
function advance(doc) {
  const { text, pos } = doc
  doc.line = undefined
  if (pos >= text.length) return undefined
  let end = text.indexOf('\n', pos)
  if (end === -1) end = text.length
  doc.pos = end + 1
  const number = ++doc.number
  if (text[end - 1] === '\r') end--
  // Past lines.js's MAX_LINE, a scalar could run V8's regex engine out of stack, a RangeError, not a YamlError.
  if (end - pos > MAX_LINE) throw new YamlError(`line longer than ${MAX_LINE} characters`, number)
  let start = pos
  while (text[start] === ' ') start++
  const line = text.slice(start, end)
  const char = (doc.workflow ? WORKFLOW_UNWRITTEN : UNWRITTEN).exec(line)?.[0]
  if (char !== undefined) throw new YamlError(`${hex(char)} is not allowed`, number)
  doc.line = { indent: start - pos, text: line, number }
  return doc.line
}

// Undefined at a `---` line too, for the stream reader to step over; one with more than spaces after it is refused,
// as js-yaml reads `---x: 1` as `---` then `x: 1`. `...` ends a document even where a key could be read (js-yaml
// writes `... k` bare).
function peek(doc) {
  let line = doc.line
  while (line !== undefined && (line.text === '' || line.text[0] === '#' || (doc.workflow && /^[\t ]*$/u.test(line.text)))) line = advance(doc)
  if (line !== undefined && doc.workflow) noTab(line)
  if (line?.indent !== 0 || !/^(?:---|\.\.\.(?: |$)|%)/u.test(line.text)) return line
  if (/^--- *$/u.test(line.text)) return undefined
  throw new YamlError(line.text.startsWith('---') ? 'content on the document marker line' : 'document end markers and directives are not supported', line.number)
}

const isEntry = (line) => /^-(?: |$)/u.test(line.text)
const isBlockScalar = (rest) => /^[|>]/u.test(rest)

function parseNode(doc, indent, depth) {
  const line = peek(doc)
  if (depth > MAX_DEPTH) throw new YamlError('nested too deep', line.number)
  if (isEntry(line)) return parseSequence(doc, indent, depth)
  const first = line.text.startsWith('? ') ? undefined : keyOf(doc, line)
  if (first !== null) return parseMapping(doc, indent, depth, first)
  advance(doc)
  return doc.workflow ? workflowValue(doc, line.text, line.indent - 1, depth, line) : parseInline(line.text, line.number)
}

function parseBlock(doc, indent, entry, stop) {
  let line
  for (line = peek(doc); line?.indent === indent; line = peek(doc)) {
    if (stop?.(line)) return
    entry(line)
  }
  if (line?.indent > indent) throw new YamlError('bad indentation', line.number)
}

function parseMapping(doc, indent, depth, first) {
  const map = Object.create(null)
  const lines = doc.lines && new Map()
  doc.lines?.set(map, lines)
  let read = first
  parseBlock(doc, indent, (line) => {
    if (!line.text.startsWith('? ')) {
      const entry = read ?? keyOf(doc, line)
      read = undefined
      if (entry === null) throw new YamlError(`expected a mapping key, found ${excerpt(line.text)}`, line.number)
      advance(doc)
      // An anchor before a key is the key's, as YAML has it, named before its value.
      if (entry.anchor) anchored(doc, entry.anchor, line.number, () => entry.key)
      setKey(map, entry.key, parseValue(doc, entry.rest, indent, depth, line), line.number)
      lines?.set(entry.key, line.number)
      return
    }
    advance(doc)
    const key = parseInline(line.text.slice(2), line.number)
    const next = peek(doc)
    if (next?.indent !== indent || !/^:(?: |$)/u.test(next.text)) throw new YamlError('expected ": " below the explicit key', (next ?? line).number)
    setKey(map, key, parseCompact(doc, next, indent, depth), line.number)
    lines?.set(key, line.number)
  })
  return map
}

// `underKey`: a sequence at its key's own column, which ends where the mapping's next key is.
function parseSequence(doc, indent, depth, underKey = false) {
  const list = []
  const lines = doc.lines && []
  doc.lines?.set(list, lines)
  parseBlock(doc, indent, (line) => {
    if (!isEntry(line)) throw new YamlError(`expected "- ", found ${excerpt(line.text)}`, line.number)
    lines?.push(line.number)
    list.push(parseCompact(doc, line, indent, depth))
  }, underKey ? (line) => !isEntry(line) : undefined)
  return list
}

// YAML lets a sequence under a key sit at the key's own column; after `- ` such entries are the same sequence's.
function parseValue(doc, rest, indent, depth, owner) {
  if (doc.workflow) return workflowValue(doc, rest, indent, depth, owner)
  if (isBlockScalar(rest)) return readLiteral(doc, rest, indent, owner)
  if (rest !== '') return parseInline(rest, owner.number)
  const next = peek(doc)
  if (next?.indent === indent && isEntry(next) && !isEntry(owner)) throw new YamlError('a sequence under a key must be indented', next.number)
  if (next === undefined || next.indent <= indent) throw new YamlError('missing value', owner.number)
  return parseNode(doc, next.indent, depth + 1)
}

// After `- ` or `: ` a node may begin mid-line, its further entries at that column below (`- a: 1` then `  b: 2`),
// so the line is reread as though it started there, past the indicator, its spaces, and a comment that is all left.
function parseCompact(doc, line, indent, depth) {
  const spaces = /^[-:] *(?:#.*)?/u.exec(line.text)[0].length
  if (doc.workflow) return workflowCompact(doc, line, indent, depth, spaces)
  const rest = line.text.slice(spaces)
  if (rest === '' || isBlockScalar(rest)) {
    advance(doc)
    return parseValue(doc, rest, indent, depth, line)
  }
  doc.line = { ...line, indent: line.indent + spaces, text: rest }
  return parseNode(doc, line.indent + spaces, depth + 1)
}

// Chomping: `-` drops every trailing line break, `+` keeps all, neither keeps one. Without an indentation digit,
// indented as the deepest line up to the first not blank, as YAML and js-yaml have it. A comment indented less
// than the text ends it.
function readLiteral(doc, header, indent, owner) {
  const { folded, digit, chomp } = blockHeader(doc, header, owner)
  let inner = indent + Number(digit)
  let known = digit !== ''
  let breaks = 0
  let body = ''
  // Whether the last line with something on it was indented past the rest,
  // which keeps the breaks around it when folded.
  let more = null
  for (let line = doc.line; line !== undefined && (line.text === '' || line.indent > indent); line = advance(doc)) {
    if (!known) inner = Math.max(inner, line.indent)
    if (line.text !== '' && line.indent < inner) {
      if (known && line.text.startsWith('#')) break
      throw new YamlError('bad indentation in the block scalar', line.number)
    }
    known ||= line.text !== ''
    const content = `${' '.repeat(Math.max(line.indent - inner, 0))}${line.text}`
    if (content !== '') {
      const indented = /^[\t ]/u.test(content)
      body += folded ? foldedBreaks(breaks, more, indented) : '\n'.repeat(breaks)
      body += content
      more = indented
    }
    breaks = content === '' ? breaks + 1 : 1
  }
  return chomp === '+' ? body + '\n'.repeat(breaks) : chomp === '-' ? body : body && `${body}\n`
}

function blockHeader(doc, header, owner) {
  const m = doc.workflow ? /^([|>])(?:([1-9])([+-]?)|([+-])([1-9]?))?(?: +#.*| *)$/u.exec(header) : /^\|([1-9]?)([+-]?)$/u.exec(header)
  if (m === null) throw new YamlError(`unsupported block scalar ${excerpt(header)}`, owner.number)
  if (!doc.workflow) return { folded: false, digit: m[1], chomp: m[2] }
  return { folded: m[1] === '>', digit: m[2] ?? m[5] ?? '', chomp: m[3] || m[4] || '' }
}

// Folded, `breaks` before a line come to a space between two lines of text, one break fewer past an empty line,
// and all of them before the first or around one indented past the rest.
const foldedBreaks = (breaks, more, indented) => more === null || more || indented ? '\n'.repeat(breaks) : breaks === 1 ? ' ' : '\n'.repeat(breaks - 1)

// `text` is what follows `key: ` or `- ` on its owner's line, read past.
function workflowValue(doc, text, indent, depth, owner) {
  const { anchor, rest } = readAnchor(text, owner.number)
  const read = () => workflowNode(doc, rest.startsWith('#') ? '' : rest, indent, depth, owner)
  return anchor === null ? read() : anchored(doc, anchor, owner.number, read)
}

function workflowNode(doc, rest, indent, depth, owner) {
  if (rest.startsWith('*')) return readAlias(doc, rest, owner.number)
  if (isBlockScalar(rest)) return readLiteral(doc, rest, indent, owner)
  if (rest.startsWith('[') || rest.startsWith('{')) return parseInline(readFlowLines(doc, rest, owner, indent), owner.number, true)
  const quoted = rest.startsWith("'") || rest.startsWith('"')
  if (quoted && closingQuote(rest) === -1) return readQuotedLines(doc, rest, owner)
  if (rest !== '') return parseInline(quoted ? rest : readPlainLines(doc, rest, indent), owner.number, true)
  const next = peek(doc)
  if (next?.indent === indent && isEntry(next) && !isEntry(owner)) return parseSequence(doc, indent, depth + 1, true)
  if (next === undefined || next.indent <= indent) return null
  // A scalar on the lines below, its lines held deeper than its owner's.
  if (!isEntry(next) && !next.text.startsWith('? ') && keyOf(doc, next) === null) {
    advance(doc)
    return workflowValue(doc, next.text, indent, depth + 1, next)
  }
  return parseNode(doc, next.indent, depth + 1)
}

function workflowCompact(doc, line, indent, depth, spaces) {
  const text = line.text.slice(spaces)
  const { anchor, rest } = readAnchor(text, line.number)
  const column = line.indent + spaces
  if (isEntry({ text: rest }) || rest.startsWith('? ')) {
    if (anchor !== null) throw new YamlError('an anchor before a block on its own line is not supported', line.number)
    doc.line = { ...line, indent: column, text: rest }
    return parseNode(doc, column, depth + 1)
  }
  // An anchor before the first key is that key's (keyOf).
  if (readKey(rest, line.number) !== null) {
    doc.line = { ...line, indent: column, text }
    return parseNode(doc, column, depth + 1)
  }
  advance(doc)
  return workflowValue(doc, text, indent, depth, line)
}

function keyOf(doc, line) {
  if (!doc.workflow || !line.text.startsWith('&')) return readKey(line.text, line.number)
  const { anchor, rest } = readAnchor(line.text, line.number)
  const entry = readKey(rest, line.number)
  return entry && { ...entry, anchor }
}
