// oxfmt and oxc's parser, native, overflow their stack on text nested deep enough, which ends the process: oxfmt at 137
// `@media` blocks one in another, or 712 callbacks. Published scripts nest their brackets 304 deep at most and their
// nodes 914, style sheets 9.
const MAX_BRACKETS = 400
const MAX_CSS_BRACKETS = 60
const MAX_NODES = 1200

// A bracket, or a string, template or comment, whose brackets nest nothing.
const TOKEN = /[()[\]{}]|"(?:[^"\\\n]+|\\[^])*"?|'(?:[^'\\\n]+|\\[^])*'?|`(?:[^`\\]+|\\[^])*`?|\/\*[^]*?(?:\*\/|$)|\/\/.*/gu

function nests(tokens, most) {
  let depth = 0
  for (const [token] of tokens) {
    if ('([{'.includes(token) && ++depth > most) return true
    if (')]}'.includes(token) && depth > 0) depth--
  }
  return false
}

// No proof against a script made to pass it: a quote in a regex, say, is taken for a string's. A comment of some 16 MB
// overflows the pattern's own stack.
export function nestsDeep(text) {
  try {
    return nests(text.matchAll(TOKEN), MAX_BRACKETS)
  } catch {
    return false
  }
}

export function cssNestsDeep({ tokenTypes: types, tokenize }, text) {
  let bare = ''
  tokenize(text, (type, start, end) => {
    if (type !== types.String && type !== types.Comment) bare += text.slice(start, end)
  })
  return nests(bare.matchAll(/[()[\]{}]/gu), MAX_CSS_BRACKETS)
}

// oxfmt holds more of these in one another: `a + b`, `a.b()`, `a.b`, `else if`. Not of `a()()`.
const CHAINED = { left: 1 / 32, callee: 1 / 32, object: 1 / 5, alternate: 1 / 2 }

// What nests with no bracket, as `a => b => c` does.
export function treeNestsDeep(program) {
  const work = [[program, 0]]
  while (work.length > 0) {
    const [node, depth] = work.pop()
    if (depth > MAX_NODES) return true
    for (const key in node) {
      const child = node[key]
      if (Array.isArray(child)) for (const item of child) work.push([item, depth + 2])
      else if (typeof child === 'object') work.push([child, depth + (key === 'callee' && child.type === 'CallExpression' ? 1 : CHAINED[key] ?? 1)])
    }
  }
  return false
}
