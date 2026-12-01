// The analyzer stamps its JSON with these same ids.

import { encodeUtf8 } from './utf8.js'

// SRI-style, sha512 as a collision here would be an id collision too. `btoa` rather than `Uint8Array#toBase64`,
// still flagged in Node.
export async function computeFileHash(source) {
  const bytes = typeof source === 'string' ? encodeUtf8(source) : source
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-512', bytes))
  return `sha512-${btoa(String.fromCodePoint(...digest))}`
}

// Derived, not random, but v4-shaped, so a downstream tool takes it as an opaque id.
async function fingerprintToId(fingerprint) {
  const bytes = encodeUtf8(JSON.stringify(fingerprint))
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  const u = new Uint8Array(digest, 0, 16)
  // version 4: 0100xxxx
  u[6] = (u[6] & 0x0f) | 0x40
  // variant 1: 10xxxxxx
  u[8] = (u[8] & 0x3f) | 0x80
  const hex = Array.from(u, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

// The analyzer's id. JSON.stringify drops an undefined fileHash, so a finding without one keys off the pair.
export function findingId(severity, description, fileHash) {
  return fingerprintToId({ severity, description, fileHash })
}

// Null without `crypto.subtle` (some `file://` setups): the caller falls back to a session-local id, and those
// findings keep no triage.
export async function deriveFindingId(f) {
  if (typeof crypto?.subtle?.digest !== 'function') return null
  const fingerprint = fingerprintOf(f)
  try {
    return await fingerprintToId(fingerprint)
  } catch {
    return null
  }
}

// Key order is part of the id. The spec doesn't prescribe file and line, but they keep two unrelated findings off
// one id.
export function fingerprintOf(f) {
  if (f._idBasis) return f._idBasis
  const { severity, description } = f
  if (f.fileHash) return { severity, description, fileHash: f.fileHash }
  if (f.location) return { severity, description, location: f.location }
  return { severity, description, file: f.file, line: f.line }
}
