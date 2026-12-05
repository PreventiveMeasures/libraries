// yarn 4's structUtils: descriptors (name@range), locators (name@reference) and their range grammar,
// `protocol:source#selector::params`.

import { LockfileError, attempt, quote } from '../error.js'
import { checker } from '../names.js'
import { mapping } from '../shape.js'

// parseDescriptor and parseLocator, strict. A scope may hold `@` to yarn, which no package name does.
const STRUCT = /^((?:@[^/]+?\/)?[^@/]+?)@(.+)$/u

// yarn's parseIdent, held to names a linker can make a directory of anywhere: printable ASCII, none that
// Windows refuses, no `.` first (`..`, `.bin`), and no `,`, where yarn splits a key.
const IDENT = /^(?:@(?!\.)[^\0- "*,/:<>?@\\|\u007F-\u{10FFFF}]+\/)?(?!\.)[^\0- "*,/:<>?@\\|\u007F-\u{10FFFF}]+$/u

export const checkIdent = checker((name) => IDENT.test(name), 'a package name yarn reads, or one a directory may have')

// A mapping keyed by package name, each value read with its name.
export const byIdent = (read) => (value, where) => mapping(value, where, (item, here, name) => read(item, here, checkIdent(name, here)))

const RANGE = /^([^#:]*:)?((?:(?!::)[^#])*)(?:#((?:(?!::).)*))?(?:::(.*))?$/u

// Unchecked; undefined where the text is not name@range.
export function matchStruct(text) {
  const m = STRUCT.exec(text)
  return m === null ? undefined : { name: m[1], range: m[2] }
}

// yarn takes `unknown` for no range, and throws.
export function checkStruct(struct, text, where, noun) {
  if (struct.range === 'unknown') throw new LockfileError(`${quote(text)} is a ${noun} of the range "unknown", which yarn refuses`, where)
  checkIdent(struct.name, where)
  return struct
}

export function splitStruct(text, where, noun) {
  const struct = matchStruct(text)
  if (struct === undefined) throw new LockfileError(`${quote(text)} is not a ${noun}, name@range`, where)
  return checkStruct(struct, text, where, noun)
}

const decode = (text, where) => attempt(() => decodeURIComponent(text), () => {
  throw new LockfileError(`${quote(text)} is not percent-encoded as yarn decodes it`, where)
})

// yarn writes params with Node's querystring.escape, which keeps what encodeURIComponent keeps.
const stringifyParams = (params) => Object.entries(params).map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&')

// querystring.parse reads `+` as a space and a repeated key as a list, so only what
// querystring.stringify writes is taken.
export function readParams(text, where) {
  const params = Object.create(null)
  for (const pair of text.split('&')) {
    const eq = pair.indexOf('=')
    const key = decode(eq === -1 ? pair : pair.slice(0, eq), where)
    if (key in params) throw new LockfileError(`${quote(key)} is a param twice, which yarn reads as a list`, where)
    params[key] = decode(eq === -1 ? '' : pair.slice(eq + 1), where)
  }
  if (stringifyParams(params) !== text) throw new LockfileError(`${quote(text)} is not params as yarn writes them`, where)
  return params
}

// yarn's parseRange: the selector, and a source before `#`, are percent-decoded; params are a query string.
export function parseRange(range, where) {
  const m = RANGE.exec(range)
  if (m === null) throw new LockfileError(`${quote(range)} is not a range yarn reads`, where)
  const [, protocol = null, first, second, params] = m
  return {
    protocol,
    source: second === undefined ? null : decode(first, where),
    selector: decode(second ?? first, where),
    params: params === undefined ? null : readParams(params, where),
  }
}

// yarn's makeRange encodes `%`, `:` and `#` in the source and the selector.
export const encode = (text) => text.replaceAll('%', '%25').replaceAll(':', '%3A').replaceAll('#', '%23')

// yarn's bindDescriptor, which leaves a range that already has params as it is.
export const bindRange = (range, parent) => (range.includes('::') ? range : `${range}::${stringifyParams({ locator: parent })}`)
