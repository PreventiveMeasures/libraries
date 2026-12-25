// A mapping here is what the YAML parser hands back: an object with a null
// prototype, so a key is only ever a key.

import { LockfileError, at, quote } from './error.js'

const EMPTY = Object.freeze(Object.create(null))

export function kind(value) {
  if (value === undefined) return 'nothing'
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'a sequence'
  if (typeof value === 'object') return 'a mapping'
  if (typeof value === 'string') return `the string ${quote(value)}`
  return `the ${typeof value} ${String(value)}`
}

export function primitives(describe, isMapping, noun, key, list) {
  const refuse = (expected, value, where) => new LockfileError(`expected ${expected}, found ${describe(value)}`, where)
  const check = (test, expected) => (value, where) => {
    if (!test(value)) throw refuse(expected, value, where)
    return value
  }
  // A key not in `fields` is one this reader does not know the meaning of:
  // refused rather than dropped.
  const record = (value, where, fields, refused = {}) => {
    if (!isMapping(value)) throw refuse(noun, value, where)
    for (const name of fields === undefined ? [] : Object.keys(value)) {
      if (Object.hasOwn(refused, name)) throw new LockfileError(refused[name], at(where ?? '', name))
      if (!fields.includes(name)) throw new LockfileError(`unsupported ${key} ${quote(name)}`, where)
    }
    return value
  }
  const sequence = check(Array.isArray, list)
  return {
    refuse,
    record,
    entries: (value, where) => Object.entries(record(value, where)).map(([name, item]) => [name, item, at(where, name)]),
    sequence,
    arrayOf: (read) => (value, where) => sequence(value, where).map((item, index) => read(item, `${where}[${index}]`)),
    string: check((value) => typeof value === 'string', 'a string'),
    boolean: check((value) => typeof value === 'boolean', 'true or false'),
    count: check((value) => Number.isSafeInteger(value) && value >= 0, 'a non-negative integer'),
  }
}

export const isMapping = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
export const { refuse, record, entries, sequence, arrayOf, string, boolean, count } = primitives(kind, isMapping, 'a mapping', 'field', 'a sequence')

// A null is not left out: whatever reads it as a mapping refuses it.
export const orEmpty = (value) => (value === undefined ? EMPTY : value)

export const optional = (read) => (value, where) => (value === undefined ? undefined : read(value, where))

export const field = (holder, key, where, read) => (holder[key] === undefined ? undefined : read(holder[key], at(where, key)))

export function text(value, where) {
  if (string(value, where) === '') throw new LockfileError('expected a non-empty string', where)
  return value
}

export function texts(value, where, check = (item) => item) {
  return arrayOf((item, here) => check(text(item, here), here))(value, where)
}

export function mapping(value, where, read) {
  const map = Object.create(null)
  for (const [key, item, here] of entries(value, where)) map[key] = read(item, here, key)
  return map
}

export const textMap = (value, where, check = () => {}) => mapping(value, where, (item, here, key) => {
  check(key, here)
  return string(item, here)
})

// Written only where it is set.
export function flag(value, where) {
  if (value !== undefined && value !== true) throw refuse('true', value, where)
  return value === true
}

export const checkerOf = (read) => (is, what) => (value, where) => {
  const checked = read(value, where)
  if (!is(checked)) throw new LockfileError(`${quote(checked)} is not ${what}`, where)
  return checked
}

export const stringChecker = checkerOf(string)

export function repeated(items, id = (item) => item) {
  const seen = new Set()
  return items.find((item) => seen.size === seen.add(id(item)).size)
}

export function checkOptions(options, names) {
  if (!isMapping(options)) throw new TypeError('expected an options object')
  const unknown = Object.keys(options).find((key) => !names.includes(key))
  if (unknown !== undefined) throw new TypeError(`unknown option ${quote(unknown)}, of ${names.join(', ')}`)
  return options
}

export function checkSemver({ checkVersions = true, semver }, functions) {
  if (typeof checkVersions !== 'boolean') throw new TypeError('checkVersions: expected a boolean')
  if (semver !== undefined && !functions.every((name) => typeof semver?.[name] === 'function')) {
    throw new TypeError(`semver: expected the semver package, with ${functions.join(', ')}`)
  }
  if (checkVersions && semver === undefined) throw new TypeError('checkVersions needs semver: pass it as semver, or set checkVersions to false')
  return checkVersions
}
