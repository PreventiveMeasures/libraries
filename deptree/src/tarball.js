import { decompress } from '@preventive/archive/compression.js'
import { unpack } from '@preventive/archive/tar.js'
import { getMeta, getTarball } from '@preventive/upstream/npm.js'
import { clean } from '@preventive/upstream/semver.js'
import { settled } from './concurrent.js'
import { DeptreeError, quote } from './error.js'
import { matchesIntegrity } from './hash.js'
import { fold, parentsOf } from './mount.js'
import { decodeUtf8 } from './project.js'

// What a tarball or a zip may unpack to, as upstream bounds what it
// downloads: the archive reader makes room for what entries declare.
export const MAX_BYTES = 512 * 1024 * 1024
export const REGISTRY = 'https://registry.npmjs.org/'

// The registry's own URL for a version's tarball, as npm and pnpm spell it.
export const tarballUrl = (name, version) => `${REGISTRY}${name}/-/${name.split('/').at(-1)}-${version}.tgz`

// Whether a version is so written as it was published, before the registry read it as semver does: with zeros
// leading a number, or no `-` ahead of a prerelease, as 3.0.0rc5 is 3.0.0-rc5.
export const isPublishedAs = (published, version) => published === version || (/^\d[\dA-Za-z.-]*$/u.test(published) && clean(published, { loose: true }) === version)

// An old version's URL has it as published, and some of the oldest have an `@` before it (watch@0.3.0.tgz).
export function isOwnUrl(url, name, version) {
  const base = tarballUrl(name, version).slice(0, -`-${version}.tgz`.length)
  return url.startsWith(base) && /^[-@].*\.tgz$/u.test(url.slice(base.length)) && isPublishedAs(url.slice(base.length + 1, -4), version)
}

// A name and version the URL holds as they are: unescaped ASCII, no part `.` or `..`, nothing that ends
// the path. The lockfile reader holds both to more; the URL fetched is held to this whatever got here.
const NAME = /^(?:@[\w~-][\w.~-]*\/)?[\w~-][\w.~-]*$/u
const VERSION = /^[\dA-Za-z][\dA-Za-z.+-]*$/u

function checkId(name, version, where) {
  if (!NAME.test(name) || !VERSION.test(version)) throw new DeptreeError(`${quote(`${name}@${version}`)} is no package the registry's URL names as it is`, where)
}

// With `unpinned`, no integrity where the lockfile records none, for fetchTarball to take the registry's.
export function ownTarball(url, name, version, integrity, where, unpinned = false) {
  checkId(name, version, where)
  if (!isOwnUrl(url, name, version)) throw new DeptreeError(`only the registry's own tarball of ${name}@${version}, ${tarballUrl(name, version)}, is supported`, where)
  const sha512 = integrity?.split(' ').find((part) => part.startsWith('sha512-'))
  if (sha512 === undefined && !(unpinned && integrity === undefined)) throw new DeptreeError('a tarball with no sha512 integrity is not supported', where)
  return { name, version, integrity: sha512, tarball: url }
}

// yarn's mirror of npm's registry serves the same tarballs at the same paths.
const YARNPKG = 'https://registry.yarnpkg.com/'
export const fromMirror = (url) => (url.startsWith(YARNPKG) ? `${REGISTRY}${url.slice(YARNPKG.length)}` : url)

// The name of a package's own node_modules, where npm and yarn install its
// dependencies, in any case: macOS takes `Node_Modules` for it.
export const isModules = (name) => fold(name) === 'node_modules'

export const sameFile = (a, b) => a.mode === b.mode && a.data.length === b.data.length && a.data.every((byte, i) => byte === b.data[i])

// A `#!` line ending in a CRLF within the first 2048 bytes, as bin-links' fixBin tells it.
export function crlfShebang(data) {
  if (data[0] !== 0x23 || data[1] !== 0x21) return -1
  const newline = data.subarray(0, 2048).indexOf(0x0a)
  return newline >= 4 && data[newline - 1] === 0x0d ? newline : -1
}

// The file is rewritten as UTF-8, else refused with `detail`.
export function fixShebang(data, detail, where) {
  const newline = crlfShebang(data)
  if (newline === -1) return data
  decodeUtf8(data, detail, where)
  const copy = new Uint8Array(data.length - 1)
  copy.set(data.subarray(0, newline - 1))
  copy.set(data.subarray(newline), newline - 1)
  return copy
}

export function withDirs(files, where, dirs = new Set()) {
  for (const path of files.keys()) for (const dir of parentsOf(path)) dirs.add(dir)
  for (const dir of dirs) if (files.has(dir)) throw new DeptreeError(`${quote(dir)} is both a file and a directory in the tarball`, where)
  return { files, dirs }
}

const aboutOf = ({ gitHead, repository, homepage, bugs }) => ({ commit: gitHead, repository, homepage, bugs })
export const NO_ABOUT = Object.freeze(aboutOf({}))

export function fetchingOf({ metadata = true, cache, sizeEstimateOnly = false, lazy = false }, into) {
  if (typeof metadata !== 'boolean') throw new TypeError('metadata must be a boolean, or left out')
  if (cache !== undefined && cache !== false && (typeof cache?.read !== 'function' || typeof cache?.write !== 'function')) {
    throw new TypeError('cache must be false, or a store with read and write, or left out')
  }
  if (typeof sizeEstimateOnly !== 'boolean') throw new TypeError('sizeEstimateOnly must be a boolean, or left out')
  if (typeof lazy !== 'boolean') throw new TypeError('lazy must be a boolean, or left out')
  if (lazy && sizeEstimateOnly) throw new TypeError('lazy is not taken with sizeEstimateOnly, which fetches no tarball to unpack')
  if (sizeEstimateOnly && into !== undefined) throw new TypeError('vfs is not taken with sizeEstimateOnly, whose tree has no files to mount')
  if (lazy && into !== undefined) throw new TypeError('vfs is not taken with lazy, whose tree is unpacked a package at a time')
  return { metadata, cache, sizeEstimateOnly, lazy }
}

const SHA512 = /^sha512-[\d+/A-Za-z]{86}==$/u

// With `metadata`, getMeta holds the document to the dist the tarball is fetched by, so nothing is hashed again.
// An empty segment in a name, as in `package/src//x.js`, is folded in `name` as every manager's extractor
// folds a later one; each reader holds `storedName` to what its manager does with one.
export async function fetchTarball(name, version, given, where, { metadata, cache }, tarball = tarballUrl(name, version)) {
  checkId(name, version, where)
  const meta = given === undefined ? await getMeta(name, version, { cache }) : undefined
  const integrity = given ?? meta.dist.integrity
  if (!SHA512.test(integrity)) throw new DeptreeError('a tarball with no sha512 integrity is not supported', where)
  const dist = { tarball, integrity }
  const about = meta === undefined ? (metadata ? getMeta(name, version, { dist, cache }).then(aboutOf) : NO_ABOUT) : aboutOf(meta)
  const [bytes, said] = await settled([getTarball(name, version, dist, { cache }), about])
  if (!await matchesIntegrity(bytes, integrity)) throw new DeptreeError(`the tarball is not ${integrity}`, where)
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b || bytes[2] !== 0x08) throw new DeptreeError('the tarball is not gzipped', where)
  const tar = await decompress(bytes, 'gzip', { limit: MAX_BYTES })
  return { bytes, entries: unpack(tar, { emptySegments: true }), inflated: tar.length, integrity, about: said }
}

// unpackedSize is the bytes of the files as the registry counted them, or undefined
export async function fetchSize(name, version, integrity, where, { cache }, tarball = tarballUrl(name, version)) {
  checkId(name, version, where)
  if (!SHA512.test(integrity)) throw new DeptreeError('a tarball with no sha512 integrity is not supported', where)
  const meta = await getMeta(name, version, { dist: { tarball, integrity }, cache })
  return { size: meta.unpackedSize, about: aboutOf(meta), integrity }
}
