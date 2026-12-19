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

// A lockfile of 13.0 is read as pnpm 12.23 and later write it. They hold a
// directory's recorded package.json to a check of their own, not built here.
export function checkFormat(lockfile, settings, host) {
  const before19 = compareVersions(host.pnpm, '12.19.0') < 0
  const before23 = compareVersions(host.pnpm, '12.23.0') < 0
  if (settings.lockfileFormat !== undefined && before19) throw new DeptreeError(`pnpm ${quote(host.pnpm)} fails on it, which pnpm has from 12.19.0`, 'pnpm-workspace.yaml: lockfile.format')
  if (lockfile.lockfileVersion !== '13.0') return
  if (before23) throw new DeptreeError(`a lockfile of 13.0 is read as pnpm 12.23.0 and later write and read it, and pnpm ${quote(host.pnpm)} ${before19 ? 'does not read one' : 'reads its earlier variant'}`, 'lockfileVersion')
  const recorded = Object.keys(lockfile.packages).find((key) => lockfile.packages[key].specifiers !== undefined)
  if (recorded !== undefined) throw new DeptreeError('a directory whose package.json the lockfile records is not supported: pnpm holds a frozen install to it by a check of its own, which is not built here', quote(recorded))
}

// From 12.23, with lockfile.format v13, pnpm holds a lockfile of either
// format to these, which it records in 13.0 alone.
const RESOLUTION = ['autoDedupe', 'dedupeInjectedDeps', 'dedupePeerDependents', 'linkWorkspacePackages']
function checkResolution(locked, settings, pnpm) {
  if (settings.lockfileFormat !== 'v13' || compareVersions(pnpm, '12.23.0') < 0) return
  const changed = RESOLUTION.find((name) => locked[name] !== settings[name])
  if (changed === undefined) return
  const recorded = locked[changed]
  throw outdated(`settings.${changed}`, `${changed} is ${recorded === undefined ? 'unrecorded' : JSON.stringify(recorded)} in the lockfile and ${JSON.stringify(settings[changed])} in the settings, with lockfile.format v13`)
}

export async function checkUpToDate(lockfile, settings, { overrides, extensions }, given, { pnpm, major }) {
  const { hashes, byHash } = await hashPatches(settings.patchedDependencies, given)
  for (const [name, catalog] of Object.entries(lockfile.catalogs)) {
    for (const [alias, { specifier }] of Object.entries(catalog)) {
      const configured = catalogEntry(settings.catalogs, name, alias)
      if (!sameSpecifier(specifier, configured, major)) throw outdated('catalogs', `${quote(alias)} is ${quote(specifier)} in the lockfile's catalog ${quote(name)}, and ${configured === undefined ? 'nothing' : quote(configured)} in the settings`)
    }
  }
  const overridden = difference(lockfile.overrides, Object.fromEntries(overrides.map(({ selector, spec }) => [selector, spec])), SIDES)
  if (overridden !== undefined) throw outdated('overrides', `the overrides differ: ${overridden}`)
  const extended = await extensionsChecksum(extensions, major)
  if (lockfile.packageExtensionsChecksum !== extended) throw outdated('packageExtensionsChecksum', extended === undefined ? 'the lockfile was resolved with package extensions, and the settings have none' : 'the package extensions in the settings are not those the lockfile was resolved with')
  const ignored = (list) => JSON.stringify([...list].sort())
  if (ignored(lockfile.ignoredOptionalDependencies) !== ignored(settings.ignoredOptionalDependencies)) throw outdated('ignoredOptionalDependencies', 'the optional dependencies left out differ')
  checkPatches(lockfile.patchedDependencies, hashes, major)
  const locked = lockfile.settings
  if (locked.autoInstallPeers !== undefined && locked.autoInstallPeers !== settings.autoInstallPeers) throw outdated('settings.autoInstallPeers', `autoInstallPeers is ${locked.autoInstallPeers} in the lockfile`)
  if (Boolean(locked.dedupePeers) !== settings.dedupePeers) throw outdated('settings.dedupePeers', `dedupePeers is ${Boolean(locked.dedupePeers)} in the lockfile`)
  // Which the settings leave off; pnpm 12.12 and later hold a lockfile to it.
  if (locked.addMissingPeerTypes && compareVersions(pnpm, '12.12.0') >= 0) throw outdated('settings.addMissingPeerTypes', 'addMissingPeerTypes is true in the lockfile')
  if ((locked.peersSuffixMaxLength ?? 1000) !== settings.peersSuffixMaxLength) throw outdated('settings.peersSuffixMaxLength', `peersSuffixMaxLength is ${locked.peersSuffixMaxLength ?? 'left at 1000'} in the lockfile`)
  checkResolution(locked, settings, pnpm)
  checkPatchUse(lockfile, hashes)
  if (major >= 11) checkPeerPatches(lockfile, hashes)
  return byHash
}
