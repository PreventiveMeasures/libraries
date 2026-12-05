import { parseYamlStream } from '../yaml/parse.js'
import { fromHex } from '@exodus/bytes/hex.js'
import { LockfileError, at, attempt, quote } from '../error.js'
import { KINDS, flagsOf, unreached } from '../graph.js'
import { checkIntegrity, checkName, checkRelative, isVersion } from '../names.js'
import { boolean, checkOptions, count, field, kind, mapping, orEmpty, record, string, text, textMap, texts } from '../shape.js'
import { ENV_KINDS, readImporters } from './importers.js'
import { fromBase32Bare, isHash, splitPackageKey } from './key.js'
import { parseLockfileJson } from './json.js'
import { fromNext, placeNext } from './next.js'
import { byName, readPackages } from './packages.js'

const FIELDS = [
  'lockfileVersion', 'settings', 'catalogs', 'overrides', 'patchedDependencies',
  'packageExtensionsChecksum', 'pnpmfileChecksum', 'ignoredOptionalDependencies', 'time',
  'importers', 'packages', 'snapshots',
]
const ENV_FIELDS = ['lockfileVersion', 'importers', 'packages', 'snapshots']
const OPTIONS = ['current']

const SETTINGS = {
  __proto__: null,
  autoInstallPeers: boolean,
  dedupePeers: boolean,
  excludeLinksFromLockfile: boolean,
  injectWorkspacePackages: boolean,
  peersSuffixMaxLength: count,
  // pnpm 12 records these in 13.0, and in 9.0 with lockfile.includeResolutionSettings.
  autoDedupe: boolean,
  dedupeInjectedDeps: boolean,
  dedupePeerDependents: boolean,
  linkWorkspacePackages: (value, where) => (value === 'deep' ? value : boolean(value, where)),
}

const readSettings = (value, where) => mapping(record(orEmpty(value), where, Object.keys(SETTINGS)), where, (item, here, key) => SETTINGS[key](item, here))

const readCatalogs = (value, where) => mapping(orEmpty(value), where, (names, here, catalog) => {
  text(catalog, here)
  return byName(['specifier', 'version'], (item, there) => ({ specifier: string(item.specifier, at(there, 'specifier')), version: text(item.version, at(there, 'version')) }))(names, here)
})

// pnpm matches a range by semver, which is not read here.
function checkSelector(selector, where) {
  if (selector.indexOf('@', 1) === -1) return checkName(selector, where)
  if (!isVersion(splitPackageKey(selector, where).ref)) throw new LockfileError(`${quote(selector)} is not a name and a version, or a name alone, which is not supported`, where)
}

// pnpm 9 and 10 write a patch as its hash and the path of its file; pnpm 11
// and later as the hash alone: an md5 in base32 from pnpm 9, a sha256 in hex.
const readPatches = (value, where) => mapping(orEmpty(value), where, (item, here, selector) => {
  const full = typeof item !== 'string'
  if (full) record(item, here, ['hash', 'path'])
  const hashAt = full ? at(here, 'hash') : here
  const hash = text(full ? item.hash : item, hashAt)
  if (!isHash(hash, 32, fromHex) && !isHash(hash, 16, fromBase32Bare)) throw new LockfileError(`${quote(hash)} is not a patch hash`, hashAt)
  checkSelector(selector, here)
  return { hash, path: full ? checkRelative(item.path, at(here, 'path')) : undefined }
})

// pnpm 9 writes an md5 bare, in hex or base32, and pnpm 10 and later a sha256 integrity.
function readChecksum(value, where) {
  const checksum = text(value, where)
  if (isHash(checksum, 16, fromHex) || isHash(checksum, 16, fromBase32Bare)) return checksum
  if (!checksum.startsWith('sha256-')) throw new LockfileError(`${quote(checksum)} is not a checksum`, where)
  return checkIntegrity(checksum, where)
}

// UTC, as the registry gives it. A date that would roll over, February 30th or 24:00, is refused rather than
// read as another.
const TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/u

const readTime = (value, where, packages) => mapping(orEmpty(value), where, (item, here, key) => {
  if (!(key in packages)) throw new LockfileError(`${quote(key)} is not in packages`, here)
  const stamp = text(item, here)
  const ms = TIMESTAMP.test(stamp) ? Date.parse(stamp) : Number.NaN
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 19) !== stamp.slice(0, 19)) {
    throw new LockfileError(`${quote(stamp)} is not a UTC timestamp`, here)
  }
  return stamp
})

// Every snapshot is reached from an importer, as pnpm prunes the rest: one
// that is not would be listed as installed when nothing installs it.
function checkReached(importers, packages, where, kinds) {
  const stray = unreached(Object.values(importers).flatMap((importer) => kinds.map((list) => importer[list])), packages)
  if (stray !== undefined) throw new LockfileError('no importer depends on it, directly or not', at(at(where, 'snapshots'), stray))
}

// `dev` and `devOptional`, which pnpm does not write, as the graph has them; `optional` as pnpm writes it, which
// is the graph's too, but in a current lockfile of an install that left some kinds out still of the whole graph.
// What the env document locks is all required.
function setFlags(importers, packages, env) {
  const flags = flagsOf(packages, importers, env ? { required: ENV_KINDS, dev: [], optional: [] } : undefined)
  for (const pkg of Object.values(packages)) {
    const { dev, devOptional } = flags(pkg)
    Object.assign(pkg, { dev, devOptional })
  }
}

// `next`: 13.0 is read too, in v9's shape, in which pnpm keeps its current lockfile of a lockfile of 13.0 and
// fromNext gives one.
function readDocument(doc, prefix, env, current, next = current) {
  const where = prefix === '' ? undefined : prefix
  const version = record(doc, where).lockfileVersion
  if (version !== '9.0' && !(next && version === '13.0')) {
    const json = version === '13.0' ? ', as a lockfile of 13.0 is written in JSON' : ''
    throw new LockfileError(`unsupported version: expected "9.0", found ${kind(version)}${json}`, at(prefix, 'lockfileVersion'))
  }
  record(doc, where, env ? ENV_FIELDS : FIELDS)
  const patchedDependencies = readPatches(doc.patchedDependencies, at(prefix, 'patchedDependencies'))
  const { packages, snapshots } = readPackages(doc, prefix, new Map(Object.entries(patchedDependencies)), current)
  const importers = readImporters(doc.importers, at(prefix, 'importers'), snapshots, env)
  checkReached(importers, packages, prefix, env ? ENV_KINDS : KINDS)
  setFlags(importers, packages, env)
  if (env) return { lockfileVersion: version, importers, packages }
  return {
    lockfileVersion: version,
    settings: readSettings(doc.settings, at(prefix, 'settings')),
    catalogs: readCatalogs(doc.catalogs, at(prefix, 'catalogs')),
    overrides: textMap(orEmpty(doc.overrides), at(prefix, 'overrides'), text),
    patchedDependencies,
    packageExtensionsChecksum: field(doc, 'packageExtensionsChecksum', prefix, readChecksum),
    pnpmfileChecksum: field(doc, 'pnpmfileChecksum', prefix, readChecksum),
    ignoredOptionalDependencies: field(doc, 'ignoredOptionalDependencies', prefix, texts) ?? [],
    time: readTime(doc.time, at(prefix, 'time'), orEmpty(doc.packages)),
    importers,
    packages,
  }
}

async function readNext(json, first, current) {
  if (current) throw new LockfileError('expected YAML, in which pnpm keeps its current lockfile')
  const v9 = await fromNext(parseLockfileJson(json, first))
  return attempt(() => readDocument(v9, '', false, false, true), (error) => {
    throw placeNext(error, v9)
  })
}

// pnpm 11 and later lead with the env document after a line of `---`, split off on the text as pnpm splits it
// (@pnpm/lockfile.fs, yamlDocuments.js) at the next line of `---` alone; a blank rest is no lockfile. A project's
// lockfile opening with `{` is one of 13.0, in JSON; a line number counts from the top of the file.
export async function parsePnpmLockfile(source, options = {}) {
  if (typeof source !== 'string') throw new TypeError('expected a string')
  const { current = false } = checkOptions(options, OPTIONS)
  if (typeof current !== 'boolean') throw new TypeError('current: expected a boolean')
  const lead = /^---\r?\n/u.exec(source)?.[0]
  if (lead === undefined) {
    if (source.startsWith('{')) return { lockfile: await readNext(source, 0, current), env: undefined }
    const docs = parseYamlStream(source)
    if (docs.length !== 1) throw new LockfileError(`expected one document, found ${docs.length}`)
    return { lockfile: readDocument(docs[0], '', false, current), env: undefined }
  }
  if (source.startsWith('{', lead.length)) throw new LockfileError('expected the env document in YAML, as pnpm 12 writes it, found one in JSON, which pnpm writes from pnpm 14')
  const separator = /\n---\r?\n/gu
  separator.lastIndex = lead.length
  const found = separator.exec(source)
  if (found === null) throw new LockfileError('expected the env document the first "---" starts to end at a line of "---"')
  // Anything else, the YAML would refuse or read.
  const alone = /^(?: *\r?\n)* *$/u.test(source.slice(separator.lastIndex))
  const json = !alone && source.startsWith('{', separator.lastIndex)
  const envOnly = alone || json
  const docs = parseYamlStream(envOnly ? source.slice(0, found.index + 1) : source)
  if (docs.length !== (envOnly ? 1 : 2)) {
    throw new LockfileError(`expected the env document${envOnly ? '' : ' and the lockfile'} between lines of "---" alone, found ${docs.length} documents`)
  }
  const first = source.slice(0, separator.lastIndex).split('\n').length - 1
  const lockfile = alone ? undefined : json ? await readNext(source.slice(separator.lastIndex), first, current) : readDocument(docs[1], '', false, current)
  return { lockfile, env: readDocument(docs[0], 'env', true, false) }
}
