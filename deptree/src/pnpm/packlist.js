// The files pnpm's directory fetcher installs of a `file:` dependency: npm-packlist 5.1.3 for pnpm 10, 10.0.4
// for 11, pnpm 12's own port, of whose glob syntax only `*`, `?` and `**`, read alike, are followed. Refused:
// a link the walk meets, which they treat differently, and a mode no checkout has under umask 022 or 002.

import { utf8toString } from '@exodus/bytes/utf8.js'
import { compareVersions, major as majorOf, valid } from '@preventive/upstream/semver.js'
import { normalize } from '@preventive/vfs/path.js'
import { DeptreeError, quote } from '../error.js'
import { within } from '../mount.js'
import { readBytes } from '../project.js'
import { pack10, pack11, pack12 } from './npm-packlist.js'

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
      if (!within('.', normal)) return undefined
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

const bundles = (list) => Boolean(list) && !(Array.isArray(list) && list.length === 0)

function checkManifest(manifest, major, where) {
  const { files, bin } = manifest
  if (bundles(manifest.bundleDependencies) || bundles(manifest.bundledDependencies)) throw new DeptreeError('a directory with bundled dependencies is not supported', where)
  if (files !== undefined && files !== null && !(Array.isArray(files) && files.every((entry) => typeof entry === 'string'))) throw new DeptreeError('its package.json has `files` that is not a list of strings, which is not supported', where)
  if (Array.isArray(bin) && bin.some((path) => typeof path !== 'string') && major < 11) throw new DeptreeError('its package.json has a bin list with other than strings, which npm-packlist then reads unnormalized, and which is not supported', where)
  if (major !== 11) return
  if (bin !== null && typeof bin === 'object' && Object.values(bin).some((path) => typeof path !== 'string')) throw new DeptreeError('its package.json has a bin that is not a string, which pnpm 11 fails on', where)
}

// `version` is the version that installs, as host.pnpm gives it: `v11.28.2`
// is read as 11.28.2.
export function packDirectory(project, dir, manifest, version, where) {
  const pnpm = valid(version)
  const major = majorOf(pnpm)
  const view = viewOf(project, dir, where)
  checkManifest(manifest, major, where)
  const kept = major >= 12 ? pack12(view, manifest, where)
    : major === 11 ? pack11(view, manifest, where, compareVersions(pnpm, '11.28.0') >= 0)
      : pack10(view, view.text('package.json', where).startsWith('\uFEFF') ? undefined : manifest, where, compareVersions(pnpm, '10.31.0') >= 0 ? '5.1.9' : '5.1.6')
  const files = new Map()
  for (const rel of [...new Set([...kept].map((path) => path.replace(/^\.\//u, '')))].sort()) {
    const here = `${where}: ${quote(rel)}`
    if (rel.split('/').some((part) => part === '' || part === '.')) throw new DeptreeError('pnpm keeps it as a pattern spells it, which is not supported', here)
    const { mode } = view.lstat(rel)
    if (!MODES.has(mode)) throw new DeptreeError(`its mode, ${mode.toString(8)}, is not 644, 664, 755 or 775, which is not supported`, here)
    files.set(rel, { data: view.bytes(rel), mode })
  }
  return files
}
