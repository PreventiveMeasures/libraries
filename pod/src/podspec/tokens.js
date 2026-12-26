import { fail as refuse } from './parse.js'

const ESCAPES = { n: '\n', t: '\t', r: '\r', s: ' ', e: '\u001B', 0: '\0', a: '\u0007', b: '\b', f: '\f', v: '\v' }
const CLOSERS = { '(': ')', '[': ']', '{': '}', '<': '>' }
const PUNCTUATION = ['=>', '==', '!=', '&&', '&.', '||', '<<', '<=', '>=', '+=', '::', '=', ',', '.', '(', ')', '[', ']', '{', '}', '|', '+', '-', ';', ':', '!', '?', '<', '>']
const REFUSED = /^(?:===|=~|!~|-=|->|\|\|=|&&=|<<=|<=>|>>)/u
// What ends a value whatever is before it, so that a `:` after it begins no symbol.
const ENDED = new Set(['global', 'string', 'symbol', 'number', 'words', 'command', ')', ']', '}'])
// What needs a value after it, or a name, so that a line that ends with it goes on in the next.
const OPEN = new Set(['=>', '==', '!=', '&&', '&.', '||', '<<', '<=', '>=', '+=', '::', '=', ',', '.', '+', '-', ':', '!', '?', '<', '>'])

// Refused as the reader refuses, at the line `t` is on.
const fail = (t, what) => refuse(t, what, t)
const push = (t, type, value, extra) => t.tokens.push({ type, value, line: t.line, ...extra })
const lineEnd = (t) => (t.source.indexOf('\n', t.at) === -1 ? t.source.length : t.source.indexOf('\n', t.at))

function closing(source, from) {
  let depth = 0
  for (let at = from; at < source.length && source[at] !== '\n'; at++) {
    const char = source[at]
    if (char === '"' || char === "'") {
      at = source.indexOf(char, at + 1)
      if (at === -1) return -1
    } else if (char === '{') depth++
    else if (char === '}' && depth-- === 0) return at
  }
  return -1
}

// A double-quoted string's body, in parts: its text and the code of each interpolation.
function interpolated(t) {
  const parts = ['']
  const { source } = t
  for (; source[t.at] !== '"'; t.at++) {
    if (t.at >= source.length) fail(t, 'a string that does not end')
    if (source[t.at] === '\n') t.line++
    if (source[t.at] === '\\') {
      const next = source[++t.at]
      if (/[uxcMC1-9]/u.test(next) || (next === '0' && /[0-7]/u.test(source[t.at + 1] ?? ''))) fail(t, `the escape \`\\${next}\``)
      // A line that goes on in the next one, without its break.
      if (next === '\n') t.line++
      else parts[parts.length - 1] += ESCAPES[next] ?? next
    } else if (source[t.at] === '#' && source[t.at + 1] === '{') {
      const end = closing(source, t.at + 2)
      if (end === -1) fail(t, 'an interpolation that does not end, or of more than a line')
      parts.push({ code: source.slice(t.at + 2, end), line: t.line }, '')
      t.at = end
    } else if (source[t.at] === '#' && /[$@]/u.test(source[t.at + 1] ?? '')) fail(t, 'an interpolation of a variable')
    else parts[parts.length - 1] += source[t.at]
  }
  t.at++
  return parts.filter((part) => part !== '')
}

// A single-quoted string's body: as it is, but for `\'` and `\\`.
function single(t) {
  let text = ''
  const { source } = t
  for (; source[t.at] !== "'"; t.at++) {
    if (t.at >= source.length) fail(t, 'a string that does not end')
    if (source[t.at] === '\n') t.line++
    if (source[t.at] === '\\' && (source[t.at + 1] === "'" || source[t.at + 1] === '\\')) t.at++
    text += source[t.at]
  }
  t.at++
  return text === '' ? [] : [text]
}

// The bodies of the heredocs a line opened, each to the line of its name; a `<<~` one less its indentation.
function heredocs(t) {
  for (const { token, name, squiggly, raw } of t.pending.splice(0)) {
    const lines = []
    for (;;) {
      if (t.at >= t.source.length) fail(t, `a heredoc without its \`${name}\``)
      const end = lineEnd(t)
      const text = t.source.slice(t.at, end)
      t.at = Math.min(end + 1, t.source.length)
      t.line++
      if (text.trim() === name) break
      lines.push(text)
    }
    const indent = squiggly ? Math.min(...lines.filter((one) => one.trim() !== '').map((one) => /^[ \t]*/u.exec(one)[0].length)) : 0
    const body = lines.map((one) => `${one.slice(Number.isFinite(indent) ? indent : 0)}\n`).join('')
    if (!raw && /\\|#[{$@]/u.test(body)) fail(t, 'a heredoc with an escape or an interpolation')
    token.parts = body === '' ? [] : [body]
  }
}

// `%w(...)`.
function words(t, match) {
  if (match[1] !== 'w') fail(t, `a \`%${match[1]}\` literal`)
  const end = t.source.indexOf(CLOSERS[match[2]], t.at)
  if (end === -1) fail(t, 'a word list that does not end')
  const body = t.source.slice(t.at + match[0].length, end)
  if (/[\\([{<]/u.test(body)) fail(t, 'a word list with an escape or a bracket')
  push(t, 'words', body.split(/\s+/u).filter((word) => word !== ''))
  t.line += body.split('\n').length - 1
  t.at = end + 1
}

function literal(t, rest) {
  const last = t.tokens.at(-1)
  const symbols = last === undefined || !(last.label || ENDED.has(last.type))
  let match
  if ((match = /^<<([~-]?)(['"]?)([A-Za-z_]\w*)\2/u.exec(rest)) !== null && last?.type !== 'name') {
    push(t, 'string', undefined, { parts: [] })
    t.pending.push({ token: t.tokens.at(-1), name: match[3], squiggly: match[1] === '~', raw: match[2] === "'" })
    t.at += match[0].length
  } else if ((match = /^%([wWiIqQ]?)([([{<])/u.exec(rest)) !== null) words(t, match)
  else if (rest[0] === '"' || rest[0] === "'") {
    t.at++
    push(t, 'string', undefined, { parts: rest[0] === '"' ? interpolated(t) : single(t) })
  } else if (rest[0] === '`') {
    // A command is not read, but known for where it ends, so that a branch that does not hold is passed over.
    const end = t.source.indexOf('`', t.at + 1)
    if (end === -1) fail(t, 'a command that does not end')
    push(t, 'command', t.source.slice(t.at, end + 1))
    t.line += t.source.slice(t.at, end).split('\n').length - 1
    t.at = end + 1
  } else if (symbols && (match = /^:([A-Za-z_]\w*(?:[?!](?!=)|=(?![~>=]))?)(?!:)/u.exec(rest)) !== null) {
    push(t, 'symbol', match[1])
    t.at += match[0].length
  } else if (symbols && rest.startsWith(':"')) {
    t.at += 2
    const parts = interpolated(t)
    if (parts.some((part) => typeof part !== 'string')) fail(t, 'a symbol with an interpolation')
    push(t, 'symbol', parts.join(''))
  } else {
    const number = /^\d[\d_]*(\.\d+)?/u.exec(rest)
    if (number === null) return false
    if (number[1] !== undefined) fail(t, 'a number with a fraction')
    push(t, 'number', Number(number[0].replaceAll('_', '')))
    t.at += number[0].length
  }
  return true
}

// `source` is the podspec's text from its `line`. A string comes as `parts`, each text or `{ code }`, an
// interpolation to read; a heredoc's body is taken after its line; a name right before a `:` is a `label`.
export function tokenize(source, where, line = 1) {
  const t = { source, where, at: 0, line, tokens: [], pending: [] }
  while (t.at < source.length) {
    const char = source[t.at]
    const rest = source.slice(t.at)
    let match
    if (char === '\n') {
      // A line that begins with `.name` goes on with the one before it.
      if (!OPEN.has(t.tokens.at(-1)?.type) && (t.pending.length > 0 || !/^\n[ \t]*\.[A-Za-z_]/u.test(rest))) push(t, 'newline')
      t.at++
      t.line++
      heredocs(t)
    } else if (/[ \t\v\f\r]/u.test(char)) t.at++
    else if (char === '#') t.at = lineEnd(t)
    else if (char === '\\' && source[t.at + 1] === '\n') {
      t.at += 2
      t.line++
    } else if (literal(t, rest)) continue
    else if ((match = /^(\$?)([A-Za-z_]\w*(?:[?!](?![=~]))?)/u.exec(rest)) !== null) {
      push(t, match[1] === '' ? 'name' : 'global', match[2], { label: /^:(?!:)/u.test(rest.slice(match[0].length)) })
      t.at += match[0].length
    } else if (!REFUSED.test(rest) && (match = PUNCTUATION.find((one) => rest.startsWith(one))) !== undefined) {
      push(t, match)
      t.at += match.length
    } else fail(t, `\`${/^[^ \t\n\v\f\r]{1,12}/u.exec(rest)[0]}\``)
  }
  push(t, 'newline')
  heredocs(t)
  push(t, 'end of file')
  return t.tokens
}
