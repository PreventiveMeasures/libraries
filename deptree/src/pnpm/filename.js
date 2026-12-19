// A snapshot's directory under node_modules/.pnpm, as @pnpm/dependency-path's depPathToFilename spells it.

import { packageKeyOf } from '@preventive/lockfile/pnpm.js'
import { compareVersions, major as majorOf } from '@preventive/upstream/semver.js'
import { quote } from '../error.js'
import { sha256Hex } from '../hash.js'

const encoder = new TextEncoder()

// pnpm 12 cuts by bytes, back to where a character starts.
function cut(filename, length, major) {
  if (major < 12) return filename.slice(0, length)
  return filename.slice(0, encoder.encodeInto(filename, new Uint8Array(length)).read)
}

// From which version pnpm's has_ambiguous_escape follows each of its rules, by major.
const ESCAPES = { 11: ['11.28.5'], 12: ['12.10.0', '12.24.0', '12.25.0'] }

// From which version pnpm escapes a trailing dot or space, by major.
const TRAILING = { 11: '11.28.0', 12: '12.7.0' }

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

// The rules of each pnpm version asked for, worked out once rather than for
// every key of a lockfile.
const RULES = new Map()
function rulesOf(pnpm) {
  if (!RULES.has(pnpm)) {
    const major = majorOf(pnpm)
    const rule = (ESCAPES[major] ?? []).filter((version) => compareVersions(pnpm, version) >= 0).length
    const escapesTrailing = TRAILING[major] !== undefined && compareVersions(pnpm, TRAILING[major]) >= 0
    RULES.set(pnpm, { major, rule, escapesTrailing })
  }
  return RULES.get(pnpm)
}

export async function depPathToFilename(depPath, maxLength, pnpm = '10.0.0') {
  const { major, rule, escapesTrailing } = rulesOf(pnpm)
  let filename = depPath.replace(/[\\/:*?"<>|#]/gu, '+')
  if (filename.includes('(')) filename = filename.replace(/\)$/u, '').replace(/\)\(|\(|\)/gu, '_')
  const hashed = filename
  const ambiguous = isAmbiguous(depPath, filename, rule)
  const trailing = escapesTrailing ? /[. ]*$/u.exec(filename)[0].length : 0
  if (trailing > 0) filename = `${filename.slice(0, -trailing)}${'+'.repeat(trailing)}`
  const length = major >= 12 ? encoder.encode(filename).length : filename.length
  const lower = major >= 12 ? filename.replace(/[A-Z]+/gu, (capitals) => capitals.toLowerCase()) : filename.toLowerCase()
  if (!ambiguous && trailing === 0 && length <= maxLength && filename === lower) return filename
  // By pnpm's createShortHash, of the key where its escape is ambiguous.
  const hash = `_${(await sha256Hex(ambiguous ? depPath : hashed, quote(depPath))).slice(0, 32)}`
  return `${cut(filename, Math.max(maxLength - hash.length, 0), major)}${hash}`
}
