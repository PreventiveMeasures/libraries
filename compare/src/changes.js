import { proveTypeOnly } from '#types'
import { MAX_SCORE } from './similarity.js'
import { findRenames } from './renames.js'
import { checkBoolean, checkLimit, checkLineOptions, contentOf, textOf } from './text.js'
import { readTree, sameContent } from './tree.js'

// git's defaults: -M at 50%, diff.renameLimit at 1000.
const DEFAULT_RENAMES = 50
const DEFAULT_RENAME_LIMIT = 1000

// Code point order, which is git's byte order for UTF-8 paths; `<` on strings
// would put U+E000..U+FFFF after astral characters.
function byPath(a, b) {
  const shared = Math.min(a.length, b.length)
  for (let i = 0; i < shared; i++) {
    if (a[i] !== b[i]) return a.codePointAt(i) - b.codePointAt(i)
  }
  return a.length - b.length
}

function minimumScore(renames) {
  if (renames === false) return null
  const percent = renames === true ? DEFAULT_RENAMES : renames
  if (typeof percent !== 'number') throw new TypeError(`renames must be a boolean or a percentage, not ${typeof renames}`)
  if (!(percent > 0 && percent <= 100)) throw new RangeError(`renames must be a percentage above 0 and at most 100, not ${renames}`)
  return Math.max(1, Math.trunc(MAX_SCORE * percent / 100))
}

function checkOptions({ renamesByPath, renamesByForm, renameLimit, renameGroup, paths, lines }) {
  checkBoolean('renamesByPath', renamesByPath)
  checkBoolean('renamesByForm', renamesByForm)
  checkLimit('renameLimit', renameLimit)
  if (renameGroup !== null && typeof renameGroup !== 'function') throw new TypeError(`renameGroup must be a function, not ${typeof renameGroup}`)
  if (paths !== 'tree' && paths !== 'keys') throw new RangeError(`paths must be 'tree' or 'keys', not ${paths}`)
  checkBoolean('lines', lines)
}

const sameFile = (a, b) => sameContent(a, b) && (a.type !== 'file' || a.mode === b.mode)

const status = (kind, old, fresh, similarity = null) => ({ status: kind, old, new: fresh, similarity })

// As TypeScript names one, `.d.css.ts` for a `.css` file's.
const DECLARATION = /\.d\.(?:[^./]+\.)?[cm]?ts$/u

// null for a `.ts`, whose package says.
const fixedModule = (path) => (path.endsWith('.mts') ? 'module' : path.endsWith('.cts') ? 'commonjs' : null)

// A bare `export {}` as proveTypeOnly spells one: its blanks as the source has them, a comment within it a single blank.
const EXPORT_EMPTY = /^export\s*\{\s*\}\s*;?$/u

// A proof should never throw. Bytes are given as they are, held to UTF-8 by the proof.
function proven(file) {
  if (file === null) return { proven: true, runtime: '', loads: false }
  try {
    return textOf(file) === undefined ? { proven: false } : proveTypeOnly(file.data)
  } catch {
    return { proven: false }
  }
}

function stamped(change) {
  const sides = [change.old, change.new].filter((file) => file !== null)
  if (!sides.every((file) => file.type === 'file' && DECLARATION.test(file.path))) return change
  if (change.old && change.new && change.old.mode !== change.new.mode) return change
  const fresh = proven(change.new), old = proven(change.old)
  if (!old.proven || !fresh.proven) return change
  if (old.runtime !== fresh.runtime && !(change.old === null && EXPORT_EMPTY.test(fresh.runtime))) return change
  if (old.loads && change.old && change.new && change.old.path !== change.new.path && fixedModule(change.old.path) !== fixedModule(change.new.path)) return change
  return { ...change, typeOnly: true }
}

function pathChanges(old, fresh) {
  const added = [], changes = [], deleted = []
  for (const [path, file] of old) {
    const now = fresh.get(path)
    if (now === undefined) deleted.push(file)
    else if (now.type !== file.type) changes.push(status('type-changed', file, now))
    else if (!sameFile(file, now)) changes.push(status('modified', file, now))
  }
  for (const [path, file] of fresh) if (!old.has(path)) added.push(file)
  deleted.sort((a, b) => byPath(a.path, b.path))
  added.sort((a, b) => byPath(a.path, b.path))
  return { changes, deleted, added }
}

function renamePairs(deleted, added, { group, ...options }) {
  if (group === null) return findRenames(deleted, added, options)
  const pairs = new Map()
  const groupsOf = (files) => Map.groupBy(files.keys(), (i) => group(files[i].path))
  const sourcesBy = groupsOf(deleted)
  for (const [key, ds] of groupsOf(added)) {
    const ss = sourcesBy.get(key)
    if (ss === undefined) continue
    for (const [d, { source, score }] of findRenames(ss.map((s) => deleted[s]), ds.map((i) => added[i]), options)) pairs.set(ds[d], { source: ss[source], score })
  }
  return pairs
}

export function compareTrees(a, b, { renames = true, renamesByPath = true, renamesByForm = false, renameLimit = DEFAULT_RENAME_LIMIT, renameGroup = null, paths = 'tree', lines = true, horizon, whitespace, ignoreCase, shortest } = {}) {
  const minimum = minimumScore(renames)
  checkOptions({ renamesByPath, renamesByForm, renameLimit, renameGroup, paths, lines })
  const lineOptions = checkLineOptions({ horizon, whitespace, ignoreCase, shortest })
  const keys = paths === 'keys'
  const { changes, deleted, added } = pathChanges(readTree(a, 'old', keys), readTree(b, 'new', keys))
  const pairs = minimum === null ? new Map() : renamePairs(deleted, added, { minimum, limit: renameLimit, byPath: renamesByPath, byForm: renamesByForm, group: renameGroup })
  for (const [d, file] of added.entries()) {
    const pair = pairs.get(d)
    changes.push(pair === undefined ? status('added', null, file) : status('renamed', deleted[pair.source], file, Math.trunc(pair.score * 100 / MAX_SCORE)))
  }
  const moved = new Set(pairs.values().map(({ source }) => source))
  for (const [s, file] of deleted.entries()) if (!moved.has(s)) changes.push(status('deleted', file, null))
  changes.sort((x, y) => byPath((x.new ?? x.old).path, (y.new ?? y.old).path))
  return (lines ? changes.map((change) => ({ ...change, ...contentOf(change.old, change.new, lineOptions) })) : changes).map(stamped)
}
