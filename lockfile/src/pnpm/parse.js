import { parseYamlStream } from '../yaml/parse.js'
import { LockfileError, at, quote } from '../error.js'
import { KINDS, flagsOf, unreached } from '../graph.js'
import { checkIntegrity, checkName, checkRelative, checker, isHexSha256, isVersion } from '../names.js'
import { boolean, checkOptions, count, field, kind, mapping, orEmpty, record, refuse, string, text, textMap, texts } from '../shape.js'
import { ENV_KINDS, readImporters } from './importers.js'
import { isBareHash, isBase32Hash, splitPackageKey } from './key.js'
import { byName, readPackages } from './packages.js'

const FIELDS = [
  'lockfileVersion', 'settings', 'catalogs', 'overrides', 'patchedDependencies',
  'packageExtensionsChecksum', 'pnpmfileChecksum', 'ignoredOptionalDependencies', 'time',
  'importers', 'packages', 'snapshots',
]
const ENV_FIELDS = ['lockfileVersion', 'importers', 'packages', 'snapshots']
const OPTIONS = ['current']

function booleanOrDeep(value, where) {
  if (typeof value !== 'boolean' && value !== 'deep') throw refuse('true, false or "deep"', value, where)
  return value
}

// pnpm 12.10 and later write autoDedupe, dedupeInjectedDeps, dedupePeerDependents and linkWorkspacePackages where
// lockfile.includeResolutionSettings is set, at their defaults too, and addMissingPeerTypes (12.12) and
// projectScopedOptionalPeers (12.19) where they are on. They say how the graph was resolved, not how to read it.
const SETTINGS = {
  __proto__: null,
  addMissingPeerTypes: boolean,
  autoDedupe: boolean,
  autoInstallPeers: boolean,
  dedupeInjectedDeps: boolean,
  dedupePeerDependents: boolean,
  dedupePeers: boolean,
  excludeLinksFromLockfile: boolean,
  injectWorkspacePackages: boolean,
  linkWorkspacePackages: booleanOrDeep,
  peersSuffixMaxLength: count,
  projectScopedOptionalPeers: boolean,
}

const readSettings = (value, where) => mapping(record(orEmpty(value), where, Object.keys(SETTINGS)), where, (item, here, key) => SETTINGS[key](item, here))

const readCatalog = byName(['specifier', 'version'], (item, here) => ({ specifier: string(item.specifier, at(here, 'specifier')), version: text(item.version, at(here, 'version')) }))

const readCatalogs = (value, where) => mapping(orEmpty(value), where, (catalog, here, name) => {
  text(name, here)
  return readCatalog(catalog, here)
})

// pnpm matches a range by semver, which is not read here.
function checkSelector(selector, where) {
  if (selector.indexOf('@', 1) === -1) return checkName(selector, where)
  if (!isVersion(splitPackageKey(selector, where).ref)) throw new LockfileError(`${quote(selector)} is not a name and a version, or a name alone, which is not supported`, where)
}

const checkPatchHash = checker((hash) => isHexSha256(hash) || isBase32Hash(hash), 'a patch hash')

// pnpm 9 and 10 write a patch as its hash and the path of its file; pnpm 11
// and later as the hash alone: an md5 in base32 from pnpm 9, a sha256 in hex.
const readPatches = (value, where) => mapping(orEmpty(value), where, (item, here, selector) => {
  const full = typeof item !== 'string'
  if (full) record(item, here, ['hash', 'path'])
  const hash = full ? checkPatchHash(item.hash, at(here, 'hash')) : checkPatchHash(item, here)
  checkSelector(selector, here)
  return { hash, path: full ? checkRelative(item.path, at(here, 'path')) : undefined }
})

// pnpm 9 writes an md5 bare, in hex or base32, and pnpm 10 and later a sha256 integrity.
function readChecksum(value, where) {
  const checksum = text(value, where)
  if (isBareHash(checksum)) return checksum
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

function readDocument(doc, prefix, env, current) {
  const where = prefix === '' ? undefined : prefix
  const version = record(doc, where).lockfileVersion
  if (version !== '9.0') throw new LockfileError(`unsupported version: expected "9.0", found ${kind(version)}`, at(prefix, 'lockfileVersion'))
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

// pnpm 11 and later lead with the env document after a line of `---`, split off on the text as pnpm splits it
// (@pnpm/lockfile.fs, yamlDocuments.js) at the next line of `---` alone; a blank rest is no lockfile. The YAML is
// read as one stream still, so a line number counts from the top, and has to hold the documents the split does.
function readFile(source, options = {}) {
  if (typeof source !== 'string') throw new TypeError('expected a string')
  const { current = false } = checkOptions(options, OPTIONS)
  if (typeof current !== 'boolean') throw new TypeError('current: expected a boolean')
  const lead = /^---\r?\n/u.exec(source)?.[0]
  if (lead === undefined) {
    const docs = parseYamlStream(source)
    if (docs.length !== 1) throw new LockfileError(`expected one document, found ${docs.length}`)
    return { lockfile: readDocument(docs[0], '', false, current), env: undefined }
  }
  const separator = /\n---\r?\n/gu
  separator.lastIndex = lead.length
  const found = separator.exec(source)
  if (found === null) throw new LockfileError('expected the env document the first "---" starts to end at a line of "---"')
  // Anything else, the YAML would refuse or read.
  const alone = /^(?: *\r?\n)* *$/u.test(source.slice(separator.lastIndex))
  const docs = parseYamlStream(alone ? source.slice(0, found.index + 1) : source)
  if (docs.length !== (alone ? 1 : 2)) {
    throw new LockfileError(`expected the env document${alone ? '' : ' and the lockfile'} between lines of "---" alone, found ${docs.length} documents`)
  }
  return { lockfile: alone ? undefined : readDocument(docs[1], '', false, current), env: readDocument(docs[0], 'env', true, false) }
}

// Asynchronous, so that a format whose keys are hashed can be read with WebCrypto.
export const parsePnpmLockfile = (source, options) => Promise.try(readFile, source, options)
