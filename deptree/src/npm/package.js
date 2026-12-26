// A tarball as pacote has tar unpack it: files alone, so no empty directory; modes with read and write for
// all, less a 0o022 umask, and no execute bit added, as npm reads no packument for a resolved URL. What
// tar's releases read otherwise, or npm never packs, is refused.

import { DeptreeError, quote } from '../error.js'
import { fetchTarball, fromMirror, isModules, ownTarball, withDirs } from '../tarball.js'
import { checkRatio } from './ratio.js'

const UMASK = 0o022

// npm's URL, a scope's `/` as `/`, which npm may write `%2f`.
const asNpm = (url) => fromMirror(url).replace(/^(https:\/\/registry\.npmjs\.org\/@[^/]+)%2f/iu, '$1/')

export function registryTarball({ name, version, resolution }, where) {
  if (resolution === undefined) throw new DeptreeError('a package bundled in another is not supported', where)
  if (resolution.type === 'git') throw new DeptreeError('a git repository is not supported', where)
  if (resolution.tarball === undefined) throw new DeptreeError('a package with no resolved URL, which npm fetches by the registry\'s packument, whose bins it makes executable, is not supported', where)
  return ownTarball(asNpm(resolution.tarball), name, version, resolution.integrity, where)
}

const FILES = new Set(['file', 'contiguous-file'])

// One global header of a `comment` alone, as git archive writes its commit: tar's releases keep it on each entry
// and extract by nothing of it. They split a value at a newline into records, and merge a global header into the
// one before, which the archive reader replaces, so a second ahead of one entry would hide what the first sets.
const isCommentOnly = (globalPax, extended) => extended.filter(({ kind }) => kind === 'global').length <= 1 && globalPax.entries().every(([key, value]) => key === 'comment' && !value.includes('\n'))

// tar up to 7.5.15 (npm 10.9.8, 11.16 and before) reads a pax size into each header after the pax one up
// to its entry, so a long name, long link or global header between them, and all after, reads otherwise
function checkPaxSizes(entries, where) {
  for (const { storedName, pax, extended } of entries) {
    if (pax.has('size') && extended.findIndex(({ kind }) => kind === 'pax') < extended.length - 1) {
      throw new DeptreeError(`${quote(storedName)} has a pax size ahead of another extended header, which tar's releases read otherwise`, where)
    }
  }
}

function unpack(entries, where) {
  const files = new Map()
  const ignores = new Set()
  let top
  for (const { storedName, storedLinkname, type, mode, data, globalPax, extended } of entries) {
    const segments = storedName.replace(/(?<=.)\/$/u, '').split('/')
    if (segments.length > 1024 || /[\\\0]/u.test(storedName) || segments.some((segment) => segment === '.' || segment === '..')) {
      throw new DeptreeError(`${quote(storedName)} is a name tar reads otherwise`, where)
    }
    // `package//x` is `/x` once stripped, which tar 6.2.1 drops as escaping the package and tar 7 extracts at
    // `x`; an empty segment past it is resolved away by both
    if (segments[1] === '') throw new DeptreeError(`${quote(storedName)} has an empty segment after its top directory, which tar's releases read otherwise`, where)
    // tar 7 takes a drive's letter off `x:y`, whatever the OS, which can put it over another file
    if (/^[A-Za-z]:/u.test(segments[1])) throw new DeptreeError(`${quote(storedName)} has a drive letter after its top directory, which tar's releases read otherwise`, where)
    if (!isCommentOnly(globalPax, extended)) throw new DeptreeError(`${quote(storedName)} has a pax header tar's releases read otherwise`, where)
    if (top !== undefined && segments[0] !== top) throw new DeptreeError('the tarball has entries under more than one directory', where)
    top = segments[0]
    if (!FILES.has(type)) continue
    if (storedLinkname !== '') throw new DeptreeError(`${quote(storedName)} is a file with a link name, which tar's releases read otherwise`, where)
    if (segments.length === 1) throw new DeptreeError(`${quote(storedName)} is a file at the top of the tarball`, where)
    if (isModules(segments[1])) throw new DeptreeError(`${quote(storedName)} is in the package's own node_modules, where npm installs its dependencies, which is not supported`, where)
    if ((mode & 0o7000) !== 0) throw new DeptreeError(`${quote(storedName)} has a setuid, setgid or sticky bit, which is not supported`, where)
    // pacote tells a .gitignore's .npmignore by the name as stored, so `a//.gitignore` replaces `a/.npmignore`
    const stored = segments.slice(1).join('/')
    let path = segments.slice(1).filter((segment) => segment !== '').join('/')
    if (segments.at(-1) === '.npmignore') ignores.add(stored)
    else if (segments.at(-1) === '.gitignore') {
      if (ignores.has(stored.replace(/\.gitignore$/u, '.npmignore'))) continue
      path = path.replace(/\.gitignore$/u, '.npmignore')
    }
    // A .npmignore after a .gitignore renamed to it: its bytes, in the first's file and mode
    files.set(path, { data, mode: files.get(path)?.mode ?? ((mode | 0o666) & ~UMASK & 0o777) })
  }
  return withDirs(files, where)
}

export async function fetchNpmPackage(tarball, where, ratio, fetching) {
  const { bytes, entries, inflated, integrity, about } = await fetchTarball(tarball.name, tarball.version, tarball.integrity, where, fetching, tarball.tarball)
  await (ratio && checkRatio(bytes, inflated, where))
  checkPaxSizes(entries, where)
  return { ...unpack(entries, where), integrity, about }
}
