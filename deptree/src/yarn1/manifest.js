// A package.json as yarn 1's util/normalize-manifest reads it.

import { join } from '@preventive/vfs/path.js'
import { DeptreeError, quote } from '../error.js'
import { matchesGlob } from '../glob.js'

// yarn's cleanDependencies: a name in several of these lists is kept in the
// first, at its first range that is neither '' nor '*'.
export function cleanDependencies(manifest) {
  const kinds = ['optionalDependencies', 'dependencies', 'devDependencies'].filter((kind) => manifest[kind] !== null && typeof manifest[kind] === 'object')
  const ranges = new Map()
  for (const kind of kinds) {
    for (const [name, range] of Object.entries(manifest[kind])) if (!ranges.has(name) && range && range !== '*') ranges.set(name, range)
  }
  const seen = new Set()
  for (const kind of kinds) {
    const list = manifest[kind]
    for (const name of Object.keys(list)) {
      if (seen.has(name)) {
        delete list[name]
      } else {
        list[name] = ranges.get(name) ?? list[name]
        seen.add(name)
      }
    }
  }
  return manifest
}

// A copy of the manifest, each range of these lists as `read` gives it, a `//` key, a comment, dropped.
function mapRanges(manifest, kinds, read) {
  const mapped = { ...manifest }
  for (const kind of kinds) {
    const list = manifest[kind]
    if (!list || typeof list !== 'object') continue
    const copy = Array.isArray(list) ? [...list] : { ...list }
    delete copy['//']
    for (const name of Object.keys(copy)) copy[name] = read(copy[name])
    mapped[kind] = copy
  }
  return mapped
}

// The lists as normalize-manifest leaves them.
const LISTS = ['resolutions', 'devDependencies', 'dependencies', 'optionalDependencies', 'peerDependencies']
export const fixLists = (manifest) => cleanDependencies(mapRanges(manifest, LISTS, (range) => range || ''))

// yarn's resolveRelative, after fixLists: a project's `file:` and `link:` ranges go from its directory, `dir`,
// to the lockfile's, keeping a leading `./`, as the lockfile reader reads them. An absolute path, which the
// lockfile reader refuses, is left as it is.
const RELATIVE = ['devDependencies', 'dependencies', 'optionalDependencies', 'peerDependencies']
function rebased(value, dir) {
  const prefix = typeof value === 'string' ? /^(?:file|link):/u.exec(value)?.[0] : undefined
  if (prefix === undefined || value.startsWith('/', prefix.length)) return value
  const path = value.slice(prefix.length)
  const target = join(dir, path).replace(/(?<=.)\/+$/u, '')
  return `${prefix}${target !== '.' && /^\.(?:\/|$)/u.test(path) && !/^\.{0,2}\//u.test(target) ? './' : ''}${target}`
}
export const resolveRelative = (manifest, dir) => mapRanges(manifest, RELATIVE, (range) => rebased(range, dir))

// A glob less its `.` segments and the `/`s it ends in, a run of them tried from its start alone, as
// otherwise in quadratic time.
const plain = (glob) => glob.split('/').filter((segment) => segment !== '.').join('/').replace(/(?<!\/)\/+$/u, '')

// yarn's extractWorkspaces passes over a `packages` that is not a list, which the lockfile reader refuses. A
// root a glob takes, as `.` or `**` does, is linked in its own node_modules, but for one with no name or version.
export function globsOf({ name, version, workspaces }) {
  const globs = Array.isArray(workspaces) ? workspaces : workspaces?.packages ?? []
  const where = 'manifests["."].workspaces'
  if (!Array.isArray(globs)) throw new DeptreeError('expected a sequence of globs, where yarn takes no workspaces at all', `${where}.packages`)
  return globs.map(String).flatMap((item) => {
    const glob = plain(item)
    if (glob.split('/').includes('..')) throw new DeptreeError(`${quote(item)} is a glob with a "..", which is not supported`, where)
    if (name && version && (glob === '' || matchesGlob(glob, ''))) throw new DeptreeError(`${quote(item)} takes the root for a workspace too, which is not supported`, where)
    return glob === '' && item.startsWith('.') ? [] : [glob]
  })
}

export const hasNohoist = ({ workspaces }) => Array.isArray(workspaces?.nohoist) && workspaces.nohoist.length > 0

// What normalize-manifest fails on in the root's name and version, which the lockfile reader does not read.
const NAME = /[/@\s+%:]/u
const validName = (name) => !NAME.test(name) && encodeURIComponent(name) === name
export function checkRoot(root) {
  const { name, version } = root
  for (const [key, value] of Object.entries({ name, version })) {
    if (value && typeof value !== 'string') throw new DeptreeError('not a string, which yarn fails on', `manifests["."].${key}`)
  }
  if (typeof name === 'string') {
    const parts = name.startsWith('@') ? name.slice(1).split('/') : undefined
    const legal = parts === undefined ? validName(name) : parts.length === 2 && parts.every(validName)
    if (name.startsWith('.') || !legal || ['node_modules', 'favicon.ico'].includes(name.toLowerCase())) throw new DeptreeError(`${quote(name)} is a name yarn fails on`, 'manifests["."].name')
  }
  if (root.installConfig?.pnp) throw new DeptreeError('Plug\'n\'Play is not supported', 'manifests["."].installConfig.pnp')
  if (root.flat) throw new DeptreeError('a flat install is not supported', 'manifests["."].flat')
  if (hasNohoist(root)) throw new DeptreeError('nohoist is not supported', 'manifests["."].workspaces.nohoist')
}
