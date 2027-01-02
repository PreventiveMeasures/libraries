// A tree mounted into the caller's Vfs, judged whole first so a refusal leaves it as it was. A
// node_modules there already is refused: kept, Node would read it as the tree's; removed, it would be lost.

import { Vfs, VfsError } from '@preventive/vfs'
import { basename, dirname } from '@preventive/vfs/path.js'
import { DeptreeError, quote } from './error.js'

// As macOS takes a name, whatever its case and normalization: by Unicode's case folding, which lower case
// alone falls short of (a micro sign is a mu, a final sigma a sigma), as upper case then lower reaches it,
// with lower case first for a capital sharp s.
export const fold = (name) => name.normalize('NFD').toLowerCase().toUpperCase().toLowerCase()

export function spelledIn({ files, dirs }, folded) {
  if (!folded) return (path) => path
  const spelled = new Map([...files.keys(), ...dirs].map((path) => [fold(path), path]))
  return (path) => spelled.get(fold(path)) ?? path
}

const where = (path) => `vfs[${quote(path)}]`

export function checkTarget(target) {
  if (target !== undefined && !(target instanceof Vfs)) throw new TypeError('vfs must be a Vfs, or left out')
}

export function checkNoModules(vfs, folded) {
  for (const { path } of vfs.walk('/')) {
    const name = basename(path)
    if (name === 'node_modules' || (folded && fold(name) === 'node_modules')) {
      throw new DeptreeError('a node_modules is there already, which is neither kept beside the tree nor removed', where(path))
    }
  }
}

// The same for a directory of `name` at the root alone, as Soldeer's
// dependencies and cargo's vendor: `what` it is called.
export const checkNoDir = (name, what) => (vfs, folded) => {
  for (const there of vfs.readdir('/')) {
    if (there === name || (folded && fold(there) === fold(name))) {
      throw new DeptreeError(`${what} is there already, which is neither kept beside the tree nor removed`, where(`/${there}`))
    }
  }
}

function checkCollisions(vfs) {
  const [clash] = vfs.collisions(fold)
  if (clash !== undefined) throw new DeptreeError(`${quote(clash.names[0])} and ${quote(clash.names[1])} are one name on macOS`, quote(clash.path))
}

export const isInside = (path) => path !== '' && path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')

// Both paths from one directory in normal form, `.` being that one.
export const within = (parent, child) => child === parent || (parent === '.' ? child !== '..' && !child.startsWith('../') : child.startsWith(`${parent}/`))

export const parentsOf = (path) => path.split('/').slice(0, -1).map((_, index, names) => names.slice(0, index + 1).join('/'))

// What the lockfile reader refuses in a path: a backslash, a separator on
// Windows, and what reads otherwise than it is written (a control character,
// a line or paragraph separator, a bidirectional control).
export const UNSAFE = /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}\\]/u

const asRefusal = (error, what, path) => (error instanceof VfsError ? new DeptreeError(`cannot be ${what}: ${error.message}`, quote(path), { cause: error }) : error)

// What a builder makes is held again to staying within the tree, so one slip puts nothing outside it:
// each directory on the way made where its parent is, or there already and no link. `real` keeps those
// found so, as a package's files share them.
export function makeDirs(vfs, path, real = new Set()) {
  if (!isInside(path)) throw new DeptreeError('is not a place within the tree', quote(path))
  let at = ''
  for (const segment of path.split('/')) {
    at = `${at}/${segment}`
    if (real.has(at)) continue
    if (vfs.isSymlink(at)) throw new DeptreeError('would be written through a link', quote(at.slice(1)))
    try {
      if (!vfs.isDirectory(at)) vfs.mkdir(at)
    } catch (error) {
      throw asRefusal(error, 'made', at.slice(1))
    }
    real.add(at)
  }
}

export function checkWrite(vfs, root, path, real) {
  const at = `/${root}/${path}`
  if (!isInside(root) || !isInside(path)) throw new DeptreeError('is not a path within the package', quote(at.slice(1)))
  const parent = dirname(at)
  if (!real.has(parent)) {
    if (vfs.realpath(parent) !== parent) throw new DeptreeError('would be written through a link', quote(at.slice(1)))
    real.add(parent)
  }
  if (vfs.isSymlink(at)) throw new DeptreeError('would be written through a link', quote(at.slice(1)))
  return at
}

export function writeLink(vfs, path, target, real) {
  if (!isInside(path)) throw new DeptreeError('is not a place within the tree', quote(path))
  if (path.includes('/')) makeDirs(vfs, dirname(path), real)
  try {
    vfs.symlink(target, `/${path}`)
  } catch (error) {
    throw asRefusal(error, 'made', path)
  }
}

// `root` is the package's directory in the tree, without a leading `/`;
// `links` are symlinks within it, by path, to their targets as given.
export function writeFiles(vfs, root, { dirs, files, links = new Map() }, stats, skip = () => false) {
  const real = new Set()
  makeDirs(vfs, root, real)
  for (const dir of dirs) {
    if (skip(dir)) continue
    if (!isInside(dir)) throw new DeptreeError('is not a path within the package', quote(`${root}/${dir}`))
    makeDirs(vfs, `${root}/${dir}`, real)
  }
  for (const [path, file] of files) {
    if (skip(path)) continue
    const at = checkWrite(vfs, root, path, real)
    try {
      vfs.writeFile(at, file.data, { mode: file.mode, adopt: true })
    } catch (error) {
      throw asRefusal(error, 'written', `${root}/${path}`)
    }
    stats.files++
    stats.bytes += file.data.length
  }
  for (const [path, target] of links) {
    if (skip(path)) continue
    const at = checkWrite(vfs, root, path, real)
    try {
      vfs.symlink(target, at)
    } catch (error) {
      throw asRefusal(error, 'made', `${root}/${path}`)
    }
    stats.links++
  }
}

// The tree's bytes are shared with `target`, not copied.
export function mount(tree, target, folded, check = checkNoModules) {
  if (folded) checkCollisions(tree)
  if (target === undefined) return tree
  check(target, folded)
  const clash = (path, [there]) => {
    if (there !== path) throw new DeptreeError(`${quote(basename(there))} is there already, which is one name with ${quote(basename(path))} on macOS`, where(path))
    throw new DeptreeError(`a ${target.lstat(path).type} is there already, where the tree has a ${tree.lstat(path).type}`, where(path))
  }
  target.mount(tree, '/', { clash, fold: folded ? fold : undefined })
  return target
}
