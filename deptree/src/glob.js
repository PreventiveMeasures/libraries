// Workspace globs as yarn and npm match and walk them, by minimatch's
// defaults as far as the lockfile reader lets them through: no wildcard
// takes a leading dot.

import { DeptreeError, quote } from './error.js'
import { reach, wildcard } from './matcher.js'
import { typeOf } from './project.js'

const compiled = new Map()

// `nocase` is for npm on macOS, whose glob finds all in any case and whose map-workspaces then matches it by case, but
// not past a `**`: 'wildcards' takes those past one in any case, and 'names' what has none as well.
function compile(glob, nocase) {
  const segments = glob.split('/')
  const deep = segments.indexOf('**')
  return segments.map((segment, index) => {
    if (segment === '**') return segment
    const wild = /[*?]/u.test(segment)
    const fold = nocase && (wild ? deep !== -1 && index > deep : nocase === 'names') ? (name) => name.toLowerCase() : (name) => name
    const dot = !segment.startsWith('.') && wild
    const matches = wildcard(fold(segment), { one: true })
    return { test: (name) => !(dot && name.startsWith('.')) && matches(fold(name)) }
  })
}

export function placesOf(glob, path, nocase) {
  const key = `${nocase} ${glob}`
  if (!compiled.has(key)) compiled.set(key, compile(glob, nocase))
  return reach(compiled.get(key), path === '' ? [] : path.split('/'))
}

export const matchesGlob = (glob, path, nocase) => placesOf(glob, path, nocase).at(-1)

const reachesBelow = (glob, dir, nocase) => placesOf(glob, dir, nocase).slice(0, -1).some(Boolean)

// As yarn and npm walk for workspaces; a link the globs reach is refused, as glob follows one or not by where it is.
export function walkWorkspaces(project, globs, { manager, nocase, skip = () => false, enter = () => true }) {
  // The lockfile reader refuses most of these too, but runs after the walk, or not at all.
  const unread = globs.find((glob) => glob.split('/').length > 30 || /(?:^|\/)\.{0,2}(?:\/|$)|[[\]{}()!+#\\]/u.test(glob))
  if (unread !== undefined) throw new DeptreeError(`${quote(unread)} is a glob not read here`, 'manifests["."].workspaces')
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
      // npm on macOS gives one in another case than the glob's in either, or not at all, by what it has read before.
      const other = manifest && nocase ? taking.find((glob) => !matchesGlob(glob, path, 'wildcards')) : undefined
      if (other !== undefined) throw new DeptreeError(`a workspace in another case than ${quote(other)} has it is not supported`, quote(path))
      if (manifest) found.push(path)
      pending.push(path)
    }
  }
  return found.sort()
}
