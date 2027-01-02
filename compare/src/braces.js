import { unempty } from './comments.js'

// Braces format() drops: an arrow's around its lone `return`, which it writes as its concise body; and an `if`'s
// without `else` around one statement, held bare where the `if` fits on a line, else braced.

// An arrow whose block holds its `return` alone, as `x => { return y }`: the return, which reads as the arrow's
// concise body (`x => y`); else null.
function lonelyReturn(node) {
  if (node.type !== 'ArrowFunctionExpression' || node.body.type !== 'BlockStatement') return null
  const statements = node.body.body.filter((statement) => statement.type !== 'EmptyStatement')
  return statements.length === 1 && statements[0].type === 'ReturnStatement' && statements[0].argument ? statements[0] : null
}

// `x => { return y }` as `x => (y)`, which oxfmt prints `x => y`. Its block but `y` holds braces, blanks, `;`,
// parentheses and `return` alone, or a comment, which would move: any `/` there starts one.
export function conciseArrow(text, node) {
  const lone = lonelyReturn(node)
  if (lone === null) return []
  const [{ argument }, { end, start }] = [lone, node.body]
  return /\//u.test(unempty(text.slice(start, argument.start)) + unempty(text.slice(argument.end, end))) ? [] : [[start, argument.start, '('], [argument.end, end, ')']]
}

// A statement such an `if` may hold bare or braced alike: none an `else` after it could join.
const SIMPLE = new Set(['ExpressionStatement', 'ReturnStatement', 'ThrowStatement', 'BreakStatement', 'ContinueStatement'])

// The one such statement an `if` holds in braces, else null: an empty one beside it, as the `;` that leads a line in
// code written without them, does nothing.
function braced({ type, alternate, consequent }) {
  if (type !== 'IfStatement' || alternate !== null || consequent.type !== 'BlockStatement') return null
  const [only, second] = consequent.body.filter((statement) => statement.type !== 'EmptyStatement')
  return second === undefined && SIMPLE.has(only?.type) ? only : null
}

// Either as it reads without its braces, for the check's tree.
export function unbraced(node) {
  const [lone, only] = [lonelyReturn(node), braced(node)]
  return lone ? { ...node, expression: true, body: lone.argument } : only ? { ...node, consequent: only } : node
}

// `{' '}`, as oxfmt writes a space among JSX's children at a line break, or drops one elsewhere.
const isSpace = ({ type, expression }) => type === 'JSXExpressionContainer'
  && (expression.value === ' ' || (expression.quasis?.length === 1 && expression.quasis[0].value.cooked === ' '))

// Text among them as JSX reads it: blanks holding a line break as one space, or as none beside a tag or `{`; as written
// where a no-break space, say, is among them, which compilers don't read alike.
const jsxText = (raw) => raw.replaceAll(/(?<!\s)[\t ]*[\n\r][\t\n\r ]*(?!\s)/gu, (run, at) => (at === 0 || at + run.length === raw.length ? '' : ' '))

// A list but for its empty statements, JSX text and the spaces beside it joined.
export function itemsOf(list) {
  const items = []
  for (const node of list) {
    const text = node?.type === 'JSXText' ? jsxText(node.raw) : node && isSpace(node) ? ' ' : null
    if (text !== null && typeof items.at(-1) === 'string') items.push(items.pop() + text)
    else if (text !== '' && node?.type !== 'EmptyStatement') items.push(text ?? node)
  }
  return items
}

// Either's braces, an arrow's `return`, and JSX's `{' '}`, set aside for the check's text form.
export function bracesAside(node) {
  if (node.type === 'JSXElement' || node.type === 'JSXFragment') return node.children.filter(isSpace).map(({ start, end }) => [start, end, ''])
  const lone = lonelyReturn(node)
  if (lone) return [[node.body.start, node.body.start + 1, ''], [lone.start, lone.start + 'return'.length, ''], [node.body.end - 1, node.body.end, '']]
  return braced(node) ? [[node.consequent.start, node.consequent.start + 1, ''], [node.consequent.end - 1, node.consequent.end, '']] : []
}

// Whether a comment starts within `[from, to)`; `comments` in order.
function commented(comments, from, to) {
  let high = comments.length, low = 0
  while (low < high) {
    const middle = (low + high) >>> 1
    if (comments[middle].start < from) low = middle + 1
    else high = middle
  }
  return low < comments.length && comments[low].start < to
}

// Edits dropping the braces around such a statement, for oxfmt to lay it out by its width; none where a comment
// sits beside it within them.
export function unbrace(text, node, comments) {
  const only = braced(node)
  if (only === null) return []
  const { start, end } = node.consequent
  if (commented(comments, start, only.start) || commented(comments, only.end, end)) return []
  return [[start, only.start, ''], [only.end, end, text[only.end - 1] === ';' ? '' : ';']]
}

// The statement a bare such `if` holds where oxfmt broke it over lines, to brace; else null. Not where a comment sits
// between its test and the statement, which the braces would follow.
export function brokenBare(code, node, comments) {
  if (node.type !== 'IfStatement' || node.alternate !== null || !SIMPLE.has(node.consequent.type) || commented(comments, node.test.end, node.consequent.start)) return null
  const broken = code.indexOf('\n', node.start)
  return broken !== -1 && broken < node.end ? node.consequent : null
}
