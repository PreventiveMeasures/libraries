import { utf8fromString, utf8toString } from '@exodus/bytes/utf8.js'
import { ArchiveError } from './error.js'

// Controls, line and paragraph separators, and bidi controls: each breaks or reorders a name as shown
const UNSAFE = /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u
const EACH_UNSAFE = new RegExp(UNSAFE, 'gu')

// Escaped, those JSON leaves raw too, so a name in a message cannot carry a terminal sequence or reorder
// what is shown, and cut short, not inside a surrogate pair, so a long one cannot flood it
export function quote(text) {
  const cut = text.length > 200 ? `${text.slice(0, text.codePointAt(199) > 0xffff ? 199 : 200)}\u2026` : text
  return JSON.stringify(cut).replaceAll(EACH_UNSAFE, (char) => `\\u${char.codePointAt(0).toString(16).padStart(4, '0')}`)
}

export const hasUnsafe = (text, backslash) => UNSAFE.test(text) || (backslash && text.includes('\\'))

// Every string from a caller passes here first: a lone surrogate has no UTF-8 to measure or write
export function checkString(value, what) {
  if (typeof value !== 'string') throw new ArchiveError(`${what} is not a string`)
  if (!value.isWellFormed()) throw new ArchiveError(`${what} is not well-formed Unicode`)
}

// A code unit is 1 to 3 bytes of UTF-8, so only text of max/3 to max units is encoded to be measured
export const tooLong = (text, max) => text.length > max || (text.length * 3 > max && utf8fromString(text).length > max)

export function decodeUtf8(raw, what, at) {
  try {
    return utf8toString(raw)
  } catch {
    throw new ArchiveError(`${what} is not valid UTF-8`, at)
  }
}
