// The files pnpm's directory fetcher installs of a `file:` dependency: npm-packlist 5.1.3 for pnpm 10, 10.0.4
// for 11, pnpm 12's own from 12.3, a port of the latter from 12.15 and in part from 12.11, of whose glob syntax
// only `*`, `?` and `**`, read alike, are followed. Refused: a link the walk meets, which they treat
// differently, and a mode no checkout has under umask 022 or 002.

import { utf8fromStringLoose, utf8toString } from '@exodus/bytes/utf8.js'
import { compareVersions, valid } from '@preventive/upstream/semver.js'
import { normalize } from '@preventive/vfs/path.js'
import { DeptreeError, quote } from '../error.js'
import { readBytes } from '../project.js'
import { gitignoreGlob, matched, matchedOrParents } from './gitignore.js'
import { VCS, fieldPath, fieldPaths12, pack10, pack11, pack12, reincluded, staysInside, walkPorted } from './npm-packlist.js'

const MODES = new Set([0o644, 0o664, 0o755, 0o775])

// How deep a directory is walked: each entry is matched against the rules
// of every directory above it, which takes time growing with the cube.
const MAX_DEPTH = 100

// The directory by paths from it, `.` parts and all, which refuses a link
// on the way to anything it is asked of.
function viewOf(project, dir, where) {
  const types = new Map()
  const absolute = (rel) => `/${[dir, ...rel.split('/').filter((part) => part !== '' && part !== '.')].filter(Boolean).join('/')}`
  const type = (rel) => {
    const path = absolute(rel)
    if (!types.has(path)) {
      let found
      try {
        found = project.lstat(path).type
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error
      }
      if (found === 'symlink') throw new DeptreeError('a link in a directory pnpm installs a copy of is not supported', `${where}: ${quote(normalize(rel))}`)
      types.set(path, found)
    }
    return types.get(path)
  }
  const view = {
    // What `rel` is once normalized, as path.join would; nothing outside.
    type(rel) {
      const normal = normalize(rel)
      if (normal === '..' || normal.startsWith('../')) return undefined
      const parts = normal.split('/').filter((part) => part !== '' && part !== '.')
      for (let i = 1; i < parts.length; i++) if (type(parts.slice(0, i).join('/')) !== 'directory') return undefined
      const found = parts.length === 0 ? 'directory' : type(parts.join('/'))
      return rel.endsWith('/') && found !== 'directory' ? undefined : found
    },
    entries(rel) {
      if (view.type(rel) !== 'directory') return undefined
      if (normalize(rel).split('/').length > MAX_DEPTH) throw new DeptreeError(`a directory nested more than ${MAX_DEPTH} deep, each of whose entries the packlists match against the rules of every directory above it, is not supported`, `${where}: ${quote(normalize(rel))}`)
      return project.readdir(absolute(rel))
    },
    text(rel, here) {
      if (view.type(rel) !== 'file') throw new DeptreeError('it is not a file, which pnpm fails to read', here)
      try {
        return utf8toString(readBytes(project, absolute(rel)))
      } catch {
        throw new DeptreeError('it is not UTF-8, which is not supported', here)
      }
    },
    bytes: (rel) => readBytes(project, absolute(rel)),
    lstat: (rel) => project.lstat(absolute(rel)),
  }
  return view
}

// pnpm 12's lists of names before 12.15.
const CRUFT = new Set(['.npmrc', 'npm-debug.log', '.DS_Store', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml'])
const alwaysExcluded = (rel) => CRUFT.has(rel.split('/').at(-1)) || rel.split('/').some((part) => VCS.has(part)) || rel.endsWith('.orig')
const asciiLower = (name) => name.replaceAll(/[A-Z]/gu, (char) => char.toLowerCase())
const alwaysIncluded = (name) => asciiLower(name) === 'package.json' || ['readme', 'license', 'licence'].some((start) => asciiLower(name).startsWith(start))
const alwaysIncludedPorted = (name) => /^(?:package\.json|(?:readme|copying|license|licence)(?:\..*[^~$])?)$/su.test(asciiLower(name))
const ALTERNATES = new Set(['package.yaml', 'package.json5'])
const isIgnoreFile = (rel) => ['.npmignore', '.gitignore'].includes(rel.split('/').at(-1))

// pnpm 12 makes one regexp of the globs of an ignore file, or of `files`,
// and drops them all where it grows too large, which none does below twice
// this many bytes of them.
const MAX_GLOBS_12 = 16 * 1024
const checkGlobs12 = (lines, what, where) => {
  if (lines.reduce((sum, line) => sum + utf8fromStringLoose(line).length + 1, 0) > MAX_GLOBS_12) throw new DeptreeError(`${what} of more than ${MAX_GLOBS_12 / 1024} KiB, all of which pnpm 12 may drop as too large a regexp, is not supported`, where)
}

// pnpm 12's `files` allowlist: its matcher, or undefined where no entry is
// one, and the files it names outright.
function filesOf12(view, files, where) {
  checkGlobs12(files, 'its package.json has `files`', where)
  const globs = []
  for (const entry of files) {
    const path = fieldPath(entry)
    if (path !== '') globs.push(gitignoreGlob(path.startsWith('!') ? path : `/${path}`, `${where}: files[${quote(entry)}]`))
  }
  const named = new Set(files.filter((entry) => !entry.startsWith('!') && !entry.endsWith('/') && !/[*?[\]{}]/u.test(entry)).map(fieldPath).filter((path) => path !== '' && !path.split('/').includes('..') && view.type(path) === 'file'))
  return { globs: globs.length > 0 ? globs : undefined, named }
}

function includedBy12(globs, rel, named, since) {
  if (since('12.8.0') && globs.some((glob) => glob.whitelist) && !named.has(rel)) {
    const parts = rel.split('/')
    for (let i = parts.length - 1; i >= 0; i--) if (matched(globs, parts.slice(0, i).join('/'), true) === 'whitelist') return false
  }
  return matchedOrParents(globs, rel) === 'ignore'
}

// The ignore crate's walk: each directory's .npmignore and, unless the top
// has one, .gitignore, the nearest to match a path deciding, an .npmignore's
// before any .gitignore's. Neither is read where `files` has a matcher.
function walk12(view, { globs }, where) {
  const useGit = view.type('.npmignore') !== 'file'
  const found = []
  const visit = (rel, stack) => {
    const names = view.entries(rel)
    const own = { dir: rel }
    for (const [key, name] of [['custom', '.npmignore'], ['git', '.gitignore']]) {
      if (globs === undefined && (key === 'custom' || useGit) && names.includes(name)) {
        const path = rel === '' ? name : `${rel}/${name}`
        const here = `${where}: ${quote(path)}`
        const lines = view.text(path, here).split('\n')
        checkGlobs12(lines, 'an ignore file', here)
        own[key] = lines.map((line, i) => (i === 0 ? line.replace(/^\uFEFF/u, '') : line).replace(/\r$/u, '')).map((line) => gitignoreGlob(line, here)).filter(Boolean)
      }
    }
    const chain = [own, ...stack]
    for (const name of names) {
      const path = rel === '' ? name : `${rel}/${name}`
      if ((rel === '' && name === 'node_modules') || VCS.has(name)) continue
      const isDir = view.type(path) === 'directory'
      const verdict = (key) => chain.values().map((level) => level[key] === undefined ? undefined : matched(level[key], level.dir === '' ? path : path.slice(level.dir.length + 1), isDir)).find(Boolean)
      if ((verdict('custom') ?? verdict('git')) === 'ignore') continue
      if (isDir) visit(path, chain)
      else found.push(path)
    }
  }
  visit('', [])
  return found
}

// pnpm 12 before 12.3 takes every file outside a node_modules, whatever the ignore files and `files` say.
function everyFile(view) {
  const visit = (rel) => view.entries(rel).filter((name) => name !== 'node_modules').flatMap((name) => {
    const path = rel === '' ? name : `${rel}/${name}`
    return view.type(path) === 'directory' ? visit(path) : [path]
  })
  return visit('')
}

// pnpm 12 from 12.3 and before 12.15. From 12.7 it keeps a package.yaml and a package.json5 too, and from 12.8
// nothing below a directory `files` leaves out but the files it names outright. From 12.11 it reads ignore files
// as npm-packlist does, but not yet `files`, from 12.11.1 leaves out the ignore files themselves, from 12.13 keeps
// nothing for a list with no entry, and from 12.14 reads the ignore files below a top with `files`, and keeps what
// browser names.
function packEarly12(view, manifest, where, since) {
  const files = Array.isArray(manifest.files) ? filesOf12(view, manifest.files, where) : {}
  if (Array.isArray(manifest.files) && since('12.13.0')) files.globs ??= []
  const fields = fieldPaths12(manifest, since('12.14.0'))
  const always = since('12.11.0') ? alwaysIncludedPorted : alwaysIncluded
  const walk = () => walkPorted(view, {
    reads: { top: files.globs === undefined, below: files.globs === undefined || since('12.14.0') },
    rules: files.globs === undefined && since('12.14.0') ? fields.filter(staysInside).map(reincluded) : [],
    named: since('12.14.0') ? files.named : undefined,
    prunes: (name, top) => VCS.has(name) || (top && name === 'node_modules'),
  }, where)
  const keeps = (rel) => {
    if (since('12.11.1') && isIgnoreFile(rel)) return files.globs !== undefined && (!rel.includes('/') || files.named.has(rel)) && matched(files.globs, rel, false) === 'ignore'
    return files.globs === undefined || includedBy12(files.globs, rel, files.named, since) || (!rel.includes('/') && always(rel)) || fields.includes(rel)
  }
  const kept = new Set([...since('12.11.0') ? walk() : walk12(view, files, where)].filter((rel) => !alwaysExcluded(rel) && keeps(rel)))
  for (const name of view.entries('')) {
    if (!alwaysExcluded(name) && (always(name) || (since('12.7.0') && ALTERNATES.has(asciiLower(name)))) && view.type(name) === 'file') kept.add(name)
  }
  // A main, bin or, from 12.14, browser path that stays inside, kept as it is spelled.
  for (const path of fields) {
    if (!staysInside(path) || alwaysExcluded(path) || (since('12.11.1') && path.includes('/') && isIgnoreFile(path)) || view.type(path) !== 'file') continue
    const parts = path.split('/')
    if (parts.some((part) => part === '' || part === '.') || parts[0] === 'node_modules') throw new DeptreeError(`main or bin names ${quote(path)}, which pnpm 12 keeps as it is spelled, and which is not supported`, where)
    kept.add(path)
  }
  return kept
}

const bundles = (list) => Boolean(list) && !(Array.isArray(list) && list.length === 0)

function checkManifest(manifest, pnpm, view, where) {
  const { files, bin } = manifest
  if (bundles(manifest.bundleDependencies) || bundles(manifest.bundledDependencies)) throw new DeptreeError('a directory with bundled dependencies is not supported', where)
  if (files !== undefined && files !== null && !(Array.isArray(files) && files.every((entry) => typeof entry === 'string'))) throw new DeptreeError('its package.json has `files` that is not a list of strings, which is not supported', where)
  if (Array.isArray(bin) && bin.some((path) => typeof path !== 'string') && !pnpm.startsWith('11.') && !pnpm.startsWith('12.')) throw new DeptreeError('its package.json has a bin list with other than strings, which npm-packlist then reads unnormalized, and which is not supported', where)
  if (!pnpm.startsWith('11.')) return
  if (bin !== null && typeof bin === 'object' && Object.values(bin).some((path) => typeof path !== 'string')) throw new DeptreeError('its package.json has a bin that is not a string, which pnpm 11 fails on', where)
  if (compareVersions(pnpm, '11.28.0') < 0 && view.text('package.json', where).startsWith('\uFEFF')) throw new DeptreeError('its package.json starts with a byte order mark, which pnpm 11 fails on before 11.28', where)
}

// `version` is the version that installs, as host.pnpm gives it: `v11.28.2`
// is read as 11.28.2.
export function packDirectory(project, dir, manifest, version, where) {
  const pnpm = valid(version)
  const view = viewOf(project, dir, where)
  checkManifest(manifest, pnpm, view, where)
  const major = Number(pnpm.split('.')[0])
  const since = (from) => compareVersions(pnpm, from) >= 0
  const kept = major >= 12 ? (since('12.15.0') ? pack12 : since('12.3.0') ? packEarly12 : everyFile)(view, manifest, where, since)
    : major === 11 ? pack11(view, manifest, where, { alternates: since('11.28.0'), namesBin: since('11.28.10'), skipsStaged: since('11.28.11') })
      : pack10(view, view.text('package.json', where).startsWith('\uFEFF') ? undefined : manifest, where, major === 10 && since('10.31.0') ? '5.1.9' : '5.1.6')
  const files = new Map()
  for (const rel of [...new Set([...kept].map((path) => path.replace(/^\.\//u, '')))].sort()) {
    const here = `${where}: ${quote(rel)}`
    if (rel.split('/').some((part) => part === '' || part === '.')) throw new DeptreeError('pnpm keeps it as a pattern spells it, which is not supported', here)
    const { mode } = view.lstat(rel)
    if (!MODES.has(mode)) throw new DeptreeError(`its mode, ${mode.toString(8)}, is not 644, 664, 755 or 775, which is not supported`, here)
    // pnpm 12.8.0 installs each at 644, whatever its own mode, which 12.8.1 fixed.
    if (pnpm === '12.8.0' && mode !== 0o644) throw new DeptreeError(`its mode, ${mode.toString(8)}, is not 644, which pnpm 12.8.0 installs it at, and that is not supported`, here)
    files.set(rel, { data: view.bytes(rel), mode })
  }
  return files
}
