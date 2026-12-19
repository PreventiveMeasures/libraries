import { fromHex } from '@exodus/bytes/hex.js'
import { LockfileError, at, quote } from '../error.js'
import { checkName, checkRelative, isVersion } from '../names.js'
import { boolean, count, mapping, orEmpty, record, text } from '../shape.js'
import { fromBase32Bare, isHash, splitPackageKey } from './key.js'

export const SETTINGS = {
  __proto__: null,
  autoInstallPeers: boolean,
  dedupePeers: boolean,
  excludeLinksFromLockfile: boolean,
  injectWorkspacePackages: boolean,
  peersSuffixMaxLength: count,
  // On by default from pnpm 13: missing @types peers added, as optional ones.
  addMissingPeerTypes: boolean,
  // pnpm 12 records these in 13.0, and in 9.0 with lockfile.includeResolutionSettings.
  autoDedupe: boolean,
  dedupeInjectedDeps: boolean,
  dedupePeerDependents: boolean,
  linkWorkspacePackages: (value, where) => (value === 'deep' ? value : boolean(value, where)),
}

export const readSettings = (value, where) => mapping(record(orEmpty(value), where, Object.keys(SETTINGS)), where, (item, here, key) => SETTINGS[key](item, here))

// pnpm matches a range by semver, which is not read here.
function checkSelector(selector, where) {
  if (selector.indexOf('@', 1) === -1) return checkName(selector, where)
  if (!isVersion(splitPackageKey(selector, where).ref)) throw new LockfileError(`${quote(selector)} is not a name and a version, or a name alone, which is not supported`, where)
}

// pnpm 9 and 10 write a patch as its hash and the path of its file; pnpm 11
// and later as the hash alone: an md5 in base32 from pnpm 9, a sha256 in hex.
export const readPatches = (value, where) => mapping(orEmpty(value), where, (item, here, selector) => {
  const full = typeof item !== 'string'
  if (full) record(item, here, ['hash', 'path'])
  const hashAt = full ? at(here, 'hash') : here
  const hash = text(full ? item.hash : item, hashAt)
  if (!isHash(hash, 32, fromHex) && !isHash(hash, 16, fromBase32Bare)) throw new LockfileError(`${quote(hash)} is not a patch hash`, hashAt)
  checkSelector(selector, here)
  return { hash, path: full ? checkRelative(item.path, at(here, 'path')) : undefined }
})
