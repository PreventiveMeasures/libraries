import { getOxc } from '#oxc'
import { bracesAside, brokenBare, conciseArrow, itemsOf, unbrace, unbraced } from './braces.js'
import { blanksFrom, comments, emptyComments, keptComments, unempty } from './comments.js'
import { indentless, sameCss } from './css.js'
import { NUMBER, numberSpelling, scriptForm } from './form.js'
import { cssNestsDeep, nestsDeep, treeNestsDeep } from './nesting.js'
import { loadCssTree, loadFormatter } from './peers.js'

// So files alike but for layout print alike: objects by width alone, not kept broken after `{`; lists broken
// over lines end in a comma, so an added item changes one line.
const PRETTY_OPTIONS = { quoteProps: 'preserve', trailingComma: 'all', singleQuote: true, arrowParens: 'avoid', embeddedLanguageFormatting: 'off', objectWrap: 'collapse' }
// A custom property's value is compared as written, its quotes too.
const CSS_OPTIONS = { ...PRETTY_OPTIONS, singleQuote: false }

export const SCRIPTS = new Set(['js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx'])
const POSITION = new Set(['start', 'end', 'range', 'loc'])
// JSON's strings, quoted either way or in backticks as its kin may have them, and its comments, compared
// as written, split from the rest; one unclosed runs to its line's end, or the end.
export const LITERAL = /("(?:[^"\\\n]|\\(?:\r\n|[^]))*(?:"|(?=\n)|$)|'(?:[^'\\\n]|\\(?:\r\n|[^]))*(?:'|(?=\n)|$)|`(?:[^`\\]|\\[^])*(?:`|$)|\/\*[^]*?(?:\*\/|$)|\/\/.*)/u


const sorted = (flags) => [...flags].toSorted().join('')

// JSON has no point without a digit either side: such a number is kept as written, or a copy would read as
// valid, as would one with other blanks than JSON's four, which stay.
const jsonNumber = (text) => (/^\.|\.(?!\d)/u.test(text) ? text.toLowerCase() : numberSpelling(text))
// Nor has it a blank after a `-`, outside a string only a number's sign: `- 1` keeps one, or a copy's `-1` would read as valid.
const jsonBlanks = (part) => part.replaceAll(/-?[\t\n\r ]+/gu, (blanks) => (blanks.startsWith('-') ? '- ' : ''))
const jsonForm = (text) => text.split(LITERAL).map((part, i) => (i % 2 ? (part.startsWith('/') ? indentless(part) : part) : jsonBlanks(part).replaceAll(NUMBER, jsonNumber)))

const sameList = (a, b) => a.length === b.length && a.every((item, i) => item === b[i])

// null for a text that is no script's, or does not parse.
export function parsed(text, extension) {
  if (!SCRIPTS.has(extension) || nestsDeep(text)) return null
  const lang = extension === 'tsx' ? 'tsx' : /^[cm]?ts$/u.test(extension) ? 'ts' : 'jsx'
  const read = (sourceType) => getOxc().parseSync(`file.${extension}`, text, { lang, sourceType, preserveParens: false })
  let result = read(extension.startsWith('m') ? 'module' : extension.startsWith('c') ? 'commonjs' : 'unambiguous')
  // Neither a module nor a script, it may be CommonJS, which may return at its top level.
  if (result.errors.length > 0 && !extension.startsWith('m')) result = read('commonjs')
  return result.errors.length > 0 ? null : result
}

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
// A union or intersection of one type, led by its `|` or `&`, is that type.
const alone = (node) => ((node?.type === 'TSUnionType' || node?.type === 'TSIntersectionType') && node.types.length === 1 ? alone(node.types[0]) : node)
// `!0` and `!1`, as a minifier writes `true` and `false`: the literal each reads as, which nothing binds
// otherwise, so that either reads alike wherever it is; in a script without types alone, as TypeScript
// types `!0` as `boolean` and `true` as `true`, and refuses `!0 as const`.
const typed = (extension) => /^[cm]?tsx?$/u.test(extension)
const BOOLEANS = new Map([['0', true], ['1', false]])
const booleanRaw = (node) => (node?.type === 'UnaryExpression' && node.operator === '!' && node.argument?.type === 'Literal'
  && typeof node.argument.value === 'number' && BOOLEANS.has(node.argument.raw) ? node.argument.raw : null)
// As a minifier may write a string (`\`div\``). A double-quoted string needs no escape of a backtick, a `$` or a
// `'`; one over more lines stays a template, as a string would escape its line breaks.
const plainTemplate = (node) => node?.type === 'TemplateLiteral' && node.expressions.length === 0 && typeof node.quasis[0]?.value.cooked === 'string'
  && !/[\n\r\u{2028}\u{2029}]/u.test(node.quasis[0].value.raw)
function templateString(node) {
  if (!plainTemplate(node)) return null
  const { raw } = node.quasis[0].value
  return `"${raw.replaceAll(/\\([^])|"/gu, (match, escaped) => (escaped === undefined ? '\\"' : '`$\''.includes(escaped) ? escaped : match))}"`
}
// What a tagged template's text, which its tag reads as written, or a statement, which as a string may be a
// directive (`"use strict"`), is held as: no template there is read as a string.
const heldIn = (node) => (node.type === 'TaggedTemplateExpression' ? node.quasi : node.type === 'ExpressionStatement' ? node.expression : null)
function literal(node, reads, held) {
  const raw = reads.booleans ? booleanRaw(node) : null
  if (raw !== null) return { type: 'Literal', value: BOOLEANS.get(raw) }
  return reads.templates && !held && plainTemplate(node) ? { type: 'Literal', value: node.quasis[0].value.cooked } : node
}
// A property keyed `__proto__`, which written out in full in an object sets its prototype, and as a shorthand
// doesn't: whether a property is a shorthand is compared of it alone (longhand).
const protoKey = (node) => !node.computed && (node.key?.name === '__proto__' || node.key?.value === '__proto__')
const fields = (node) => Object.keys(node).filter((key) => !POSITION.has(key) && key !== 'hashbang' && !(node.type === 'Literal' && (key === 'raw' || key === 'regex' || (key === 'value' && node.regex)))
  && !(node.type === 'Property' && key === 'shorthand' && !protoKey(node)))

// `{ x: x }` as `{ x }`, and `{ x: x = 1 }` in a pattern as `{ x = 1 }`: an edit, null for any other,
// `__proto__` among them.
function longhand(text, node) {
  if (node.type !== 'Property' || node.shorthand || node.method || node.kind !== 'init' || node.key?.type !== 'Identifier' || protoKey(node)) return null
  const name = node.value?.type === 'AssignmentPattern' ? node.value.left : node.value
  if (name?.type !== 'Identifier' || name.name !== node.key.name) return null
  const key = text.slice(node.key.start, node.key.end)
  return text.slice(name.start, name.end) === key && /^\s*:\s*$/u.test(unempty(text.slice(node.key.end, name.start))) ? [node.key.start, name.end, key] : null
}

// Braces put around a statement an `if` holds bare where oxfmt broke it over lines (brokenBare), to print again;
// null where none is.
function rebraced(code, extension, parse) {
  const result = /\bif\b/u.test(code) ? parse(code, extension) : null
  const edits = result === null ? [] : picked(result.program, (node) => brokenBare(code, node, result.comments)).flatMap(({ start, end }) => [[start, start, '{'], [end, end, '}']])
  return edits.length > 0 ? edited(code, edits) : null
}

function sameTree(a, b, reads) {
  const work = [[a, b, false]]
  while (work.length > 0) {
    let [x, y, held] = work.pop().map(alone)
    if (x.type && x.type === y?.type) [x, y] = [unbraced(x), unbraced(y)]
    if ((reads.booleans || reads.templates) && x.type !== y?.type) {
      x = literal(x, reads, held)
      y = literal(y, reads, held)
    }
    if (typeof y !== 'object' || y === null || Array.isArray(x) !== Array.isArray(y)) return false
    let pairs
    if (Array.isArray(x)) pairs = [itemsOf(x), itemsOf(y)]
    else if (x.type === 'LogicalExpression' && y.type === 'LogicalExpression' && x.operator === y.operator) pairs = [chain(x, x.operator), chain(y, y.operator)]
    else {
      const keys = fields(x)
      if (!sameList(keys, fields(y))) return false
      if (x.type === 'Literal' && x.regex && (x.regex.pattern !== y.regex?.pattern || sorted(x.regex.flags) !== sorted(y.regex.flags))) return false
      pairs = [keys.map((key) => x[key]), keys.map((key) => y[key])]
    }
    if (pairs[0].length !== pairs[1].length) return false
    // A value no node is alike as it is: compared here, not pushed.
    for (let i = 0; i < pairs[0].length; i++) {
      if (pairs[0][i] !== null && typeof pairs[0][i] === 'object') work.push([pairs[0][i], pairs[1][i], reads.templates && (pairs[0][i] === heldIn(x) || pairs[1][i] === heldIn(y))])
      else if (pairs[0][i] !== pairs[1][i]) return false
    }
  }
  return true
}

export function visit(program, each) {
  const work = [program]
  while (work.length > 0) {
    const node = work.pop()
    // Pushed one by one: a spread of a file's statements could pass more arguments than a call takes.
    if (Array.isArray(node)) for (const item of node) work.push(item)
    else if (node !== null && typeof node === 'object') {
      each(node)
      for (const key in node) if (typeof node[key] === 'object' && Object.hasOwn(node, key) && !POSITION.has(key)) work.push(node[key])
    }
  }
}

// In no order.
function picked(program, pick) {
  const found = []
  visit(program, (node) => {
    const item = pick(node)
    if (item !== null) found.push(item)
  })
  return found
}

// `edits` are `[from, to, put]`; one within another before it is dropped, as that one replaces its text whole (an
// empty `//` in `!//\n0`, read as `true`).
function edited(text, edits) {
  let from = 0, out = ''
  for (const [start, end, put] of edits.toSorted(([x], [y]) => x - y)) {
    if (start < from) continue
    out += text.slice(from, start) + put
    from = end
  }
  return out + text.slice(from)
}

// `also` is given every node, as one walk serves both.
function readings(program, reads, also = () => {}) {
  const found = [], held = new Set()
  visit(program, (node) => {
    also(node)
    held.add(heldIn(node))
    const raw = reads.booleans ? booleanRaw(node) : null
    const string = raw === null && reads.templates && !held.has(node) ? templateString(node) : null
    if (raw !== null) found.push([node, String(BOOLEANS.get(raw))])
    else if (string !== null) found.push([node, string])
  })
  return found
}

function respelled(text, program, types, reads, extra) {
  const edits = [...extra]
  const found = readings(program, reads, (node) => {
    if (node.regex) edits.push([node.end - node.regex.flags.length, node.end, sorted(node.regex.flags)])
    const short = longhand(text, node)
    if (short) edits.push(short)
    edits.push(...bracesAside(node))
    if (!types) return
    const members = node.type === 'TSTypeLiteral' ? node.members : node.type === 'TSInterfaceBody' ? node.body : []
    for (const member of members) if (text[member.end - 1] === ',') edits.push([member.end - 1, member.end, ';'])
    const mark = node.type === 'TSUnionType' ? '|' : node.type === 'TSIntersectionType' ? '&' : null
    if (mark && text[node.start] === mark && node.types[0]?.start > node.start) edits.push([node.start, node.start + 1, ''])
  })
  for (const [node, put] of found) edits.push([node.start, node.end, put])
  return edited(text, edits)
}

const imports = (program) => picked(program, (node) => (node.type === 'ImportDeclaration' ? node : null)).toSorted((x, y) => x.start - y.start)
// `import a, {} from` imports its default alone too.
const defaultAlone = ({ specifiers }) => (specifiers.length === 1 && specifiers[0].type === 'ImportDefaultSpecifier' ? specifiers[0] : null)

// The empty braces oxfmt drops after a default (`import a, {} from`, as TypeScript writes `import a, { type B }`
// once it erases the type). Imports are paired by place, as the tree check pairs them.
function droppedBraces(text, code, program, copy) {
  if (!/,\s*\{[\s/]*\}\s*from/u.test(text)) return []
  const [olds, news] = [imports(program), imports(copy)]
  const dropped = []
  olds.forEach((old, i) => {
    const copied = news[i], was = defaultAlone(old)
    const now = copied === undefined ? null : defaultAlone(copied)
    if (was === null || now === null || now.local.name !== was.local.name || copied.source.value !== old.source.value) return
    // Blanks alone around the file's braces and before the copy's `from`, an empty `//` among them: another comment there
    // is the file's.
    const between = text.slice(was.end, old.source.start)
    if (/^\s*,\s*\{\s*\}\s*from\s*$/u.test(unempty(between)) && /^\s*from\s*$/u.test(code.slice(now.end, copied.source.start))) dropped.push([was.end, was.end + between.lastIndexOf('}') + 1, ''])
  })
  return dropped
}

// `!0` and `!1`, and templates, read as literals only where the text writes one so: format() writes
// literals for them nowhere else, so a copy of any other has none.
const readsOf = (text, extension) => ({ booleans: !typed(extension) && /![01]/u.test(text), templates: !typed(extension) && text.includes('`') })

// A safeguard on oxfmt's own output, not a comparison of any two texts: not
// exported by the package.
export function sameCode(text, formatted, extension = 'js', csstree = null, tree = parsed(text, extension), parse = parsed) {
  if (extension === 'css') return csstree !== null && sameCss(csstree, text, formatted)
  if (extension === 'json') return sameList(jsonForm(text), jsonForm(formatted))
  const [before, after] = [tree, parse(formatted, extension)]
  if (before === null || after === null) return false
  const reads = readsOf(text, extension)
  const form = (code, { program }, extra) => scriptForm(respelled(code, program, typed(extension), reads, extra))
  const dropped = [...droppedBraces(text, formatted, before.program, after.program), ...emptyComments(text, before)]
  return form(text, before, dropped) === form(formatted, after, emptyComments(formatted, after)) && sameList(comments(before), comments(after)) && sameTree(before.program, after.program, reads)
}

const NAME = /(?:\\u\{[\dA-Fa-f]+\}|\\u[\dA-Fa-f]{4}|[$\p{ID_Continue}\u{200C}\u{200D}])+/uy
// What oxfmt may write after a block comment the file has after it: an operator, `,`, `?` or `:`.
const MOVED = /[\t ]*([!%&*+,\-/:<=>?^|~]+|in(?:stanceof)?(?![$\p{ID_Continue}]))/uy
const MARK = /[!%&*+,\-/:<=>?^|~]/u
const NAME_PART = /[$\p{ID_Continue}]/u

// `[start, name, as written]`; a shorthand property's key and value are one name, once.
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

// The copy as the file writes what oxfmt writes otherwise in layout alone, names and comments paired in order: a
// name's escapes (`\u{61}`), so a copy shows no character the file only escapes (a joiner, a lookalike); a block
// comment oxfmt moves before the operator, `,`, `?` or `:` it followed (`a &&/* c */\nb`), where it may matter.
function asWritten(text, code, extension, tree, parse) {
  if (!/\\u|\/\*/u.test(text)) return code
  const [before, after] = [tree, parse(code, extension)]
  if (before === null || after === null) return code
  const edits = []
  const [olds, news] = [names(text, before.program), names(code, after.program)]
  if (olds.length === news.length) {
    olds.forEach(([, name, written], i) => {
      const [at, read, spelled] = news[i]
      if (written !== spelled && written.includes('\\') && name === read) edits.push([at, at + spelled.length, written])
    })
  }
  const [was, now] = [keptComments(before), after.comments]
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

// A literal is set apart from a word it follows, as a minifier writes `return!0`.
function asLiterals(text, extension, tree, extra) {
  const reads = readsOf(text, extension)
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
function breakAfterComments(code, extension, parse) {
  if (!/\*\/[\t ]*\S/u.test(code)) return code
  const result = parse(code, extension)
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

export async function checkedKind(extension) {
  const csstree = extension === 'css' ? await loadCssTree() : null
  return SCRIPTS.has(extension) || extension === 'json' || csstree ? { csstree } : null
}

export function attempt(run) {
  try {
    return run()
  } catch {
    return null
  }
}

// oxfmt is loaded outside the try: one missing is thrown, not taken for a file that won't format.
export async function format(text, extension) {
  const kind = await checkedKind(extension)
  if (!kind) return { error: 'unsupported' }
  const oxfmt = await loadFormatter()
  // A check that fails in itself, its stack say, refuses the copy as one that finds it changed would.
  let tree
  try {
    tree = parsed(text, extension)
    if (SCRIPTS.has(extension) ? tree === null || treeNestsDeep(tree.program) : kind.csstree ? cssNestsDeep(kind.csstree, text) : nestsDeep(text)) return { error: 'unformattable' }
  } catch {
    return { error: 'pretty-mismatch' }
  }
  const print = async (input) => {
    const result = await oxfmt(`pretty.${extension}`, input, extension === 'css' ? CSS_OPTIONS : PRETTY_OPTIONS).catch(() => null)
    return result === null || result.errors.length > 0 ? null : result.code
  }
  // Longhands written as their shorthand, an arrow's lone `return` as its concise body and an `if`'s one statement
  // bare, first, as oxfmt keeps them and a file that writes them otherwise would print apart; else as it was, where
  // that fails.
  const edits = []
  if (tree !== null) {
    const kept = keptComments(tree)
    visit(tree.program, (node) => {
      const short = longhand(text, node)
      if (short) edits.push(short)
      edits.push(...conciseArrow(text, node), ...unbrace(text, node, kept))
    })
  }
  let normalized = edits.length > 0
  // asWritten only where oxfmt's copy is refused: a copy the check takes respelled nothing so, as its text
  // would differ. The tree last parsed is kept, as up to four steps read the same copy, and a file may be a bundle.
  const printed = async (input, brace) => {
    let last = null
    const parse = (code) => (last?.code === code ? last : (last = { code, tree: parsed(code, extension) })).tree
    let copy = await print(input)
    const braces = brace && copy !== null ? rebraced(copy, extension, parse) : null
    if (braces !== null) {
      normalized = true
      copy = await print(braces)
    }
    if (copy === null) return { error: 'unformattable' }
    const checked = (printedCopy) => {
      const code = breakAfterComments(printedCopy, extension, parse)
      return sameCode(text, code, extension, kind.csstree, tree, parse) ? { code } : null
    }
    return attempt(() => checked(copy) ?? checked(asWritten(text, copy, extension, tree, parse))) ?? { error: 'pretty-mismatch' }
  }
  const dropped = tree === null ? [] : emptyComments(text, tree)
  const result = await printed(asLiterals(text, extension, tree, [...edits, ...dropped]), true)
  return 'code' in result || !normalized ? result : printed(asLiterals(text, extension, tree, dropped), false)
}
