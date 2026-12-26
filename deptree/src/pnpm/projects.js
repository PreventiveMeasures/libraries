// Each project's package.json, through its read-package hook, held to its importer as a frozen install
// holds it (@pnpm/lockfile.verification). Every importer has to be a project, or pnpm would leave it out.

import { compareVersions, isExactVersion, satisfies, valid, validRange } from '@preventive/upstream/semver.js'
import { DeptreeError, difference, quote } from '../error.js'
import { isMapping, own, readManifest } from '../manifest.js'
import { createMatcher } from '../matcher.js'
import { extensionsOf } from './extensions.js'
import { KINDS, checkCatalogResolutions, checkLinkTargets, checkLinkedPackages, checkLinkedProjects, indexProjects, parseSpec, projectsByDir, resolvedOf, sameSpecifier } from './frozen.js'
import { checkProject, checkSure12, rangeFor } from './install.js'
import { validForOldPackages } from './overrides.js'
import { checkProjectId } from './workspace.js'

export function readManifests(manifests, lockfile) {
  if (manifests === null || typeof manifests !== 'object') throw new TypeError('manifests must map each project\'s directory to its package.json')
  const read = new Map()
  for (const [id, text] of manifests instanceof Map ? manifests : Object.entries(manifests)) {
    const where = `manifests[${quote(id)}]`
    if (!(id in lockfile.importers)) {
      checkProjectId(id, where)
      lockfile.importers[id] = { specifiers: {}, dependencies: {}, devDependencies: {}, optionalDependencies: {}, dependenciesMeta: {}, linkDirectory: true, made: true }
    }
    read.set(id, readManifest(text, where))
  }
  for (const id of Object.keys(lockfile.importers)) {
    if (!read.has(id)) throw new DeptreeError('the package.json of this project is not given', `importers[${quote(id)}]`)
  }
  return read
}

const omit = (deps, names) => Object.fromEntries(Object.entries(deps).filter(([name]) => !names.has(name)))

// The hook has held each of these fields to a mapping of strings. `uncounted` are the optional dependencies it
// dropped, which pnpm 12 has no peer count beside, so it refuses the lockfile it writes with that peer.
function wantedOf(manifest, autoInstallPeers, unresolved, uncounted) {
  const kinds = Object.fromEntries(KINDS.map((kind) => [kind, manifest[kind] ?? {}]))
  let all = omit({ ...kinds.devDependencies, ...kinds.dependencies, ...kinds.optionalDependencies }, unresolved)
  if (autoInstallPeers) {
    const peers = omit(manifest.peerDependencies ?? {}, uncounted)
    const unlisted = Object.fromEntries(Object.entries(peers).filter(([name]) => !Object.hasOwn(all, name)))
    kinds.dependencies = { ...unlisted, ...kinds.dependencies }
    all = { ...peers, ...all }
  }
  return { kinds, all }
}

// As the lockfile reader hands dependenciesMeta back: `injected` false where
// it is not set, as `optional` is.
const metaOf = (meta) => JSON.stringify(Object.entries(meta).map(([name, item]) => [name, item?.injected === true, item?.node, item?.optional === true, item?.built, item?.unplugged]).sort())

// Strictly invalid but taken loosely, or with an empty `||` member beside another, which pnpm 12 drops. It holds a
// project to the range of a `workspace:` specifier so read only from 12.15 to before 12.22, one all empty as none.
function illFormed(spec, pnpm) {
  const linked = spec.startsWith('workspace:')
  if (linked && (compareVersions(pnpm, '12.15.0') < 0 || compareVersions(pnpm, '12.22.0') >= 0)) return false
  const range = linked ? parseSpec(spec).range : spec
  const members = range.split('||')
  const empty = members.filter((member) => member.trim() === '').length
  return (validRange(range) === null && validRange(range, { loose: true }) !== null) || (empty > 0 && (linked ? range !== '' : empty < members.length))
}

// Whether pnpm holds a resolved version to `spec`: no range before pnpm 10.15, an any-version range too before
// 11.28.11, 12.18 for `*` alone and 12.30 for the rest, but never an empty one in pnpm 12.
function holdsTo(spec, { pnpm, major }) {
  const since = (version) => compareVersions(pnpm, version) >= 0
  const range = validRange(spec)
  if (range === null || (major === 10 && !since('10.15.0'))) return false
  if (range !== '*') return true
  if (major < 12) return !since('11.28.11')
  return !spec.split('||').every((member) => member.trim() === '') && !since(spec === '*' ? '12.18.0' : '12.30.0')
}

function checkKind(importer, kinds, kind, unresolved, host, where) {
  const { major } = host
  const locked = importer[kind]
  const wanted = kind === 'devDependencies' ? kinds[kind] : omit(kinds[kind], unresolved)
  const names = Object.keys(wanted).filter((name) => kind === 'optionalDependencies'
    || (!own(kinds.optionalDependencies, name) && (kind === 'dependencies' || !own(kinds.dependencies, name))))
  const unlinked = Object.values(locked).filter((target) => !target.includes('link:') && !target.includes('file:')).length
  if (names.length !== Object.keys(locked).length && names.length !== unlinked) return `${kind} in the lockfile do not match the same field in package.json`
  for (const name of names) {
    if (!locked[name] || !sameSpecifier(importer.specifiers[name], wanted[name], major)) return `${kind}.${name} is not what package.json asks for`
    const spec = importer.specifiers[name]
    if (illFormed(spec, host.pnpm)) throw new DeptreeError(`not supported: ${quote(name)} asks for ${quote(spec)}, an ill-formed range, which pnpm 12 reads loosely before 12.22`, where)
    if (!holdsTo(spec, host)) continue
    const version = resolvedOf(name, locked[name])
    if (valid(version) !== null && !satisfies(version, spec)) return `${kind}.${name} resolved to ${quote(version)}, which is not in ${quote(spec)}`
  }
  return undefined
}

// The flags of dependenciesMeta that pnpm reads from a version on, refused as not supported.
const META_FLAGS = [
  ['optional', '12.29.0', 'pnpm 12.29 and later make a direct dependency optional by it'],
  ['tool', '12.30.0', 'pnpm 12.30 and later link a direct dependency it marks under node_modules/.pnpm-tools, and hoist it nowhere'],
]

// Why pnpm finds `importer` out of date: of the specifiers, the first
// difference, as pnpm's diffFlatRecords finds.
function mismatch(importer, manifest, { autoInstallPeers, dropped }, host, where) {
  const { major } = host
  // An optional dependency the importer lacks is let go, by pnpm 12 only before 12.30 and then only where
  // the lockfile records resolvePlatforms, which the lockfile reader refuses.
  const unlocked = major >= 11 && compareVersions(host.pnpm, '12.30.0') < 0
  const unresolved = new Set(unlocked ? Object.keys(manifest.optionalDependencies ?? {}).filter((name) => importer.specifiers[name] === undefined) : [])
  const { kinds, all } = wantedOf(manifest, autoInstallPeers, unresolved, major >= 12 ? dropped : new Set())
  const specified = difference(importer.specifiers, all, ['the lockfile', 'package.json'], (a, b) => sameSpecifier(a, b, major))
  if (specified !== undefined) return `the specifiers differ: ${specified}`
  const directory = manifest.publishConfig?.directory
  if (importer.publishDirectory !== directory) return `publishDirectory is ${quote(String(importer.publishDirectory))} in the lockfile and publishConfig.directory ${quote(String(directory))} in package.json`
  const linksDirectory = directory != null && manifest.publishConfig.linkDirectory !== false
  if (major >= 11 && (importer.publishDirectory !== undefined && importer.linkDirectory) !== linksDirectory) return `linkDirectory is ${!linksDirectory} in the lockfile and publishConfig.linkDirectory ${linksDirectory} in package.json`
  const meta = manifest.dependenciesMeta ?? {}
  if (!isMapping(meta)) throw new DeptreeError('expected a mapping', `${where}.dependenciesMeta`)
  for (const [alias, item] of Object.entries(meta)) {
    for (const [flag, since, why] of META_FLAGS) {
      if (own(item, flag) !== undefined && compareVersions(host.pnpm, since) >= 0) throw new DeptreeError(`not supported: ${why}`, `${where}.dependenciesMeta[${quote(alias)}].${flag}`)
    }
  }
  if (metaOf(importer.dependenciesMeta) !== metaOf(meta)) return 'dependenciesMeta differs'
  for (const kind of KINDS) {
    const reason = checkKind(importer, kinds, kind, unresolved, host, where)
    if (reason !== undefined) return reason
  }
  return undefined
}

// devEngines.packageManager as pnpm 11 reads it.
function devEnginesPackageManager(devEngines, where) {
  const engines = devEngines?.packageManager
  if (!engines) return undefined
  const list = Array.isArray(engines) ? engines : [engines]
  if (list.some((item) => item === null || typeof item !== 'object')) throw new DeptreeError('expected a mapping or a list of mappings, which pnpm fails on otherwise', where)
  if (list.length === 0) return undefined
  const index = list.findIndex((item) => item.name === 'pnpm')
  const engine = list[Math.max(index, 0)]
  if (!engine.name) return undefined
  let { onFail } = engine
  if (Array.isArray(engines)) onFail = index === -1 ? list.at(-1).onFail ?? 'error' : onFail ?? (index === list.length - 1 ? 'error' : 'ignore')
  return { onFail }
}

// The exact pnpm version packageManager names, per pnpm's parsePackageManager.
export function pinnedPnpm(packageManager) {
  const version = typeof packageManager === 'string' ? /^pnpm@([^+:@]+)(?:\+.*)?$/u.exec(packageManager)?.[1] : undefined
  return isExactVersion(version) ? version : undefined
}

// The root's pin, as pnpm 12's wanted_package_manager reads it.
function wantedPackageManager(manifest) {
  const declared = manifest.devEngines?.packageManager
  const list = Array.isArray(declared) ? declared : declared == null ? [] : [declared]
  const index = Array.isArray(declared) ? Math.max(list.findIndex((entry) => entry?.name === 'pnpm'), 0) : 0
  const entry = list[index]
  if (typeof entry?.name === 'string') {
    const onFail = typeof entry.onFail === 'string' ? entry.onFail : Array.isArray(declared) ? (index === list.length - 1 ? 'error' : 'ignore') : undefined
    const version = typeof entry.version === 'string' && validRange(entry.version) !== null ? entry.version : undefined
    return { name: entry.name, version, devEngines: true, onFail }
  }
  if (typeof manifest.packageManager !== 'string') return undefined
  const [, name, version] = /^(@?[^@]*)(?:@(.*))?$/su.exec(manifest.packageManager)
  const exact = version === undefined ? undefined : version.replace(/\+.*$/u, '')
  return { name, version: isExactVersion(exact) && valid(exact) === exact ? exact : undefined, devEngines: false, onFail: undefined }
}

// Whether the root package.json pins a pnpm that `pnpm` is, which makes
// pnpm 12 fail on a setting it does not know.
export function pinsPnpm(manifest, pnpm) {
  const wanted = wantedPackageManager(manifest)
  return wanted?.name === 'pnpm' && wanted.version !== undefined && satisfies(pnpm, wanted.version, { includePrerelease: true })
}

// pnpm 12 runs the pnpm the lockfile's env document records for a pin. It
// records one for a devEngines pin, or a packageManager one of 12 or later,
// at the pinned version or, for a range, the running one.
function checkPackageManager12(manifest, host, pmOnFail, env) {
  const wanted = wantedPackageManager(manifest)
  if (wanted === undefined) return
  const where = `manifests["."].${wanted.devEngines ? 'devEngines.packageManager' : 'packageManager'}`
  const onFail = pmOnFail ?? wanted.onFail ?? 'download'
  if (onFail === 'ignore' || (onFail === 'warn' && wanted.name !== 'pnpm')) return
  if (wanted.name !== 'pnpm') throw new DeptreeError(`the project is installed by ${quote(wanted.name)}, which pnpm 12 refuses`, where)
  if (wanted.version === undefined) throw new DeptreeError('it names no version of pnpm, or none pnpm takes, which is not supported', where)
  const running = satisfies(host.pnpm, wanted.version, { includePrerelease: true })
  if (!running && onFail !== 'warn') throw new DeptreeError(`pnpm ${host.pnpm} is not in ${quote(wanted.version)}, which pnpm 12 switches from or refuses`, where)
  if (!wanted.devEngines && Number(wanted.version.split('.')[0]) < 12) return
  const version = isExactVersion(wanted.version) ? wanted.version : running ? host.pnpm : undefined
  if (version === undefined) return
  const recorded = env?.importers['.'].packageManagerDependencies ?? {}
  const here = 'env.importers["."].packageManagerDependencies'
  if (recorded.pnpm === undefined) throw new DeptreeError(`the lockfile records no pnpm for ${where}, which a frozen install of pnpm 12 fails on`, here)
  for (const [name, key] of Object.entries(recorded)) {
    if (key !== `${name}@${version}`) throw new DeptreeError(`${quote(key)} is not ${name} ${version}, which pnpm 12 would run or fail on`, `${here}.${name}`)
    if (env.packages[key] === undefined) throw new DeptreeError(`the lockfile records no package ${quote(key)}, which a frozen install of pnpm 12 fails on`, `${here}.${name}`)
  }
}

function checkPackageManager(manifest, host, settings, env) {
  const { pmOnFail } = settings
  if (host.major >= 12) return checkPackageManager12(manifest, host, pmOnFail, env)
  const { packageManager } = manifest
  if (host.major >= 11) {
    const where = 'manifests["."].devEngines.packageManager'
    const engine = devEnginesPackageManager(manifest.devEngines, where)
    const onFail = pmOnFail ?? engine?.onFail ?? 'download'
    if (onFail === 'ignore' || onFail === 'warn' || (engine === undefined && !packageManager)) return
    if (engine !== undefined) throw new DeptreeError('not supported: pnpm 11 installs with the pnpm the lockfile pins for it, where it does not refuse', where)
  }
  if (packageManager === undefined) return
  const where = 'manifests["."].packageManager'
  const version = pinnedPnpm(packageManager)
  if (version === undefined) throw new DeptreeError(`${quote(String(packageManager))} is not pnpm at an exact version`, where)
  if (version !== host.pnpm) throw new DeptreeError(`the project is installed by pnpm ${version}, which pnpm switches to, not ${host.pnpm}`, where)
}

// A runtime pnpm would download as a dependency is refused, as the lockfile
// reader refuses a `runtime:` one.
const RUNTIMES = [['devEngines', 'devDependencies'], ['engines', 'dependencies']]
const RUNTIME_NAMES = ['node', 'deno', 'bun']
function checkRuntimes(manifest, where, { host, root, onFail }) {
  const checked = new Set()
  for (const [field, kind] of RUNTIMES) {
    const runtime = manifest[field]?.runtime
    if (runtime == null) continue
    const here = `${where}.${field}.runtime`
    const runtimes = Array.isArray(runtime) ? runtime : [runtime]
    for (const name of RUNTIME_NAMES) {
      if (manifest[kind]?.[name]) continue
      const item = runtimes.find((each) => each?.name === name)
      if (item !== undefined && (onFail ?? item.onFail) === 'download') throw new DeptreeError(`a ${name} runtime to download is not supported`, here)
    }
    if (host.major < 11 || !root) continue
    if (runtimes.some((item) => item === null || typeof item !== 'object')) throw new DeptreeError('expected a mapping or a list of mappings, which pnpm 11 fails on otherwise', here)
    for (const item of runtimes) {
      if (!RUNTIME_NAMES.includes(item.name) || checked.has(item.name)) continue
      checked.add(item.name)
      if ((onFail ?? item.onFail) !== 'error') continue
      if (item.name !== 'node') throw new DeptreeError(`the ${item.name} it runs on is checked by pnpm 11, and is not known here`, here)
      if (host.major >= 12) checkSure12(item.version, here, host, 'its version')
      const range = rangeFor(item.version, host)
      if (!range || validRange(range) === null) throw new DeptreeError(`${quote(String(item.version))} is not a range for Node, which pnpm 11 refuses`, here)
      if (host.node !== undefined && !satisfies(host.node, range, { includePrerelease: true })) throw new DeptreeError(`Node ${host.node} is not in ${quote(item.version)}, which pnpm 11 refuses to install with`, here)
    }
  }
}

// pnpm 12 counts no ignored optional dependency, nor any peer.
function dependsOn(manifest, ignored) {
  const names = (deps) => (deps !== null && typeof deps === 'object' ? Object.keys(deps) : [])
  const optional = new Set(names(manifest.optionalDependencies).filter((name) => ignored(name)))
  return names(manifest.devDependencies).length > 0 || [...names(manifest.dependencies), ...names(manifest.optionalDependencies)].some((name) => !optional.has(name))
}

// pnpm extends a project's package.json too, which is refused: not every
// place one is read in here is read through the hook.
export function checkProjects(lockfile, manifests, { hook, extensions = [], host, settings, env, directories }) {
  checkPackageManager(manifests.get('.'), host, settings, env)
  const ignored = createMatcher(settings.ignoredOptionalDependencies ?? [])
  const since = (version) => compareVersions(host.pnpm, version) >= 0
  let index
  let byDir
  for (const [id, manifest] of manifests) {
    const where = `manifests[${quote(id)}]`
    const root = id === '.'
    if (extensionsOf(extensions, manifest, where).length > 0) throw new DeptreeError('a package extension names this project, whose package.json pnpm extends too, which is not supported', where)
    checkProject(manifest, where, { host, settings })
    checkRuntimes(manifest, where, { host, root, onFail: root ? settings.runtimeOnFail : undefined })
    const importer = lockfile.importers[id]
    if (host.major >= 12 && importer.made) {
      if (dependsOn(manifest, ignored)) throw new DeptreeError('the lockfile has no importer for this project, which has dependencies, and pnpm 12 refuses it', where)
      continue
    }
    const dropped = new Set()
    // Before 12.4.0 pnpm 12 takes a directory an override names to be under the project's, not the lockfile's as the
    // lockfile it writes has it, and refuses that lockfile.
    const hooked = hook(manifest, where, { dir: host.major >= 12 && !since('12.4.0') ? '.' : id, dropped })
    const reason = mismatch(importer, hooked, { autoInstallPeers: settings.autoInstallPeers, dropped }, host, where)
    if (reason !== undefined) throw new DeptreeError(`the lockfile is not up to date with this package.json, which a frozen install refuses: ${reason}`, where)
    checkLinkTargets({ id, manifest: hooked, importer }, where)
    if (host.major === 11 || since('12.26.0')) checkCatalogResolutions(importer, lockfile.catalogs, where, host.major)
    if (host.major === 11 && since('11.28.0')) {
      index ??= indexProjects(manifests)
      checkLinkedPackages({ manifest: hooked, importer, index, linkWorkspacePackages: settings.linkWorkspacePackages, picks: since('11.28.12') }, where)
    }
    if (since('12.15.0')) {
      byDir ??= projectsByDir(manifests)
      checkLinkedProjects({ importer, byDir, plain: settings.linkWorkspacePackages && since('12.19.0'), unions: since('12.23.0') }, where)
    }
    directories?.(hooked, importer)
  }
}

// The names hoistWorkspacePackages links projects by. Two of one name are
// refused, as which is hoisted would turn on the order pnpm finds them in.
export function workspaceNames(manifests) {
  const names = new Map()
  const taken = new Set()
  for (const [id, { name }] of manifests) {
    if (id === '.' || !name) continue
    const where = `manifests[${quote(id)}].name`
    if (typeof name !== 'string' || !validForOldPackages(name) || name.split('/').some((part) => part === '.' || part === '..')) {
      throw new DeptreeError(`${quote(String(name))} is not a name a package can be linked by`, where)
    }
    if (taken.has(name)) throw new DeptreeError(`${quote(name)} is the name of another project too`, where)
    taken.add(name)
    names.set(id, name)
  }
  return names
}
