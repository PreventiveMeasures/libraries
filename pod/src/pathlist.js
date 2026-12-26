// A pod's directory as CocoaPods' PathList lists it and matches its file patterns, and Dir.glob, which a podspec
// read without Ruby may call. Paths are from the pod's directory.

import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { MAX_EXPANDED, anyMatcher, expandBraces } from '@preventive/deptree/src/cocoapods/fnmatch.js'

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

const tooMany = (pattern, where) => new PodError(`the file pattern ${quote(pattern)} is too long, expands to too many, or has a backslash in braces`, where)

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
    if (expanded === undefined) throw tooMany(pattern, list.where)
    return all.filter(anyMatcher(expanded))
  })
  if (exclude.length > 0) {
    const excluded = new Set(glob(list, exclude, { dirPattern: '**/*', includeDirs }))
    found = found.filter((path) => !excluded.has(path))
  }
  list.cache.set(key, found)
  return found
}

// ruby_brace_expand: a pattern for each alternative of the first braces, in turn, which may be empty or have braces
// in it, and for each of those after them. Undefined where they are too many.
function alternatives(pattern) {
  const cuts = []
  let depth = 0
  for (let i = 0; i < pattern.length && (depth > 0 || cuts.length === 0); i++) {
    if (pattern[i] === '\\') i++
    else if (pattern[i] === '{') depth++
    if (depth === 1 && ['{', ',', '}'].includes(pattern[i])) cuts.push(i)
    if (pattern[i] === '}' && depth > 0) depth--
  }
  if (cuts.length === 0 || depth > 0) return [pattern]
  const found = []
  for (const [n, end] of cuts.slice(1).entries()) {
    const those = alternatives(pattern.slice(0, cuts[0]) + pattern.slice(cuts[n] + 1, end) + pattern.slice(cuts.at(-1) + 1))
    if (those === undefined || found.length + those.length > MAX_EXPANDED) return undefined
    found.push(...those)
  }
  return found
}

// The order Dir.glob walks in: by the names in each directory, one with what is in it before the next. Among them
// is the turn of the braces, a number, where they are met.
function byWalk([, a], [, b]) {
  const i = a.findIndex((one, index) => one !== b[index])
  if (i === -1 || i >= b.length) return a.length - b.length
  return typeof a[i] === 'number' ? a[i] - b[i] : byBytes(a[i], b[i])
}

// Dir.glob from `dir`, for a podspec that lists files itself: files and directories, in Ruby's order since 3.0,
// which was the first to sort them. Only what is under the pattern's part before its first wildcard is listed, and
// case is ignored, as on a Mac's volume.
export function dirGlob(dir, pattern, where) {
  const segments = pattern.split('/')
  const literal = segments.findIndex((segment) => /[*?[{\\]/u.test(segment))
  if (pattern.startsWith('/') || literal === -1) throw new PodError(`a glob of ${quote(pattern)}, which is from no directory of the podspec's, or has no wildcard`, where)
  const rest = segments.slice(literal)
  const base = segments.slice(0, literal).join('/')
  // Braces with no `**` before them are taken in turn, one alternative after another, and what two of them match is
  // listed twice.
  const at = rest.findIndex((segment) => segment === '**' || segment.includes('{'))
  const braces = rest[at]?.includes('{') === true
  const turns = braces ? expandBraces(rest.join('/')) && alternatives(rest.join('/')) : [rest.join('/')]
  if (turns === undefined) throw tooMany(pattern, where)
  if (turns.some((one) => one.split('/').some((segment) => ['', '.', '..'].includes(segment)))) throw new PodError(`a glob of ${quote(pattern)}, which has no name, a \`.\` or a \`..\` after a \`/\` past its first wildcard`, where)
  let list
  try {
    list = listPod(join(dir, base), where)
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.cause?.code)) return []
    throw error
  }
  const found = turns.flatMap((one, turn) => glob(list, [one], { includeDirs: true }).map((path) => [path, braces ? path.split('/').toSpliced(at, 0, turn) : path.split('/')]))
  return found.sort(byWalk).map(([path]) => (base === '' ? path : `${base}/${path}`))
}
