// An in-memory filesystem by POSIX's rules: a link on the way is replaced by its target, read from the link's
// directory, `..` steps up the real path, and forty links is a loop. Nothing reads a clock: `mtime` is 0 until set.
// A target is at most PATH_MAX bytes, as a filesystem and an archive hold it: a lookup can be made to read forty.

import { VfsError, wrongType } from './error.js'
import { checkMount, collisionsIn, descend, merge, namesOf, spell } from './tree.js'

const LINK_LIMIT = 40
const NAME_MAX = 255
export const PATH_MAX = 4096
const NONE = new Uint8Array()
export const MODE = { file: 0o644, directory: 0o755, symlink: 0o777 }
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

// A trailing slash asks for the directory a link leads to, even of a call
// that would otherwise stop at the link.
const slashed = (path) => typeof path === 'string' && path.endsWith('/')

export class Vfs {
  #root
  #inodes = 0

  constructor() {
    this.#root = this.#directory()
  }

  #inode(type, contents, mode = MODE[type], mtime = 0) { return { ino: ++this.#inodes, type, mode: checkMode(mode), mtime: checkTime(mtime), ...contents } }
  #directory(mode, mtime) { return this.#inode('directory', { entries: new Map() }, mode, mtime) }

  // Where `path` leads: `node`, in `dir` under `name`, undefined if not taken. `dir` is undefined at the root and for
  // a spelling ending on `.` or `..`, a place and no entry. `chain` is every directory down to `dir`, and `linked`
  // whether a target spelled the last name. `mkdirs` makes missing directories the caller spelled, as mkdir -p does.
  #locate(path, { follow = true, mkdirs = false, create = false } = {}) {
    if (typeof path !== 'string') throw wrongType('a path', path)
    if (path.includes('\0')) throw new VfsError('EINVAL', path)
    if (path === '') throw new VfsError('ENOENT', path)
    let trailing = path.endsWith('/')
    // The spellings being read, the caller's under any link's target: a name
    // comes from the topmost with names left, and from a link's when there is
    // one, so a name is never the caller's own while a target is being read.
    const readers = [reader(path)]
    const chain = [{ name: '', node: this.#root }]
    let budget = LINK_LIMIT
    let dir, linked, name, node
    for (;;) {
      while (readers.length > 1 && done(readers.at(-1))) readers.pop()
      if (done(readers.at(-1))) {
        // `/` itself, or a spelling that ended on `.`, `..` or a link to one.
        ({ name, node } = chain.pop())
        dir = undefined
        break
      }
      linked = readers.length > 1
      name = next(readers.at(-1))
      if (name === '.') continue
      if (name === '..') { if (chain.length > 1) chain.pop(); continue }
      dir = chain.at(-1).node
      const last = readers.every(done)
      node = dir.entries.get(name)
      // A target that ends in a slash puts that slash on its last name, and
      // a maker judges that name as it would the caller's, unfollowed.
      if (create && !last && readers.every(spent)) { trailing = true; break }
      if (node === undefined) {
        if (last) break
        if (!mkdirs || linked) throw new VfsError('ENOENT', path)
        checkName(name, path)
        node = this.#directory()
        dir.entries.set(name, node)
      }
      if (node.type === 'symlink' && (!last || follow)) {
        if (budget-- === 0) throw new VfsError('ELOOP', path)
        if (node.target.startsWith('/')) chain.length = 1
        readers.push(reader(node.target, true))
        continue
      }
      if (last) {
        // A maker judges the name itself: mkdir(2), symlink(2) and link(2) say EEXIST of any name taken
        if (trailing && !create && node.type !== 'directory') throw new VfsError('ENOTDIR', path)
        break
      }
      if (node.type !== 'directory') throw new VfsError('ENOTDIR', path)
      chain.push({ name, node })
    }
    return { dir, name, node, trailing, chain, linked }
  }

  #found(path, follow = true) {
    const found = this.#locate(path, { follow })
    if (found.node === undefined) throw new VfsError('ENOENT', path)
    return found
  }

  #node(path, follow) { return this.#found(path, follow).node }

  // Puts `node` under the name a lookup of `path` found, where a name is made.
  #set(found, node, path) {
    checkName(found.name, path)
    found.dir.entries.set(found.name, node)
  }

  // The directory an entry is taken from, for a spelling that names one:
  // not the root spelled as itself, which is in use, nor a spelling that
  // ends on `.` or `..`, wherever it leads, as POSIX has both.
  #dirOf(found, path) {
    if (found.dir !== undefined) return found.dir
    throw new VfsError(skip(path, 0) === path.length ? 'EBUSY' : 'EINVAL', path)
  }

  // Whether `path` holds a `type`: a last name that is not there is none,
  // as a lookup finds it, with no error made for it, which is most of what
  // asking costs where it is not there, as before writing it is.
  #is(path, type, follow) {
    try { return this.#locate(path, { follow }).node?.type === type } catch (error) {
      if (error instanceof VfsError) return false
      throw error
    }
  }

  stat(path) { return statOf(this.#node(path, true)) }
  lstat(path) { return statOf(this.#node(path, slashed(path))) }
  isFile(path) { return this.#is(path, 'file', true) }
  isDirectory(path) { return this.#is(path, 'directory', true) }
  isSymlink(path) { return this.#is(path, 'symlink', false) }
  realpath(path) { return pathOf(this.#found(path)) }

  readFile(path) {
    const node = this.#node(path, true)
    if (node.type === 'directory') throw new VfsError('EISDIR', path)
    return node.bytes
  }

  readText(path) {
    const bytes = this.readFile(path)
    try { return decoder.decode(bytes) } catch { throw new VfsError('EILSEQ', path) }
  }

  // A trailing slash follows the link, as lstat's does: what is then there
  // is no link, or is not there at all.
  readlink(path) {
    const node = this.#node(path, slashed(path))
    if (node.type !== 'symlink') throw new VfsError('EINVAL', path)
    return node.target
  }

  readdir(path) {
    const node = this.#node(path, true)
    if (node.type !== 'directory') throw new VfsError('ENOTDIR', path)
    return namesOf(node)
  }

  // Through a link, to the file it names, made of the bytes if not there and handed to `update` if it is. A trailing
  // slash, the caller's or on the target of a link followed last, asks for a directory, which open(2) neither makes
  // nor writes: once the way there is walked, EISDIR whatever the last name holds, unfollowed.
  #write(path, data, update, mode, mtime, adopt = false) {
    const bytes = adopt && data instanceof Uint8Array ? plain(data) : encode(data, path)
    const found = this.#locate(path, { follow: !slashed(path), create: true })
    if (found.trailing || found.node?.type === 'directory') throw new VfsError('EISDIR', path)
    if (found.node === undefined) {
      this.#set(found, this.#inode('file', { bytes }, mode, mtime), path)
    } else {
      update(found.node, bytes)
    }
  }

  // Creates the file or truncates it; the inode stays, so a hard link sees it.
  // With `adopt`, bytes given are stored as they are, not copied: the writer
  // hands them over, and writes into them no more, as a reader does not.
  writeFile(path, data, { mode, mtime, adopt = false } = {}) {
    if (typeof adopt !== 'boolean') throw wrongType('adopt', adopt, 'a boolean')
    this.#write(path, data, (node, bytes) => Object.assign(node, { bytes, grows: false, ...meta(node, mode, mtime) }), mode, mtime, adopt)
  }

  appendFile(path, data) { this.#write(path, data, append) }

  // mkdir(2) never follows the last link, so a link there is a name taken, and any name taken is EEXIST, trailing
  // slash or not. With `recursive` the link is followed and a directory where it leads is enough, but nothing is made
  // where a dangling link points: a name its target spelled is not the caller's to make.
  mkdir(path, { recursive = false, mode, mtime } = {}) {
    const found = this.#locate(path, { follow: recursive, mkdirs: recursive, create: !recursive })
    if (found.node === undefined) {
      if (found.linked) throw new VfsError('ENOENT', path)
      this.#set(found, this.#directory(mode, mtime), path)
    } else if (!recursive || found.node.type !== 'directory') {
      throw new VfsError('EEXIST', path)
    }
  }

  // A link's mode is 0o777 unless given, as Linux has it; one made elsewhere
  // may carry another, and chmod follows the link, so here is where it is set.
  symlink(target, path, { mode, mtime } = {}) {
    if (typeof target !== 'string') throw wrongType('a link target', target)
    if (target === '' || target.includes('\0')) throw new VfsError('EINVAL', path)
    checkName(target, path, PATH_MAX)
    this.#set(this.#newName(path), this.#inode('symlink', { target, size: utf8Length(target) }, mode, mtime), path)
  }

  // A hard link: the same inode under a second name. A trailing slash
  // follows a symlink, as lstat's does, and the new name is judged before
  // what it would name, as linkat(2) has it.
  hardlink(existing, path) {
    const node = this.#node(existing, slashed(existing))
    const found = this.#newName(path)
    if (node.type === 'directory') throw new VfsError('EPERM', existing)
    this.#set(found, node, path)
  }

  #newName(path) {
    const found = this.#locate(path, { follow: false, create: true })
    if (found.node !== undefined) throw new VfsError('EEXIST', path)
    if (found.trailing) throw new VfsError('ENOENT', path)
    return found
  }

  unlink(path) { this.rm(path) }

  rmdir(path) {
    const found = this.#found(path, false)
    if (found.node.type !== 'directory') throw new VfsError('ENOTDIR', path)
    const dir = this.#dirOf(found, path)
    if (found.node.entries.size > 0) throw new VfsError('ENOTEMPTY', path)
    dir.entries.delete(found.name)
  }

  // Removes the name, and with `recursive` everything under a directory.
  rm(path, { recursive = false } = {}) {
    const found = this.#found(path, false)
    if (found.node.type === 'directory' && !recursive) throw new VfsError('EISDIR', path)
    this.#dirOf(found, path).entries.delete(found.name)
  }

  // rename(2): the name moves, a file onto a file or a directory onto an empty one; two names of one inode stay as
  // they are. Both ways are walked before either name is judged, and a name before what it holds, as Linux has it: a
  // directory into itself is EINVAL, onto one of its own parents ENOTEMPTY.
  rename(from, to) {
    const source = this.#locate(from, { follow: false, create: true })
    const target = this.#locate(to, { follow: false, create: true })
    const sourceDir = this.#dirOf(source, from)
    const targetDir = this.#dirOf(target, to)
    if (source.node === undefined) throw new VfsError('ENOENT', from)
    checkName(target.name, to)
    const directory = source.node.type === 'directory'
    if (!directory && (source.trailing || target.trailing)) throw new VfsError('ENOTDIR', source.trailing ? from : to)
    if (target.chain.some((step) => step.node === source.node)) throw new VfsError('EINVAL', to)
    if (source.chain.some((step) => step.node === target.node)) throw new VfsError('ENOTEMPTY', to)
    if (target.node === source.node) return
    if (target.node !== undefined && (target.node.type === 'directory') !== directory) throw new VfsError(directory ? 'ENOTDIR' : 'EISDIR', to)
    if (target.node?.type === 'directory' && target.node.entries.size > 0) throw new VfsError('ENOTEMPTY', to)
    sourceDir.entries.delete(source.name)
    targetDir.entries.set(target.name, source.node)
  }

  chmod(path, mode) { this.#node(path, true).mode = checkMode(mode) }
  utimes(path, mtime) { this.#node(path, true).mtime = checkTime(mtime) }

  // Merges a copy of `tree` into the directory `path` leads to, a directory into one there of its name. Anything else
  // under a name taken is a clash, which `clash` settles, 'error', 'keep', 'replace' or a function saying which, and
  // `fold` takes a name to the key a filesystem knows it by. Names side by side in one tree are that tree's to judge.
  mount(tree, path = '/', options = {}) {
    if (tree === null || typeof tree !== 'object' || !(#root in tree)) throw wrongType('a tree', tree, 'a Vfs')
    const checked = checkMount(options)
    const found = this.#found(path)
    if (found.node.type !== 'directory') throw new VfsError('ENOTDIR', path)
    merge(found.node, tree.#root, pathOf(found), checked, { copy: copyOf, number: (node) => { node.ino ||= ++this.#inodes } })
  }

  // From what `path` leads to, resolved when called, as entries is too: a
  // wrong start throws here and not at the first step.
  walk(path = '/') {
    const found = this.#found(path)
    const base = pathOf(found)
    return descend(found.node, ({ name, node, depth }) => ({ path: spell(base, name), type: node.type, depth }))
  }

  // Names `fold` takes to one key, as a filesystem that ignores case does; `path` is resolved when called, as walk's.
  collisions(fold, path = '/') {
    if (typeof fold !== 'function') throw wrongType('fold', fold, 'a function')
    const found = this.#found(path)
    return collisionsIn(found.node, pathOf(found), fold)
  }

  // The tree as tar entries: names relative to `path`, `.` for it or a
  // file's own name, and an inode seen under a second name as a hard link
  // to the first.
  entries(path = '/') {
    const found = this.#found(path)
    const top = found.node.type === 'directory' ? '.' : found.name
    const named = new Map()
    return descend(found.node, ({ name: under, node }) => {
      const name = under === '' ? top : under
      const entry = { name, type: node.type, mode: node.mode, mtime: node.mtime, linkname: '', data: NONE }
      const earlier = named.get(node)
      if (earlier !== undefined) return { ...entry, type: 'hardlink', linkname: earlier }
      if (node.type !== 'directory') named.set(node, name)
      if (node.type === 'symlink') entry.linkname = node.target
      if (node.type === 'file') entry.data = node.bytes
      return entry
    })
  }
}

// A spelling read a name at a time, slashes skipped, holding no more than where it is. A link's target that ends in
// a slash reads as a final `.`, so what it leads to has to be a directory, as a caller's trailing slash asks.
const reader = (text, target = false) => ({ text, at: skip(text, 0), dot: target && text.endsWith('/') })
const spent = (r) => r.at === r.text.length
const done = (r) => spent(r) && !r.dot
const skip = (text, at) => { let i = at; while (text[i] === '/') i++; return i }
function next(r) {
  if (spent(r)) { r.dot = false; return '.' }
  const slash = r.text.indexOf('/', r.at)
  const end = slash === -1 ? r.text.length : slash
  const name = r.text.slice(r.at, end)
  r.at = skip(r.text, end)
  return name
}

// The canonical spelling of what a lookup found.
const pathOf = ({ chain, name }) => `/${[...chain.slice(1).map((step) => step.name), name].filter(Boolean).join('/')}`

const statOf = (node) => ({ type: node.type, ino: node.ino, mode: node.mode, mtime: node.mtime, size: node.bytes?.length ?? node.size ?? 0 })

// Metadata as given and checked, or as it stands in `current`.
const meta = (current, mode = current.mode, mtime = current.mtime) => ({ mode: checkMode(mode), mtime: checkTime(mtime) })

// What a name may be when it is made: text with an encoding, and at most
// NAME_MAX bytes of it, as every filesystem bounds a name; a link's target, `max`.
function checkName(name, path, max = NAME_MAX) {
  if (!name.isWellFormed()) throw new VfsError('EILSEQ', path)
  if (tooLong(name, max)) throw new VfsError('ENAMETOOLONG', path)
}

// The UTF-8 length of text, counted rather than encoded: nothing is held
// but the count, however long the text.
function utf8Length(text) {
  let length = 0
  for (const char of text) {
    const code = char.codePointAt(0)
    length += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
  }
  return length
}

// Whether text is more than `max` bytes of UTF-8. A code unit is at least
// a byte and at most three, so text of more units than `max` is over, and
// of a third as many is not, without being counted.
export const tooLong = (text, max) => text.length > max || (text.length * 3 > max && utf8Length(text) > max)

export function checkMode(mode) {
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o7777) throw new RangeError(`a mode must be an integer from 0 to 0o7777, not ${mode}`)
  return mode
}

export function checkTime(mtime) {
  if (!Number.isSafeInteger(mtime)) throw new RangeError(`an mtime must be an integer of whole seconds, not ${mtime}`)
  return mtime
}

// Bytes handed over, as a plain Uint8Array over them, not a copy: a Buffer's
// own methods are not a file's.
const plain = (bytes) => (bytes.constructor === Uint8Array ? bytes : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length))

// Text is stored as its UTF-8, and only text that has one; bytes are copied.
export function encode(data, path) {
  if (typeof data === 'string') {
    if (!data.isWellFormed()) throw new VfsError('EILSEQ', path)
    return encoder.encode(data)
  }
  if (data instanceof Uint8Array) return new Uint8Array(data)
  throw wrongType('file contents', data, 'a string or a Uint8Array')
}

// A copy of an inode, numbered 0 until a mount puts it in place, so one refused takes no number, and its entries
// left to fill if it is a directory. A file's bytes are shared, as nothing writes into bytes once stored but an
// append, into room its own inode was given (append below), which the copy is not.
function copyOf({ type, mode, mtime, bytes, target, size }) {
  const copy = { ino: 0, type, mode, mtime }
  if (type === 'directory') copy.entries = new Map()
  else if (type === 'symlink') Object.assign(copy, { target, size })
  else copy.bytes = bytes
  return copy
}

// In amortized linear time: a file that grows gets a buffer with room to spare, a view over the part in use, and
// `grows` while it holds it. Only such room is written into: bytes handed over or shared may have more past them in
// their buffer. A view handed out earlier covers only its own length, which an append past its end leaves as it was.
function append(node, more) {
  const current = node.bytes
  const length = current.length + more.length
  const room = node.grows === true && current.byteOffset + length <= current.buffer.byteLength
  const bytes = room ? new Uint8Array(current.buffer, current.byteOffset, length) : new Uint8Array(Math.max(length, current.length * 2)).subarray(0, length)
  if (!room) bytes.set(current)
  bytes.set(more, current.length)
  node.bytes = bytes
  node.grows = true
}
