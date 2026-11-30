// Finding ids, stamped by the analyzer on its JSON and filled in by the viewer where a finding has none, through
// `crypto.subtle` (modern Node and secure browser contexts). The same source gives a finding the same id; an edit
// to its description or its source changes it.

import { encodeUtf8 } from './utf8.js'

// The file-content hash of the JSON output, SRI-style: sha512, since a collision here would be an id collision too,
// in padded base64. `btoa` rather than `Uint8Array#toBase64`, still flagged in Node.
export async function computeFileHash(source) {
  const bytes = typeof source === 'string' ? encodeUtf8(source) : source
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-512', bytes))
  return `sha512-${btoa(String.fromCodePoint(...digest))}`
}

// A fingerprint hashed into a v4-shaped UUID: derived, not random, but
// the shape lets a downstream tool treat it as an opaque id.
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

// The id of the (severity, description, fileHash) triple the analyzer emits. JSON.stringify drops an undefined
// fileHash, so a finding without one keys off the pair.
export function findingId(severity, description, fileHash) {
  return fingerprintToId({ severity, description, fileHash })
}

// The id of a finding's fingerprint, or null without `crypto.subtle` (some `file://` setups), where the caller
// falls back to a session-local id and those findings keep no triage.
export async function deriveFindingId(f) {
  if (typeof crypto?.subtle?.digest !== 'function') return null
  const fingerprint = fingerprintOf(f)
  try {
    return await fingerprintToId(fingerprint)
  } catch {
    return null
  }
}

// What gets hashed: a parser's frozen `_idBasis` as it is (parse-md-id.js), else severity and description (key
// order is part of the id) with the fileHash, the location (a markdown import's url) or, last, file and line, which
// the spec doesn't prescribe but which keeps two unrelated findings off one id.
export function fingerprintOf(f) {
  if (f._idBasis) return f._idBasis
  const { severity, description } = f
  if (f.fileHash) return { severity, description, fileHash: f.fileHash }
  if (f.location) return { severity, description, location: f.location }
  return { severity, description, file: f.file, line: f.line }
}
