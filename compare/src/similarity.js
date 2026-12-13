// git's rename score (diffcore-delta.c, estimate_similarity in diffcore-rename.c,
// git >= 2.44), bit for bit since it decides which renames git finds.

export const MAX_SCORE = 60000

const HASHBASE = 107927

// git's binary test, used here only to decide whether a CR before an LF counts.
const looksBinary = (data) => data.subarray(0, 8000).includes(0)

const spanHash = (accum1, accum2) => ((accum1 + Math.imul(accum2, 0x61)) >>> 0) % HASHBASE

// git ends a span after LF; for code minified onto a line or a few (chunks.js),
// punctuation too, so that an edit shifts no span past it.
const endingAfter = (chars) => Uint8Array.from({ length: 256 }, (_, c) => Number(c === 0x0A || chars.includes(String.fromCodePoint(c))))
const LINES = endingAfter('')
export const PUNCTUATION = endingAfter(',;={}')

// Sorted by hash, as git keeps them, so two files compare in one walk down both.
export function spanCounts(data, ends = LINES) {
  const text = !looksBinary(data)
  const counts = new Map()
  const add = (hash, n) => counts.set(hash, (counts.get(hash) ?? 0) + n)
  let accum1 = 0, accum2 = 0, n = 0
  for (let i = 0; i < data.length; i++) {
    const c = data[i]
    if (text && c === 0x0D && data[i + 1] === 0x0A) continue
    const old1 = accum1
    accum1 = (((accum1 << 7) ^ (accum2 >>> 25)) + c) >>> 0
    accum2 = ((accum2 << 7) ^ (old1 >>> 25)) >>> 0
    if (++n < 64 && ends[c] === 0) continue
    add(spanHash(accum1, accum2), n)
    n = 0
    accum1 = 0
    accum2 = 0
  }
  if (n > 0) add(spanHash(accum1, accum2), n)
  const hashes = Uint32Array.from(counts.keys()).sort()
  return { hashes, bytes: Float64Array.from(hashes, (hash) => counts.get(hash)), total: counts.values().reduce((sum, bytes) => sum + bytes, 0) }
}

function copiedBytes(a, b) {
  let copied = 0
  for (let i = 0, j = 0; i < a.hashes.length && j < b.hashes.length;) {
    if (a.hashes[i] < b.hashes[j]) i++
    else if (a.hashes[i] > b.hashes[j]) j++
    else copied += Math.min(a.bytes[i++], b.bytes[j++])
  }
  return copied
}

// The bytes copied, or 0 once they cannot reach `least`, which is bytes times MAX_SCORE: a score times the size it is
// of (the larger file's, a copy's own).
export function copiedReaching(a, b, least) {
  let copied = 0, restA = a.total, restB = b.total
  for (let i = 0, j = 0; i < a.hashes.length && j < b.hashes.length;) {
    if (a.hashes[i] < b.hashes[j]) restA -= a.bytes[i++]
    else if (a.hashes[i] > b.hashes[j]) restB -= b.bytes[j++]
    else {
      copied += Math.min(a.bytes[i], b.bytes[j])
      restA -= a.bytes[i++]
      restB -= b.bytes[j++]
    }
    if ((copied + Math.min(restA, restB)) * MAX_SCORE < least) return 0
  }
  return copied
}

// git's -B at its default scores (diffcore-break.c should_break): a pair under 400 bytes is never broken, and one
// whose old side lost 60% of its bytes (the merge score) is a rewrite that stays broken, its old content free to have
// moved, a break below it merged back.
const BREAK_SIZE = 400
const MERGE_SCORE = 36000

// Whether a file changed in place, `src` to `dst`, is such a rewrite.
export function rewritten(src, dst) {
  if (src.length === 0 || Math.max(src.length, dst.length) < BREAK_SIZE) return false
  const copied = Math.min(copiedBytes(spanCounts(src), spanCounts(dst)), src.length)
  return Math.trunc((src.length - copied) * MAX_SCORE / src.length) >= MERGE_SCORE
}

// Bytes, null for a link. `counts` gives a file's span counts, cached: one file meets many. `early` is not for
// git's passes, whose candidates below `minimum` break ties by their scores.
export function similarity(src, dst, minimum, counts, early = false) {
  if (src === null || dst === null || dst.length === 0) return 0
  const delta = Math.abs(src.length - dst.length), max = Math.max(src.length, dst.length)
  if (max * (MAX_SCORE - minimum) < delta * MAX_SCORE) return 0
  const a = counts(src), b = counts(dst)
  const copied = early ? copiedReaching(a, b, minimum * max) : copiedBytes(a, b)
  return Math.trunc(copied * MAX_SCORE / max)
}
