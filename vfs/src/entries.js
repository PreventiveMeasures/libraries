// A Vfs from a flat map of paths to contents, or from tar entries, the shape `Vfs.entries()` yields, so an archive
// unpacks into a Vfs and a Vfs packs into one. A description is untrusted, and its names are held to tar's rules, so
// a tree built here packs back as it is; a symlink's target is any spelling the Vfs takes, and tar's to judge.

import { VfsError, wrongType } from './error.js'
import { dirname } from './path.js'
import { MODE, PATH_MAX, Vfs, checkMode, checkTime, encode, tooLong } from './vfs.js'

export function createVfs(sources = {}) {
  if (sources === null || typeof sources !== 'object' || Array.isArray(sources)) {
    throw new TypeError('sources must be an object or a Map of paths to contents; a list of entries goes to vfsFromEntries')
  }
  return vfsFromEntries(Array.from(sources instanceof Map ? sources : Object.entries(sources), sourceEntry))
}

// A flat map's path as an entry's name: `/` in front is the root's.
const unrooted = (path) => (typeof path === 'string' && path.startsWith('/') ? path.slice(1) || '.' : path)

function sourceEntry([key, value]) {
  const name = unrooted(key)
  if (typeof value === 'string' || value instanceof Uint8Array) return { name, type: 'file', data: value }
  if (value === null || typeof value !== 'object' || typeof value.type !== 'string') {
    throw new TypeError(`source ${JSON.stringify(name)} must be a string, a Uint8Array, or an object with a type`)
  }
  const linkname = value.type === 'hardlink' ? unrooted(value.target) : value.target
  return { name, type: value.type, data: value.data, mode: value.mode, mtime: value.mtime, linkname }
}

// Entries are placed in order, under directories made when missing; one an earlier entry implied takes the mode and
// mtime a later entry declares for it. `declared` holds the type each name was declared with, which the tree alone
// cannot tell: a hard link's name and its target's are one inode there.
export function vfsFromEntries(entries) {
  const vfs = new Vfs()
  const placed = { declared: new Map(), parent: undefined }
  for (const entry of entries) place(vfs, placed, entry)
  return vfs
}

function place(vfs, placed, { name, type = 'file', data, mode, mtime, linkname = '' }) {
  const path = `/${checkName(name, type === 'directory')}`
  const file = type === 'file' || type === 'contiguous-file'
  // Refused rather than dropped, so a tree holds every field it was declared with
  if ((!file && !noData(data)) || (linkname !== '' && type !== 'hardlink' && type !== 'symlink')) throw new VfsError('EINVAL', name)
  // As given, whatever it is then compared with: null is no more "not given" for a repeat or a hard link
  if (mode !== undefined) checkMode(mode)
  if (mtime !== undefined) checkTime(mtime)
  const source = type === 'hardlink' ? `/${checkName(linkname, false)}` : linkname
  if (type === 'hardlink' && !placed.declared.has(source)) throw new VfsError('ENOENT', linkname)
  const before = placed.declared.get(path)
  if (before === type && same(vfs, path, type, data, mode, mtime, source)) return
  if (before !== undefined) throw new VfsError('EEXIST', name)
  placed.declared.set(path, type)
  const parent = dirname(path)
  // The last entry's directory stays one, as no entry takes a name away: entries side by side have it checked once
  if (parent !== placed.parent) {
    vfs.mkdir(parent, { recursive: true })
    // A link declared earlier is never followed to a later entry, for the reason tar makes its links last
    if (vfs.realpath(parent) !== parent) throw new VfsError('ENOTDIR', name)
    placed.parent = parent
  }
  if (file) {
    vfs.writeFile(path, data ?? '', { mode, mtime })
  } else if (type === 'symlink') {
    vfs.symlink(source, path, { mode, mtime })
  } else if (type === 'directory') {
    vfs.mkdir(path, { recursive: true })
    if (mode !== undefined) vfs.chmod(path, mode)
    if (mtime !== undefined) vfs.utimes(path, mtime)
  } else if (type === 'hardlink' && fits(vfs.lstat(source), mode, mtime)) {
    vfs.hardlink(source, path)
  } else {
    throw new VfsError('EINVAL', name)
  }
}

// What no name may hold: a control, a line separator or a bidirectional
// control, which break or reorder a name as shown; a backslash, a separator
// on Windows; and, in front, a drive letter, which Windows resolves from.
const UNSAFE = /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}\\]/u
const DRIVE = /^[a-zA-Z]:/u

// Whether `data` says nothing: left out, or empty text or bytes, as tar
// and `Vfs.entries()` give it for anything but a file.
const noData = (data) => data == null || ((typeof data === 'string' || data instanceof Uint8Array) && data.length === 0)

// A name by tar's rules, as the one spelling of its path: the root is ''.
function checkName(name, directory) {
  if (typeof name !== 'string') throw wrongType('a name', name)
  // Bounded as spelled before it is read, as archive bounds it too, and
  // counted rather than encoded, so a spelling costs no more than itself.
  if (tooLong(name, PATH_MAX)) throw new VfsError('ENAMETOOLONG', name)
  const parts = name.split('/')
  if (directory && parts.length > 1 && parts.at(-1) === '') parts.pop()
  const kept = parts.filter((part) => part !== '.')
  const invalid = name.startsWith('/') || UNSAFE.test(name) || DRIVE.test(kept[0] ?? '')
    || kept.some((part) => part === '' || part === '..') || (!directory && kept.length === 0)
  if (invalid) throw new VfsError('EINVAL', name)
  const clean = kept.join('/')
  // Bounded as an archive stores the name: a directory's with its slash.
  if (tooLong(clean, directory ? PATH_MAX - 1 : PATH_MAX)) throw new VfsError('ENAMETOOLONG', name)
  return clean
}

// Whether a hard link's declared mode and mtime, if any, are its target's.
const fits = (target, mode, mtime) => (mode ?? target.mode) === target.mode && (mtime ?? target.mtime) === target.mtime

// Whether a repeated name, declared with this type before, declares what is there, field for field and byte for
// byte: `d/f` and `d/./f` is what some packagers write; two different entries would leave the winner to their order.
// Data is read as writing it would, so what the first declaration would refuse is refused again.
function same(vfs, path, type, data, mode, mtime, source) {
  const stat = vfs.lstat(path)
  if (type === 'hardlink') return stat.ino === vfs.lstat(source).ino && fits(stat, mode, mtime)
  if (stat.mode !== (mode ?? MODE[stat.type]) || stat.mtime !== (mtime ?? 0)) return false
  if (type === 'symlink') return vfs.readlink(path) === source
  if (type === 'directory') return true
  const bytes = data instanceof Uint8Array ? data : encode(data ?? '', path)
  const held = vfs.readFile(path)
  return held.length === bytes.length && held.every((byte, i) => byte === bytes[i])
}
