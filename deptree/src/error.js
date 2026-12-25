import { ArchiveError } from '@preventive/archive/tar.js'

export class DeptreeError extends Error {
  constructor(detail, where, options) {
    super(where === undefined ? detail : `${where}: ${detail}`, options)
    this.name = 'DeptreeError'
    this.where = where
  }
}

export const refusalOf = (error, where) => (error instanceof DeptreeError ? error : new DeptreeError(error.message, where, { cause: error }))

// What `read` gives of a download, refused as `what` it is where the archive reader refuses it
export async function readable(what, where, read) {
  try {
    return await read()
  } catch (error) {
    if (error instanceof ArchiveError) throw new DeptreeError(`${what} cannot be read: ${error.message}`, where, { cause: error })
    throw error
  }
}

// Escaped so that a name cannot act on a terminal or reorder what is shown.
const UNSHOWN = /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu
export const escaped = (text) => text.replaceAll(UNSHOWN, (char) => `\\u${char.codePointAt(0).toString(16).padStart(4, '0')}`)

export function quote(text) {
  const cut = text.length > 200 ? `${text.slice(0, text.codePointAt(199) > 0xFFFF ? 199 : 200)}\u2026` : text
  return escaped(JSON.stringify(cut))
}

export function difference(a, b, [aSide, bSide], same = (x, y) => x === y) {
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const inA = Object.hasOwn(a, key)
    const inB = Object.hasOwn(b, key)
    if (inA && inB && same(a[key], b[key])) continue
    return `${quote(key)} is ${inA ? quote(a[key]) : 'nothing'} in ${aSide} and ${inB ? quote(b[key]) : 'nothing'} in ${bSide}`
  }
  return undefined
}
