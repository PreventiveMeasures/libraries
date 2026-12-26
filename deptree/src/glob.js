// Workspace globs as yarn and npm match and walk them, by minimatch's
// defaults as far as the lockfile reader lets them through: no wildcard
// takes a leading dot.

import { DeptreeError, quote } from './error.js'
import { reach, wildcard } from './matcher.js'
import { typeOf } from './project.js'

// Both lockfile readers refuse these, but a project's own globs are walked before its lockfile is read, or without it.
function checkGlobs(globs) {
  for (const glob of globs) {
    const segments = glob.split('/')
    if (segments.length > 30 || segments.some((segment) => segment === '' || /[[\]{}()!+#\\]/u.test(segment))) {
      throw new DeptreeError(`${quote(glob)} is a glob not read here`, 'manifests["."].workspaces')
    }
  }
}

const compiled = { exact: new Map(), nocase: new Map() }

// With `nocase`, a name with no wildcard is taken in any case.
function compile(glob, nocase) {
  return glob.split('/').map((segment) => {
    if (segment === '**') return segment
    const wild = /[*?]/u.test(segment)
    if (nocase && !wild) return { test: (name) => name.toLowerCase() === segment.toLowerCase() }
    const dot = !segment.startsWith('.') && wild
    const matches = wildcard(segment, { one: true })
    return { test: (name) => !(dot && name.startsWith('.')) && matches(name) }
  })
}

function placesOf(glob, path, nocase) {
  const globs = nocase ? compiled.nocase : compiled.exact
  if (!globs.has(glob)) globs.set(glob, compile(glob, nocase))
  return reach(globs.get(glob), path === '' ? [] : path.split('/'))
}

export const matchesGlob = (glob, path, nocase = false) => placesOf(glob, path, nocase).at(-1)

const reachesBelow = (glob, dir, nocase) => placesOf(glob, dir, nocase).slice(0, -1).some(Boolean)

// As yarn and npm walk for workspaces; a link the globs reach is refused, as glob follows one or not by where it is. So is,
// with `nocase`, a workspace in another case than a glob has it, which npm on macOS finds as either or not at all, by
// what it has read before.
export function walkWorkspaces(project, globs, { manager, nocase = false, skip = () => false, enter = () => true }) {
  checkGlobs(globs)
  const found = []
  const pending = globs.length === 0 ? [] : ['']
  while (pending.length > 0) {
    const dir = pending.pop()
    for (const name of project.readdir(`/${dir}`)) {
      const path = dir === '' ? name : `${dir}/${name}`
      if (skip(name)) continue
      const taking = globs.filter((glob) => matchesGlob(glob, path, nocase))
      const taken = taking.length > 0
      if (!taken && !globs.some((glob) => reachesBelow(glob, path, nocase))) continue
      const { type } = project.lstat(`/${path}`)
      if (type === 'symlink') throw new DeptreeError(`a link where ${manager} looks for workspaces is not supported`, quote(path))
      if (type !== 'directory') continue
      const manifest = taken && typeOf(project, `/${path}/package.json`) !== undefined
      if (!enter(path, name, taken, manifest)) continue
      const other = manifest ? taking.find((glob) => !matchesGlob(glob, path)) : undefined
      if (other !== undefined) throw new DeptreeError(`a workspace in another case than ${quote(other)} has it is not supported`, quote(path))
      if (manifest) found.push(path)
      pending.push(path)
    }
  }
  return found.sort()
}
