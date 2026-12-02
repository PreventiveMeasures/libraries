// A snapshot's directory under node_modules/.pnpm, as @pnpm/dependency-path's depPathToFilename spells it.

import { packageKeyOf } from '@preventive/lockfile/pnpm.js'
import { compareVersions } from '@preventive/upstream/semver.js'
import { quote } from '../error.js'
import { sha256Hex } from '../hash.js'

const encoder = new TextEncoder()

// pnpm 12 cuts by bytes, back to where a character starts.
function cut(filename, length, major) {
  if (major < 12) return filename.slice(0, length)
  return filename.slice(0, encoder.encodeInto(filename, new Uint8Array(length)).read)
}

// What pnpm escapes: trailing dots and spaces from 11.28.0 and 12.7.0; by has_ambiguous_escape, rule 1 from
// 11.28.5 and 12.10.0, 2 from 12.24.0, 3 from 12.25.0, none before.
function escapesOf(pnpm, major) {
  const since = (version) => compareVersions(pnpm, version) >= 0
  if (major === 11) return { trailing: since('11.28.0'), rule: since('11.28.5') ? 1 : 0 }
  if (major < 12) return { trailing: false, rule: 0 }
  return { trailing: since('12.7.0'), rule: since('12.25.0') ? 3 : since('12.24.0') ? 2 : since('12.10.0') ? 1 : 0 }
}

// pnpm's has_ambiguous_escape: whether escaping a key's source may name two keys alike. A version of a named
// registry, which it leaves out, the lockfile reader refuses.
function isAmbiguous(depPath, filename, rule) {
  if (rule === 0) return false
  const id = rule >= 2 ? packageKeyOf(depPath) : depPath.split('(', 1)[0]
  const at = id.indexOf('@', 1)
  const colon = at === -1 ? -1 : id.indexOf(':', at + 1)
  if (colon === -1) return false
  const location = id.slice(colon + 1)
  const local = id.startsWith('file:', at + 1)
  if (rule >= 3 && (/_[\da-f]{32}$/u.test(filename) || /[()]/u.test(location) || (id !== depPath && !local))) return true
  if (rule === 2 && local && /[()]/u.test(location)) return true
  return /[+\\:*?"<>|#]/u.test(location.replace(/^\/\//u, ''))
}

export async function depPathToFilename(depPath, maxLength, pnpm = '10.0.0') {
  const major = Number.parseInt(pnpm, 10)
  let filename = depPath.replace(/[\\/:*?"<>|#]/gu, '+')
  if (filename.includes('(')) filename = filename.replace(/\)$/u, '').replace(/\)\(|\(|\)/gu, '_')
  const hashed = filename
  const escapes = escapesOf(pnpm, major)
  const ambiguous = isAmbiguous(depPath, filename, escapes.rule)
  const trailing = escapes.trailing ? /[. ]*$/u.exec(filename)[0].length : 0
  if (trailing > 0) filename = `${filename.slice(0, -trailing)}${'+'.repeat(trailing)}`
  const length = major >= 12 ? encoder.encode(filename).length : filename.length
  const lower = major >= 12 ? filename.replace(/[A-Z]+/gu, (capitals) => capitals.toLowerCase()) : filename.toLowerCase()
  if (!ambiguous && trailing === 0 && length <= maxLength && filename === lower) return filename
  // By pnpm's createShortHash, of the key where its escape is ambiguous.
  const hash = `_${(await sha256Hex(ambiguous ? depPath : hashed, quote(depPath))).slice(0, 32)}`
  return `${cut(filename, Math.max(maxLength - hash.length, 0), major)}${hash}`
}
