// oxfmt and oxc's parser, native, overflow their stack on text nested deep enough and end the process, which nothing
// can catch: oxfmt at 137 `@media` blocks one in another, 268 rules, 712 callbacks or 1,225 objects, a script's or
// JSON's; the parser at some 3,000 callbacks. A file nested past these limits is given to neither: of 20,000 published,
// none nests a script's brackets past 43, JSON's past 11 or a style sheet's past 9.
const MAX_BRACKETS = 400
const MAX_CSS_BRACKETS = 60
// What nests with no bracket, as `a => b => c` and `!!a` do, overflows oxfmt past 2,000 nodes, and an operator's left
// side, as `a + b + c` nests, past 50,000, so it counts for less; none of those nests past 125.
const MAX_NODES = 1000
const NODE = 32
const LEFT = 1
const OPERATORS = new Set(['BinaryExpression', 'LogicalExpression'])

// A script's strings and comments, one unclosed running to its line's end or the end. Its templates may hold code.
const QUOTED = /"(?:[^"\\\n]|\\[^])*"?|'(?:[^'\\\n]|\\[^])*'?|\/\*[^]*?(?:\*\/|$)|\/\/.*/gu

export function nestsPast(text, most = MAX_BRACKETS) {
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const unit = text[i]
    if (unit === '(' || unit === '[' || unit === '{') {
      depth++
      if (depth > most) return true
    } else if (depth > 0 && (unit === ')' || unit === ']' || unit === '}')) depth--
  }
  return false
}

// Brackets its strings leave open, as a grammar's do, nest nothing, so past the limit it is read again without them. No
// proof against a script made to pass it: only parsing tells strings, regexes and templates apart, so brackets in them
// may close those around them; and `a => b => c` overflows the parser itself, past 6,000 links, before there is a tree
// to measure.
export const nestsDeep = (text) => nestsPast(text) && nestsPast(text.replaceAll(QUOTED, ''))

export function cssNestsDeep({ tokenTypes: types, tokenize }, text) {
  const brackets = new Set([types.Function, types.LeftParenthesis, types.LeftSquareBracket, types.LeftCurlyBracket, types.RightParenthesis, types.RightSquareBracket, types.RightCurlyBracket])
  let found = ''
  tokenize(text, (type, start, end) => {
    if (brackets.has(type)) found += text[end - 1]
  })
  return nestsPast(found, MAX_CSS_BRACKETS)
}

export function treeNestsDeep(program) {
  const depths = [0], nodes = [program]
  while (nodes.length > 0) {
    const depth = depths.pop(), node = nodes.pop()
    if (depth > MAX_NODES * NODE) return true
    if (Array.isArray(node)) {
      for (const item of node) {
        nodes.push(item)
        depths.push(depth + NODE)
      }
    } else if (node !== null && typeof node === 'object') {
      for (const key in node) {
        if (typeof node[key] !== 'object') continue
        nodes.push(node[key])
        depths.push(depth + (key === 'left' && OPERATORS.has(node.type) ? LEFT : NODE))
      }
    }
  }
  return false
}
