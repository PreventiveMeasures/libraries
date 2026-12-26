import { unempty } from './comments.js'

// Braces format() drops: an arrow's around its lone `return`, which it writes as its concise body; and an `if`'s
// without `else` around one statement, held bare where the `if` fits on a line, else braced.

const written = (block) => block.body.filter((statement) => statement.type !== 'EmptyStatement')

// An arrow whose block holds its `return` alone, as `x => { return y }`: the return, which reads as the arrow's
// concise body (`x => y`); else null.
function lonelyReturn(node) {
  if (node?.type !== 'ArrowFunctionExpression' || node.body?.type !== 'BlockStatement') return null
  const statements = written(node.body)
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

// The one such statement an `if` holds in braces, else null: an empty one beside it does nothing, as the `;` leading a
// line in code written without them (`{ ;(a as T).b = c }`).
function braced(node) {
  if (node.type !== 'IfStatement' || node.alternate !== null || node.consequent.type !== 'BlockStatement') return null
  const statements = written(node.consequent)
  return statements.length === 1 && SIMPLE.has(statements[0].type) ? statements[0] : null
}

// Either as it reads without its braces, for the check's tree.
export function unbraced(node) {
  const [lone, only] = [lonelyReturn(node), braced(node)]
  return lone ? { ...node, expression: true, body: lone.argument } : only ? { ...node, consequent: only } : node
}

// Either's braces, and an arrow's `return`, set aside for the check's text form.
export function bracesAside(node) {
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
