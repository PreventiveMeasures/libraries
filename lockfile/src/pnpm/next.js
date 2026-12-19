// A lockfile of 13.0, as the v9 document pnpm 12.23 and later hold it as in
// memory and install from (@pnpm/lockfile, next_format), for parse.js to
// read as it reads a v9 one.

import { LockfileError, at, quote } from '../error.js'
import { KINDS } from '../graph.js'
import { checkName, checkRelative, isVersion, relativeTo } from '../names.js'
import { compareCodePoints } from '../order.js'
import { entries, field, flag, isMapping, kind as kindOf, mapping, orEmpty, record, string, text } from '../shape.js'
import { packageKeyOf, splitName } from './key.js'
import { readEntry, readWith, refVersion } from './next-packages.js'
import { restoreSections, sorted } from './restore-keys.js'
import { SETTINGS, readPatches, readSettings } from './settings.js'

const FIELDS = ['lockfileVersion', 'settings', 'projects', 'packages', 'time']
// pnpm 12.23 and later always record these, which tells their variant of
// the format from earlier ones, which are not read; pnpm 12 dedupePeerDependents too.
const RESOLUTION = ['autoDedupe', 'dedupeInjectedDeps', 'linkWorkspacePackages']
const RECORDS = ['catalogs', 'overrides', 'patchedDependencies', 'packageExtensionsChecksum', 'pnpmfileChecksum', 'ignoredOptionalDependencies']
const PROJECT = ['name', ...KINDS, 'publishDirectory', 'linkDirectory']

// A catalog records an `npm:` alias's version bare; a range or a dist-tag,
// which has no scheme, implies none.
function catalogVersion(specifier) {
  const version = specifier.startsWith('npm:') ? splitName(specifier.slice(4))[1] : specifier
  return version !== undefined && (version.includes(':') || isVersion(version)) ? version : undefined
}

const readCatalogs = (value, where) => mapping(orEmpty(value), where, (names, here) => mapping(names, here, (item, there) => {
  if (!isMapping(item)) {
    const version = catalogVersion(text(item, there))
    if (version === undefined) throw new LockfileError(`no version follows from ${quote(item)}`, there)
    return { specifier: item, version }
  }
  record(item, there, ['specifier', 'version'])
  if (catalogVersion(string(item.specifier, at(there, 'specifier'))) === item.version) throw new LockfileError('expected the specifier alone, as pnpm writes an entry whose version follows from it', there)
  return item
}))

// By name, the path of a package of one `name@file:<path>` key alone.
function injectedPaths(keys) {
  const paths = new Map()
  for (const key of keys) {
    const [name, ref] = splitName(key)
    if (ref?.startsWith('file:')) paths.set(name, paths.has(name) ? undefined : ref.slice(5))
  }
  return paths
}

// The names claimed once, of ids no other name claims.
function oneToOne(claims) {
  const byName = new Map(claims.entries().filter(([, id]) => id !== undefined))
  const counts = new Map()
  for (const id of byName.values()) counts.set(id, (counts.get(id) ?? 0) + 1)
  return new Map(byName.entries().filter(([, id]) => counts.get(id) === 1))
}

const claim = (claims, name, id) => claims.set(name, claims.has(name) && claims.get(name) !== id ? undefined : id)

// As pnpm's link_target: none where the link climbs out of the lockfile's
// directory, which resolvePath goes on past.
function linkTarget(id, link) {
  const path = id === '.' ? [] : id.split('/')
  for (const segment of link.split('/')) {
    if (segment === '..') {
      if (path.pop() === undefined) return undefined
    } else if (segment !== '' && segment !== '.') {
      path.push(segment)
    }
  }
  return path.join('/') || '.'
}

const workspaceName = (target) => {
  const [name, range] = splitName(target)
  return range === undefined ? undefined : name
}

// As pnpm's implied_version: what a dependency written as its specifier
// alone resolves to, or undefined.
function implied(context, id, alias, specifier) {
  if (specifier.startsWith('workspace:')) {
    const name = workspaceName(specifier.slice(10))
    const pkg = name ?? alias
    const [path, project] = [context.injected.get(pkg), context.linked.get(pkg)]
    if ((path === undefined) === (project === undefined)) return undefined
    if (project !== undefined) return `link:${relativeTo(id, project)}`
    return name !== undefined && name !== alias ? `${name}@file:${path}` : `file:${path}`
  }
  if (specifier.startsWith('catalog:')) {
    const entry = context.catalogs[specifier.slice(8) || 'default']?.[alias]
    if (entry === undefined) return undefined
    return entry.specifier.startsWith('npm:') ? `${splitName(entry.specifier.slice(4))[0]}@${entry.version}` : entry.version
  }
  if (catalogVersion(specifier) === undefined) return undefined
  return specifier.startsWith('npm:') ? specifier.slice(4) : specifier
}

const readImporterVersion = (value, where, alias) => refVersion(value, where, checkName(alias, where))

function readDependency(value, where, alias) {
  if (!isMapping(value)) return { specifier: text(value, where), version: undefined, with: undefined, injected: false }
  record(value, where, ['specifier', 'version', 'with', 'injected'])
  const injected = flag(value.injected, at(where, 'injected'))
  if (value.version === undefined && value.with === undefined && !injected) throw new LockfileError('expected the specifier alone, as pnpm writes a dependency it says nothing more of', where)
  return {
    specifier: string(value.specifier, at(where, 'specifier')),
    version: field(value, 'version', where, (item, here) => readImporterVersion(item, here, alias)),
    with: field(value, 'with', where, readWith),
    injected,
  }
}

function readProjects(value, where, given) {
  const projects = new Map()
  for (const [id, project, here] of entries(orEmpty(value), where)) {
    checkRelative(id, here)
    record(project, here, PROJECT)
    const kinds = Object.fromEntries(KINDS.map((kind) => [kind, mapping(orEmpty(project[kind]), at(here, kind), readDependency)]))
    const byAlias = new Map(KINDS.flatMap((kind) => Object.entries(kinds[kind])))
    projects.set(id, { project, kinds, byAlias, name: field(project, 'name', here, text) })
  }
  const claims = new Map()
  for (const [id, { name }] of projects) if (name !== undefined) claim(claims, name, id)
  const context = { ...given, linked: oneToOne(claims) }
  for (const [id, { kinds }] of projects) {
    for (const kind of KINDS) {
      for (const [alias, dep] of Object.entries(kinds[kind])) {
        const there = at(at(at(where, id), kind), alias)
        const follows = implied(context, id, alias, dep.specifier)
        if (dep.version === undefined && follows === undefined) throw new LockfileError(`no version follows from ${quote(dep.specifier)}`, there)
        if (dep.version !== undefined && dep.version === follows) throw new LockfileError('expected the specifier alone, as pnpm writes a dependency whose version follows from it', there)
        dep.version ??= readImporterVersion(follows, there, alias)
      }
    }
  }
  checkNames(projects, where)
  return projects
}

// pnpm records a project's name exactly where a `workspace:` dependency
// links to it by that name.
function checkNames(projects, where) {
  const claims = new Map()
  for (const [id, { byAlias }] of projects) {
    for (const [alias, dep] of byAlias) {
      if (!dep.specifier.startsWith('workspace:') || !dep.version.startsWith('link:')) continue
      const target = linkTarget(id, dep.version.slice(5))
      if (target !== undefined && projects.has(target)) claim(claims, workspaceName(dep.specifier.slice(10)) ?? alias, target)
    }
  }
  const names = new Map(oneToOne(claims).entries().map(([name, id]) => [id, name]))
  for (const [id, { name }] of projects) {
    if (name !== names.get(id)) throw new LockfileError(name === undefined ? `expected the name ${quote(names.get(id))}, which a workspace: dependency links it by` : 'no workspace: dependency links to it by this name', at(at(where, id), 'name'))
  }
}

// pnpm 12.23 and later rebuild the dependenciesMeta of each injected
// dependency, and drop any other.
function v9Importer({ project, kinds, byAlias }, versions) {
  const importer = Object.create(null)
  for (const kind of KINDS) importer[kind] = sorted(Object.entries(kinds[kind]).map(([alias, dep]) => [alias, { specifier: dep.specifier, version: versions.get(alias) }]))
  const injected = [...byAlias].filter(([, dep]) => dep.injected).map(([alias]) => alias).sort(compareCodePoints)
  if (injected.length > 0) importer.dependenciesMeta = Object.fromEntries(injected.map((alias) => [alias, { injected: true }]))
  for (const name of ['publishDirectory', 'linkDirectory']) if (project[name] !== undefined) importer[name] = project[name]
  return importer
}

// A dependency listed under two kinds is left for the v9 reader to refuse.
export async function fromNext(doc) {
  const version = record(doc, undefined).lockfileVersion
  if (version !== '13.0') throw new LockfileError(`unsupported version: expected "13.0", found ${kindOf(version)}, as pnpm writes a lockfile in JSON of 13.0 alone`, 'lockfileVersion')
  record(doc, undefined, FIELDS)
  const settings = record(orEmpty(doc.settings), 'settings', [...Object.keys(SETTINGS), ...RECORDS])
  const unrecorded = RESOLUTION.find((name) => settings[name] === undefined)
  if (unrecorded !== undefined) throw new LockfileError('expected it, as pnpm records it from 12.23: an earlier variant of the format is not read', at('settings', unrecorded))
  const base = readSettings(Object.fromEntries(Object.keys(SETTINGS).filter((name) => settings[name] !== undefined).map((name) => [name, settings[name]])), 'settings')
  const catalogs = readCatalogs(settings.catalogs, 'settings.catalogs')
  const patches = new Map(Object.entries(readPatches(settings.patchedDependencies, 'settings.patchedDependencies')).map(([selector, { hash }]) => [selector, hash]))
  const packages = new Map(entries(orEmpty(doc.packages), 'packages').map(([key, entry, here]) => [key, readEntry(key, entry, here)]))
  const projects = readProjects(doc.projects, 'projects', { catalogs, injected: injectedPaths(packages.keys()) })
  const restored = await restoreSections(packages, projects, base, patches)
  const snapshots = Object.create(null)
  for (const [key, entry] of restored.snapshots.toSorted(([a], [b]) => compareCodePoints(a, b))) {
    if (key in snapshots) throw new LockfileError(`two snapshots of a package are both read as ${quote(key)}`, at('packages', packageKeyOf(key)))
    snapshots[key] = entry
  }
  const v9 = Object.create(null)
  v9.lockfileVersion = '13.0'
  v9.settings = base
  for (const name of RECORDS) if (settings[name] !== undefined) v9[name] = name === 'catalogs' ? catalogs : settings[name]
  v9.importers = Object.fromEntries(projects.entries().map(([id, project]) => [id, v9Importer(project, restored.versions.get(id))]))
  v9.packages = Object.fromEntries(packages.entries().map(([key, { info }]) => [key, info]))
  v9.snapshots = snapshots
  if (doc.time !== undefined) v9.time = doc.time
  return v9
}

// A refusal of fromNext's document, placed where the lockfile of 13.0 has
// what it is about.
export function placeNext(error, v9) {
  if (!(error instanceof LockfileError) || error.where === undefined) return error
  const { detail, where } = error
  const section = /^[A-Za-z]*/u.exec(where)[0]
  const rest = where.slice(section.length)
  if (section === 'importers') return new LockfileError(detail, `projects${rest}`)
  if (RECORDS.includes(section)) return new LockfileError(detail, `settings.${where}`)
  if (section !== 'snapshots') return error
  const key = Object.keys(v9.snapshots).find((name) => {
    const here = at('snapshots', name)
    return where.startsWith(here) && [undefined, '.', '['].includes(where[here.length])
  })
  return key === undefined ? error : new LockfileError(detail, at('packages', packageKeyOf(key)))
}
