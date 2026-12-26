// A pod's directory as CocoaPods' PathList lists it and matches its file patterns, and Dir.glob, which a podspec
// read without Ruby may call. Paths are from the pod's directory.

import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { anyMatcher, expandBraces } from '@preventive/deptree/src/cocoapods/fnmatch.js'

import { PodError, quote } from './error.js'
import { byBytes } from './order.js'

// Ruby's sort_by(&:upcase).
const byUpcase = (paths) => paths.map((path) => [path, Buffer.from(path.toUpperCase())]).sort(([, a], [, b]) => Buffer.compare(a, b)).map(([path]) => path)

// PathList#read_file_system: `**/*` with FNM_DOTMATCH. Links are not entered, but a link to a directory is
// listed as one; a directory whose path ends in `.` is skipped.
export function listPod(root, where) {
  const files = []
  const dirs = []
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = `${prefix}${entry.name}`
      const full = join(dir, entry.name)
      const isDir = entry.isDirectory() || (entry.isSymbolicLink() && statSync(full, { throwIfNoEntry: false })?.isDirectory() === true)
      if (!isDir) files.push(path)
      else if (!path.endsWith('.')) dirs.push(path)
      if (entry.isDirectory()) walk(full, `${path}/`)
    }
  }
  try {
    walk(root, '')
  } catch (error) {
    throw new PodError(`its directory ${quote(root)} cannot be read`, where, { cause: error })
  }
  const list = { where, files: byUpcase(files), dirs: byUpcase(dirs), cache: new Map() }
  list.lowerDirs = new Set(list.dirs.map((dir) => dir.toLowerCase()))
  return list
}

// PathList#relative_glob: matches in the list's order, pattern by pattern.
export function glob(list, patterns, { dirPattern, exclude = [], includeDirs = false } = {}) {
  if (patterns.length === 0) return []
  const key = JSON.stringify([patterns, dirPattern, exclude, includeDirs])
  if (list.cache.has(key)) return list.cache.get(key)
  const all = includeDirs ? [...list.files, ...list.dirs] : list.files
  const exact = new Set(all)
  let found = patterns.flatMap((pattern) => {
    if (typeof pattern !== 'string') throw new PodError(`a file pattern that is no text, ${JSON.stringify(pattern)}`, list.where)
    if (exact.has(pattern)) return [pattern]
    const isDir = list.lowerDirs.has(pattern.toLowerCase().replace(/\/$/u, ''))
    const full = isDir && dirPattern !== undefined ? `${pattern.endsWith('/') ? pattern : `${pattern}/`}${dirPattern}` : pattern
    const expanded = expandBraces(full)
    if (expanded === undefined) throw new PodError(`the file pattern ${quote(pattern)} is too long, expands to too many, or has a backslash in braces`, list.where)
    return all.filter(anyMatcher(expanded))
  })
  if (exclude.length > 0) {
    const excluded = new Set(glob(list, exclude, { dirPattern: '**/*', includeDirs }))
    found = found.filter((path) => !excluded.has(path))
  }
  list.cache.set(key, found)
  return found
}

// The order Dir.glob walks in: by the names in each directory, one with what is in it before the next. Braces with
// no `**` before them are taken in turn, one alternative after another, as `turn` says of a path.
function inWalkOrder(paths, at, turn) {
  const keys = paths.map((path) => [path, turn === undefined ? path.split('/') : path.split('/').toSpliced(at, 0, turn(path))])
  const compare = (a, b) => {
    const i = a.findIndex((one, index) => one !== b[index])
    if (i === -1 || i >= b.length) return a.length - b.length
    return typeof a[i] === 'number' ? a[i] - b[i] : byBytes(a[i], b[i])
  }
  return keys.sort(([, a], [, b]) => compare(a, b)).map(([path]) => path)
}

// Dir.glob from `dir`, for a podspec that lists files itself: files and directories, in Ruby's order since 3.0,
// which was the first to sort them. Only what is under the pattern's part before its first wildcard is listed, and
// case is ignored, as on a Mac's volume.
export function dirGlob(dir, pattern, where) {
  const segments = pattern.split('/')
  const literal = segments.findIndex((segment) => /[*?[{\\]/u.test(segment))
  if (pattern.startsWith('/') || literal === -1) throw new PodError(`a glob of ${quote(pattern)}, which is from no directory of the podspec's, or has no wildcard`, where)
  const rest = segments.slice(literal)
  if (rest.some((segment) => ['', '.', '..'].includes(segment))) throw new PodError(`a glob of ${quote(pattern)}, which has no name, a \`.\` or a \`..\` after a \`/\` past its first wildcard`, where)
  const base = segments.slice(0, literal).join('/')
  if (statSync(join(dir, base), { throwIfNoEntry: false })?.isDirectory() !== true) return []
  const found = glob(listPod(join(dir, base), where), [rest.join('/')], { includeDirs: true })
  const at = rest.findIndex((segment) => segment === '**' || segment.includes('{'))
  const turns = rest[at]?.includes('{') ? expandBraces(rest.join('/')).map((one) => anyMatcher([one])) : undefined
  const ordered = inWalkOrder(found, at, turns && ((path) => turns.findIndex((matches) => matches(path))))
  return ordered.map((path) => (base === '' ? path : `${base}/${path}`))
}
