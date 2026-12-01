import { LockfileError, quote } from '../error.js'
import { checkerOf, primitives } from '../shape.js'
import { TomlDateTime } from './datetime.js'
import { TomlFloat } from './number.js'
import { isTable } from './value.js'

export function kind(value) {
  if (value === undefined) return 'nothing'
  if (Array.isArray(value)) return 'an array'
  if (value instanceof TomlFloat) return `the float ${value.text}`
  if (value instanceof TomlDateTime) return `the date-time ${value.text}`
  if (typeof value === 'object') return 'a table'
  if (typeof value === 'string') return `the string ${quote(value)}`
  return `the ${typeof value === 'boolean' ? 'boolean' : 'integer'} ${String(value)}`
}

export const { refuse, record: table, entries, sequence: array, string, boolean, count: size } = primitives(kind, isTable, 'a table', 'key', 'an array')

// As a tool writes one given to it: nothing in it that is not shown, or that reorders what is.
export function text(value, where) {
  if (string(value, where) === '' || /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(value)) throw new LockfileError(`${quote(value)} is empty, or has a control character in it`, where)
  return value
}

export const checker = checkerOf(string)

export const arrayOf = (read) => (value, where) => array(value, where).map((item, index) => read(item, `${where}[${index}]`))

export const stringsOf = (check = string) => arrayOf((item, here) => check(string(item, here), here))
export const strings = (value, where, check) => stringsOf(check)(value, where)

export function tableOf(value, where, checkKey, read) {
  const map = Object.create(null)
  if (value !== undefined) for (const [key, item, here] of entries(value, where)) map[checkKey(key, here)] = read(item, here, key)
  return map
}

export function oneOf(value, keys, where) {
  const found = keys.filter((key) => value[key] !== undefined)
  if (found.length !== 1) throw new LockfileError(`expected one of ${keys.join(', ')}, found ${found.length === 0 ? 'none' : found.join(' and ')}`, where)
  return found[0]
}

export function checkListedOnce(packages, idOf, shown) {
  const seen = new Map()
  for (const [index, pkg] of packages.entries()) {
    const id = idOf(pkg)
    if (seen.has(id)) throw new LockfileError(`${quote(shown(pkg))} is listed twice, first as package[${seen.get(id)}]`, `package[${index}]`)
    seen.set(id, index)
  }
  return seen
}
