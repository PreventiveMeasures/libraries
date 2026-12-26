import { LockfileError, attempt, quote, raise } from './error.js'
import { hex } from './excerpt.js'

export const fail = (detail, number) => new LockfileError(`${detail} at line ${Math.max(number, 0) + 1}`)

// What none of yarn, Bundler and pnpm writes raw: controls, tabs among them, lone surrogates, a byte order
// mark, which would read as part of the first key, U+FFFE and U+FFFF, which js-yaml refuses, and U+2028 and
// U+2029, which end a line to a YAML 1.1 reader and some others, as a lone CR does to yarn.
export const UNWRITTEN = /[\p{Cc}\p{Cs}\uFEFF\uFFFE\uFFFF\u2028\u2029]/u

// npm and yarn 1 read all three anywhere, in a string too, as a conflict and merge both sides; yarn 4 the
// first alone.
const CONFLICT = ['<<<<<<<', '=======', '>>>>>>>']

export function checkConflict(text, tool, markers = CONFLICT) {
  if (markers.every((marker) => text.includes(marker))) {
    throw new LockfileError(`${tool} reads a file with ${markers.map((marker) => quote(marker)).join(', ')} in it as a merge conflict`)
  }
}

// What `tool` writes the file again with, as npm's json-parse-even-better-errors and Composer's
// JsonFile::detectIndenting find it.
export function jsonLayout(text, tool, layout = /^\{(\r?\n)([\t ]+)"/u) {
  const format = layout.exec(text)
  if (format === null) throw fail(`expected "{" alone on the first line and an indented key on the next, as ${tool} writes the file`, 0)
  return format.slice(1)
}

// `re` is sticky.
export function take(src, re) {
  re.lastIndex = src.pos
  const m = re.exec(src.text)
  if (m !== null) src.pos = re.lastIndex
  return m
}

export const rest = (line, pos) => (pos < line.length ? quote(line.slice(pos)) : 'the end of the line')

export const indentOf = (line) => /^ */u.exec(line)[0].length

// A line some 2^23 characters long runs V8's regex engine out of
// backtracking stack, which is a RangeError, so a line is held to well
// below that, as yaml/parse.js holds one: no tool writes one near it.
export const MAX_LINE = 2 ** 20

export const lines = (text, forbidden) => ({ text, forbidden, pos: 0, number: -1, line: undefined, crlf: undefined })

// Every line ends alike: a tool keeps the line ends of the file it rewrites,
// and git may check one out with CRLF throughout.
export function advance(src) {
  const { text, pos } = src
  src.line = undefined
  if (pos >= text.length) return
  let end = text.indexOf('\n', pos)
  if (end === -1) end = text.length
  src.pos = end + 1
  src.number++
  const crlf = end < text.length && text[end - 1] === '\r'
  const line = text.slice(pos, crlf ? end - 1 : end)
  if (line.length > MAX_LINE) throw fail(`a line longer than ${MAX_LINE} characters`, src.number)
  const char = src.forbidden.exec(line)?.[0]
  if (char !== undefined) throw fail(`${hex(char)} is not allowed`, src.number)
  if (end < text.length && crlf !== (src.crlf ??= crlf)) throw fail(`a ${crlf ? 'CRLF' : 'LF'} line end, after ${src.crlf ? 'CRLF' : 'LF'} ones`, src.number)
  src.line = line
}

// V8's message may show the text around the error, line breaks and bidi controls in it.
export const parseJson = (text, where) => attempt(() => JSON.parse(text), (error) => raise(`not JSON: ${quote(error.message)}`, where))

// The first line of `found` other than `written`, as `tool` writes the file. Text split after a last line end ends
// in '', the end of the file rather than a line.
export function unwritten(found, written, tool) {
  const ended = written.at(-1) === ''
  let line = 0
  while (line < written.length && found[line] === written[line]) line++
  if (ended && line === written.length) line--
  if (ended && line === found.length && line === written.length - 1) return fail(`expected a line end at the end of the file, as ${tool} writes it`, line - 1)
  const show = (item) => (item === undefined ? 'the end of the file' : item === '' ? 'a blank line' : quote(item))
  const expected = ended && line === written.length - 1 ? 'the end of the file' : show(written[line])
  return fail(`expected ${expected}, as ${tool} writes it, found ${show(found[line])}`, line)
}

export function checkWritten(text, written, tool) {
  if (text !== written) throw unwritten(text.split('\n'), written.split('\n'), tool)
}

// Without a backslash, the text is the value, as a line's controls and lone surrogates are refused before; with
// one, what UNWRITTEN holds is refused escaped too.
export function readJsonString(line, pos, number) {
  let end = pos + 1
  while (end < line.length && line[end] !== '"') end += line[end] === '\\' ? 2 : 1
  if (end >= line.length) throw fail('a string with no closing quote', number)
  const raw = line.slice(pos, ++end)
  if (!raw.includes('\\')) return [raw.slice(1, -1), end]
  const value = attempt(() => JSON.parse(raw), () => {
    throw fail(`${quote(raw)} is not a string as JSON writes it`, number)
  })
  if (JSON.stringify(value) !== raw) throw fail(`${quote(raw)} is not written as JSON writes ${quote(value)}`, number)
  const char = UNWRITTEN.exec(value)?.[0]
  if (char !== undefined) throw fail(`an escape for ${hex(char)}, which is not allowed`, number)
  return [value, end]
}
