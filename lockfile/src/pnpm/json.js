// A lockfile of 13.0 as pnpm reads it (@pnpm/lockfile, json_document.rs):
// JSON, with the comma after a collection's last entry blanked, which pnpm
// writes at a line's end, where no string is.

import { attempt } from '../error.js'
import { hex } from '../excerpt.js'
import { UNWRITTEN } from '../lines.js'
import { YamlError } from '../yaml/error.js'

const MAX_DEPTH = 64
const UNWRITTEN_RAW = new RegExp(`[${UNWRITTEN.source}--[\t\n\r]]`, 'v')
// pnpm escapes controls alone so; any other, a lone surrogate or an escaped colon, is refused.
const ESCAPE = /\\u(?!00[01][\da-f])/iu
const TRAILING = /,(?=[\t ]*\r?\n[\t\n\r ]*[\]}])/gu

function colonsIn(text) {
  let count = 0
  for (let at = text.indexOf(':'); at !== -1; at = text.indexOf(':', at + 1)) count++
  return count
}

// Objects with a null prototype, so a key is only ever a key; `count` has
// the keys and the colons in strings.
function toRecords(value, depth, count) {
  if (typeof value === 'string') count.colons += colonsIn(value)
  if (typeof value !== 'object' || value === null) return value
  if (depth > MAX_DEPTH) throw new YamlError(`nested more than ${MAX_DEPTH} deep`)
  if (Array.isArray(value)) return value.map((item) => toRecords(item, depth + 1, count))
  const record = Object.create(null)
  for (const key of Object.keys(value)) {
    count.keys++
    count.colons += colonsIn(key)
    record[key] = toRecords(value[key], depth + 1, count)
  }
  return record
}

// `first` is the file's line the document starts on. A key given twice,
// which pnpm reads as its last, is refused: each colon not in a string
// follows a key, so the text has more of them than the value has keys.
export function parseLockfileJson(text, first = 0) {
  const lineOf = (pos) => first + (text.slice(0, pos).match(/\n/gu)?.length ?? 0)
  const char = UNWRITTEN_RAW.exec(text)?.[0]
  if (char !== undefined) throw new YamlError(`${hex(char)} is not allowed`, lineOf(text.indexOf(char)))
  if (ESCAPE.test(text)) throw new YamlError('an escape pnpm does not write', lineOf(text.search(ESCAPE)))
  const value = attempt(() => JSON.parse(text.replaceAll(TRAILING, ' ')), (error) => {
    const pos = /at position (\d+)/u.exec(error.message)?.[1]
    throw new YamlError(`not JSON: ${error.message.replace(/ in JSON at position .*| at position .*/su, '')}`, pos === undefined ? undefined : lineOf(Number(pos)))
  })
  const count = { keys: 0, colons: 0 }
  const records = toRecords(value, 0, count)
  if (colonsIn(text) - count.colons !== count.keys) throw new YamlError('a key given twice in one mapping, which pnpm reads as its last')
  return records
}
