// A patch as `pnpm patch-commit` writes one, each hunk applied where it says, byte for byte. A patch that
// needs pnpm's fuzz (twenty lines away, trailing whitespace dropped, a context-free insert a line early)
// is refused, so one applied here leaves the file as pnpm would.

import { utf8fromString } from '@exodus/bytes/utf8.js'
import { PatchError, applyChangeSet, parseDiff } from '@preventive/diff'
import { DeptreeError, quote } from './error.js'
import { UNSAFE, fold, isInside, parentsOf } from './mount.js'
import { decodeUtf8 } from './project.js'

const HEADER = 'diff --git a/'
// git's extended header lines, each at most once and in the order it writes them (readHeader)
const CREATED = /^new file mode (100644|100755)$/u
const DELETED = /^deleted file mode (100644|100755)$/u
const OLD_MODE = /^old mode (100644|100755)$/u
const NEW_MODE = /^new mode (100644|100755)$/u
const SIMILARITY = /^similarity index ((?:100|[1-9]?\d)%)$/u
const RENAME_FROM = /^rename from (.*)$/u
const RENAME_TO = /^rename to (.*)$/u
const INDEX = /^index [\da-f]+\.\.[\da-f]+(?: 100644| 100755)?$/u
const HUNK_LINE = /^(?:@@ |[ +-]|\\ No newline at end of file$)/u
const RANGE = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/u

const modeOf = (bits) => (bits === undefined ? undefined : bits === '100755' ? 0o755 : 0o644)

// The extended header: a file created or deleted, or its mode changed; then a rename; then the index. Any
// other line, or one out of that order, is refused. Returns where what follows it starts.
function readHeader(lines, where) {
  let i = 1
  const refused = (at = i) => new DeptreeError(`${quote(lines[Math.min(at, lines.length - 1)])} is not supported`, where)
  // Lines git writes together, all or none: once the first is there, one missing is refused.
  const take = (...patterns) => {
    const taken = []
    for (const pattern of patterns) {
      const m = pattern.exec(lines[i] ?? '')
      if (m === null && taken.length > 0) throw refused()
      if (m === null) return taken
      taken.push(m[1])
      i++
    }
    return taken
  }
  const [created] = take(CREATED)
  const [deleted] = created === undefined ? take(DELETED) : []
  const kept = created === undefined && deleted === undefined
  const [oldMode, newMode] = kept ? take(OLD_MODE, NEW_MODE) : []
  if (newMode !== undefined && newMode === oldMode) throw refused(i - 1)
  const [, from, to] = kept ? take(SIMILARITY, RENAME_FROM, RENAME_TO) : []
  take(INDEX)
  if (i < lines.length && !lines[i].startsWith('--- ') && !lines[i].startsWith('@@ ')) throw refused()
  const change = [['create', created], ['delete', deleted], ['rename', from]].find(([, line]) => line !== undefined)?.[0] ?? 'modify'
  return { change, from, to, mode: modeOf(created ?? newMode), oldMode: modeOf(oldMode), body: i }
}

function pathOf(header) {
  const rest = header.slice(HEADER.length)
  const path = rest.slice(0, (rest.length - 3) / 2)
  return rest === `${path} b/${path}` ? path : undefined
}

// git quotes a path with a control or by default any non-ASCII character; of what it leaves unquoted,
// what the lockfile reader refuses in a path is refused too
function checkPath(path, where, message = 'expected a header naming one relative path on both sides') {
  if (path === undefined || path.startsWith('"') || UNSAFE.test(path) || !isInside(path)) throw new DeptreeError(message, where)
  if (path.trim() !== path) throw new DeptreeError(`${quote(path)} begins or ends in whitespace, which pnpm 10 and 11 trim and pnpm 12 keeps, which is not supported`, where)
  if (path.includes(' b/')) throw new DeptreeError(`${quote(path)} holds " b/", where pnpm 10 splits a \`diff --git\` line, which is not supported`, where)
  return path
}

// A rename's paths are its own lines', which the header names too.
function pathsOf(header, { from, to }, where) {
  if (from === undefined) return { path: checkPath(pathOf(header), where) }
  const message = 'expected a header naming the two relative paths its rename lines do'
  if (header !== `${HEADER}${from} b/${to}`) throw new DeptreeError(message, where)
  return { from: checkPath(from, where, message), path: checkPath(to, where, message) }
}

// pnpm 11 keeps a file the patch adds in a node_modules, and pnpm 12 one it changes there; one renamed out of
// a node_modules is refused too.
function checkAdded({ change, from, path, where }) {
  if ((change === 'create' || change === 'rename') && [from, path].some((named) => named?.split('/').includes('node_modules'))) {
    throw new DeptreeError('creates or renames a file in a node_modules, which pnpm 12 loses from its side-effects cache where the patch deletes one, which is not supported', where)
  }
}

// The `---`/`+++` pair, left out where there are no hunks, names the old path and the new, or /dev/null. git
// ends a name that holds a space with a tab, which pnpm 10 and 11 trim and pnpm 12 ends the name at.
const namesSide = (line, side) => line === side || (side.slice('--- '.length).includes(' ') && line === `${side}\t`)
function skipNames(lines, at, { change, from, path, where }) {
  if (!lines[at]?.startsWith('--- ')) return at
  const old = change === 'create' ? '/dev/null' : `a/${from ?? path}`
  const fresh = change === 'delete' ? '/dev/null' : `b/${path}`
  if (!namesSide(lines[at], `--- ${old}`) || !namesSide(lines[at + 1], `+++ ${fresh}`)) throw new DeptreeError(`expected "--- ${old}" and "+++ ${fresh}"`, where)
  return at + 2
}

// git writes a hunk's empty line as a space, which an editor may trim. Every pnpm, as parseDiff, reads one
// with none as that line where the hunk's count holds it. Past a count, pnpm 10 and 11 read it into the hunk
// and fail, and pnpm 12 drops the hunks after one before an `@@`.
function checkEmpty(lines, where) {
  let old = 0
  let fresh = 0
  for (const line of lines) {
    const range = RANGE.exec(line)
    if (range !== null) [old, fresh] = [Number(range[1] ?? 1), Number(range[2] ?? 1)]
    else if (line === '' && (old <= 0 || fresh <= 0)) throw new DeptreeError('expected an empty line only within a hunk\'s count, as a context line trimmed of its space, where pnpm 10 and 11 fail on another or pnpm 12 drops the hunks after it', where)
    else if (!line.startsWith('\\')) {
      if (!line.startsWith('+')) old--
      if (!line.startsWith('-')) fresh--
    }
  }
}

// parseDiff passes over what it does not read, so every line is checked to be one a hunk holds, and every
// one of those to be in a hunk. git writes no `\` line but its one mark.
function readHunks(lines, where) {
  if (lines.length === 0) return { hunks: [], blocks: [] }
  if (!lines.every((line) => line === '' || HUNK_LINE.test(line))) throw new DeptreeError('expected only hunks after the header', where)
  checkEmpty(lines, where)
  if (lines.some((line, i) => line.startsWith('\\') && !/^[ +-]/u.test(lines[i - 1] ?? ''))) throw new DeptreeError('expected a no-newline mark only right after a line of a hunk, once, as git writes it, where pnpm 12 fails on another', where)
  let files
  try {
    files = parseDiff(`${lines.join('\n')}\n`)
  } catch (error) {
    if (!(error instanceof PatchError)) throw error
    throw new DeptreeError('expected unified hunks and nothing between them', where, { cause: error })
  }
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
  // Each as git writes it: pnpm 12 refuses hunks out of order on the new side, and every pnpm applies a
  // deletion after an addition at the file's end otherwise.
  if (hunks.some((hunk) => hunk.lines.some((line, i) => line.tag === '-' && hunk.lines[i - 1]?.tag === '+'))) throw new DeptreeError('expected a change\'s deletions before its additions, as git writes them', where)
  let moved = 0
  for (const hunk of hunks) {
    if (hunk.newStart !== hunk.oldStart + moved) throw new DeptreeError(`expected the hunk at line ${hunk.oldStart + 1} to start on the new side where git puts it`, where)
    for (const line of hunk.lines) moved += line.tag === '+' ? 1 : line.tag === '-' ? -1 : 0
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

// Each file is one of `{ path, change, mode?, oldMode?, from?, hunks, blocks, where }`: `mode` the one a
// created file has or a mode change makes, `from` a rename's old path. git names a path in one part alone.
export function parsePatch(text, where) {
  if (!text.startsWith(HEADER)) throw new DeptreeError(`expected ${quote(HEADER)} first`, where)
  if (!text.endsWith('\n')) throw new DeptreeError('expected a newline at the end, as git writes one, without which pnpm 12 drops the patched file\'s last newline', where)
  const named = new Set()
  // That newline alone is dropped: an empty line is one pnpm 10 and 11 read into a hunk.
  return text.slice(0, -1).split(/\n(?=diff --git )/u).map((section) => {
    const lines = section.split('\n')
    checkReturns(lines.slice(0, 1), where)
    const at = `${where}: ${quote(lines[0])}`
    checkReturns(lines.slice(1), at)
    const { change, from, to, mode, oldMode, body } = readHeader(lines, at)
    const paths = pathsOf(lines[0], { from, to }, at)
    const here = paths.from === undefined ? `${where}: ${quote(paths.path)}` : `${where}: ${quote(paths.from)} to ${quote(paths.path)}`
    for (const path of new Set([paths.from ?? paths.path, paths.path])) {
      if (named.has(path)) throw new DeptreeError(`${quote(path)} is in another part of the patch too, which is not supported`, here)
      named.add(path)
    }
    const file = { ...paths, change, mode, oldMode, where: here }
    checkAdded(file)
    const hunks = readHunks(lines.slice(skipNames(lines, body, file)), here)
    if (change === 'create' && hunks.hunks.length > 1) throw new DeptreeError('creates a file in more than one hunk, which pnpm 10 and 11 write the first of alone and pnpm 12 fails on, which is not supported', here)
    return { ...file, ...hunks }
  })
}

// `pnpm patch-commit` has git take a last line with a newline for one without, which it then writes as context in
// either form, and drops the no-newline mark a patch ends with. Every pnpm passes over the newline of what it
// matches, and leaves the file's end as it is where no line deleted or added is marked.
function applyTo(text, { hunks, blocks, where }) {
  const unended = text !== '' && !text.endsWith('\n') && !hunks.some((hunk) => hunk.lines.some((line) => !line.text.endsWith('\n')))
  const whole = unended ? `${text}\n` : text
  const records = whole.split(/(?<=\n)/u)
  let end = 0
  for (const hunk of hunks) {
    const kept = hunk.lines.filter((line) => line.tag !== '+')
    if (hunk.oldStart < end || (kept.length === 0 && hunk.oldStart !== 0)) throw new DeptreeError('hunks out of order, or one with no context', where)
    // A line with no newline is its side's last, and the file's; one the hunk keeps matches the last alone.
    const made = hunk.lines.filter((line) => line.tag !== '-')
    const marked = made.findIndex((line) => !line.text.endsWith('\n'))
    if (marked !== -1 && (marked !== made.length - 1 || hunk.oldStart + kept.length !== (text === '' ? 0 : records.length))) {
      throw new DeptreeError(`the hunk at line ${hunk.oldStart + 1} ends a line with no newline away from the file's end, where pnpm drops the file's last newline instead, which is not supported`, where)
    }
    for (const [index, line] of kept.entries()) {
      const record = records[hunk.oldStart + index]
      if (record !== line.text && !(line === hunk.lines.at(-1) && line.tag === ' ' && record === `${line.text}\n`)) throw new DeptreeError(`the hunk at line ${hunk.oldStart + 1} does not apply`, where)
    }
    end = hunk.oldStart + kept.length
  }
  const applied = applyChangeSet(whole, blocks)
  return unended ? applied.replace(/\n$/u, '') : applied
}

function bytesOf(text, where) {
  if (!text.isWellFormed()) throw new DeptreeError('makes a file that is not well-formed text', where)
  return utf8fromString(text)
}

// A file is created or renamed only where nothing is, under it or as a file above it, nor anything a file
// system blind to case and Unicode normalization, as macOS's, takes it or a directory above it for.
function checkFree(files, { change, path, where }) {
  if (files.has(path) || files.keys().some((other) => other.startsWith(`${path}/`)) || parentsOf(path).some((dir) => files.get(dir)?.data !== undefined)) {
    throw new DeptreeError(change === 'create' ? 'creates a file that is there' : 'renames a file onto one that is there', where)
  }
  const wanted = new Map([...parentsOf(path), path].map((at) => [fold(at), at]))
  const other = files.keys().flatMap((key) => [...parentsOf(key), key]).find((at) => (wanted.get(fold(at)) ?? at) !== at)
  if (other !== undefined) throw new DeptreeError(`${change === 'create' ? 'creates' : 'renames'} a file to a path that a file system blind to case and Unicode normalization, as macOS's, takes for ${quote(other)}, which is not supported`, where)
}

function modeAfter(current, { mode, oldMode, where }) {
  if (oldMode === undefined) return mode ?? current.mode
  if (current.mode !== oldMode) throw new DeptreeError(`changes the mode of a file from ${oldMode.toString(8)}, which is not its mode`, where)
  return mode
}

// `files` maps each path to `{ data, mode }` or `{ directory: true }`. A deleted file leaves its directories,
// emptied or not, where `keepsEmptied`, as pnpm 11 and 10 from 10.2.1 do; pnpm 12, and 10 before 10.2.1, only
// on the install that patches, as their side-effects cache holds a package's files alone.
export function applyPatch(files, patch, keepsEmptied) {
  const next = new Map(files)
  for (const file of patch) {
    const current = file.change === 'create' ? { data: new Uint8Array() } : next.get(file.from ?? file.path)
    if (current?.data === undefined) throw new DeptreeError(`${file.from === undefined ? 'changes' : 'renames'} a file that is not there`, file.where)
    // A deletion git writes with --irreversible-delete has no hunks, and says nothing of what it deletes; a
    // rename or mode change with none leaves the bytes as they are, text or not.
    const text = () => applyTo(decodeUtf8(current.data, 'changes a file that is not UTF-8', file.where), file)
    if (file.change === 'delete') {
      if (file.hunks.length > 0 && text() !== '') throw new DeptreeError('deletes a file it does not remove all of', file.where)
      next.delete(file.path)
      for (const dir of keepsEmptied ? parentsOf(file.path) : []) if (!next.has(dir)) next.set(dir, { directory: true })
      continue
    }
    if (file.change === 'create' || file.change === 'rename') checkFree(next, file)
    if (file.from !== undefined) next.delete(file.from)
    next.set(file.path, { data: file.hunks.length === 0 ? current.data : bytesOf(text(), file.where), mode: modeAfter(current, file) })
  }
  // Once every file is in, as a later one may be in the directory a rename leaves.
  for (const { from, where } of patch) {
    const dir = from === undefined ? undefined : parentsOf(from).at(-1)
    if (dir !== undefined && !next.entries().some(([path, { data }]) => data !== undefined && path.startsWith(`${dir}/`))) {
      throw new DeptreeError(`leaves ${quote(dir)} with no file, which pnpm 11 keeps and pnpm 12 drops from its side-effects cache, which is not supported`, where)
    }
  }
  return next
}
