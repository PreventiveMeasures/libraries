// pnpm's keys, read with @pnpm/deps.path 1001.x's scan, so a key splits where it does for pnpm: `name@version`,
// or `name@` and a source; a snapshot's then `(patch_hash=...)` where patched and a `(...)` for each peer, which
// nest, or one hash in their place past `peersSuffixMaxLength`.

import { fromBase32 } from '@exodus/bytes/base32.js'
import { LockfileError, attempt, quote } from '../error.js'
import { checkName } from '../names.js'

const PATCH = '(patch_hash='

// pnpm's indexOfDepPathSuffix, and where the peers begin, past the patch
// hash when it leads the run.
function suffixOf(key) {
  const none = { start: key.length, peers: key.length }
  if (!key.endsWith(')')) return none
  let open = 1
  for (let i = key.length - 2; i >= 0; i--) {
    if (key[i] === '(') open--
    else if (key[i] === ')') open++
    else if (open === 0) {
      if (!key.startsWith(PATCH, i + 1)) return { start: i + 1, peers: i + 1 }
      const peers = key.indexOf('(', i + 2)
      return { start: i + 1, peers: peers === -1 ? key.length : peers }
    }
  }
  return none
}

// pnpm's removeSuffix.
export function packageKeyOf(key) {
  if (typeof key !== 'string') throw new TypeError('expected a string')
  return key.slice(0, suffixOf(key).start)
}

// The scan above has only found where the groups start.
function readGroups(suffix, key, where) {
  const groups = []
  let [open, start] = [0, 0]
  for (let i = 0; i < suffix.length; i++) {
    if (open === 0 && (suffix[i] !== '(' || suffix[i + 1] === ')' || suffix.startsWith(PATCH, i))) {
      throw new LockfileError(`${quote(key)} does not end in peers in parentheses`, where)
    }
    if (suffix[i] === '(' && open++ === 0) start = i + 1
    else if (suffix[i] === ')' && --open === 0) groups.push(suffix.slice(start, i))
  }
  return groups
}

export function splitSnapshotKey(key, where) {
  const { start, peers } = suffixOf(key)
  let hash
  if (start < peers) {
    const group = key.slice(start, peers)
    hash = /^\(patch_hash=([\da-z]+)\)$/u.exec(group)?.[1]
    if (hash === undefined) throw new LockfileError(`${quote(group)} is not a patch hash`, where)
  }
  return { base: key.slice(0, start), patchHash: hash, peers: readGroups(key.slice(peers), key, where) }
}

// A bare hash as pnpm writes one: lowercase hex, or base32 unpadded. Either
// decoder takes either case, and refuses all else.
export const fromBase32Bare = (hash) => fromBase32(hash, { padding: false })

export const isHash = (hash, bytes, decode) => attempt(() => hash === hash.toLowerCase() && decode(hash).length === bytes, () => false)

// `name@rest` at its `@`, past a scope's.
export function splitName(spec) {
  const sep = spec.indexOf('@', 1)
  return sep === -1 ? [spec, undefined] : [spec.slice(0, sep), spec.slice(sep + 1)]
}

export function splitPackageKey(key, where) {
  const sep = key.indexOf('@', 1)
  if (sep === -1 || sep === key.length - 1) throw new LockfileError(`${quote(key)} is not a key of the form name@version`, where)
  if (packageKeyOf(key) !== key) throw new LockfileError(`${quote(key)} carries a peer or patch suffix, which only a snapshot key does`, where)
  return { name: checkName(key.slice(0, sep), where), ref: key.slice(sep + 1) }
}

// pnpm's refToRelative, but for `link:`. A reference that names its package first, by an `@` before any `:` or
// `(`, is an alias for that package (`my-q: q@1.5.1`).
export const isAliasRef = (ref) => /^[^:(]*@/u.test(ref)
export const refToKey = (ref, alias) => (isAliasRef(ref) ? ref : `${alias}@${ref}`)
