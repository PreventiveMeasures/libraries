import { FNV_OFFSET, FNV_PRIME, hashSeed, random } from './random.js'

// Copies are grouped before anything is compacted, as each would be paid for and take a seat on every
// page. MinHash and banded LSH after Broder 1997 and Leskovec et al., "Mining of Massive Datasets", ch. 3.

// A copy that differs by a comma is a copy. The marks after a letter are part of the word, as Hindi and Thai
// write vowels and tones with them, and NFD text every accent. Thai, Lao, Khmer and Burmese put no space
// between words, so there a word ends after its marks too: with a whole clause for a word, one change would
// leave a copy little in common.
const WORD = /[\p{L}\p{N}][\p{L}\p{N}[\p{M}--[\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]]]*\p{M}*/gv

// Marks that tell no two texts apart: the dot toLowerCase() leaves on a Turkish capital I, and an emoji's
// variation selector
const UNTOLD = /(?<=i)\u0307|\p{Variation_Selector}/gu

// A text with no word at all is read as its symbols: a thumbs up is no copy of a thumbs down
export function words(text) {
  const folded = text.toLowerCase().replace(UNTOLD, '')
  return folded.match(WORD) ?? folded.match(/\S+/gu) ?? []
}

// Sorted and distinct in a typed array, as sixteen million shingles fit in four bytes each where a Set
// each would not, and two sorted sets' Jaccard is one merge pass
export function shingles(list, k) {
  if (list.length === 0) return new Uint32Array(0)
  const wordHashes = Uint32Array.from(list, hashSeed)
  const span = Math.min(k, list.length)
  const count = list.length - span + 1
  const hashed = new Uint32Array(count)
  for (let i = 0; i < count; i++) {
    let h = FNV_OFFSET
    for (let j = 0; j < span; j++) h = Math.imul(h ^ wordHashes[i + j], FNV_PRIME)
    hashed[i] = h >>> 0
  }
  hashed.sort()
  return hashed.filter((h, i) => i === 0 || h !== hashed[i - 1])
}

// `a` and `b` sorted and distinct; two empty sets count as identical
export function jaccard(a, b) {
  let i = 0
  let j = 0
  let both = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      both += 1
      i += 1
      j += 1
    } else if (a[i] < b[j]) {
      i += 1
    } else {
      j += 1
    }
  }
  const union = a.length + b.length - both
  return union === 0 ? 1 : both / union
}

// murmur3's finaliser, one hash function per salt: cheaper than (a*x + b) mod p without 64-bit integers,
// and as good for taking a minimum over a set
function mix(value) {
  let h = value >>> 0
  h ^= h >>> 16
  h = Math.imul(h, 0x85EBCA6B)
  h ^= h >>> 13
  h = Math.imul(h, 0xC2B2AE35)
  h ^= h >>> 16
  return h >>> 0
}

function saltsFor(count) {
  const rng = random(hashSeed('grid.dedupe'))
  return Uint32Array.from({ length: count }, () => Math.floor(rng() * 4294967296))
}

// Two signatures agree in a position with the probability of their sets' Jaccard similarity
function signature(set, salts) {
  const sig = new Uint32Array(salts.length).fill(0xFFFFFFFF)
  for (const shingle of set) {
    for (let i = 0; i < salts.length; i++) {
      const h = mix(shingle ^ salts[i])
      if (h < sig[i]) sig[i] = h
    }
  }
  return sig
}

// The root is the least index, so a group's canonical entry is its first in input order
function unionFind(size) {
  const parent = Array.from({ length: size }, (_, i) => i)
  const find = (index) => {
    let i = index
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]]
      i = parent[i]
    }
    return i
  }
  const unite = (a, b) => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb)
  }
  return { find, unite }
}

// Keyed by the folded text itself, not a hash of it: twenty thousand texts stand a real chance of a
// collision, and with the text as the key none can pass for a copy and no copy re-reads its original
function exactPass(entries, shingle, unite) {
  const seen = new Map()
  const sets = new Map()
  for (const [i, entry] of entries.entries()) {
    const list = words(entry.text)
    const joined = list.join(' ')
    const twin = seen.get(joined)
    if (twin === undefined) {
      seen.set(joined, i)
      sets.set(i, shingles(list, shingle))
    } else {
      unite(twin, i)
    }
  }
  return sets
}

// The entries a bucket keeps to compare against: a templated dataset can land thousands of them in one, and
// comparing all would be the quadratic pass hashing avoids. A copy still meets its original in another band
// they share. An entry is compared with every one kept, and kept beside those it copies, as two copies of a
// third can each be under the threshold from the other. In a full bucket, one of a group not there takes the
// place of one whose group has another, so that a run of copies does not hold every place.
const REPRESENTATIVES = 8

function nearPass({ sets, threshold, hashes, bands, find, unite }) {
  const salts = saltsFor(hashes)
  const rows = hashes / bands
  const buckets = new Map()
  for (const [i, set] of sets) {
    const sig = signature(set, salts)
    for (let band = 0; band < bands; band++) {
      const key = `${band}:${sig.subarray(band * rows, (band + 1) * rows).join(',')}`
      const held = buckets.get(key)
      if (!held) {
        buckets.set(key, [i])
        continue
      }
      for (const j of held) {
        if (find(j) !== find(i) && jaccard(sets.get(j), set) >= threshold) unite(j, i)
      }
      if (held.length < REPRESENTATIVES) {
        held.push(i)
        continue
      }
      const roots = held.map(find)
      if (roots.includes(find(i))) continue
      const spare = roots.findIndex((root, at) => roots.indexOf(root) < at)
      if (spare >= 0) held[spare] = i
    }
  }
}

function checkOptions({ threshold, shingle, hashes, bands }) {
  if (!(threshold > 0 && threshold <= 1)) throw new TypeError(`groupDuplicates: threshold must be in (0, 1], got ${threshold}`)
  if (!Number.isInteger(shingle) || shingle < 1) throw new TypeError(`groupDuplicates: shingle must be a whole number of words, got ${shingle}`)
  if (!Number.isInteger(hashes) || !Number.isInteger(bands) || hashes < 1 || bands < 1 || hashes % bands !== 0) {
    throw new TypeError(`groupDuplicates: hashes (${hashes}) must be a positive whole multiple of bands (${bands})`)
  }
}

// At five-word shingles one word in a hundred changed leaves 0.9 against the 0.8 threshold; a pair at
// similarity s shares a bucket with probability 1 - (1 - s^4)^16 under the defaults: all but certain at
// 0.8, one in eight at 0.3.
export function groupDuplicates(entries, { threshold = 0.8, shingle = 5, hashes = 64, bands = 16 } = {}) {
  checkOptions({ threshold, shingle, hashes, bands })
  if (new Set(entries.map((entry) => entry.id)).size !== entries.length) throw new TypeError('groupDuplicates: entry ids must be distinct')
  const { find, unite } = unionFind(entries.length)
  const sets = exactPass(entries, shingle, unite)
  nearPass({ sets, threshold, hashes, bands, find, unite })

  const groups = Map.groupBy(entries.keys().filter((i) => find(i) !== i), (i) => find(i))
  return new Map(groups.entries().map(([root, others]) => [entries[root].id, others.map((i) => entries[i].id)]))
}
