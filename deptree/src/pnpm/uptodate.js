// Refuses a lockfile a frozen install would refuse as out of date with the
// settings (@pnpm/lockfile.settings-checker's getOutdatedLockfileSetting),
// naming the setting as pnpm names it.

import { compareVersions } from '@preventive/upstream/semver.js'
import { normalize } from '@preventive/vfs/path.js'
import { DeptreeError, difference, quote } from '../error.js'
import { sha256Hex } from '../hash.js'
import { extensionsChecksum } from './extensions.js'
import { sameSpecifier } from './frozen.js'
import { catalogEntry } from './overrides.js'
import { checkPatchUse, checkPeerPatches } from './patches.js'

const outdated = (name, detail) => new DeptreeError(`${detail}, which a frozen install refuses`, name)

const SIDES = ['the lockfile', 'the settings']

// pnpm hashes CRLF as LF but applies each selector's own file, so two texts
// of one hash are refused: a carriage return in a hunk line is content.
async function hashPatches(configured, given) {
  const texts = new Map()
  for (const [key, text] of given) {
    const path = normalize(key)
    if (texts.has(path)) throw new DeptreeError('given twice, under two spellings', `patches[${quote(key)}]`)
    texts.set(path, text)
  }
  const named = new Set()
  const hashes = Object.create(null)
  const byHash = new Map()
  for (const [selector, spec] of Object.entries(configured ?? {})) {
    const path = normalize(spec)
    named.add(path)
    if (!texts.has(path)) throw new DeptreeError(`the patch ${quote(path)} is not given, and pnpm reads every patch it is configured with`, `patchedDependencies[${quote(selector)}]`)
    const text = texts.get(path)
    const normalized = text.replaceAll('\r\n', '\n')
    const where = `patches[${quote(path)}]`
    const hash = await sha256Hex(normalized, where)
    hashes[selector] = { hash, path }
    const first = byHash.get(hash)
    if (first === undefined) byHash.set(hash, { text, path })
    else if (first.text !== text) throw new DeptreeError(`it differs from ${quote(first.path)} in line endings alone, so the two have one hash, and two texts under one hash are not supported`, where)
  }
  for (const path of texts.keys()) {
    if (!named.has(path)) throw new DeptreeError('no patchedDependencies setting names this patch', `patches[${quote(path)}]`)
  }
  return { hashes, byHash }
}

// pnpm 11's lockfile has each patch's hash alone, pnpm 10's its path too.
function checkPatches(locked, hashes, major) {
  const flat = (patches) => Object.fromEntries(Object.entries(patches).map(([selector, { hash, path }]) => [selector, major >= 11 ? hash : `${hash} ${path}`]))
  const detail = difference(flat(locked), flat(hashes), SIDES)
  if (detail !== undefined) throw outdated('patchedDependencies', `the patches differ: ${detail}`)
}

// A local path override as pnpm's LocalSpec reads it at an empty base: its
// protocol, whether it is relative, and its path lexically normalized.
function localOverride(value) {
  const protocol = ['file:', 'link:'].find((prefix) => value.startsWith(prefix))
    ?? (/^(?:[./\\]|~[/\\])/u.test(value) ? '' : /^workspace:(?:[./]|[A-Za-z]:[/\\])/u.test(value) ? 'workspace:' : undefined)
  if (protocol === undefined) return undefined
  let path = value.replaceAll('\\', '/').slice(protocol.length)
  const trimmed = path.replace(/^\/+/u, '')
  if (protocol !== '' && /^(?:[~.]|[A-Za-z]:)/u.test(trimmed)) path = trimmed
  const home = path.startsWith('~/')
  const folded = normalize(home ? path.slice(2) : path)
  const clean = folded.length > 1 ? folded.replace(/\/$/u, '') : folded
  return JSON.stringify([protocol, !home && !/^(?:\/|[A-Za-z]:)/u.test(path), home ? `~/${clean}` : clean])
}

// pnpm 12.29 and later take two spellings of one local path override alike.
const sameOverride = (a, b) => a === b || (localOverride(a) !== undefined && localOverride(a) === localOverride(b))

// Real installs of pnpm 12.10.0 to 12.30.1 fail on a setting recorded otherwise or not at all, and 11.29.1 on none.
function checkRecorded(locked, { resolutionSettings, addMissingPeerTypes, projectScopedOptionalPeers }, pnpm) {
  for (const [name, value] of Object.entries({ addMissingPeerTypes, projectScopedOptionalPeers })) {
    if ((locked[name] ?? false) !== value) throw outdated(`settings.${name}`, `${name} is ${locked[name] ?? false} in the lockfile`)
  }
  if (resolutionSettings === undefined) return
  if (compareVersions(pnpm, '12.10.0') < 0) throw new DeptreeError('pnpm 12 before 12.10 fails on a mapping', 'pnpm-workspace.yaml: lockfile')
  for (const [name, value] of Object.entries(resolutionSettings)) {
    if (locked[name] !== value) throw outdated(`settings.${name}`, `${name} is ${locked[name] ?? 'not recorded'} in the lockfile, and ${value} in the settings`)
  }
}

export async function checkUpToDate(lockfile, settings, { overrides, extensions }, given, host) {
  const { major } = host
  const { hashes, byHash } = await hashPatches(settings.patchedDependencies, given)
  for (const [name, catalog] of Object.entries(lockfile.catalogs)) {
    for (const [alias, { specifier }] of Object.entries(catalog)) {
      const configured = catalogEntry(settings.catalogs, name, alias)
      if (!sameSpecifier(specifier, configured, major)) throw outdated('catalogs', `${quote(alias)} is ${quote(specifier)} in the lockfile's catalog ${quote(name)}, and ${configured === undefined ? 'nothing' : quote(configured)} in the settings`)
    }
  }
  const overridden = difference(lockfile.overrides, Object.fromEntries(overrides.map(({ selector, spec }) => [selector, spec])), SIDES, compareVersions(host.pnpm, '12.29.0') >= 0 ? sameOverride : undefined)
  if (overridden !== undefined) throw outdated('overrides', `the overrides differ: ${overridden}`)
  const extended = await extensionsChecksum(extensions, major)
  if (lockfile.packageExtensionsChecksum !== extended) throw outdated('packageExtensionsChecksum', extended === undefined ? 'the lockfile was resolved with package extensions, and the settings have none' : 'the package extensions in the settings are not those the lockfile was resolved with')
  const ignored = (list) => JSON.stringify([...list].sort())
  if (ignored(lockfile.ignoredOptionalDependencies) !== ignored(settings.ignoredOptionalDependencies)) throw outdated('ignoredOptionalDependencies', 'the optional dependencies left out differ')
  checkPatches(lockfile.patchedDependencies, hashes, major)
  const locked = lockfile.settings
  if (locked.autoInstallPeers !== undefined && locked.autoInstallPeers !== settings.autoInstallPeers) throw outdated('settings.autoInstallPeers', `autoInstallPeers is ${locked.autoInstallPeers} in the lockfile`)
  if (Boolean(locked.dedupePeers) !== settings.dedupePeers) throw outdated('settings.dedupePeers', `dedupePeers is ${Boolean(locked.dedupePeers)} in the lockfile`)
  if ((locked.peersSuffixMaxLength ?? 1000) !== settings.peersSuffixMaxLength) throw outdated('settings.peersSuffixMaxLength', `peersSuffixMaxLength is ${locked.peersSuffixMaxLength ?? 'left at 1000'} in the lockfile`)
  if (major >= 12) checkRecorded(locked, settings, host.pnpm)
  checkPatchUse(lockfile, hashes)
  if (major >= 11) checkPeerPatches(lockfile, hashes)
  return byHash
}
