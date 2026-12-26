// Workspace globs as yarn and npm match and walk them, by minimatch's
// defaults as far as the lockfile reader lets them through: no wildcard
// takes a leading dot.

import { DeptreeError, quote } from './error.js'
import { reach, wildcard } from './matcher.js'
import { typeOf } from './project.js'

// Both lockfile readers refuse these, or what npm and yarn find by one with a `.` or `..`, but a project's own globs
// are walked before its lockfile is read, or without it.
function checkGlobs(globs) {
  for (const glob of globs) {
    const segments = glob.split('/')
    if (segments.length > 30 || segments.some((segment) => /^\.{0,2}$|[[\]{}()!+#\\]/u.test(segment))) {
      throw new DeptreeError(`${quote(glob)} is a glob not read here`, 'manifests["."].workspaces')
    }
  }
}

const compiled = new Map()

// What is taken in any case, for npm on macOS: glob finds all so there, and map-workspaces matches what it found by case
// again, but passes over what is past a `**`. `wildcards` takes those past one so, and `names` what has none as well.
function compile(glob, nocase) {
  let past = false
  return glob.split('/').map((segment) => {
    if (segment === '**') {
      past = true
      return segment
    }
    const wild = /[*?]/u.test(segment)
    const fold = nocase !== undefined && (wild ? past : nocase === 'names') ? (name) => name.toLowerCase() : (name) => name
    const dot = !segment.startsWith('.') && wild
    const matches = wildcard(fold(segment), { one: true })
    return { test: (name) => !(dot && name.startsWith('.')) && matches(fold(name)) }
  })
}

function placesOf(glob, path, nocase) {
  const key = `${nocase} ${glob}`
  if (!compiled.has(key)) compiled.set(key, compile(glob, nocase))
  return reach(compiled.get(key), path === '' ? [] : path.split('/'))
}

export const matchesGlob = (glob, path, nocase) => placesOf(glob, path, nocase).at(-1)

const reachesBelow = (glob, dir, nocase) => placesOf(glob, dir, nocase).slice(0, -1).some(Boolean)

// As yarn and npm walk for workspaces; a link the globs reach is refused, as glob follows one or not by where it is. So is,
// with `nocase`, a workspace in another case than a name in a glob, which npm on macOS finds as either or not at all, by
// what it has read before.
export function walkWorkspaces(project, globs, { manager, nocase = false, skip = () => false, enter = () => true }) {
  checkGlobs(globs)
  const names = nocase ? 'names' : undefined
  const found = []
  const pending = globs.length === 0 ? [] : ['']
  while (pending.length > 0) {
    const dir = pending.pop()
    for (const name of project.readdir(`/${dir}`)) {
      const path = dir === '' ? name : `${dir}/${name}`
      if (skip(name)) continue
      const taking = globs.filter((glob) => matchesGlob(glob, path, names))
      const taken = taking.length > 0
      if (!taken && !globs.some((glob) => reachesBelow(glob, path, names))) continue
      const { type } = project.lstat(`/${path}`)
      if (type === 'symlink') throw new DeptreeError(`a link where ${manager} looks for workspaces is not supported`, quote(path))
      if (type !== 'directory') continue
      const manifest = taken && typeOf(project, `/${path}/package.json`) !== undefined
      if (!enter(path, name, taken, manifest)) continue
      const other = manifest && nocase ? taking.find((glob) => !matchesGlob(glob, path, 'wildcards')) : undefined
      if (other !== undefined) throw new DeptreeError(`a workspace in another case than ${quote(other)} has it is not supported`, quote(path))
      if (manifest) found.push(path)
      pending.push(path)
    }
  }
  return found.sort()
}
