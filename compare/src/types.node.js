// Whether a text holds types alone, proven on Node, which runs a `.d.ts` as the `.ts` it is named: oxc's tree and
// Node's type stripping must each find types alone, to the character, and what stripping leaves is read again
// apart. oxc-parser, an optional peer, loads on first use; without it nothing is proven, as in types.js, the twin.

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

// Node's stripping, its strip mode, all of it Node runs: null where this Node has none, built without it.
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

// oxc's tree, or null where oxc throws rather than tells an error.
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

// `code` with each span blanked to spaces, its line breaks kept, so what is left of the stripped text
// once the statements it leaves to run are set aside can be read for anything else.
function blankedOutside(code, spans) {
  let out = code
  for (const { start, end } of spans) out = out.slice(0, start) + out.slice(start, end).replace(NOT_LINE_BREAK, ' ') + out.slice(end)
  return out
}

// A run statement's text for the signature: each run of blanks and comments holding a comment or what stripping
// erased (an inline `type A`, where `body` and `code` differ) one blank, all else as written, strings too. So a
// load only reformatted still differs (`{ B, }` for `{ B }`): that withholds a stamp, never gives a wrong one.
function runtimeText(body, code, comments, { start, end }) {
  const commented = new Uint8Array(end - start)
  for (const comment of comments) {
    if (comment.start >= start && comment.end <= end) commented.fill(1, comment.start - start, comment.end - start)
  }
  const reducible = (at) => BLANK.test(code[at]) || commented[at - start] === 1
  let at = start, out = ''
  while (at < end) {
    if (reducible(at)) {
      let drop = false, to = at
      while (to < end && reducible(to)) {
        if (body[to] !== code[to] || commented[to - start] === 1) drop = true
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

// Each enum a program declares, exported or in a namespace, a module or `declare global`: stripping erases it, but
// tsc writes a const enum's member into the code reading it (`E.A` as `1`), from any enum's (`A = Other.A`), so a
// change runs elsewhere. Statement lists alone hold one, walked as a work list, as namespaces nest.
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

// proveTypeOnly with the stripping given: exported for tests alone, not by the package. The text is compared
// unit for unit with what stripping leaves of it, which says nothing of a file it is a lossy decoding of: a
// file's bytes are read as its text only where they are UTF-8.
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
  // `erased` statements strip to blanks; `runtime` ones stripping leaves to run -- a module load or
  // `export {}`. Anything else is code, which no declaration file of types alone holds.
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
  // The runtime a change must leave untouched, in source order: the hashbang, directives and pragmas as stripping
  // kept them (none within an erased statement), statements left to run and enums through runtimeText, an enum as
  // the text has it, not blanked. `loads`: a statement runs, as it runs otherwise per module format.
  const prologue = tree.program.body[0]?.start ?? stripped.code.length
  const hashbang = tree.program.hashbang ? [tree.program.hashbang] : []
  const steering = tree.comments.filter(({ start, end }) => steers(stripped.code.slice(start, end), start < prologue))
  const verbatim = ({ start, end }) => ({ start, text: stripped.code.slice(start, end) })
  const parts = [
    ...hashbang.map(verbatim),
    ...runtime.map((node) => ({ start: node.start, text: runtimeText(body, stripped.code, tree.comments, node) })),
    ...steering.map(verbatim),
    ...enumsOf(tree.program).map((node) => ({ start: node.start, text: runtimeText(body, body, tree.comments, node) })),
  ]
  const signature = parts.sort((a, b) => a.start - b.start).map((part) => part.text).join('\n')
  return { proven: true, runtime: signature, loads: runtime.length > 0 }
}

export const proveTypeOnly = (text) => proveWith(text, nodeModule.stripTypeScriptTypes)
