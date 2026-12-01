// Only the YAML CocoaPods' YAMLHelper writes, each scalar typed as Psych types
// it; layout.js refuses what YAMLHelper would lay out otherwise.

import { quote } from '../error.js'
import { advance, fail, indentOf, lines } from '../lines.js'
import { PLAIN, SYMBOL } from './layout.js'
import { psychRead } from './psych.js'

// What YAMLHelper writes raw; String#inspect escapes the rest.
const FORBIDDEN = /[^\p{L}\p{M}\p{N}\p{P}\p{S}\p{Zs}]/u

// Of no escape but `\"` and `\\`, which JSON reads as Psych does.
const DOUBLE = /^"(?:[^"\\]|\\["\\])*"/u
const ESCAPE = /^"(?:[^"\\]|\\["\\])*(\\[^"\\])/u
const SINGLE = /^'((?:[^']|'')*)'/u
const MAX_DEPTH = 8
// YAML holds a key to 1024 characters, its quotes counted, and Psych reads
// no longer one: a key CocoaPods writes so long, it does not read back.
const MAX_KEY = 1024

const isEntry = (text) => text === '-' || text.startsWith('- ')

function next(src) {
  for (advance(src); src.line !== undefined; advance(src)) {
    const indent = indentOf(src.line)
    const text = src.line.slice(indent)
    if (text === '') continue
    if (text.startsWith('#')) throw fail('a comment, which CocoaPods does not write', src.number)
    src.current = { indent, text, number: src.number }
    return
  }
  src.current = undefined
}

const scalar = (type, value, number) => ({ kind: 'scalar', type, value, line: number })

function readQuoted(text, number) {
  const double = DOUBLE.exec(text)
  if (double !== null) return [scalar('string', JSON.parse(double[0]), number), text.slice(double[0].length)]
  const single = SINGLE.exec(text)
  if (single !== null) return [scalar('string', single[1].replaceAll("''", "'"), number), text.slice(single[0].length)]
  const escape = ESCAPE.exec(text)?.[1]
  if (escape !== undefined) throw fail(`${quote(escape)}, an escape this reader does not take: CocoaPods writes \\# before {, $ and @, which Psych does not read back`, number)
  throw fail(`a quoted scalar with no closing quote in ${quote(text)}`, number)
}

// Not where Psych would read the end of one, or a mapping.
function readPlain(text, number) {
  if (SYMBOL.test(text)) return scalar('symbol', text.slice(1), number)
  if (!PLAIN.test(text) || text.endsWith(' ') || text.endsWith(':') || text.includes(': ')) {
    throw fail(`${quote(text)} is not a scalar as CocoaPods writes one`, number)
  }
  const { type, value } = psychRead(text)
  if (type !== 'string' && type !== 'boolean') throw fail(`${quote(text)}, which Psych reads as ${type}, where a Podfile.lock holds a string, a symbol, true or false`, number)
  return scalar(type, value, number)
}

function readValue(text, number) {
  if (text === '[]') return { kind: 'seq', items: [] }
  if (text === '{}') return { kind: 'map', entries: [] }
  if (text.startsWith('"') || text.startsWith("'")) {
    const [value, rest] = readQuoted(text, number)
    if (rest !== '') throw fail(`${quote(rest)} after a quoted scalar`, number)
    return value
  }
  return readPlain(text, number)
}

function readKey(text, number) {
  let key
  let rest
  if (text.startsWith('"') || text.startsWith("'")) {
    [key, rest] = readQuoted(text, number)
    if (rest !== ':' && !rest.startsWith(': ')) return null
  } else {
    const colon = /:(?: |$)/u.exec(text)
    if (colon === null) return null
    key = readPlain(text.slice(0, colon.index), number)
    rest = text.slice(colon.index)
  }
  const length = text.length - rest.length
  if (length > MAX_KEY && [...text.slice(0, length)].length > MAX_KEY) throw fail(`a key longer than ${MAX_KEY} characters, which Psych does not read`, number)
  const value = rest.slice(2)
  if (value.startsWith(' ')) throw fail('more than one space after ":"', number)
  return { key, value }
}

function checkDepth(src, depth) {
  if (depth > MAX_DEPTH) throw fail('nested deeper than a Podfile.lock is', src.current.number)
}

// YAMLHelper writes an empty one on a line of its own under its key.
function parseNode(src, indent, depth) {
  const { number, text } = src.current
  if (text !== '[]' && text !== '{}') return (isEntry(text) ? parseSeq : parseMap)(src, indent, depth)
  next(src)
  return readValue(text, number)
}

// `entry`, where given, is the first entry, already read off a sequence's `- `.
// A sequence under a key may sit at the key's own column.
function parseMap(src, indent, depth, entry) {
  checkDepth(src, depth)
  const map = { kind: 'map', entries: [] }
  const seen = new Set()
  do {
    const { number, text } = src.current
    entry ??= readKey(text, number)
    if (entry === null) throw fail(`expected a mapping key, found ${quote(text)}`, number)
    const { key } = entry
    const id = `${key.type}:${key.value}`
    if (seen.has(id)) throw fail(`a second ${quote(String(key.value))}`, number)
    seen.add(id)
    next(src)
    let value
    if (entry.value !== '') value = readValue(entry.value, number)
    else if (src.current?.indent > indent) value = parseNode(src, src.current.indent, depth + 1)
    else if (src.current?.indent === indent && isEntry(src.current.text)) value = parseSeq(src, indent, depth + 1)
    else throw fail(`nothing under ${quote(String(key.value))}`, number)
    map.entries.push({ key, value })
    entry = undefined
  } while (src.current?.indent === indent)
  return map
}

function parseSeq(src, indent, depth) {
  checkDepth(src, depth)
  const seq = { kind: 'seq', items: [] }
  while (src.current?.indent === indent && isEntry(src.current.text)) {
    const { number, text } = src.current
    const rest = text.slice(2)
    if (rest === '' || rest.startsWith(' ')) throw fail('expected one space and a value after "-"', number)
    const entry = readKey(rest, number)
    if (entry === null) {
      seq.items.push(readValue(rest, number))
      next(src)
    } else {
      seq.items.push(parseMap(src, indent + 2, depth + 1, entry))
    }
  }
  return seq
}

export function parseCocoaYaml(text) {
  const src = lines(text, FORBIDDEN)
  next(src)
  if (src.current === undefined) throw fail('an empty file, where CocoaPods writes its version at least', 0)
  if (src.current.indent !== 0 || isEntry(src.current.text)) throw fail('expected a mapping at column 0', src.current.number)
  const root = parseMap(src, 0, 0)
  if (src.current !== undefined) throw fail('bad indentation', src.current.number)
  return { root, crlf: src.crlf === true }
}
