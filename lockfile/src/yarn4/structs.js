// yarn 4's structUtils, for what a lockfile holds: descriptors (name@range), locators (name@reference), and the
// range grammar they share, `protocol:source#selector::params`.

import { LockfileError, attempt, quote } from '../error.js'

// parseDescriptor and parseLocator with `strict`: a name, then `@` and what
// follows. A scope may hold `@` to yarn, which no package name does.
const STRUCT = /^((?:@[^/]+?\/)?[^@/]+?)@(.+)$/u

// yarn's parseIdent takes a scope, `@` and up to `/`, then a name of no `@` or `/`. A linker makes a directory
// of it, so it is held, beside that, to what one may be named on every system: printable ASCII, none that
// Windows refuses in a file name, and no `.` first, which would make `..` or `.bin`; and no `,`, at which
// yarn splits a key.
const IDENT = /^(?:@(?!\.)[^\0- "*,/:<>?@\\|\u007F-\u{10FFFF}]+\/)?(?!\.)[^\0- "*,/:<>?@\\|\u007F-\u{10FFFF}]+$/u

export function checkIdent(name, where) {
  if (!IDENT.test(name)) throw new LockfileError(`${quote(name)} is not a package name yarn reads, or one a directory may have`, where)
  return name
}

const RANGE = /^([^#:]*:)?((?:(?!::)[^#])*)(?:#((?:(?!::).)*))?(?:::(.*))?$/u

export function splitStruct(text, where, noun) {
  const m = STRUCT.exec(text)
  if (m === null) throw new LockfileError(`${quote(text)} is not a ${noun}, name@range`, where)
  // yarn throws on the range it takes for none.
  if (m[2] === 'unknown') throw new LockfileError(`${quote(text)} is a ${noun} of the range "unknown", which yarn refuses`, where)
  return { name: checkIdent(m[1], where), range: m[2] }
}

const decode = (text, where) => attempt(() => decodeURIComponent(text), () => {
  throw new LockfileError(`${quote(text)} is not percent-encoded as yarn decodes it`, where)
})

// What Node's querystring.escape keeps as it is, which is encodeURIComponent's
// set too; yarn writes params with it.
const escape = (text) => encodeURIComponent(text)

export const stringifyParams = (params) => Object.entries(params).map(([key, value]) => `${escape(key)}=${escape(value)}`).join('&')

// querystring.parse reads a `+` as a space, and a key twice as a list: each is
// refused, as is anything querystring.stringify would not write.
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

// yarn's parseRange: the selector, and the source before a `#`, are
// percent-decoded; the params are a query string.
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
const encode = (text) => text.replaceAll('%', '%25').replaceAll(':', '%3A').replaceAll('#', '%23')

export function makeRange({ protocol, source, selector, params }) {
  const tail = params !== null && Object.keys(params).length > 0 ? `::${stringifyParams(params)}` : ''
  return `${protocol ?? ''}${source === null ? '' : `${encode(source)}#`}${encode(selector)}${tail}`
}

// What a resolver binds to the package that asks for it, as yarn's
// bindDescriptor, which leaves a range that has params already as it is.
export const bindRange = (range, parent) => (range.includes('::') ? range : `${range}::${stringifyParams({ locator: parent })}`)
