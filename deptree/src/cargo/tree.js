import { linkCargo, parseCargoConfig, parseCargoLock, parseCargoManifest, readCargoVendor } from '@preventive/lockfile/cargo.js'
import { parseToml } from '@preventive/lockfile/toml.js'
import { Vfs } from '@preventive/vfs'
import { DeptreeError, quote } from '../error.js'
import { own } from '../manifest.js'
import { checkNoDir, mount, writeFiles } from '../mount.js'
import { decodeUtf8 } from '../project.js'
import { checkHost, inputsOf } from './inputs.js'
import { about, fetchCrates, vendoredPackages } from './registry.js'
import { depWhere, fileOf, findWorkspace, parseAs } from './workspace.js'

const checkNoVendor = checkNoDir('vendor', 'a vendor directory')

// Of the config, [patch] is read, as cargo resolves with it; `paths` and `include`, which change where
// packages come from and what is read, are refused; the rest bears on no package vendored
function configOf({ text, file }) {
  if (text === undefined) return { patch: parseCargoConfig([]).patch, file }
  const doc = parseAs(file, () => parseToml(text))
  for (const key of ['paths', 'include']) if (doc[key] !== undefined) throw new DeptreeError('not supported', `${file}: ${key}`)
  return { patch: parseAs(file, () => parseCargoConfig([text])).patch, file }
}

// Before 1.99 cargo fails on a 2024 edition package that turns the default features of what it inherits off, where
// the workspace leaves them on; an earlier edition's is passed over, and read as on
function checkNoOverride(root, packages) {
  for (const [dir, { manifest }] of packages) {
    const workspace = manifest.workspace ?? root.workspace
    const dep = manifest.package?.dependencies.find(({ name, inherited, defaultFeatures }) => inherited && !defaultFeatures && workspace.dependencies[name].defaultFeatures)
    if (dep !== undefined) throw new DeptreeError("`default-features = false` over the workspace's, which cargo refuses before 1.99", depWhere(dir, dep))
  }
}

function pathKeys(lock, packages) {
  const keys = new Map()
  const dirs = new Map()
  for (const [dir, { manifest, member }] of packages) {
    if (manifest.package === undefined) continue
    const key = `${manifest.package.name} ${manifest.package.version}`
    if (dirs.has(key)) throw new DeptreeError(`it and ${quote(fileOf(dirs.get(key)))} are both ${quote(key)}, which the lockfile names one package`, fileOf(dir))
    if (member && lock.packages[key] === undefined) throw new DeptreeError(`the lockfile has no member ${quote(key)}: is it out of date?`, fileOf(dir))
    keys.set(dir, key)
    dirs.set(key, dir)
  }
  for (const [key, pkg] of Object.entries(lock.packages)) {
    if (pkg.source === undefined && !dirs.has(key)) throw new DeptreeError('a path package that no manifest cargo reads here is: is the lockfile out of date?', about(key))
  }
  return keys
}

// linkCargo ties a path dependency to a package by name and version, which has to be the one its path leads to
function checkPaths(graph, packages, keys) {
  for (const [dir, { links }] of packages) {
    const linked = graph.packages[keys.get(dir)]
    if (linked === undefined) continue
    for (const { index, dir: to, where } of links) {
      const { resolved } = linked.dependencies[index]
      if (resolved !== undefined && resolved !== keys.get(to)) throw new DeptreeError(`the lockfile resolves it to ${quote(resolved)}, not ${quote(keys.get(to))}, which its path leads to`, where)
    }
  }
}

function manifestOf(crate, vendored) {
  const where = `${about(crate.key)}: Cargo.toml`
  const file = vendored.files.get('Cargo.toml')
  if (file === undefined) throw new DeptreeError('its .crate has no Cargo.toml', about(crate.key))
  const text = decodeUtf8(file.data, 'not UTF-8, which cargo fails on', where)
  const manifest = parseAs(where, () => parseCargoManifest(text))
  const doc = parseToml(text)
  const pkg = own(doc, 'package') ?? own(doc, 'project')
  return { text, manifest, links: { repository: own(pkg, 'repository'), homepage: own(pkg, 'homepage') } }
}

function checkLock(lock, inputs, crates, vendored) {
  const { keys } = inputs
  const manifests = Object.create(null)
  for (const [dir, key] of keys) if (key in lock.packages) manifests[key] = inputs.packages.get(dir).manifest
  const texts = new Map(crates.map((crate) => [crate.key, manifestOf(crate, vendored.get(crate.key))]))
  for (const [key, { manifest }] of texts) manifests[key] = manifest
  const members = inputs.packages.entries().filter(([dir, { member }]) => member && keys.has(dir)).map(([dir]) => keys.get(dir)).toArray()
  checkPaths(linkCargo(lock, manifests, { workspace: inputs.root, members, config: inputs.config }), inputs.packages, keys)
  const read = readCargoVendor(lock, Object.fromEntries(crates.map((crate) => [crate.directory, { manifest: texts.get(crate.key).text, checksum: vendored.get(crate.key).checksumText }])))
  for (const crate of crates) if (read[crate.key].directory !== crate.directory) throw new Error(`unreachable: ${crate.key} read back from ${read[crate.key].directory}`)
  return new Map(texts.entries().map(([key, { links }]) => [key, links]))
}

function writeTree(crates, vendored, stats) {
  const vfs = new Vfs()
  for (const { key, directory } of crates) {
    const { root, dirs, files } = vendored.get(key)
    const path = `vendor/${directory}`
    writeFiles(vfs, path, { dirs: dirs.keys(), files }, stats)
    for (const [dir, mode] of dirs) vfs.chmod(`/${path}/${dir}`, mode)
    vfs.chmod(`/${path}`, root)
  }
  return vfs
}

export async function buildCargoTree(options) {
  const { host: given, vfs: into } = options ?? {}
  if (into !== undefined && !(into instanceof Vfs)) throw new TypeError('vfs must be a Vfs, or left out')
  const inputs = inputsOf(options ?? {})
  const host = checkHost(given)
  const folded = host.os === 'darwin'
  // Refused before anything is fetched; mount checks again.
  if (into !== undefined) checkNoVendor(into, folded)
  const lock = parseCargoLock(inputs.lockfile)
  const config = configOf(inputs.config)
  const { root, packages, read } = findWorkspace(inputs.project, lock, config, folded)
  for (const dir of inputs.given ?? []) {
    if (read.get(dir) === undefined) throw new DeptreeError('given, but no manifest cargo reads', `manifests[${quote(dir)}]`)
  }
  if (!host.overrides) checkNoOverride(root, packages)
  const crates = vendoredPackages(lock)
  const keys = pathKeys(lock, packages)
  const vendored = await fetchCrates(crates, host.comment)
  const links = checkLock(lock, { root, packages, config, keys }, crates, vendored)
  const stats = { packages: Object.keys(lock.packages).length, vendored: crates.length, files: 0, bytes: 0 }
  const installed = crates.map(({ key, directory, name, version, checksum }) => ({ path: `vendor/${directory}`, name, version, source: lock.packages[key].source, checksum, commit: vendored.get(key).commit, ...links.get(key) }))
  const vfs = writeTree(crates, vendored, stats)
  return { vfs: mount(vfs, into, folded, checkNoVendor), stats, installed }
}
