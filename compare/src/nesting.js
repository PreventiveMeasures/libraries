// oxfmt and oxc's parser, native, overflow their stack on text nested deep enough and end the process, which nothing
// can catch: oxfmt at 137 `@media` blocks one in another, 268 rules, 712 callbacks or 929 `a=>(`; the parser at some
// 3,000 callbacks. A file nested past these limits is given to neither. Of 110,000 published scripts, none nests its
// brackets past 304 (sql.js's asm.js), nor its nodes past 914; no JSON nests past 11, no style sheet past 9.
const MAX_BRACKETS = 400
const MAX_CSS_BRACKETS = 60
// What nests with no bracket, as `a => b => c` and `!!a` do, overflows oxfmt past 2,000 nodes. It holds more of some,
// which count for less (weight).
const MAX_NODES = 1200
const NODE = 32
const OPERATORS = new Set(['BinaryExpression', 'LogicalExpression'])

// A script's brackets, and what opens text whose brackets nest nothing: a comment, or a string, template or regex,
// which goes on to its end (ENDS). A `/` after a name, a number, a quote or a closing bracket divides.
const TOKEN = /[()[\]{}"'`]|\/\*[^]*?(?:\*\/|$)|\/\/.*|(?:(?<=\b(?:case|delete|do|else|in|instanceof|of|return|typeof|void|yield)\s*)|(?<![\p{ID_Continue}$.<)\]}"'`]\s*|\+\+\s*|--\s*))\//gu
// Each at a quote or `/` that closes it, an unclosed one's line's end but a template's, or `${`, but past an escape
// and a regex's `[...]`.
const ENDS = new Map([['"', /["\n]|\\(?:\r\n|[^])/gu], ["'", /['\n]|\\(?:\r\n|[^])/gu], ['`', /`|\$\{|\\[^]/gu], ['/', /[/\n]|\\.|\[(?:[^\\\]\n]|\\.)*\]?/gu]])

// Where the text `opened` ends, and with what; undefined where it doesn't.
function closing(text, opened, from) {
  const ends = ENDS.get(opened)
  ends.lastIndex = from
  let end = ends.exec(text)
  while (end !== null && /^[\\[]/u.test(end[0])) end = ends.exec(text)
  return end === null ? undefined : [end[0], ends.lastIndex]
}

// No proof against a script made to pass it: only parsing tells a regex from a division everywhere (`if (a) /"/`), so
// brackets may be taken for a string's; and `a => b => c` overflows the parser itself, past 6,000 links, before there
// is a tree to measure.
export function nestsDeep(text) {
  const open = []
  TOKEN.lastIndex = 0
  for (let match = TOKEN.exec(text); match !== null; match = TOKEN.exec(text)) {
    let [token] = match
    if (token === '(' || token === '[' || token === '{') open.push(token)
    // A template goes on past what it substitutes.
    else if ((token === ')' || token === ']' || token === '}') && open.pop() === '${') token = '`'
    if (ENDS.has(token)) {
      const end = closing(text, token, TOKEN.lastIndex)
      if (end === undefined) return false
      if (end[0] === '${') open.push(end[0])
      TOKEN.lastIndex = end[1]
    }
    if (open.length > MAX_BRACKETS) return true
  }
  return false
}

export function cssNestsDeep({ tokenTypes: types, tokenize }, text) {
  const brackets = new Set([types.Function, types.LeftParenthesis, types.LeftSquareBracket, types.LeftCurlyBracket, types.RightParenthesis, types.RightSquareBracket, types.RightCurlyBracket])
  let depth = 0, most = 0
  const count = (unit) => {
    if (unit === '(' || unit === '[' || unit === '{') most = Math.max(most, ++depth)
    else if (depth > 0 && (unit === ')' || unit === ']' || unit === '}')) depth--
  }
  tokenize(text, (type, start, end) => {
    if (brackets.has(type)) count(text[end - 1])
    // An unquoted `url(` is one token up to its `)`, whose brackets oxfmt reads.
    else if (type === types.Url || type === types.BadUrl) for (let i = start; i < end; i++) count(text[i])
  })
  return most > MAX_CSS_BRACKETS
}

// Of `NODE`: an operator's left side, as `a + b + c` nests, overflows oxfmt past 50,000; a member's object, as `a.b.c`
// does, past 8,000, the calls of a chain (`a.b().c()`) never; an `else if` past 4,000.
function weight(node, key) {
  switch (key) {
    case 'left': return OPERATORS.has(node.type) ? 1 : NODE
    case 'object': return 6
    case 'callee': return node.callee.type === 'MemberExpression' ? 1 : NODE
    case 'alternate': return node.type === 'IfStatement' ? 16 : NODE
    default: return NODE
  }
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
        depths.push(depth + weight(node, key))
      }
    }
  }
  return false
}
