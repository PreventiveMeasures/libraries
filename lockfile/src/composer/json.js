// composer.lock as Composer writes it, and composer.json as json_decode reads it, by JSON.parse, which keeps a
// key given twice as the last in the first's place, as PHP does, but puts a key that reads as an integer first.

import { LockfileError, at, quote, raise } from '../error.js'
import { jsonLayout, parseJson, unwritten } from '../lines.js'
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

// JSON.parse and JSON.stringify put a key that reads as an integer first, where PHP keeps its place: a Map's keys
// go through them led by a lone surrogate. Outside a string, a quote starts one.
const TOKEN = /"(?:[^"\\]|\\.)*"(\s*:)?|[[{]|[\]}]/gu
const KEYED = '\uDFFF'

// The keys 0 to n, in order, which PHP writes as a list.
const isList = (entries) => entries.every(([key], index) => key === String(index))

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

const CONFLICT = /^<<<<<<< /mu

// Read where Composer writes back what it decodes of the text as it is, in the indentation 2.6 and later keep.
export function readJson(text) {
  const conflict = CONFLICT.exec(text)
  if (conflict !== null) throw new LockfileError(`a merge conflict at line ${text.slice(0, conflict.index).split('\n').length}, which Composer reads as a lockfile of no content-hash where its sides differ in that alone`)
  const [eol, indent] = jsonLayout(text, 'Composer')
  if (tooDeep(parseJson(text), 0)) throw new LockfileError(`nested more than ${DEPTH} deep, which PHP does not read`)
  const value = JSON.parse(text, revive)
  const written = `${encodeJson(value, indent)}\n`.replaceAll('\n', eol)
  if (written !== text) throw unwritten(text.split('\n'), written.split('\n'), 'Composer')
  return value
}

// An object a Map, as the schema tells it from an array.
export function decodeJson(text, where) {
  const refused = (detail) => new LockfileError(`not JSON as PHP reads it: ${detail}`, where)
  parseJson(text, where)
  // Every string, and the depth, held to here, where JSON.parse keeps no value of a key given again.
  let depth = 0
  const keyed = text.replaceAll(TOKEN, (token, colon) => {
    if (token === '[' || token === '{') {
      if (++depth > DEPTH) throw refused(`nested more than ${DEPTH} deep`)
    } else if (token === ']' || token === '}') depth--
    else if (!JSON.parse(colon === undefined ? token : token.slice(0, -colon.length)).isWellFormed()) throw refused('a lone surrogate, which is not UTF-8')
    return colon === undefined ? token : `"${KEYED}${token.slice(1)}`
  })
  const value = JSON.parse(keyed, (key, item, { source }) => {
    if (typeof item === 'number') return isLong(source) ? BigInt(source) : item
    return isMapping(item) ? new Map(Object.entries(item).map(([name, each]) => [name.slice(1), each])) : item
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

// Each UTF-16 unit escaped, as json_encode writes all but ASCII with no flags.
const escape = (char) => char.split('').map((unit) => `\\u${unit.codePointAt(0).toString(16).padStart(4, '0')}`).join('')

// json_encode of what PHP decodes as arrays: an empty one as `[]`, and one of the keys 0 to n as a list. With no
// flags; or with `indent`, as Composer writes a lockfile: pretty, slashes and Unicode unescaped, and an empty
// mapping in the top one as `{}`, as 2.8 and later write three. A Map's keys are written in its order.
export function encodeJson(value, indent) {
  const json = JSON.stringify(value, function replace(key, item) {
    if (typeof item === 'bigint') return JSON.rawJSON(String(item))
    if (typeof item === 'number') return JSON.rawJSON(phpFloat(item))
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return item
    const entries = item instanceof Map ? [...item] : Object.entries(item)
    if (entries.length === 0) return indent !== undefined && this === value ? {} : []
    if (isList(entries)) return entries.map(([, each]) => each)
    return item instanceof Map ? Object.fromEntries(entries.map(([name, each]) => [`${KEYED}${name}`, each])) : item
  }, indent === undefined ? undefined : ' ')
  // Only a string holds these, a slash or a lone surrogate, which only leads a Map's key; JSON.stringify writes at
  // most 10 characters of indentation. U+2028 and U+2029 are escaped first, as a line starts after them to `^`.
  if (indent !== undefined) return json.replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029').replaceAll(/^ +/gmu, (spaces) => indent.repeat(spaces.length))
  return json.replaceAll('"\\udfff', '"').replaceAll('/', '\\/').replaceAll(/[\u0080-\u{10FFFF}]/gu, escape)
}
