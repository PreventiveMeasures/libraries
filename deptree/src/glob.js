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

const compiled = new Map()

function compile(glob) {
  return glob.split('/').map((segment) => {
    if (segment === '**') return segment
    const dot = !segment.startsWith('.') && /[*?]/u.test(segment)
    const matches = wildcard(segment, { one: true })
    return { test: (name) => !(dot && name.startsWith('.')) && matches(name) }
  })
}

function placesOf(glob, path) {
  if (!compiled.has(glob)) compiled.set(glob, compile(glob))
  return reach(compiled.get(glob), path === '' ? [] : path.split('/'))
}

export const matchesGlob = (glob, path) => placesOf(glob, path).at(-1)

const reachesBelow = (glob, dir) => placesOf(glob, dir).slice(0, -1).some(Boolean)

// As yarn and npm walk for workspaces; a link the globs reach is refused, as glob follows one or not by where it is.
export function walkWorkspaces(project, globs, { manager, fold = (path) => path, skip = () => false, enter = () => true }) {
  checkGlobs(globs)
  const folded = globs.map(fold)
  const found = []
  const pending = globs.length === 0 ? [] : ['']
  while (pending.length > 0) {
    const dir = pending.pop()
    for (const name of project.readdir(`/${dir}`)) {
      const path = dir === '' ? name : `${dir}/${name}`
      if (skip(name)) continue
      const key = fold(path)
      const taken = folded.some((glob) => matchesGlob(glob, key))
      if (!taken && !folded.some((glob) => reachesBelow(glob, key))) continue
      const { type } = project.lstat(`/${path}`)
      if (type === 'symlink') throw new DeptreeError(`a link where ${manager} looks for workspaces is not supported`, quote(path))
      if (type !== 'directory') continue
      const manifest = taken && typeOf(project, `/${path}/package.json`) !== undefined
      if (!enter(path, name, taken, manifest)) continue
      if (manifest) found.push(path)
      pending.push(path)
    }
  }
  return found.sort()
}
