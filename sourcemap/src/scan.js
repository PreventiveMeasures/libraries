// The modules a source requests, read with no parser, so Flow, which oxc does not read, reads too: comments, strings,
// templates and regular expressions are passed by as a lexer passes them, and the shapes that request a module are
// matched on the tokens left. A quote in JSX text, taken for a string's start, ends with its line.

const SPACE = /\s+/uy
// JavaScript's line terminators, which end a line comment, a string, a
// regular expression.
const LINE_ENDS = '\n\r\u2028\u2029'
const LINE_END = new RegExp(`[${LINE_ENDS}]`, 'gu')
const LINE_BREAK = new RegExp(`[${LINE_ENDS}]`, 'u')
const WORD = /[[\w$\u0080-\uFFFF]--\s]+/vy
// JSX's, no regular expression `<` compares with.
const CLOSING_TAG = /(?<=<)\/[\w$.:\-\s\u0080-\uFFFF]*>/uy
// After these a `/` starts a regular expression, not a division; and
// after the `)` that closes the head of these, `if (a) /re/.test(b)`, and
// the `}` that closes a block, not an object.
const OPERATORS = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'default', 'extends', 'do', 'else', 'yield', 'await'])
const CONTROL = new Set(['if', 'while', 'for', 'with'])
// And after these, the end of their statement.
const ENDING = new Set(['break', 'continue', 'debugger'])
// A `{` after these opens an object, where an expression goes; after
// anything else (`)`, `=>`, a statement's end, `else`), a block.
const EXPRESSION_BEFORE = new Set(['(', '[', '${', ',', '...', '=', ':', '?', '!', '~', '+', '-', '*', '/', '%', '&', '|', '^', '<', '>'])

function opensObject(previous, lineBefore) {
  if (previous?.type !== 'word') return EXPRESSION_BEFORE.has(previous?.value)
  // A line's end after `return` or `yield` ends the statement there.
  if (lineBefore && ['return', 'yield'].includes(previous.value)) return false
  return OPERATORS.has(previous.value) && !['do', 'else'].includes(previous.value)
}

// `if (`, and `for await (`.
function opensHead(tokens) {
  const previous = tokens.at(-1)
  return previous?.type === 'word' && (CONTROL.has(previous.value) || (previous.value === 'await' && tokens.at(-2)?.value === 'for'))
}

function regexAllowed(previous) {
  if (!previous) return true
  if (previous.type === 'word') return OPERATORS.has(previous.value) || ENDING.has(previous.value) || previous.label === true
  if (previous.value === ')') return previous.control
  if (previous.value === '}') return !previous.object
  return previous.type === 'punctuator' && !['++', '--', ']', '.'].includes(previous.value)
}

function matchesAt(pattern, text, at) {
  pattern.lastIndex = at
  return pattern.test(text)
}

// An escaped line's end, `\r\n` too, continues a string.
const escapeLength = (text, at) => (text.startsWith('\r\n', at + 1) ? 3 : 2)

const ESCAPE = /\\(?:u\{([\da-f]+)\}|u([\da-f]{4})|x([\da-f]{2})|([0-3][0-7]{0,2}|[4-7][0-7]?)|(\r\n|[\n\r\u2028\u2029])|(.))/giu
const ESCAPES = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' }

// A literal's value, as the parser cooks it; sloppy code's octal escapes too.
function cooked(raw) {
  if (!raw.includes('\\')) return raw
  return raw.replace(ESCAPE, (_, braced, unicode, hex, octal, line, other) => {
    if (line !== undefined) return ''
    if (octal !== undefined) return String.fromCodePoint(Number.parseInt(octal, 8))
    const point = Number.parseInt(braced ?? unicode ?? hex, 16)
    if (!Number.isNaN(point)) return String.fromCodePoint(Math.min(point, 0x10ffff))
    return ESCAPES[other] ?? other
  })
}

function quoted(text, at) {
  const quote = text[at]
  let i = at + 1
  while (i < text.length && text[i] !== quote && !LINE_ENDS.includes(text[i])) i += text[i] === '\\' ? escapeLength(text, i) : 1
  return [text[i] === quote ? cooked(text.slice(at + 1, i)) : null, i + 1]
}

function regexEnd(text, at) {
  let i = at + 1
  let inClass = false
  while (i < text.length && !LINE_ENDS.includes(text[i]) && (inClass || text[i] !== '/')) {
    if (text[i] === '\\') {
      i++
    } else if (text[i] === '[') {
      inClass = true
    } else if (text[i] === ']') {
      inClass = false
    }
    i++
  }
  WORD.lastIndex = i + 1
  return WORD.test(text) ? WORD.lastIndex : i + 1
}

function templateEnd(text, at, braces) {
  for (let i = at; i < text.length; i++) {
    if (text[i] === '\\') i++
    else if (text[i] === '`') return i + 1
    else if (text[i] === '$' && text[i + 1] === '{') {
      braces.push('template')
      return i + 2
    }
  }
  return text.length
}

// A word's or a punctuator's text is its `value`; a string's is its `cooked`, null for one cut off or with something put
// in it, so that no comparison of a `value` takes the string `'}'` for a `}`. Nor has a property's name one, `x.of`,
// `this.#if`: it is no keyword, whatever it spells.
function lex(text) {
  const tokens = []
  const braces = []
  const parens = []
  let i = 0
  let lastEnd = 0
  while (i < text.length) {
    const count = tokens.length
    SPACE.lastIndex = i
    if (SPACE.test(text)) i = SPACE.lastIndex
    if (i >= text.length) break
    const c = text[i]
    const next = text[i + 1]
    WORD.lastIndex = i
    if (c === '/' && next === '/') {
      LINE_END.lastIndex = i + 2
      i = LINE_END.test(text) ? LINE_END.lastIndex - 1 : text.length
    } else if (c === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end < 0 ? text.length : end + 2
    } else if (c === '"' || c === "'") {
      const [value, end] = quoted(text, i)
      tokens.push({ type: 'string', cooked: value })
      i = end
    } else if (c === '`' || (c === '}' && braces.at(-1) === 'template')) {
      if (c === '}') braces.pop()
      const depth = braces.length
      const end = templateEnd(text, i + 1, braces)
      // A template with nothing put in it is the string it spells.
      const whole = c === '`' && braces.length === depth && text[end - 1] === '`'
      tokens.push({ type: 'string', cooked: whole ? cooked(text.slice(i + 1, end - 1)) : null })
      if (braces.length > depth) tokens.push({ type: 'punctuator', value: '${' })
      i = end
    } else if (c === '/' && regexAllowed(tokens.at(-1)) && !matchesAt(CLOSING_TAG, text, i)) {
      i = regexEnd(text, i)
      tokens.push({ type: 'regex' })
    } else if (WORD.test(text)) {
      const previous = tokens.at(-1)?.value
      // `break label`'s label, on its line, ends the statement as `break` does.
      const label = ENDING.has(previous) && !LINE_BREAK.test(text.slice(lastEnd, i))
      const word = text.slice(i, WORD.lastIndex)
      tokens.push(previous === '.' || previous === '#' ? { type: 'property', name: word } : { type: 'word', value: word, ...(label && { label }) })
      i = WORD.lastIndex
    } else {
      const lineBefore = LINE_BREAK.test(text.slice(lastEnd, i))
      if (c === '{') braces.push(opensObject(tokens.at(-1), lineBefore) ? 'object' : 'block')
      const closed = c === '}' ? braces.pop() : undefined
      if (c === '(') parens.push({ control: opensHead(tokens), at: tokens.length })
      const open = c === ')' ? parens.pop() : undefined
      if (open) tokens[open.at].close = tokens.length
      // `a++ / b`: a postfix update ends an operand; `=> {` opens a block; what `...` spreads is no property.
      const paired = ((c === '+' || c === '-') && next === c) || (c === '=' && next === '>')
      const value = text.startsWith('...', i) ? '...' : (paired ? c + next : c)
      // `{...a}` is an object, or in a JSX tag what the `/` of `/>` may follow.
      if (value === '...' && tokens.at(-1)?.value === '{') braces[braces.length - 1] = 'object'
      tokens.push({ type: 'punctuator', value, lineBefore, ...(c === ')' && { control: open?.control === true }), ...(c === '}' && { object: closed === 'object' }) })
      i += value.length
    }
    if (tokens.length > count) lastEnd = i
  }
  return tokens
}

const isString = (token) => token?.type === 'string' && token.cooked !== null
const TYPE_WORDS = new Set(['type', 'typeof'])

// `{ type A, typeof B }`: names a type erasure takes with the statement. A name is one token or, renamed, `a as b`,
// three, so `type` before one, `type A`, `type as as a`, makes them even; alone or renamed itself, `{ type }`,
// `{ type as t }`, it names a value.
function onlyTypes(tokens, open) {
  let start = open + 1
  for (let j = start; j < tokens.length; j++) {
    const { value } = tokens[j]
    if (value !== ',' && value !== '}') continue
    // Nothing between them: `{}`, or a trailing comma.
    if (j === start) return value === '}' && j > open + 1
    if (!TYPE_WORDS.has(tokens[start].value) || (j - start) % 2 !== 0) return false
    if (value === '}') return true
    start = j + 1
  }
  return false
}

// A clause's braces hold names, `import` and `export` too, and `from` follows them.
function fromOf(tokens, at) {
  for (let j = at; j < tokens.length; j++) {
    const { value } = tokens[j]
    if (value === '{') {
      while (j < tokens.length && tokens[j].value !== '}') j++
      return tokens[j + 1]?.value === 'from' && isString(tokens[j + 2]) ? tokens[j + 2].cooked : null
    }
    if (value === ';' || value === '}' || (j > at && (value === 'import' || value === 'export'))) return null
    if (value === 'from' && isString(tokens[j + 1])) return tokens[j + 1].cooked
  }
  return null
}

function declared(tokens, k) {
  const [keyword, next, after] = [tokens[k].value, tokens[k + 1], tokens[k + 2]]
  const kind = keyword === 'import' ? 'import' : 'export-from'
  if (keyword === 'import' && isString(next)) return { kind, specifier: next.cooked }
  // Before `, {`, or `from` and its string, it is a default import's own name.
  const named = after?.value === ',' || (after?.value === 'from' && isString(tokens[k + 3]))
  if (TYPE_WORDS.has(next?.value) && !named) return null
  if (next?.value === '{' && onlyTypes(tokens, k + 1)) return null
  // `export A from` and `export A, { b } from`, which React Native's Babel presets compile.
  if (keyword === 'export' && !['{', '*'].includes(next?.value) && !named) return null
  if (keyword === 'import' && next?.type !== 'word' && !['{', '*'].includes(next?.value)) return null
  const specifier = fromOf(tokens, k + 1)
  return specifier === null ? null : { kind, specifier }
}

// A method of that name, `require(id: string)` or `require(id) {`: no block follows a call on its line, but a class's.
function isMethod(tokens, k) {
  const type = tokens[k + 3]?.value === '?' ? tokens[k + 4] : tokens[k + 3]
  const body = tokens[tokens[k + 1].close + 1]
  return (tokens[k + 2]?.type === 'word' && type?.value === ':') || (body?.value === '{' && !body.lineBefore && tokens[k - 1]?.value !== 'extends')
}

// Null for a computed argument, as the parser reads it; undefined for a
// call with none.
function argumentOf(tokens, k) {
  const [argument, after] = [tokens[k + 2], tokens[k + 3]]
  if (argument?.value === ')' || isMethod(tokens, k)) return undefined
  return isString(argument) && [')', ','].includes(after?.value) ? argument.cooked : null
}

// Words after which a parenthesis holds a type: `x as (typeof import(...))`.
const TYPE_OPERATORS = new Set(['as', 'satisfies', 'extends', 'keyof', 'readonly'])

// Whether the `typeof` at `k`, whose import() closes at `close`, is the operator, not TypeScript's: compared, or after
// what only an expression follows. After what both may follow, `:`, `,`, `=>`, it is taken for a type.
function isOperator(tokens, k, close) {
  if (['=', '!'].includes(tokens[close + 1]?.value) && tokens[close + 2]?.value === '=') return true
  let at = k - 1
  while (tokens[at]?.value === '(') at--
  const [previous, earlier] = [tokens[at], tokens[at - 1]]
  if (at < k - 1 && ['word', 'property'].includes(previous?.type)) return !TYPE_OPERATORS.has(previous.value)
  if (previous?.type === 'word') return OPERATORS.has(previous.value) && previous.value !== 'extends'
  // `type A = ` and `<T = ` give a type, `a === ` and `const a = ` don't.
  if (previous?.value === '=') return ['=', '!'].includes(earlier?.value) || (earlier?.type === 'word' && !['type', '<', ','].includes(tokens[at - 2]?.value))
  if (['&', '|'].includes(previous?.value)) return earlier?.value === previous.value
  return [undefined, ';', '{', '}', ')', '!', '${'].includes(previous?.value)
}

// TypeScript's `typeof import(...)` and `import(...).B`; what is awaited, or
// reads what a promise has, is none, nor is a `default` read by mistake.
function isType(tokens, k) {
  const before = tokens[k - 1]?.value
  const { close } = tokens[k + 1]
  if (before === 'typeof') return !isOperator(tokens, k - 1, close)
  return before !== 'await' && tokens[close + 1]?.value === '.' && !['then', 'catch', 'finally', 'default'].includes(tokens[close + 2]?.name)
}

// Plain JavaScript, `lang` 'jsx' with no mark of Flow, has no types.
export function scanSpecifiers(text, callees = new Set(), lang = null) {
  const tokens = lex(text)
  const typed = lang !== 'jsx' || /@(?:no)?flow\b/u.test(text)
  const found = []
  for (const [k, token] of tokens.entries()) {
    if (token.type !== 'word' || tokens[k - 1]?.value === 'function') continue
    // TypeScript's `import type a = require(...)`, which type erasure takes.
    if (tokens[k - 1]?.value === '=' && tokens[k - 3]?.value === 'type' && tokens[k - 4]?.value === 'import') continue
    const called = tokens[k + 1]?.value === '('
    const specifier = called ? argumentOf(tokens, k) : undefined
    if ((token.value === 'require' || callees.has(token.value)) && specifier !== undefined) {
      found.push({ kind: 'require', specifier, ...(token.value !== 'require' && { callee: token.value }) })
    } else if (token.value === 'import' && called) {
      if (specifier !== undefined && !(typed && isType(tokens, k))) found.push({ kind: 'dynamic-import', specifier })
    } else if (token.value === 'import' || token.value === 'export') {
      const request = declared(tokens, k)
      if (request) found.push(request)
    }
  }
  return found
}
