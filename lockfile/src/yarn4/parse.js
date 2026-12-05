import { LockfileError, at, quote } from '../error.js'
import { checkOptions, checkSemver, record, text } from '../shape.js'
import { patchSourceOf } from './descriptors.js'
import { linkDependencies, readCatalogs, readRules } from './links.js'
import { CACHE_KEY, readPackages } from './packages.js'
import { readRecords } from './syntax.js'

const OPTIONS = ['resolutions', 'catalog', 'catalogs', 'checkVersions', 'semver']
const SEMVER = ['satisfies', 'validRange']

// yarn 4.0 to 4.13 write 8, 4.14 9, and 4.15 and later 10, in one format: the
// later versions tell yarn which defaults a project had before.
const VERSIONS = ['8', '9', '10']

function readMetadata(record0) {
  const where = '__metadata'
  if (record0?.key !== where) throw new LockfileError('expected __metadata first, as yarn 4 writes it', where)
  record(record0.value, where, ['version', 'cacheKey'])
  const version = text(record0.value.version, at(where, 'version'))
  if (!VERSIONS.includes(version)) throw new LockfileError(`unsupported version: expected ${VERSIONS.join(', ')}, as yarn 4 writes, found ${quote(version)}`, at(where, 'version'))
  const cacheKey = text(record0.value.cacheKey, at(where, 'cacheKey'))
  if (!CACHE_KEY.test(cacheKey)) throw new LockfileError(`${quote(cacheKey)} is not a cache key: its version, and "c" and the compression level, but for mixed`, at(where, 'cacheKey'))
  return { version: Number(version), cacheKey }
}

// Each workspace by its directory, to its key: yarn writes one for every
// workspace, name@workspace:<directory>, and the root's always.
function readWorkspaces(entries) {
  const workspaces = Object.create(null)
  const names = new Map()
  for (const { pkg, where } of entries) {
    if (pkg.source.type !== 'workspace') continue
    const { directory } = pkg.source
    const anchored = `${pkg.name}@workspace:${directory}`
    if (!pkg.descriptors.includes(anchored)) throw new LockfileError(`expected ${quote(anchored)} among its keys, as yarn writes for every workspace`, where)
    if (names.has(pkg.name)) throw new LockfileError(`the name of the workspace ${quote(names.get(pkg.name))} too, which yarn refuses`, where)
    names.set(pkg.name, directory)
    workspaces[directory] = anchored
  }
  if (!('.' in workspaces)) throw new LockfileError('expected the root workspace, workspace:., which yarn always writes')
  return workspaces
}

// What each key of a patch patches, its source, as yarn resolves it: an
// entry of what the patch says, and of the version it says, unless it is a
// soft link, which yarn does not lock.
function checkSources(entries, packages, root, semver) {
  for (const { pkg: { source: patch, descriptors } } of entries) {
    if (patch.type !== 'patch') continue
    for (const key of descriptors) {
      const where = at('', key)
      const descriptor = patchSourceOf(key, root, { semver, where })
      const pkg = packages[descriptor]
      if (pkg === undefined) throw new LockfileError(`patches ${quote(descriptor)}, which is no key of the lockfile`, where)
      if (pkg.resolution !== patch.source) throw new LockfileError(`patches ${quote(descriptor)}, which resolves to ${quote(pkg.resolution)}, not to ${quote(patch.source)}`, where)
      if (pkg.linkType === 'hard' && pkg.version !== patch.version) throw new LockfileError(`patches ${quote(descriptor)}, of the version ${pkg.version}, not ${patch.version}`, where)
    }
  }
}

// What a bound source is from, the package that asks for it, a workspace,
// or the root, for a resolution, and a patch's source: an entry's
// resolution, as yarn binds the locator it resolved.
function checkParents(entries) {
  const resolutions = new Set(entries.map(({ pkg }) => pkg.resolution))
  for (const { pkg, where } of entries) {
    for (let source = pkg.source; source !== undefined; source = source.inner) {
      if (source.parent !== undefined && !resolutions.has(source.parent)) throw new LockfileError(`is bound to ${quote(source.parent)}, which no entry resolves to`, at(where, 'resolution'))
    }
  }
}

export function parseYarn4Lockfile(source, options = {}) {
  if (typeof source !== 'string') throw new TypeError('expected a string')
  const { resolutions, catalog, catalogs, semver } = checkOptions(options, OPTIONS)
  checkSemver(options, SEMVER)
  const rules = readRules(resolutions, 'resolutions')
  const lists = readCatalogs(catalog, catalogs)
  const [first, ...rest] = readRecords(source)
  const { version, cacheKey } = readMetadata(first)
  const { packages, entries } = readPackages(rest, { cacheKey, semver })
  const workspaces = readWorkspaces(entries)
  const root = packages[workspaces['.']].resolution
  checkSources(entries, packages, root, semver)
  checkParents(entries)
  linkDependencies(entries, { packages, rules, catalogs: lists, root, semver })
  return { version, cacheKey, workspaces, packages }
}
