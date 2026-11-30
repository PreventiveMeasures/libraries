// A file formatted by oxfmt, used only where checks apart from oxfmt find it differs in layout
// alone: a script's syntax tree as oxc parses it, a style sheet's as css-tree does (an optional peer,
// CSS refused without it), JSON's strings and comments as written.

import { getOxc } from '#oxc'
import { indentless, sameCss } from './css.js'
import { loadCssTree, loadFormatter } from './peers.js'

// Objects (and object types) laid out by their width alone, not kept over lines where the file breaks one
// after its `{` (`objectWrap: 'preserve'`): two files alike but for that break print alike.
const PRETTY_OPTIONS = { quoteProps: 'preserve', trailingComma: 'none', arrowParens: 'avoid', embeddedLanguageFormatting: 'off', objectWrap: 'collapse' }

export const SCRIPTS = new Set(['js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx'])
const NUMBER = /(?<![\p{L}\p{N}_$])(?:0[box][\d_a-f]+n?|\d[\d_]*(?:\.[\d_]*)?(?:e[+-]?\d+)?n?)|(?<![\p{N}.])\.\d[\d_]*(?:e[+-]?\d+)?/giu
const POSITION = new Set(['start', 'end', 'range', 'loc'])
// JSON's strings, quoted either way or in backticks as its kin may have them, and its comments, compared
// as written, split from the rest; one unclosed runs to its line's end, or the end.
export const LITERAL = /("(?:[^"\\\n]|\\(?:\r\n|[^]))*(?:"|(?=\n)|$)|'(?:[^'\\\n]|\\(?:\r\n|[^]))*(?:'|(?=\n)|$)|`(?:[^`\\]|\\[^])*(?:`|$)|\/\*[^]*?(?:\*\/|$)|\/\/.*)/u

// A number as the formatter spells it (`.50E+3` as `0.5e3`), but for what JSON may read as another
// type: a point keeps a digit after it, a whole number its zero exponent (`1.0`, `1e0`).
function numberSpelling(text) {
  const number = text.toLowerCase()
  const parts = /^0[box]|n$/u.test(number) ? null : /^([^e]*)(?:e([+-]?)0*(\d+))?$/u.exec(number)
  if (!parts) return number
  const [, mantissa = '', sign = '', exponent = ''] = parts
  const fraction = (mantissa.startsWith('.') ? `0${mantissa}` : mantissa).replace(/(\.\d+?)0+$/u, '$1').replace(/\.$/u, '')
  const zero = /^0+$/u.test(exponent)
  return exponent === '' || (zero && fraction.includes('.')) ? fraction : `${fraction}e${sign === '-' && !zero ? '-' : ''}${exponent}`
}

const sorted = (flags) => [...flags].toSorted().join('')
// A script's text but for what the formatter may respell, its syntax tree compared after: blanks, parentheses,
// semicolons, quotes, numbers, a comma before a closing bracket past comments, each read one way alone (one that
// might end anywhere tries every split of a run), and an escape a quote may lose (`"a\\\"b"` as `'a\\"b'`).
const scriptForm = (text) => text.replaceAll(NUMBER, numberSpelling).replaceAll(/,(?=(?:\s|\/\/[^\n\r\u2028\u2029]*(?![^\n\r\u2028\u2029])|\/\*(?:[^*]|\*(?!\/))*\*\/)*[\])}>])/gu, '')
  .replaceAll(/(?<!\\)\\+(?=["'])/gu, (run) => run.slice(run.length % 2)).replaceAll(/[\s();]/gu, '').replaceAll("'", '"')

// JSON has no point without a digit either side: such a number is kept as written, or a copy would read as
// valid, as would one with other blanks than JSON's four, which stay.
const jsonNumber = (text) => (/^\.|\.(?!\d)/u.test(text) ? text.toLowerCase() : numberSpelling(text))
const jsonForm = (text) => text.split(LITERAL).map((part, i) => (i % 2 ? (part.startsWith('/') ? indentless(part) : part) : part.replaceAll(/[\t\n\r ]/gu, '').replaceAll(NUMBER, jsonNumber)))

const sameList = (a, b) => a.length === b.length && a.every((item, i) => item === b[i])

export function parsed(text, extension) {
  const lang = extension === 'tsx' ? 'tsx' : /^[cm]?ts$/u.test(extension) ? 'ts' : 'jsx'
  const sourceType = extension.startsWith('m') ? 'module' : extension.startsWith('c') ? 'commonjs' : 'unambiguous'
  const result = getOxc().parseSync(`file.${extension}`, text, { lang, sourceType, preserveParens: false })
  return result.errors.length > 0 ? null : result
}

// A comment as written, but for its indentation and the blanks ending it, which formatting trims.
const comments = ({ comments: list }) => list.map(({ type, value }) => `${type} ${indentless(value).replace(/[\t ]+$/u, '')}`)
// `a && (b && c)` and `(a && b) && c` read alike, as do `||` and `??` chains.
function chain(node, operator) {
  const operands = [], rest = [node]
  while (rest.length > 0) {
    const next = rest.pop()
    if (next?.type === 'LogicalExpression' && next.operator === operator) rest.push(next.right, next.left)
    else operands.push(next)
  }
  return operands
}
// `!0` and `!1`, as a minifier writes `true` and `false`: the literal each reads as, which nothing binds
// otherwise, so that either reads alike wherever it is; in a script without types alone, as TypeScript
// types `!0` as `boolean` and `true` as `true`, and refuses `!0 as const`.
const typed = (extension) => /^[cm]?tsx?$/u.test(extension)
const BOOLEANS = new Map([['0', true], ['1', false]])
const BOOLEAN_LITERALS = new Map([...BOOLEANS].map(([raw, value]) => [raw, { type: 'Literal', value }]))
const booleanRaw = (node) => (node?.type === 'UnaryExpression' && node.operator === '!' && node.argument?.type === 'Literal'
  && typeof node.argument.value === 'number' && BOOLEANS.has(node.argument.raw) ? node.argument.raw : null)
// A template without substitutions on one line, as a minifier may write a string (`\`div\``): the string it reads
// as, in double quotes, its escapes as written but for a backtick's, a `$`'s and a `'`'s, which such a string needs
// none of. Null for any other, and for one over more lines, whose line breaks a string would escape.
const plainTemplate = (node) => node?.type === 'TemplateLiteral' && node.expressions.length === 0 && typeof node.quasis[0]?.value.cooked === 'string'
  && !/[\n\r\u{2028}\u{2029}]/u.test(node.quasis[0].value.raw)
function templateString(node) {
  if (!plainTemplate(node)) return null
  const { raw } = node.quasis[0].value
  return `"${raw.replaceAll(/\\([^])|"/gu, (match, escaped) => (escaped === undefined ? '\\"' : '`$\''.includes(escaped) ? escaped : match))}"`
}
// What a tagged template's text, which its tag reads as written, or a statement, which as a string may be a
// directive (`"use strict"`), is held as: no template there is read as a string.
const HOLDERS = new Set(['TaggedTemplateExpression', 'ExpressionStatement'])
const holds = (node, key) => (node.type === 'TaggedTemplateExpression' && key === 'quasi') || (node.type === 'ExpressionStatement' && key === 'expression')
// A node as the literal it reads as, where `reads` says the text may write one otherwise: `!0` and `!1`
// (`booleans`), a template (`templates`) but where `held`.
function literal(node, reads, held) {
  const raw = reads.booleans ? booleanRaw(node) : null
  if (raw !== null) return BOOLEAN_LITERALS.get(raw)
  return reads.templates && !held && plainTemplate(node) ? { type: 'Literal', value: node.quasis[0].value.cooked } : node
}
// A property keyed `__proto__`, which written out in full in an object sets its prototype, and as a shorthand
// doesn't: whether a property is a shorthand is compared of it alone (longhand).
const protoKey = (node) => !node.computed && (node.key?.name === '__proto__' || node.key?.value === '__proto__')
const fields = (node) => Object.keys(node).filter((key) => !POSITION.has(key) && !(node.type === 'Literal' && (key === 'raw' || key === 'regex' || (key === 'value' && node.regex)))
  && !(node.type === 'Property' && key === 'shorthand' && !protoKey(node)))

// A property written out in full whose value is the name its key is (`{ x: x }`, or `{ x: x = 1 }` in a
// pattern), as its shorthand reads (`{ x }`, `{ x = 1 }`): an edit writing it so, from its key to that name's
// end, the two written alike with blanks and a `:` alone between; null for any other, `__proto__` among them.
function longhand(text, node) {
  if (node.type !== 'Property' || node.shorthand || node.method || node.kind !== 'init' || node.key?.type !== 'Identifier' || protoKey(node)) return null
  const name = node.value?.type === 'AssignmentPattern' ? node.value.left : node.value
  if (name?.type !== 'Identifier' || name.name !== node.key.name) return null
  const key = text.slice(node.key.start, node.key.end)
  return text.slice(name.start, name.end) === key && /^\s*:\s*$/u.test(text.slice(node.key.end, name.start)) ? [node.key.start, name.end, key] : null
}

function sameTree(a, b, reads) {
  const work = [[a, b, false]]
  while (work.length > 0) {
    let [x, y, held] = work.pop()
    // Read as literals where the two differ in kind alone: one alike compares as it is.
    if ((reads.booleans || reads.templates) && x?.type !== y?.type) {
      x = literal(x, reads, held)
      y = literal(y, reads, held)
    }
    if (x === y) continue
    if (typeof x !== 'object' || typeof y !== 'object' || x === null || y === null || Array.isArray(x) !== Array.isArray(y)) return false
    let keys = [], pairs
    if (Array.isArray(x)) pairs = [x, y].map((list) => list.filter((node) => node?.type !== 'EmptyStatement'))
    else if (x.type === 'LogicalExpression' && y.type === 'LogicalExpression' && x.operator === y.operator) pairs = [chain(x, x.operator), chain(y, y.operator)]
    else {
      const others = fields(y)
      keys = fields(x)
      if (keys.join() !== others.join()) return false
      if (x.type === 'Literal' && x.regex && (x.regex.pattern !== y.regex?.pattern || sorted(x.regex.flags) !== sorted(y.regex.flags))) return false
      pairs = [keys.map((key) => x[key]), keys.map((key) => y[key])]
    }
    if (pairs[0].length !== pairs[1].length) return false
    const holder = reads.templates && keys.length > 0 && (HOLDERS.has(x.type) || HOLDERS.has(y.type))
    pairs[0].forEach((node, i) => work.push([node, pairs[1][i], holder && (holds(x, keys[i]) || holds(y, keys[i]))]))
  }
  return true
}

// Each node of a syntax tree given to `each`.
export function visit(program, each) {
  const work = [program]
  while (work.length > 0) {
    const node = work.pop()
    // Pushed one by one: a spread of a file's statements could pass more arguments than a call takes.
    if (Array.isArray(node)) for (const item of node) work.push(item)
    else if (node !== null && typeof node === 'object') {
      each(node)
      for (const key of Object.keys(node)) if (!POSITION.has(key) && typeof node[key] === 'object') work.push(node[key])
    }
  }
}

// Each node of a syntax tree as `pick` makes it, but where it makes null, in no order.
function picked(program, pick) {
  const found = []
  visit(program, (node) => {
    const item = pick(node)
    if (item !== null) found.push(item)
  })
  return found
}

// `text` with each of `edits`, `[from, to, put]`, none overlapping another.
function edited(text, edits) {
  let from = 0, out = ''
  for (const [start, end, put] of edits.toSorted(([x], [y]) => x - y)) {
    out += text.slice(from, start) + put
    from = end
  }
  return out + text.slice(from)
}

// Each node of a syntax tree that reads as a literal written otherwise, as `reads` says the text may write
// one (literal), `[node, literal]`: `!0` and `!1` as `true` and `false`, a template as its string.
// `also` is given every node, as one walk serves both.
function readings(program, reads, also = () => {}) {
  const found = [], held = new Set()
  visit(program, (node) => {
    also(node)
    if (node.type === 'TaggedTemplateExpression') held.add(node.quasi)
    else if (node.type === 'ExpressionStatement') held.add(node.expression)
    const raw = reads.booleans ? booleanRaw(node) : null
    const string = raw === null && reads.templates && !held.has(node) ? templateString(node) : null
    if (raw !== null) found.push([node, String(BOOLEANS.get(raw))])
    else if (string !== null) found.push([node, string])
  })
  return found
}

// A script as the formatter may write it, off its syntax tree, with `extra` edits: regular expression flags sorted
// (`/x/yu` as `/x/uy`), `{ x: x }` as `{ x }` (longhand), literals as `reads` says (readings), and with `types`,
// `;` ending a member and no `|` or `&` leading a union or intersection, found anywhere as oxc's spans hold them.
function respelled(text, program, types, reads, extra = []) {
  const edits = [...extra]
  const found = readings(program, reads, (node) => {
    if (node.regex) edits.push([node.end - node.regex.flags.length, node.end, sorted(node.regex.flags)])
    const short = longhand(text, node)
    if (short) edits.push(short)
    if (!types) return
    const members = node.type === 'TSTypeLiteral' ? node.members : node.type === 'TSInterfaceBody' ? node.body : []
    for (const member of members) if (text[member.end - 1] === ',') edits.push([member.end - 1, member.end, ';'])
    const mark = node.type === 'TSUnionType' ? '|' : node.type === 'TSIntersectionType' ? '&' : null
    if (mark && text[node.start] === mark && node.types[0]?.start > node.start) edits.push([node.start, node.start + 1, ''])
  })
  for (const [node, put] of found) edits.push([node.start, node.end, put])
  return edited(text, edits)
}

// A syntax tree's imports, in the order the text has them.
const imports = (program) => picked(program, (node) => (node.type === 'ImportDeclaration' ? node : null)).toSorted((x, y) => x.start - y.start)
// An import's default where it imports that alone, `import a, {} from` among them; null for any other.
const defaultAlone = ({ specifiers }) => (specifiers.length === 1 && specifiers[0].type === 'ImportDefaultSpecifier' ? specifiers[0] : null)

// The empty braces oxfmt dropped after a default the file imports (`import a, {} from`, as TypeScript writes
// `import a, { type B }` once it erases the type), as edits out of its form: each where the copy's import at its
// place (as the tree check pairs them) is that default alone from that module; a copy keeping them reads otherwise.
function droppedBraces(text, code, program, copy) {
  if (!/,\s*\{\s*\}\s*from/u.test(text)) return []
  const [olds, news] = [imports(program), imports(copy)]
  const dropped = []
  olds.forEach((old, i) => {
    const copied = news[i], was = defaultAlone(old)
    const now = copied === undefined ? null : defaultAlone(copied)
    if (was === null || now === null || now.local.name !== was.local.name || copied.source.value !== old.source.value) return
    // Blanks alone around the file's braces and before the copy's `from`: a comment there is the file's.
    const braces = /^\s*,\s*\{\s*\}(?=\s*from\s*$)/u.exec(text.slice(was.end, old.source.start))
    if (braces && /^\s*from\s*$/u.test(code.slice(now.end, copied.source.start))) dropped.push([was.end, was.end + braces[0].length, ''])
  })
  return dropped
}

// A safeguard on oxfmt's own output, not a comparison of any two texts: exported
// for tests alone, not by the package. CSS is read by `csstree` where given; a
// script's text by `tree`, its syntax tree as parsed, where given.
export function sameCode(text, formatted, extension = 'js', csstree = null, tree = parsed(text, extension)) {
  if (extension === 'css') return csstree !== null && sameCss(csstree, text, formatted)
  if (extension === 'json') return sameList(jsonForm(text), jsonForm(formatted))
  if (!SCRIPTS.has(extension)) return false
  const [before, after] = [tree, parsed(formatted, extension)]
  if (before === null || after === null) return false
  // `!0` and `!1`, and templates, read as literals only where the text writes one so: format() writes
  // literals for them nowhere else, so a copy of any other has none.
  const types = typed(extension)
  const reads = { booleans: !types && /![01]/u.test(text), templates: !types && text.includes('`') }
  const form = (code, { program }, extra) => scriptForm(respelled(code, program, types, reads, extra))
  return form(text, before, droppedBraces(text, formatted, before.program, after.program)) === form(formatted, after) && sameList(comments(before), comments(after)) && sameTree(before.program, after.program, reads)
}

// A name as written from where it starts, escapes and all.
const NAME = /(?:\\u\{[\dA-Fa-f]+\}|\\u[\dA-Fa-f]{4}|[$\p{ID_Continue}\u{200C}\u{200D}])+/uy
// What oxfmt may write after a block comment the file has after it: an operator, `,`, `?` or `:`.
const MOVED = /[\t ]*([!%&*+,\-/:<=>?^|~]+|in(?:stanceof)?(?![$\p{ID_Continue}]))/uy
const MARK = /[!%&*+,\-/:<=>?^|~]/u
const NAME_PART = /[$\p{ID_Continue}]/u

// Each name of a syntax tree, `[where it starts, what it reads, as written]`, in order: a shorthand
// property's key and value, one name, once.
function names(text, program) {
  const found = new Map()
  visit(program, (node) => {
    if (node.type !== 'Identifier' && node.type !== 'PrivateIdentifier') return
    const at = node.type === 'Identifier' ? node.start : node.start + 1
    NAME.lastIndex = at
    found.set(at, [at, node.name, NAME.exec(text)?.[0] ?? ''])
  })
  return [...found.values()].toSorted(([x], [y]) => x - y)
}

// Where the blanks on its line before `at` start.
function blanksFrom(text, at) {
  let from = at
  while (from > 0 && (text[from - 1] === ' ' || text[from - 1] === '\t')) from--
  return from
}

// The copy as the file writes what oxfmt writes otherwise in layout alone, names and comments paired in order: a
// name's escapes (`\u{61}`), so a copy shows no character the file only escapes (a joiner, a lookalike); a block
// comment oxfmt moves before the operator, `,`, `?` or `:` it followed (`a &&/* c */\nb`), where it may matter.
function asWritten(text, code, extension, tree) {
  if (!SCRIPTS.has(extension) || !/\\u|\/\*/u.test(text)) return code
  const [before, after] = [tree, parsed(code, extension)]
  if (before === null || after === null) return code
  const edits = []
  const [olds, news] = [names(text, before.program), names(code, after.program)]
  if (olds.length === news.length) {
    olds.forEach(([, name, written], i) => {
      const [at, read, spelled] = news[i]
      if (written !== spelled && written.includes('\\') && name === read) edits.push([at, at + spelled.length, written])
    })
  }
  const [was, now] = [before.comments, after.comments]
  for (let i = 0; was.length === now.length && i < now.length; i++) {
    // A run of comments on one line moves as one.
    const first = i
    while (i + 1 < now.length && /^[\t ]*$/u.test(code.slice(now[i].end, now[i + 1].start))) i++
    MOVED.lastIndex = now[i].end
    const from = blanksFrom(code, now[first].start), moved = MOVED.exec(code)
    if (moved === null || from === 0 || code[from - 1] === '\n') continue
    const [, mark] = moved
    // One the copy has before the comment too stayed, the one after another (`a + /* c */ +b`).
    if (code.startsWith(mark, from - mark.length)) continue
    const at = blanksFrom(text, was[first].start) - mark.length
    if (at >= 0 && text.startsWith(mark, at) && !(mark.startsWith('i') ? NAME_PART : MARK).test(text[at - 1] ?? '')) {
      edits.push([from, now[first].start, `${mark === ',' ? '' : ' '}${mark} `], [now[i].end, now[i].end + moved[0].length, ''])
    }
  }
  return edited(code, edits)
}

// A script's `!0` and `!1`, where it writes them so, and templates written as the literals they read as
// (readings), from its syntax tree as parsed (`tree`), with `extra` edits: a word set apart from a word it
// follows, as a minifier writes `return!0`.
function asLiterals(text, tree, extra = []) {
  const reads = { booleans: /![01]/u.test(text), templates: text.includes('`') }
  if (tree === null || !(reads.booleans || reads.templates)) return edited(text, extra)
  const edits = [...extra]
  for (const [node, put] of readings(tree.program, reads)) {
    if (node.type === 'UnaryExpression' && text.slice(node.start, node.end) !== `!${node.argument.raw}`) continue
    edits.push([node.start, node.end, `${put.startsWith('"') || !NAME_PART.test(text[node.start - 1] ?? '') ? '' : ' '}${put}`])
  }
  return edited(text, edits)
}

// A script's block comments over several lines, a license's say, each end their line: what oxfmt leaves after one
// (`*/ class A {`) goes to the next, indented as its first line. A comment holding a line break ends a line to the
// parser already (`return /*\n*/ 1` returns), so this changes nothing it reads; the check after says so.
function breakAfterComments(code, extension) {
  if (!SCRIPTS.has(extension) || !/\*\/[\t ]*\S/u.test(code)) return code
  const result = parsed(code, extension)
  if (!result) return code
  let from = 0, out = ''
  for (const { type, value, start, end } of result.comments) {
    const lineEnd = code.indexOf('\n', end)
    const rest = code.slice(end, lineEnd === -1 ? code.length : lineEnd)
    if (type !== 'Block' || !value.includes('\n') || rest.trim() === '') continue
    out += code.slice(from, end)
    const line = out.slice(out.lastIndexOf('\n', out.length - (end - start)) + 1)
    out += `\n${/^[\t ]*/u.exec(line)[0]}`
    from = end + rest.length - rest.trimStart().length
  }
  return out + code.slice(from)
}

// A kind of file a copy of can be checked, `{ csstree }`, css-tree where it reads a style sheet: scripts,
// JSON, and CSS where css-tree is there to read it; null for any other.
export async function checkedKind(extension) {
  const csstree = extension === 'css' ? await loadCssTree() : null
  return SCRIPTS.has(extension) || extension === 'json' || csstree ? { csstree } : null
}

// What `run` returns, or null where it throws.
export function attempt(run) {
  try {
    return run()
  } catch {
    return null
  }
}

// Only what can be checked is formatted (checkedKind).
// oxfmt is loaded outside the try: one missing is thrown, not taken for a file that won't format.
export async function format(text, extension) {
  const kind = await checkedKind(extension)
  if (!kind) return { error: 'unsupported' }
  const oxfmt = await loadFormatter()
  // A script's syntax tree, read once for its copy's check: its `!0`, `!1` and templates written as the
  // literals they read as before oxfmt formats it, where it has no types (asLiterals). A check that fails
  // in itself, its stack say, refuses the copy as one that finds it changed would.
  let tree
  try {
    tree = SCRIPTS.has(extension) ? parsed(text, extension) : null
  } catch {
    return { error: 'pretty-mismatch' }
  }
  // The file formatted from `input`: oxfmt's copy as it is, or where the check refuses it, as the file
  // writes what oxfmt respelled: a copy the check takes respelled nothing so, as its text would differ.
  const printed = async (input) => {
    const result = await oxfmt(`pretty.${extension}`, input, PRETTY_OPTIONS).catch(() => null)
    if (result === null || result.errors.length > 0) return { error: 'unformattable' }
    const checked = (copy) => {
      const code = breakAfterComments(copy, extension)
      return sameCode(text, code, extension, kind.csstree, tree) ? { code } : null
    }
    return attempt(() => checked(result.code) ?? checked(asWritten(text, result.code, extension, tree))) ?? { error: 'pretty-mismatch' }
  }
  // Its properties written out in full that read as their shorthand written so first (longhand), as oxfmt
  // keeps `{ x: x }`, and a file that writes `{ x }` would print apart; else as it was, where that fails.
  const literals = typed(extension) ? null : tree
  const short = tree === null ? [] : picked(tree.program, (node) => longhand(text, node))
  const result = short.length > 0 ? await printed(asLiterals(text, literals, short)) : null
  return result !== null && 'code' in result ? result : printed(asLiterals(text, literals))
}
