// foundry.lock as forge's serde_json pretty printer writes it, which is JSON.stringify(value, null, 2), but for line
// ends an editor adds after the last `}`. Keys in any order, as forge 1.3.0 and 1.3.1 write a hash map's, but for
// integer-like ones, which JSON.parse puts first; a key given twice, which JSON.parse reads as the last, is refused.

import { LockfileError, attempt, quote, raise } from '../error.js'
import { advance, fail, lines } from '../lines.js'

// A control, which serde_json escapes below U+0020 and no path or name has
// above; a lone surrogate, not UTF-8; and a byte order mark, which forge does
// not read at the start, and which is unseen anywhere else.
const FORBIDDEN = /[\p{Cc}\p{Cs}\uFEFF]/u

// Past a tag's name, deeper than forge nests anything; refused before JSON.stringify recurses into it.
const DEPTH = 3

// Objects as records with a null prototype. `walk.line` follows the line JSON.stringify(value, null, 2) puts each
// value on, so as to name the first key or string that escapes a lone surrogate.
function toRecords(value, depth, walk) {
  if (typeof value === 'string' && !value.isWellFormed()) walk.lone ??= [value, walk.line]
  if (typeof value !== 'object' || value === null) return value
  if (depth > DEPTH) throw new LockfileError(`nested more than ${DEPTH} deep, as forge writes nothing`)
  const array = Array.isArray(value)
  const record = array ? [] : Object.create(null)
  const keys = Object.keys(value)
  for (const key of keys) {
    walk.line++
    if (!array && !key.isWellFormed()) walk.lone ??= [key, walk.line]
    record[key] = toRecords(value[key], depth + 1, walk)
  }
  if (keys.length > 0) walk.line++
  return record
}

// JSON.parse read the text, so it is no line prefix of its own rendering.
function compare(found, written) {
  const line = written.findIndex((item, index) => item !== found[index])
  if (line !== -1) throw fail(`expected ${quote(written[line])}, as forge writes it, found ${quote(found[line])}`, line)
  for (let extra = written.length; extra < found.length; extra++) {
    if (found[extra] !== '') throw fail(`expected the end of the file after the last "}", found ${quote(found[extra])}`, extra)
  }
}

export function readJson(text) {
  const src = lines(text, FORBIDDEN)
  advance(src)
  if (src.line !== '{' && src.line !== '{}') throw fail(`expected "{", or "{}" for no dependencies, found ${src.line === undefined ? 'nothing' : quote(src.line)}`, src.number)
  const found = []
  for (; src.line !== undefined; advance(src)) found.push(src.line)
  // V8's message may show the text around the error, line breaks and bidi controls in it.
  const value = attempt(() => JSON.parse(text), (error) => raise(`not JSON: ${quote(error.message)}`))
  const walk = { line: 0, lone: undefined }
  const records = toRecords(value, 0, walk)
  compare(found, JSON.stringify(value, null, 2).split('\n'))
  if (walk.lone !== undefined) throw fail(`${quote(JSON.stringify(walk.lone[0]))} escapes a lone surrogate, which forge does not read`, walk.lone[1])
  return records
}
