// composer.lock as Composer writes it, and composer.json as json_decode reads it, by JSON.parse, which keeps a
// key given twice as the last in the first's place, as PHP does, but puts a key that reads as an integer first.

import { LockfileError, at, attempt, quote, raise } from '../error.js'
import { fail, jsonLayout } from '../lines.js'
import { isMapping } from '../shape.js'
import { fitsLong } from './php.js'

// json_decode's depth of 512, of which the value about them is one; nor does
// json_encode write deeper.
const DEPTH = 511

// Held to before JSON.parse with a reviver, which recurses, and overflows the stack some thousands deep.
function tooDeep(value, depth) {
  if (typeof value !== 'object' || value === null) return false
  return depth === DEPTH || Object.values(value).some((item) => tooDeep(item, depth + 1))
}

// What PHP reads as an integer, not a double.
const isLong = (source) => /^-?\d+$/u.test(source) && fitsLong(BigInt(source))

// The keys 0 to n, in order, which PHP writes as a list.
const isList = (keys) => keys.every((key, index) => key === String(index))

// A string as json_encode writes it, which JSON.stringify does too but for
// U+2028 and U+2029, which PHP escapes.
const phpString = (value) => JSON.stringify(value).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')

// As json_encode writes a double: the shortest digits that read back the same,
// as php_gcvt lays them out at a precision of 17, and no `.0` for a whole one.
export function phpFloat(value) {
  if (value === 0) return Object.is(value, -0) ? '-0' : '0'
  const sign = value < 0 ? '-' : ''
  const [mantissa, exponent] = Math.abs(value).toExponential().split('e')
  const digits = mantissa.replace('.', '')
  const point = Number(exponent) + 1
  if (point < -3 || point > 17) return `${sign}${digits[0]}.${digits.slice(1) || '0'}e${point > 0 ? '+' : '-'}${Math.abs(point - 1)}`
  if (point <= 0) return `${sign}0.${'0'.repeat(-point)}${digits}`
  if (digits.length <= point) return `${sign}${digits}${'0'.repeat(point - digits.length)}`
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`
}

const lone = (raw) => new LockfileError(`${quote(raw)} escapes a lone surrogate, which PHP does not read`)

// An integer, by its text, so that -0 is 0, is a number, or a bigint past what a number holds exactly, as
// TOML's are; an object a mapping with a null prototype, so a key is only ever a key.
function revive(key, value, { source }) {
  if (typeof value === 'string' && !value.isWellFormed()) throw lone(source)
  if (typeof value === 'number') {
    if (!isLong(source)) return Number.isFinite(value) ? value : raise(`${source} is past what PHP reads as a number`)
    const long = BigInt(source)
    return Number.isSafeInteger(Number(long)) ? Number(long) : long
  }
  if (!isMapping(value)) return value
  const record = Object.create(null)
  for (const [name, item] of Object.entries(value)) {
    if (!name.isWellFormed()) throw lone(JSON.stringify(name))
    record[name] = item
  }
  return record
}

function difference(text, written) {
  const lines = text.split('\n')
  const expected = written.split('\n')
  let line = 0
  while (lines[line] === expected[line]) line++
  if (line === expected.length - 1 && line === lines.length) return fail('expected a line end after the last "}"', line - 1)
  const found = line < lines.length ? quote(lines[line]) : 'the end of the file'
  return fail(`expected ${line < expected.length ? quote(expected[line]) : 'the end of the file'}, as Composer writes it, found ${found}`, line)
}

const CONFLICT = /^<<<<<<< /mu

// Read where Composer writes back what it decodes of the text as it is, in the indentation 2.6 and later keep.
export function readJson(text) {
  const conflict = CONFLICT.exec(text)
  if (conflict !== null) throw new LockfileError(`a merge conflict at line ${text.slice(0, conflict.index).split('\n').length}, which Composer reads as a lockfile of no content-hash where its sides differ in that alone`)
  const [eol, indent] = jsonLayout(text, 'Composer')
  const shallow = attempt(() => JSON.parse(text), (error) => raise(`not JSON: ${error.message}`))
  if (tooDeep(shallow, 0)) throw new LockfileError(`nested more than ${DEPTH} deep, which PHP does not read`)
  const value = JSON.parse(text, revive)
  const written = `${encodeJson(value, indent)}\n`.replaceAll('\n', eol)
  if (written !== text) throw difference(text, written)
  return value
}

// An object a Map, as the schema tells it from an array.
export function decodeJson(text, where) {
  const refused = (detail) => new LockfileError(`not JSON as PHP reads it: ${detail}`, where)
  const shallow = attempt(() => JSON.parse(text), (error) => {
    throw refused(error.message)
  })
  if (tooDeep(shallow, 0)) throw refused(`nested more than ${DEPTH} deep`)
  const value = JSON.parse(text, (key, item, { source }) => {
    if (typeof item === 'string' && !item.isWellFormed()) throw refused('a lone surrogate, which is not UTF-8')
    if (typeof item === 'number') return isLong(source) ? BigInt(source) : item
    if (!isMapping(item)) return item
    if (!Object.keys(item).every((name) => name.isWellFormed())) throw refused('a lone surrogate, which is not UTF-8')
    return new Map(Object.entries(item))
  })
  const infinite = findInfinite(value, where)
  if (infinite !== undefined) throw new LockfileError('a number past what a double holds, which Composer refuses of the file', infinite)
  return value
}

// PHP reads it as INF, which json_encode refuses, and with it Composer's schema
// check, which encodes the file.
function findInfinite(value, where) {
  if (typeof value === 'number') return Number.isFinite(value) ? undefined : where
  if (!(value instanceof Map) && !Array.isArray(value)) return undefined
  for (const [key, item] of value.entries()) {
    const infinite = findInfinite(item, Array.isArray(value) ? `${where}[${key}]` : at(where, key))
    if (infinite !== undefined) return infinite
  }
}

const unicode = (unit) => `\\u${unit.toString(16).padStart(4, '0')}`

function escapeUnicode(text) {
  let out = ''
  for (const char of text) {
    const code = char.codePointAt(0)
    if (code < 0x80) out += char
    else if (code < 0x1_00_00) out += unicode(code)
    else out += unicode(0xD8_00 + ((code - 0x1_00_00) >> 10)) + unicode(0xDC_00 + ((code - 0x1_00_00) & 0x3_FF))
  }
  return out
}

// json_encode of what PHP decodes as arrays: an empty one as `[]`, and one of the keys 0 to n as a list. With no
// flags; or with `indent`, as Composer writes a lockfile: pretty, slashes and Unicode unescaped, and an empty
// mapping in the top one as `{}`, as 2.8 and later write three.
export function encodeJson(value, indent, depth = 0) {
  if (value === null || typeof value === 'boolean') return String(value)
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'number') return phpFloat(value)
  if (typeof value === 'string') return indent === undefined ? escapeUnicode(JSON.stringify(value).replaceAll('/', '\\/')) : phpString(value)
  const entries = value instanceof Map ? [...value] : Object.entries(value)
  if (entries.length === 0) return indent !== undefined && depth === 1 && !Array.isArray(value) ? '{}' : '[]'
  const list = isList(entries.map(([key]) => key))
  const items = entries.map(([key, item]) => `${list ? '' : `${encodeJson(key, indent)}:${indent === undefined ? '' : ' '}`}${encodeJson(item, indent, depth + 1)}`)
  const [open, close] = list ? '[]' : '{}'
  if (indent === undefined) return `${open}${items.join(',')}${close}`
  const line = `\n${indent.repeat(depth + 1)}`
  return `${open}${line}${items.join(`,${line}`)}\n${indent.repeat(depth)}${close}`
}
