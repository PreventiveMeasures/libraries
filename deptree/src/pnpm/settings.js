// The settings an install reads: pnpm 10 the .npmrc, pnpm-workspace.yaml and the package.json's `pnpm`,
// each over the one before; pnpm 11 and 12 pnpm-workspace.yaml alone. Any others are at their defaults.

import { compareVersions, valid, validRange } from '@preventive/upstream/semver.js'
import { DeptreeError, quote } from '../error.js'
import { isMapping } from '../manifest.js'
import { parseNpmrc } from '../npmrc.js'
import { replaceReferences } from './overrides.js'
import { MANIFEST_KEYS, READ, checkRegistry, known12, npmrcReader, readerOf, readers, readsWorkspace10, unrecognized12 } from './readers.js'

// An .npmrc value can mean one thing only with no quote, escape, `;` or `#`.
const PLAIN = /^[^"'`;#\\]*$/u
function plain(value, where) {
  if (!PLAIN.test(value)) throw new DeptreeError(`${quote(value)} is quoted, escaped or commented, which is not read here`, where)
  return value
}

const fromEnvironment = (value) => typeof value === 'string' && value.includes('${')

function noEnvironment(value, where) {
  if (fromEnvironment(value)) throw new DeptreeError(`${quote(value)} is taken from the environment, which is not read here`, where)
  if (Array.isArray(value)) for (const item of value) noEnvironment(item, where)
  return value
}

const KEBAB = /^[a-z][\da-z]*(?:-[\da-z]+)*$/u
const camelCase = (key) => key.replace(/-+([a-z\d])/gu, (_, char) => char.toUpperCase())

// pnpm 11 reads an .npmrc for credentials and registries alone. A registry
// that names a variable fails pnpm 11 and 12 where it is unset, as from 11.28.12 and 12.19.
function checkNpmrcRegistries(text) {
  for (const { key, value, line } of parseNpmrc(text)) {
    if (key !== 'registry' && !/^@[^:]+:registry$/u.test(key)) continue
    const where = `.npmrc:${line}: ${key}`
    checkRegistry(plain(noEnvironment(value, where), where), where)
  }
}

// The registry's token as a project's .npmrc commonly gives it is taken to
// be set, as @preventive/upstream reads it too: pnpm reads the file then.
const isNpmToken = (key, value) => key === '//registry.npmjs.org/:_authToken' && value === '${NPM_TOKEN}'

function fromNpmrc(text) {
  const settings = new Map()
  let environment = false
  for (const { key, value, list, line } of parseNpmrc(text)) {
    const where = `.npmrc:${line}: ${key}`
    if (/^@[^:]+:registry$/u.test(key)) {
      checkRegistry(plain(noEnvironment(value, where), where), where)
      continue
    }
    const name = KEBAB.test(key) ? camelCase(key) : undefined
    const read = name === undefined ? undefined : npmrcReader(name)
    if (read === undefined) {
      if (!isNpmToken(key, value)) environment ||= fromEnvironment(key) || fromEnvironment(value)
      continue
    }
    noEnvironment(value, where)
    const earlier = settings.get(name)
    if (earlier !== undefined && !(list && earlier.list)) throw new DeptreeError('set more than once', where)
    if (list && read.kind !== 'texts') throw new DeptreeError('not a list', where)
    const given = plain(value, where)
    settings.set(name, { value: list ? [...(earlier?.value ?? []), given] : given, list, where, read })
  }
  return { settings, environment }
}

// pnpm 10 takes Yarn's `resolutions` as overrides, under `pnpm.overrides`.
function fromManifest(manifest) {
  const pnpm = manifest.pnpm === undefined ? {} : readers.mapping(manifest.pnpm, 'package.json: pnpm')
  const settings = new Map()
  for (const name of MANIFEST_KEYS) {
    if (!Object.hasOwn(pnpm, name) || name === 'overrides') continue
    const where = `package.json: pnpm.${name}`
    noEnvironment(pnpm[name], where)
    const read = readerOf(name, where, 10)
    if (read !== undefined) settings.set(name, { value: pnpm[name], where, read })
  }
  const { resolutions } = manifest
  if (resolutions !== undefined || Object.hasOwn(pnpm, 'overrides')) {
    const value = { ...(resolutions === undefined ? {} : readers.mapping(resolutions, 'package.json: resolutions')), ...(Object.hasOwn(pnpm, 'overrides') ? readers.mapping(pnpm.overrides, 'package.json: pnpm.overrides') : {}) }
    settings.set('overrides', { value, where: 'package.json: resolutions and pnpm.overrides', read: READ.overrides })
  }
  return settings
}

const CAMEL = /^[a-z][\dA-Za-z]*$/u

// pnpm 12 passes over a key with no value, and pnpm 10 one that only a later release of it reads.
function fromWorkspace(workspace, { major, pnpm, pinned }) {
  if (!isMapping(workspace)) throw new DeptreeError('expected a mapping', 'pnpm-workspace.yaml')
  if (major === 10 && compareVersions(pnpm, '10.5.0') < 0 && Object.keys(workspace).length > 0 && !workspace.packages) throw new DeptreeError('it lists no packages, which pnpm 10 fails on before 10.5.0', 'pnpm-workspace.yaml')
  const settings = new Map()
  for (const [name, value] of Object.entries(workspace)) {
    if (major === 10 && !readsWorkspace10(name, pnpm)) continue
    const where = `pnpm-workspace.yaml: ${name}`
    noEnvironment(name, where)
    noEnvironment(value, where)
    if (major >= 11 && !CAMEL.test(name)) {
      if (major >= 12 && pinned && value !== null && !known12(camelCase(name))) throw unrecognized12(where)
      continue
    }
    const read = readerOf(name, where, major, pinned && value !== null)
    if (read !== undefined) settings.set(name, { value, where, read })
  }
  return settings
}

// A hoist pattern left undefined is not hoisted to at all. Only on Windows,
// which checkHost refuses, is virtualStoreDirMaxLength 60 by default.
function derive(get) {
  const shamefullyHoist = get('shamefullyHoist')
  let publicHoistPattern = get('publicHoistPattern') ?? []
  if (shamefullyHoist === true) publicHoistPattern = ['*']
  else if (shamefullyHoist === false || (publicHoistPattern.length === 1 && publicHoistPattern[0] === '')) publicHoistPattern = undefined
  return {
    virtualStoreDirMaxLength: get('virtualStoreDirMaxLength') ?? 120,
    hoistPattern: get('hoist') === false ? undefined : get('hoistPattern') ?? ['*'],
    publicHoistPattern,
    hoistWorkspacePackages: get('hoistWorkspacePackages') ?? true,
    engineStrict: get('engineStrict') ?? false,
    nodeVersion: get('nodeVersion'),
    runtimeNodeVersion: undefined,
    supportedArchitectures: get('supportedArchitectures'),
    patchedDependencies: get('patchedDependencies'),
    overrides: get('overrides'),
    catalogs: catalogsOf(get('catalog'), get('catalogs')),
    packageExtensions: get('packageExtensions'),
    ignoredOptionalDependencies: get('ignoredOptionalDependencies') ?? [],
    autoInstallPeers: get('autoInstallPeers') ?? true,
    resolvePeersFromWorkspaceRoot: get('resolvePeersFromWorkspaceRoot') ?? true,
    dedupePeers: get('dedupePeers') ?? false,
    peersSuffixMaxLength: get('peersSuffixMaxLength') ?? 1000,
    packages: get('packages'),
    linkWorkspacePackages: get('linkWorkspacePackages') ?? false,
    // What pnpm 12 records in the lockfile: the first two where on, the second not with dedupePeerDependents
    // off, which leaves it no effect; the rest where it is to.
    recorded: {
      addMissingPeerTypes: get('addMissingPeerTypes') || undefined,
      projectScopedOptionalPeers: (get('dedupePeerDependents') !== false && get('projectScopedOptionalPeers')) || undefined,
      ...(get('lockfile')?.includeResolutionSettings && {
        autoDedupe: get('autoDedupe') ?? false,
        dedupeInjectedDeps: get('dedupeInjectedDeps') ?? true,
        dedupePeerDependents: get('dedupePeerDependents') ?? true,
        linkWorkspacePackages: get('linkWorkspacePackages') ?? false,
      }),
    },
    pmOnFail: get('pmOnFail'),
    runtimeOnFail: get('runtimeOnFail'),
    packageImportMethod: get('packageImportMethod') ?? 'auto',
    nodeLinker: get('nodeLinker') ?? 'isolated',
    hoistingLimits: get('hoistingLimits') ?? 'none',
    externalDependencies: get('externalDependencies') ?? [],
  }
}

function catalogsOf(catalog, catalogs = {}) {
  if (catalog !== undefined && Object.hasOwn(catalogs, 'default')) throw new DeptreeError('the default catalog is defined twice, as catalog and as catalogs.default', 'pnpm-workspace.yaml: catalog')
  return Object.assign(Object.create(null), catalog === undefined ? {} : { default: catalog }, catalogs)
}

function settle(layers, manifest) {
  const values = new Map()
  for (const layer of layers) {
    for (const [name, { value, where, read: { kind, check } }] of layer) {
      let read = readers[kind](value, where)
      check?.(read, where)
      if (name === 'overrides') {
        if (Object.keys(read).length === 0) continue
        read = replaceReferences(read, manifest, where)
      }
      values.set(name, read)
    }
  }
  return derive((name) => values.get(name))
}

// Overrides that name nothing are none, and leave those below them.
export function readSettings({ workspace, npmrc, manifest, major = 10, pnpm, pinned = false }) {
  const fromYaml = () => (workspace === undefined ? new Map() : fromWorkspace(workspace, { major, pnpm, pinned }))
  if (major >= 11) {
    if (npmrc !== undefined) checkNpmrcRegistries(npmrc)
    const settings = settle([fromYaml()], manifest)
    settings.runtimeNodeVersion = runtimeNode(manifest, settings.runtimeOnFail)
    return settings
  }
  const rc = npmrc === undefined ? { settings: new Map(), environment: false } : fromNpmrc(npmrc)
  const yaml = fromYaml()
  // Where the .npmrc alone derives the patterns, those of pnpm-workspace.yaml are put over what it derives.
  if (!readsWorkspace10('hoist', pnpm)) {
    if (yaml.has('hoistPattern')) rc.settings.delete('hoist')
    if (yaml.has('publicHoistPattern')) rc.settings.delete('shamefullyHoist')
  }
  const rest = [yaml, fromManifest(manifest)]
  const settings = settle([rc.settings, ...rest], manifest)
  if (rc.environment && JSON.stringify(settings) !== JSON.stringify(settle(rest, manifest))) {
    throw new DeptreeError('a line takes a value from the environment, which pnpm drops the whole file for where it is unset, and the file sets what would change the tree', '.npmrc')
  }
  return settings
}

// The Node the root's runtime pins, for nodeVersion where none is set: the
// first naming a range for Node decides, with its version where exact. One
// to download, which gives the range's lowest, is refused.
function runtimeNode(manifest, onFail) {
  for (const field of ['devEngines', 'engines']) {
    const runtime = manifest[field]?.runtime
    if (runtime == null) continue
    const where = `manifests["."].${field}.runtime`
    const runtimes = Array.isArray(runtime) ? runtime : [runtime]
    if (runtimes.some((item) => item === null || typeof item !== 'object')) throw new DeptreeError('expected a mapping or a list of mappings, which pnpm fails on otherwise', where)
    const node = runtimes.find((item) => item.name === 'node')
    if (typeof node?.version !== 'string' || validRange(node.version.trim()) === null) continue
    if ((onFail ?? node.onFail) === 'download') throw new DeptreeError('a Node runtime to download is not supported', where)
    return valid(node.version.trim()) ?? undefined
  }
  return undefined
}
