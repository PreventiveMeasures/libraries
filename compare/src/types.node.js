import { isUtf8 } from 'node:buffer'
import * as nodeModule from 'node:module'
import { utf8toString } from '@exodus/bytes/utf8.js'
import { getParser } from '#oxc'
import { BLANK, CODE, ERASED, leftover, strippedAs } from './erasure.js'

// Each a fresh result, never a shared object a caller could mutate into another's.
const unsupported = () => ({ proven: false, reason: 'unsupported', at: null })
const refused = (reason, at) => ({ proven: false, reason, at })

// Stripping writes a blank for each unit it erases: amaro (Node's stripping) up to 1.1 one of as many UTF-8 bytes
// (a space, a no-break space, an en space; a space and a byte order mark for four), from 1.2 a space. It keeps line
// breaks and other blanks; any blank but a line break is taken for one it wrote.
const WRITTEN = /[^\S\n\r\u2028\u2029]/u
const LINE_BREAK = /[\n\r\u2028\u2029]/u
const NOT_LINE_BREAK = /[^\n\r\u2028\u2029]/gu

// Comments a tool reads, which stripping keeps and the runtime joins: TypeScript's directive tags with an
// attribute, lowercased as it matches them and honoured before the first statement alone (`prologue`), and V8's
// source map or URL pragma, case and all, legacy forms too: each as wide as its grammar, as one missed is stamped.
const DIRECTIVE = /^\/\/\/\s*<(?:reference|amd-module|amd-dependency)\s/iu
const PRAGMA = /^\/[/*][#@]\s+source(?:Mapping)?URL=\s*\S/u
const steers = (text, prologue) => (DIRECTIVE.test(text) && prologue) || PRAGMA.test(text)

// Node's stripping is one instance for the process, its loader of `.ts` files' too, and one stopped partway
// (a stack overflowed, execution terminated) is not trusted again: one that threw here anything but its
// refusal of a text, or that does not strip the canary as it should, as one stopped elsewhere may not.
const untrusted = new WeakSet()
const REFUSALS = new Set(['ERR_INVALID_TYPESCRIPT_SYNTAX', 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX'])
// The canary, and as each amaro strips it: 1.1, its units erased as blanks of their bytes; 1.2 on, as spaces.
const CANARY = 'let a: "\u00E9\u4E00\u{1F600}" = 1 // c\n'
const CANARY_STRIPPED = new Set(['let a   \u00A0\u2002 \uFEFF  = 1 // c\n', `let a${' '.repeat(8)} = 1 // c\n`])

function parser() {
  try {
    return getParser()
  } catch {
    return null
  }
}

// Strip mode, all of it Node runs; null where this Node was built without stripping.
function strip(stripTypeScriptTypes, text) {
  try {
    return { code: stripTypeScriptTypes(text, { mode: 'strip' }) }
  } catch (error) {
    if (error?.code === 'ERR_NO_TYPESCRIPT') return null
    if (!REFUSALS.has(error?.code)) untrusted.add(stripTypeScriptTypes)
    return { error }
  }
}

function trusted(stripTypeScriptTypes) {
  if (!untrusted.has(stripTypeScriptTypes) && CANARY_STRIPPED.has(strip(stripTypeScriptTypes, CANARY)?.code)) return true
  untrusted.add(stripTypeScriptTypes)
  return false
}

function parsed(parseSync, text) {
  try {
    return parseSync('file.ts', text, { lang: 'ts', sourceType: 'module' })
  } catch {
    return null
  }
}

// Where stripping and oxc's tree disagree, or -1: stripping blanks what it erases, keeping line breaks, and what
// it keeps that is no blank lies in a comment, the hashbang or a statement it leaves to run, not in one oxc finds
// erased (a comment within goes with it). A type-only specifier within a kept import is a character blanked.
function disagreement(text, code, { comments, program }, erased, runtime) {
  const kept = new Uint8Array(text.length)
  for (const { start, end } of [...comments, ...runtime, ...(program.hashbang ? [program.hashbang] : [])]) kept.fill(1, start, end)
  for (const { start, end } of erased) kept.fill(0, start, end)
  // A character stripping changed must become a blank, not a line break written over one; one it kept
  // must be a blank, or lie in a span.
  for (let i = 0; i < text.length; i++) {
    if (code[i] === text[i] ? !kept[i] && !BLANK.test(code[i]) : !WRITTEN.test(code[i]) || LINE_BREAK.test(text[i])) return i
  }
  return -1
}

// `spans` are in order, none within another.
function blankedOutside(code, spans) {
  let from = 0, out = ''
  for (const { start, end } of spans) {
    out += code.slice(from, start) + code.slice(start, end).replace(NOT_LINE_BREAK, ' ')
    from = end
  }
  return out + code.slice(from)
}

// What stripping erased, an inline `type A`, is where `body` and `code` differ; `commented` marks each unit of the
// text that lies in a comment.
function runtimeText(body, code, commented, { start, end }) {
  const reducible = (at) => BLANK.test(code[at]) || commented[at] === 1
  let at = start, out = ''
  while (at < end) {
    if (reducible(at)) {
      let drop = false, to = at
      while (to < end && reducible(to)) {
        if (body[to] !== code[to] || commented[to] === 1) drop = true
        to++
      }
      out += drop ? ' ' : code.slice(at, to)
      at = to
    } else {
      out += code[at]
      at++
    }
  }
  return out
}

// Statement lists alone hold an enum, walked as a work list, as namespaces nest.
function enumsOf(program) {
  const found = [], lists = [program.body]
  while (lists.length > 0) {
    for (const statement of lists.pop()) {
      let node = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement
      if (node?.type === 'TSEnumDeclaration') found.push(node)
      while (node?.type === 'TSModuleDeclaration') node = node.body
      if (node?.type === 'TSModuleBlock') lists.push(node.body)
    }
  }
  return found
}

// Exported for tests alone, not by the package. Bytes are read as text only where they are UTF-8: what
// stripping leaves of a lossy decoding says nothing of the file.
export function proveWith(text, stripTypeScriptTypes) {
  if (text instanceof Uint8Array) return isUtf8(text) ? proveWith(utf8toString(text), stripTypeScriptTypes) : refused('unparsed', null)
  if (typeof text !== 'string') throw new TypeError(`a text must be a string or its UTF-8 bytes, not ${typeof text}`)
  if (!text.isWellFormed()) throw new TypeError('a text must be a well-formed string')
  const parseSync = parser()
  if (typeof stripTypeScriptTypes !== 'function' || parseSync === null || !trusted(stripTypeScriptTypes)) return unsupported()
  // Stripping drops a byte order mark the text starts with.
  const shift = text.startsWith('\uFEFF') ? 1 : 0
  const body = text.slice(shift)
  // Stripping goes first: oxc's parser, native, overflows its stack on nesting deep enough and ends the
  // process, where stripping throws first, at less than half the depth on an 8 MB stack. oxc reads only
  // what stripping read whole: it either strips it, or refuses what it does not erase once it has read it all.
  const stripped = strip(stripTypeScriptTypes, body)
  if (stripped === null) return unsupported()
  if ('error' in stripped && stripped.error?.code !== 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX') return refused('unparsed', null)
  const tree = parsed(parseSync, body)
  if (tree === null) return refused('unparsed', null)
  if (tree.errors.length > 0) return refused('unparsed', shift + (tree.errors[0].labels?.[0]?.start ?? 0))
  const erased = [], runtime = []
  for (const statement of tree.program.body) {
    const kind = strippedAs(statement)
    if (kind === CODE) return refused('code', shift + statement.start)
    ;(kind === ERASED ? erased : runtime).push(statement)
  }
  if ('error' in stripped || stripped.code.length !== body.length) return refused('disagree', null)
  const at = disagreement(body, stripped.code, tree, erased, runtime)
  if (at !== -1) return refused('disagree', shift + at)
  const left = leftover(blankedOutside(stripped.code, runtime))
  if (left !== -1) return refused('disagree', shift + left)
  // No directive or pragma lies within an erased statement, which stripping blanks; an enum is read from the
  // text, not blanked.
  const prologue = tree.program.body[0]?.start ?? stripped.code.length
  const hashbang = tree.program.hashbang ? [tree.program.hashbang] : []
  const steering = tree.comments.filter(({ start, end }) => steers(stripped.code.slice(start, end), start < prologue))
  const commented = new Uint8Array(body.length)
  for (const { start, end } of tree.comments) commented.fill(1, start, end)
  const verbatim = ({ start, end }) => ({ start, text: stripped.code.slice(start, end) })
  const parts = [
    ...hashbang.map(verbatim),
    ...runtime.map((node) => ({ start: node.start, text: runtimeText(body, stripped.code, commented, node) })),
    ...steering.map(verbatim),
    ...enumsOf(tree.program).map((node) => ({ start: node.start, text: runtimeText(body, body, commented, node) })),
  ]
  const signature = parts.sort((a, b) => a.start - b.start).map((part) => part.text).join('\n')
  return { proven: true, runtime: signature, loads: runtime.length > 0 }
}

export const proveTypeOnly = (text) => proveWith(text, nodeModule.stripTypeScriptTypes)
