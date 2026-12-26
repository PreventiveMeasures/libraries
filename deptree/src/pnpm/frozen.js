// What pnpm 11's and 12's frozen installs check of each project that pnpm 10
// checks only when it resolves (@pnpm/lockfile.verification).

import { packageKeyOf } from '@preventive/lockfile/pnpm.js'
import { satisfies, valid, validRange } from '@preventive/upstream/semver.js'
import { join } from '@preventive/vfs/path.js'
import { DeptreeError, quote } from '../error.js'
import { own } from '../manifest.js'
import { within } from '../mount.js'
import { catalogEntry, catalogOf } from './overrides.js'

const GIT_HOSTS = new Set(['github.com', 'gitlab.com', 'bitbucket.org'])
const SHORTCUTS = [['github:', 'github.com'], ['gitlab:', 'gitlab.com'], ['bitbucket:', 'bitbucket.org']]

function gitUrl(host, path, committish) {
  if (path === '' || path.includes('@') || path.includes('?') || /\s/u.test(path) || path.split('/').includes('')) return undefined
  const repository = path.endsWith('.git') ? path.slice(0, -4) : path
  if (repository === '' || repository.endsWith('/')) return undefined
  return `git+https://${host}/${repository}.git${committish ? `#${committish}` : ''}`
}

// A git specifier as one URL, as gitSpecifiersAreEquivalent spells it.
function gitSpecifier(specifier) {
  const hash = specifier.indexOf('#')
  const committish = hash === -1 ? undefined : specifier.slice(hash + 1)
  if (committish?.includes('#')) return undefined
  const repository = hash === -1 ? specifier : specifier.slice(0, hash)
  const shortcut = SHORTCUTS.find(([prefix]) => repository.startsWith(prefix))
  let found
  if (shortcut !== undefined) found = gitUrl(shortcut[1], repository.slice(shortcut[0].length), committish)
  else if (!repository.startsWith('.') && !/[\s:@]/u.test(repository) && repository.split('/').length === 2) found = gitUrl('github.com', repository, committish)
  if (found !== undefined) return found
  const schemeEnd = repository.indexOf('://')
  if (schemeEnd === -1) return undefined
  const scheme = repository.slice(0, schemeEnd).toLowerCase()
  if (scheme !== 'git' && scheme !== 'git+https' && scheme !== 'https') return undefined
  const location = repository.slice(schemeEnd + 3)
  const slash = location.indexOf('/')
  if (slash === -1) return undefined
  const host = location.slice(0, slash).toLowerCase()
  const path = location.slice(slash + 1)
  if (host === '' || /[\s?@]/u.test(host) || (scheme === 'https' && !GIT_HOSTS.has(host) && !path.endsWith('.git'))) return undefined
  return gitUrl(host, path, committish)
}

// A git or URL specifier, of a source other than a registry or a path.
export const isRemoteSpec = (spec) => gitSpecifier(spec) !== undefined || /^(?:[A-Za-z][\w+.-]*:\/\/|git@|(?:github|gitlab|bitbucket|gist):)/u.test(spec)

// dependencySpecifiersAreEqual: pnpm 11 matches git specifiers however spelled.
export function sameSpecifier(a, b, major) {
  if (a === b) return true
  if (major < 11 || a === undefined || b === undefined) return false
  const git = gitSpecifier(a)
  return git !== undefined && git === gitSpecifier(b)
}

// A target under the alias's own name is spelled as its version alone.
export const resolvedOf = (alias, target) => packageKeyOf(target.startsWith(`${alias}@`) ? target.slice(alias.length + 1) : target)

const targetOf = (importer, alias) => importer.dependencies[alias] ?? importer.devDependencies[alias] ?? importer.optionalDependencies[alias]

// As pnpm 12's catalog_version reads a target: the version of its key, an alias's own, less its peers; the
// entry's specifier for a link: or file: one.
function catalogVersion(alias, target, specifier) {
  if (target.startsWith('link:') || target.startsWith(`${alias}@file:`)) return specifier
  const key = packageKeyOf(target)
  return key.slice(key.indexOf('@', 1) + 1)
}

// catalogResolutionsAreUpToDate, which checks a version alone; pnpm 12's
// InconsistentCatalogVersion, from 12.26, checks every target.
export function checkCatalogResolutions(importer, catalogs, where, major = 11) {
  for (const [alias, specifier] of Object.entries(importer.specifiers)) {
    const name = catalogOf(specifier)
    if (name === undefined) continue
    const entry = catalogEntry(catalogs, name, alias)
    const target = targetOf(importer, alias)
    if (entry === undefined || target === undefined) continue
    const resolved = major >= 12 ? catalogVersion(alias, target, entry.specifier) : resolvedOf(alias, target)
    if ((major >= 12 || valid(resolved) !== null) && resolved !== entry.version) throw new DeptreeError(`${quote(alias)} resolved to ${quote(resolved)}, and the lockfile's catalog ${quote(name)} to ${quote(entry.version)}, which pnpm ${major} refuses a frozen install for`, where)
  }
}

// Relative to the lockfile's directory, as the lockfile's links are.
export function specPath(dir, path, where) {
  const clean = path.startsWith('./') ? path.slice(2) : path
  if (/^(?:~[/\\]|[/\\]|[A-Za-z]:)/u.test(clean) || clean.includes('\\')) throw new DeptreeError(`${quote(path)} is not a path from the project, which is not supported`, where)
  return join(dir, clean.replace(/\/+$/u, ''))
}

const isWorkspacePath = (spec) => /^(?:[./\\]|~[/\\]|[A-Za-z]:)/u.test(spec)

export function parseSpec(spec, alias) {
  if (spec.startsWith('workspace:')) {
    const raw = spec.slice('workspace:'.length)
    const at = raw.lastIndexOf('@')
    return { name: isWorkspacePath(raw) || at <= 0 ? alias : raw.slice(0, at), range: at > 0 ? raw.slice(at + 1) || '*' : raw }
  }
  if (spec.startsWith('npm:')) {
    const raw = spec.slice('npm:'.length)
    if (validRange(raw) !== null) return { name: alias, range: raw }
    const last = raw.lastIndexOf('@')
    const first = raw.indexOf('@', 1)
    return { name: last > 0 ? raw.slice(0, last) : raw, range: first === -1 ? '*' : raw.slice(first + 1) || '*' }
  }
  return { name: alias, range: spec }
}

// Which each take a project at any version, or at none.
const TOKENS = new Set(['', '*', '^', '~'])

// `picks` where pnpm 11 reads a range as its resolver does, from 11.28.12: a blank one takes any version too, and any
// range the version it is.
const inRange = (version, range, picks) => (picks ? range === version || TOKENS.has(range) : range !== '' && TOKENS.has(range))
  || (typeof version === 'string' && satisfies(version, range, { loose: true }))

// version-selector-type's tag: a name that is no version or range.
export const isTag = (range) => valid(range, { loose: true }) === null && validRange(range, { loose: true }) === null && encodeURIComponent(range) === range

// resolveWorkspaceRange, of a project's name too.
export const isPicked = ({ name, version = '' }, wanted) => name === wanted.name && (wanted.range === version || TOKENS.has(wanted.range) || (typeof version === 'string' && satisfies(version, wanted.range)))

export const KINDS = ['optionalDependencies', 'dependencies', 'devDependencies']

// A path led by a backslash, a path only on Windows, is taken too for specPath
// to refuse, as a lockfile pnpm writes elsewhere never links it.
function pathOf(spec) {
  if (spec.startsWith('link:') || spec.startsWith('file:')) return spec.slice(5)
  const path = spec.startsWith('workspace:') ? spec.slice('workspace:'.length) : spec
  return isWorkspacePath(path) ? path : undefined
}

// Stricter than pnpm, which checks only a `link:` or `workspace:` path, and
// only from pnpm 11: a lockfile pnpm writes always links where the hooked
// package.json names a directory.
export function checkLinkTargets({ id, manifest, importer }, where) {
  for (const kind of KINDS) {
    for (const [alias, target] of Object.entries(importer[kind])) {
      const spec = own(manifest[kind], alias)
      if (!spec || !target.startsWith('link:') || importer.specifiers[alias].startsWith('file:')) continue
      const path = pathOf(spec)
      const linkedTo = target.slice('link:'.length)
      if (path !== undefined && specPath(id, path, `${where}.${kind}.${alias}`) !== linkedTo) {
        throw new DeptreeError(`the lockfile is not up to date with this package.json, which a frozen install refuses: ${alias} is linked to ${quote(linkedTo)}, which is not where ${quote(spec)} leads`, where)
      }
    }
  }
}

// pnpm 11 and 12 link a project from its publishConfig.directory too.
export function projectsByDir(projects) {
  const byDir = new Map()
  for (const [dir, project] of projects) {
    byDir.set(dir, project)
    const directory = project.publishConfig?.directory
    if (typeof directory === 'string' && project.publishConfig.linkDirectory !== false) byDir.set(join(dir, directory), project)
  }
  return byDir
}

export function indexProjects(projects) {
  const byName = new Map()
  for (const [dir, project] of projects) {
    if (!project.name) continue
    if (!byName.has(project.name)) byName.set(project.name, new Map())
    const version = project.version ?? '0.0.0'
    if (byName.get(project.name).has(version)) throw new DeptreeError(`${quote(String(project.name))} at ${quote(String(version))} is another project's name and version too, which leaves which pnpm 11 checks a dependency against to the order it finds them in`, `manifests[${quote(dir)}]`)
    byName.get(project.name).set(version, dir)
  }
  return { projects, byName, byDir: projectsByDir(projects) }
}

// pnpm 12's check_importer_link_freshness, less the paths, which checkLinkTargets checks: from 12.15 the project a
// `workspace:` range is linked to has to have the name and a version it asks for, and from 12.19 the one a plain range
// is, where linkWorkspacePackages is set. `unions` from 12.23, where one member of a `workspace:` range that takes any
// version makes the whole take a prerelease too.
export function checkLinkedProjects({ importer, byDir, plain, unions }, where) {
  for (const kind of KINDS) {
    for (const [alias, target] of Object.entries(importer[kind])) {
      const spec = importer.specifiers[alias]
      if (!target.startsWith('link:') || pathOf(spec) !== undefined) continue
      const wanted = parseSpec(spec, alias)
      if (unions && spec.startsWith('workspace:') && wanted.range.split('||').some((member) => TOKENS.has(member.trim()))) wanted.range = '*'
      if (spec.startsWith('workspace:') ? wanted.range !== '~' && isTag(wanted.range) : !plain || validRange(wanted.range) === null) continue
      const dir = target.slice('link:'.length)
      const project = byDir.get(dir)
      if (project === undefined) throw new DeptreeError(`it is linked to ${quote(dir)}, which is no project, and whose package.json pnpm 12 reads`, `${where}.${kind}.${alias}`)
      if (!isPicked(project, wanted)) {
        throw new DeptreeError(`the lockfile is not up to date with this package.json, which pnpm 12 refuses a frozen install for: ${alias} is linked to ${quote(dir)}, which is ${quote(`${project.name ?? ''}@${project.version ?? ''}`)}, not ${quote(spec)}`, where)
      }
    }
  }
}

// checkLinkedPackagesAreUpToDate, which a frozen install of pnpm 11 runs from 11.28.0, on the hooked package.json,
// less the directories it names, which checkLinkTargets checks.
export function checkLinkedPackages({ manifest, importer, index: { projects, byName, byDir }, linkWorkspacePackages, picks = false }, where) {
  const outdated = (detail) => new DeptreeError(`the lockfile is not up to date with this package.json, which pnpm 11 refuses a frozen install for: ${detail}`, where)
  for (const kind of KINDS) {
    for (const [alias, target] of Object.entries(importer[kind])) {
      const spec = own(manifest[kind], alias)
      if (!spec) continue
      const workspaceRange = spec.startsWith('workspace:') && !isWorkspacePath(spec.slice('workspace:'.length))
      const linked = target.startsWith('link:')
      // A local directory pnpm 11 holds to its package.json otherwise, and
      // only from 11.28.7 (directories.js); a tarball is refused elsewhere.
      if (importer.specifiers[alias].startsWith('file:') || packageKeyOf(target).includes('@file:')) continue
      if (linked && pathOf(spec) !== undefined) continue
      const { name, range } = parseSpec(spec, alias)
      if (linked && isTag(range)) continue
      const named = byName.get(name)
      const dir = linked ? target.slice('link:'.length) : named?.get(resolvedOf(alias, target))
      if (dir === undefined) {
        const taking = workspaceRange && named !== undefined ? [...named.keys()].find((version) => inRange(projects.get(named.get(version)).version, range, picks)) : undefined
        if (taking !== undefined) throw outdated(`the workspace package ${quote(name)} (${taking}) is in the range ${quote(spec)} and not linked`)
        continue
      }
      if (!linkWorkspacePackages && !spec.startsWith('workspace:')) continue
      if (linked && workspaceRange && named !== undefined && ![...named.values()].some((root) => within(root, dir))) {
        throw outdated(`${alias} is linked to ${quote(dir)}, which is in no workspace package named ${quote(name)}`)
      }
      if (!byDir.has(dir)) throw new DeptreeError(`it is linked to ${quote(dir)}, which is no project, and whose package.json pnpm 11 reads`, `${where}.${kind}.${alias}`)
      const { version } = byDir.get(dir)
      if (linked !== inRange(version, range, picks)) {
        throw outdated(linked ? `the linked workspace package ${alias} (${version ?? 'unknown'}) is not in the range ${quote(spec)}` : `the workspace package ${alias} (${version ?? 'unknown'}) is in the range ${quote(spec)} and not linked`)
      }
    }
  }
}
