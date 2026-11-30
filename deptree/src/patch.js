// A patch as `pnpm patch-commit` writes one, each hunk applied where it says, byte for byte. A patch that
// needs pnpm's fuzz (twenty lines away, trailing whitespace dropped, a context-free insert a line early)
// is refused, so one applied here leaves the file as pnpm would.

import { utf8fromString } from '@exodus/bytes/utf8.js'
import { applyChangeSet, parseDiff } from '@preventive/diff'
import { DeptreeError, quote } from './error.js'
import { UNSAFE, isInside } from './mount.js'
import { decodeUtf8 } from './project.js'

const HEADER = 'diff --git a/'
const MODE = /^(?:new|deleted) file mode (100644|100755)$/u
const INDEX = /^index [\da-f]+\.\.[\da-f]+(?: 100644| 100755)?$/u
const SIMILARITY = /^similarity index (?:100|[1-9]?\d)%$/u
const RENAME_FROM = 'rename from '
const RENAME_TO = 'rename to '
const HUNK_LINE = /^(?:@@ |[ +\\-]|$)/u

function pathOf(header) {
  const rest = header.slice(HEADER.length)
  const path = rest.slice(0, (rest.length - 3) / 2)
  return rest === `${path} b/${path}` ? path : undefined
}

// git quotes a path with a control or by default any non-ASCII character; of what it leaves unquoted,
// what the lockfile reader refuses in a path is refused too
function checkPath(path, where, message = 'expected a header naming one relative path on both sides') {
  if (path === undefined || path.startsWith('"') || UNSAFE.test(path) || !isInside(path)) throw new DeptreeError(message, where)
  return path
}

// A rename's paths are its `rename from` and `rename to` lines', which the header names too, though
// ambiguously where one holds " b/". pnpm 11 trims each, pnpm 12 does not; and pnpm 12 loses a file renamed
// into a node_modules from its side-effects cache, where pnpm 11 keeps it.
function renameOf(lines, where) {
  const from = lines.find((line) => line.startsWith(RENAME_FROM))?.slice(RENAME_FROM.length)
  const to = lines.find((line) => line.startsWith(RENAME_TO))?.slice(RENAME_TO.length)
  if (from === undefined && to === undefined) return undefined
  const message = 'expected a header naming the two relative paths its rename lines do'
  if (from === undefined || to === undefined || lines[0] !== `${HEADER}${from} b/${to}`) throw new DeptreeError(message, where)
  for (const path of [from, to]) {
    checkPath(path, where, message)
    if (path.trim() !== path) throw new DeptreeError(`${quote(path)} begins or ends in whitespace, which pnpm 11 trims and pnpm 12 keeps, which is not supported`, where)
    if (path.split('/').includes('node_modules')) throw new DeptreeError(`${quote(path)} goes through a node_modules, which is not supported: pnpm 12 loses a file renamed into one from its side-effects cache, and pnpm 11 keeps it`, where)
  }
  return { from, path: to }
}

// The `---`/`+++` pair may be left out where the file has no hunks. A
// rename's own lines come first, and with no mode change.
function readHeader(lines, from, path, where) {
  let change = from === undefined ? 'modify' : 'rename'
  let mode = 0o644
  let i = 1
  if (from !== undefined) {
    if (!SIMILARITY.test(lines[1]) || lines[2] !== `${RENAME_FROM}${from}` || lines[3] !== `${RENAME_TO}${path}`) {
      throw new DeptreeError('expected the similarity index, rename from and rename to lines right after the header, as git writes a rename that keeps the mode', where)
    }
    i = 4
  }
  for (; i < lines.length && !lines[i].startsWith('--- ') && !lines[i].startsWith('@@ '); i++) {
    const m = MODE.exec(lines[i])
    if (m !== null && change === 'modify') {
      change = lines[i].startsWith('new') ? 'create' : 'delete'
      mode = m[1] === '100755' ? 0o755 : 0o644
    } else if (!INDEX.test(lines[i])) throw new DeptreeError(`${quote(lines[i])} is not supported`, where)
  }
  if (lines[i]?.startsWith('--- ')) {
    const old = change === 'create' ? '/dev/null' : `a/${from ?? path}`
    const fresh = change === 'delete' ? '/dev/null' : `b/${path}`
    if (lines[i] !== `--- ${old}` || lines[i + 1] !== `+++ ${fresh}`) throw new DeptreeError(`expected "--- ${old}" and "+++ ${fresh}"`, where)
    i += 2
  }
  return { change, mode, body: i }
}

// parseDiff passes over what it does not read, so every line is checked to
// be one a hunk holds, and every one of those to be in a hunk.
function readHunks(lines, where) {
  if (lines.length === 0) return { hunks: [], blocks: [] }
  if (!lines.every((line) => HUNK_LINE.test(line))) throw new DeptreeError('expected only hunks after the header', where)
  const files = parseDiff(`${lines.join('\n')}\n`)
  const hunks = files.flatMap((file) => file.hunks)
  let heads = 0
  let held = 0
  for (const line of lines) {
    if (line.startsWith('@@ ')) heads++
    else if (!line.startsWith('\\')) held++
  }
  if (files.length !== 1 || files[0].format !== 'unified' || hunks.length !== heads || hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0) !== held) {
    throw new DeptreeError('expected unified hunks and nothing between them', where)
  }
  return { hunks, blocks: files[0].blocks }
}

// git writes no carriage return in a header or an `@@` line. One in a hunk's
// other lines is the file's own, as a CRLF file's lines end in one.
function checkReturns(lines, where) {
  let inHunks = false
  for (const line of lines) {
    inHunks ||= line.startsWith('@@ ')
    if (line.includes('\r') && (!inHunks || line.startsWith('@@ '))) throw new DeptreeError('a carriage return is not supported', `${where}: ${quote(line)}`)
  }
}

export function parsePatch(text, where) {
  if (!text.startsWith(HEADER)) throw new DeptreeError(`expected ${quote(HEADER)} first`, where)
  return text.split(/\n(?=diff --git )/u).map((section) => {
    const lines = section.split('\n')
    if (lines.at(-1) === '') lines.pop()
    checkReturns(lines.slice(0, 1), where)
    const rename = renameOf(lines, `${where}: ${quote(lines[0])}`)
    const path = rename?.path ?? checkPath(pathOf(lines[0]), `${where}: ${quote(lines[0])}`)
    const here = rename === undefined ? `${where}: ${quote(path)}` : `${where}: ${quote(rename.from)} to ${quote(path)}`
    checkReturns(lines.slice(1), here)
    const { change, mode, body } = readHeader(lines, rename?.from, path, here)
    return { path, ...(rename && { from: rename.from }), change, mode, ...readHunks(lines.slice(body), here), where: here }
  })
}

function applyTo(text, { hunks, blocks, where }) {
  const records = text.split(/(?<=\n)/u)
  let end = 0
  for (const hunk of hunks) {
    const kept = hunk.lines.filter((line) => line.tag !== '+')
    if (hunk.oldStart < end || (kept.length === 0 && hunk.oldStart !== 0)) throw new DeptreeError('hunks out of order, or one with no context', where)
    for (const [index, line] of kept.entries()) {
      if (records[hunk.oldStart + index] !== line.text) throw new DeptreeError(`the hunk at line ${hunk.oldStart + 1} does not apply`, where)
    }
    end = hunk.oldStart + kept.length
  }
  return applyChangeSet(text, blocks)
}

function bytesOf(text, where) {
  if (!text.isWellFormed()) throw new DeptreeError('makes a file that is not well-formed text', where)
  return utf8fromString(text)
}

const parentsOf = (path) => path.split('/').slice(0, -1).map((_, index, names) => names.slice(0, index + 1).join('/'))

// Something at `path`, under it, or a file where a directory above it would be.
const isTaken = (files, path) => files.has(path) || files.keys().some((other) => other.startsWith(`${path}/`)) || parentsOf(path).some((dir) => files.get(dir)?.data !== undefined)

const fold = (path) => path.normalize('NFC').toUpperCase().toLowerCase()

// What is there that a file system blind to case and Unicode normalization, as macOS's, takes `path` or a
// directory above it for, though spelled otherwise: there pnpm would rename onto it or into it.
function respelled(files, path) {
  const wanted = new Map([...parentsOf(path), path].map((at) => [fold(at), at]))
  for (const key of files.keys()) {
    for (const at of [...parentsOf(key), key]) {
      const spelled = wanted.get(fold(at))
      if (spelled !== undefined && spelled !== at) return at
    }
  }
  return undefined
}

// `files` maps each path to `{ data, mode }` or `{ directory: true }`; a created file has the patch's mode, a renamed
// one its own. A deleted one leaves its directories, emptied or not, before pnpm 12. pnpm 12 leaves them on the install
// that patches, then takes the package from its side-effects cache as its files alone: a directory left with no file is not there.
export function applyPatch(files, patch, major) {
  const next = new Map(files)
  const renamed = []
  for (const file of patch) {
    const current = next.get(file.path)
    if (file.change === 'create') {
      if (isTaken(next, file.path)) throw new DeptreeError('creates a file that is there', file.where)
      next.set(file.path, { data: bytesOf(applyTo('', file), file.where), mode: file.mode })
      continue
    }
    if (file.change === 'rename') {
      const source = next.get(file.from)
      if (source?.data === undefined) throw new DeptreeError('renames a file that is not there', file.where)
      if (isTaken(next, file.path)) throw new DeptreeError('renames a file onto one that is there', file.where)
      const other = respelled(next, file.path)
      if (other !== undefined) throw new DeptreeError(`renames a file to a path that a file system blind to case and Unicode normalization, as macOS's, takes for ${quote(other)}, which is not supported`, file.where)
      const data = file.hunks.length === 0 ? source.data : bytesOf(applyTo(decodeUtf8(source.data, 'changes a file that is not UTF-8', file.where), file), file.where)
      next.delete(file.from)
      next.set(file.path, { data, mode: source.mode })
      renamed.push(file)
      continue
    }
    if (current?.data === undefined) throw new DeptreeError('changes a file that is not there', file.where)
    // A deletion git writes with --irreversible-delete has no hunks, and
    // says nothing of what it deletes.
    const result = file.change === 'delete' && file.hunks.length === 0 ? '' : applyTo(decodeUtf8(current.data, 'changes a file that is not UTF-8', file.where), file)
    if (file.change === 'delete') {
      if (result !== '') throw new DeptreeError('deletes a file it does not remove all of', file.where)
      next.delete(file.path)
      for (const dir of major < 12 ? parentsOf(file.path) : []) if (!next.has(dir)) next.set(dir, { directory: true })
    } else {
      next.set(file.path, { data: bytesOf(result, file.where), mode: current.mode })
    }
  }
  // pnpm 11 keeps a directory a rename leaves with no file; pnpm 12 drops it from its side-effects cache, as for a deletion.
  for (const file of renamed) {
    const dir = parentsOf(file.from).at(-1)
    if (dir !== undefined && !next.entries().some(([path, { data }]) => data !== undefined && path.startsWith(`${dir}/`))) {
      throw new DeptreeError(`leaves ${quote(dir)} with no file, which pnpm 11 keeps and pnpm 12 drops from its side-effects cache, which is not supported`, file.where)
    }
  }
  return next
}
