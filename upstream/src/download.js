import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

import { ourCachePaths, readBytes, readRegularFile, writeBytes } from './cache.js'
import { request } from './http.js'
import { gitTreeOfTarball } from './tree.js'

// A hash as each registry writes it: npm's integrity, `sha512-` and base64; crates.io's and Soldeer's checksum,
// a sha256 in hex; Podfile.lock's of a podspec, a sha1 in hex; a git tree id for a tarball of that tree.
const DIGESTS = {
  sha512: (bytes) => `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
  sha256: (bytes) => createHash('sha256').update(bytes).digest('hex'),
  sha1: (bytes) => createHash('sha1').update(bytes).digest('hex'),
  tree: gitTreeOfTarball,
}

// Bytes whose `algorithm` hash is `expected`, from the registry or the caller, never a disk. From `local`, other
// tools' caches, and with `ours` ours and stasis's, read only, a mismatch passed over; else the cache set or a
// `cache` store, a mismatch thrown; else `locate`'s, kept as `entry`. A tree's options are gitTreeOfTarball's.
export async function verifiedDownload({ method, dir, what, entry = what, ext, algorithm, expected, local = [], ours = false, cache, locate, options = {}, list, symlinksAbove }) {
  assert.ok(Object.hasOwn(DIGESTS, algorithm) && typeof expected === 'string' && expected !== '', `${method}: nothing to check ${what} against`)
  const digest = (bytes) => DIGESTS[algorithm](bytes, { expected, list, symlinksAbove })
  const key = `${entry}.${ext}`
  for (const path of ours ? [...local, ...ourCachePaths(dir, key)] : local) {
    const bytes = await readRegularFile(path)
    if (bytes && await digest(bytes) === expected) return bytes
  }
  const check = async (bytes, from) => {
    const actual = await digest(bytes)
    assert.ok(actual === expected, `${method}: integrity mismatch for ${what} from ${from}: expected ${expected}, got ${actual}`)
    return bytes
  }
  const cached = await readBytes(dir, entry, key, cache)
  if (cached) return await check(cached, cache ? 'the store' : 'the cache')
  const url = await locate()
  const bytes = await check(await request(url, { ...options, as: 'bytes' }), url)
  await writeBytes(dir, entry, key, bytes, cache)
  return bytes
}
