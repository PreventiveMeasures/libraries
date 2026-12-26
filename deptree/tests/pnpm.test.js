import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { afterEach, describe, it } from 'node:test'
import { compress } from '@preventive/archive/compression.js'
import { pack } from '@preventive/archive/tar.js'
import { createVfs } from '@preventive/vfs'
import { DeptreeError, LockfileError, YamlError, buildPnpmTree, findPnpmProjects } from '../pnpm.js'
import { ABOUT, HOST, memoryStore, paths, rawTar, sri, stubFailingRegistry, stubRegistry, tarball, url as tgz, withEmptySegments } from './registry.js'

// A lockfile with a package of every kind this builds, from tarballs made
// here; then one change at a time, each refused with where and why.

const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })

const hex = (text) => createHash('sha256').update(text).digest('hex')
const PATCH = `diff --git a/index.js b/index.js
index 0000000..1111111 100644
--- a/index.js
+++ b/index.js
@@ -1 +1 @@
-module.exports = 1
+module.exports = 2
`
const H = hex(PATCH)

const TARBALLS = await Promise.all([
  tarball('Up', '1.0.0'),
  tarball('a', '1.0.0', { 'index.js': 'a' }),
  tarball('b', '1.0.0'),
  tarball('c', '2.0.0'),
  tarball('d', '1.0.0', { 'bin/d.js': { data: '#!/usr/bin/env node\n', mode: 0o755 } }, { manifest: { bin: { d: 'bin/d.js' } } }),
  tarball('e', '1.0.0'),
  tarball('lodash', '4.17.21', { 'lodash.js': 'lodash' }),
  tarball('mac', '1.0.0', {}, { manifest: { os: ['darwin'] } }),
  tarball('p', '1.0.0', { 'index.js': 'module.exports = 1\n' }),
])
const I = Object.fromEntries(TARBALLS.map((t) => [t.name, t.integrity]))

const lockfile = ({ patchHash = H, mac = '[darwin]', overrides = '' } = {}) => `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false
${overrides}
patchedDependencies:
  p@1.0.0:
    hash: ${patchHash}
    path: patches/p.patch

importers:

  .:
    dependencies:
      Up:
        specifier: 1.0.0
        version: 1.0.0
      a:
        specifier: 1.0.0
        version: 1.0.0(c@2.0.0)
      l:
        specifier: link:../l
        version: link:../l
      my-lodash:
        specifier: npm:lodash@4.17.21
        version: lodash@4.17.21
      p:
        specifier: 1.0.0
        version: 1.0.0(patch_hash=${patchHash})
    devDependencies:
      e:
        specifier: 1.0.0
        version: 1.0.0
    optionalDependencies:
      mac:
        specifier: 1.0.0
        version: 1.0.0

packages:

  Up@1.0.0:
    resolution: {integrity: ${I.Up}}

  a@1.0.0:
    resolution: {integrity: ${I.a}}
    peerDependencies:
      c: ^2.0.0

  b@1.0.0:
    resolution: {integrity: ${I.b}}

  c@2.0.0:
    resolution: {integrity: ${I.c}}

  d@1.0.0:
    resolution: {integrity: ${I.d}}
    hasBin: true

  e@1.0.0:
    resolution: {integrity: ${I.e}}

  lodash@4.17.21:
    resolution: {integrity: ${I.lodash}}

  mac@1.0.0:
    resolution: {integrity: ${I.mac}}
    os: ${mac}

  p@1.0.0:
    resolution: {integrity: ${I.p}}

snapshots:

  Up@1.0.0: {}

  a@1.0.0(c@2.0.0):
    dependencies:
      b: 1.0.0
      c: 2.0.0

  b@1.0.0:
    dependencies:
      d: 1.0.0

  c@2.0.0: {}

  d@1.0.0: {}

  e@1.0.0: {}

  lodash@4.17.21: {}

  mac@1.0.0:
    optional: true

  p@1.0.0(patch_hash=${patchHash}): {}
`

const root = ({ pnpm = {}, ...fields } = {}) => JSON.stringify({
  name: 'root',
  dependencies: { Up: '1.0.0', a: '1.0.0', l: 'link:../l', 'my-lodash': 'npm:lodash@4.17.21', p: '1.0.0' },
  devDependencies: { e: '1.0.0' },
  optionalDependencies: { mac: '1.0.0' },
  pnpm: { patchedDependencies: { 'p@1.0.0': 'patches/p.patch' }, ...pnpm },
  ...fields,
})

const buildResult = ({ manifest = root(), ...options } = {}) => buildPnpmTree({ lockfile: lockfile(), manifests: { '.': manifest }, patches: { 'patches/p.patch': PATCH }, host: HOST, ...options })
const build = async (options) => (await buildResult(options)).vfs
// Each path the tree has, with its mode, a file's bytes and a link's target,
// in order, as a lazy tree's are written in another.
const contents = (vfs, under = '/') => [...vfs.walk('/')].filter(({ path }) => path.startsWith(under)).map(({ path, type }) => {
  const { mode } = vfs.lstat(path)
  if (type === 'symlink') return `${path} -> ${vfs.readlink(path)}`
  return `${path} ${type} ${mode.toString(8)}${type === 'file' ? ` ${hex(vfs.readFile(path))}` : ''}`
}).toSorted()
const tgzs = (calls) => calls.filter((called) => called.endsWith('.tgz'))
const HOST_11 = { ...HOST, pnpm: '11.28.2' }
const HOST_12 = { ...HOST, pnpm: '12.8.1' }
const UP = `Up@1.0.0_${hex('Up@1.0.0').slice(0, 32)}`
const P = `p@1.0.0_patch_hash=${H}`

const small = (importer, packages, snapshots, overrides = '') => `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false
${overrides && `\noverrides:\n${overrides}`}
importers:

  .:
    dependencies:
${importer}
packages:
${packages}
snapshots:
${snapshots}`
const dep = (name, version = '1.0.0', specifier = version) => `      ${name}:\n        specifier: ${specifier}\n        version: ${version}\n`
const entry = (t, fields = '') => `  ${t.name}@${t.version}:\n    resolution: {integrity: ${t.integrity}}\n${fields}`
// The tree of a root that depends on each tarball's package alone.
const only = (tarballs, { fields = '', ...options } = {}) => {
  stubRegistry(tarballs)
  const locked = small(tarballs.map((t) => dep(t.name, t.version)).join(''), `${tarballs.map((t) => entry(t, fields)).join('\n')}\n`, tarballs.map((t) => `  ${t.name}@${t.version}: {}\n`).join('\n'))
  return buildPnpmTree({ lockfile: locked, manifests: { '.': JSON.stringify({ name: 'root', dependencies: Object.fromEntries(tarballs.map((t) => [t.name, t.version])) }) }, host: HOST, ...options })
}

describe('buildPnpmTree', () => {
  it('builds the tree pnpm 10 installs', async () => {
    const calls = stubRegistry(TARBALLS)
    const vfs = await build()
    assert.equal(calls.filter((url) => url.endsWith('.tgz')).length, 8, 'every package but the optional one the host cannot run')
    assert.equal(calls.length, 16, 'and the version document of each')
    assert.deepEqual(vfs.readdir('/node_modules'), ['.pnpm', 'Up', 'a', 'e', 'l', 'my-lodash', 'p'])
    assert.deepEqual(vfs.readdir('/node_modules/.pnpm'), [UP, 'a@1.0.0_c@2.0.0', 'b@1.0.0', 'c@2.0.0', 'd@1.0.0', 'e@1.0.0', 'lodash@4.17.21', 'node_modules', P])
    assert.equal(vfs.readlink('/node_modules/a'), '.pnpm/a@1.0.0_c@2.0.0/node_modules/a')
    assert.equal(vfs.readlink('/node_modules/my-lodash'), '.pnpm/lodash@4.17.21/node_modules/lodash')
    assert.equal(vfs.readlink('/node_modules/Up'), `.pnpm/${UP}/node_modules/Up`)
    assert.equal(vfs.readlink('/node_modules/l'), '../../l')
    assert.equal(vfs.readlink('/node_modules/.pnpm/a@1.0.0_c@2.0.0/node_modules/c'), '../../c@2.0.0/node_modules/c')
    assert.equal(vfs.readlink('/node_modules/.pnpm/b@1.0.0/node_modules/d'), '../../d@1.0.0/node_modules/d')
    assert.equal(vfs.readText('/node_modules/a/index.js'), 'a')
    assert.equal(vfs.readText('/node_modules/my-lodash/lodash.js'), 'lodash')
    assert.equal(vfs.realpath('/node_modules/a/../b/../d/bin/d.js'), '/node_modules/.pnpm/d@1.0.0/node_modules/d/bin/d.js')
    assert.equal(vfs.stat('/node_modules/.pnpm/d@1.0.0/node_modules/d/bin/d.js').mode, 0o755)
    assert.equal(vfs.stat('/node_modules/.pnpm/d@1.0.0/node_modules/d/package.json').mode, 0o644)
  })

  // pnpm folds an alias's case, but not the root project's, before it looks
  // for it there: `Up` is hoisted though the root has it, as JSONStream is.
  it('hoists what the root project does not depend on into .pnpm/node_modules', async () => {
    stubRegistry(TARBALLS)
    const vfs = await build()
    assert.deepEqual(vfs.readdir('/node_modules/.pnpm/node_modules'), ['Up', 'b', 'c', 'd'])
    assert.equal(vfs.readlink('/node_modules/.pnpm/node_modules/d'), '../d@1.0.0/node_modules/d')
  })

  it('hoists publicly what the public pattern matches, and nothing with hoist off', async () => {
    stubRegistry(TARBALLS)
    const vfs = await build({ npmrc: 'public-hoist-pattern[]=d\nhoist=false\n' })
    assert.equal(vfs.readlink('/node_modules/d'), '.pnpm/d@1.0.0/node_modules/d')
    assert.equal(vfs.isDirectory('/node_modules/.pnpm/node_modules'), false)
    const flat = await build({ workspace: 'shamefullyHoist: true\n' })
    assert.deepEqual(flat.readdir('/node_modules').filter((name) => ['b', 'c', 'd'].includes(name)), ['b', 'c', 'd'])
    const early = await build({ workspace: 'shamefullyHoist: true\n', host: { ...HOST, pnpm: '10.8.0' } })
    assert.deepEqual(early.readdir('/node_modules').filter((name) => ['b', 'c', 'd'].includes(name)), [])
  })

  it('applies the patch', async () => {
    stubRegistry(TARBALLS)
    const vfs = await build()
    assert.equal(vfs.readText('/node_modules/p/index.js'), 'module.exports = 2\n')
  })

  it('installs an optional package where supportedArchitectures takes it', async () => {
    stubRegistry(TARBALLS)
    const vfs = await build({ workspace: 'supportedArchitectures:\n  os: [current, darwin]\n' })
    assert.equal(vfs.readlink('/node_modules/mac'), '.pnpm/mac@1.0.0/node_modules/mac')
  })

  // A Node unknown takes every engines.node: an optional package a Node
  // known leaves out is installed, and engineStrict refuses nothing; a
  // nodeVersion the settings name is still the Node built for.
  it('takes every engines.node for a Node unknown, host.node left out', async () => {
    stubRegistry(TARBALLS)
    const engined = lockfile({ mac: "[darwin]\n    engines: {node: '<10'}" })
    const darwin = { ...HOST, os: 'darwin', libc: 'unknown' }
    const unknown = { ...darwin, node: undefined }
    assert.equal((await build({ lockfile: engined, host: darwin })).isSymlink('/node_modules/mac'), false, 'left out for Node 24.15.0')
    for (const workspace of [undefined, 'engineStrict: true\n']) {
      const vfs = await build({ lockfile: engined, host: unknown, workspace })
      assert.equal(vfs.readlink('/node_modules/mac'), '.pnpm/mac@1.0.0/node_modules/mac', String(workspace))
    }
    assert.equal((await build({ lockfile: engined, host: unknown, workspace: 'nodeVersion: 20.0.0\n' })).isSymlink('/node_modules/mac'), false, 'left out for the nodeVersion')
    await assert.rejects(build({ host: { ...HOST, node: '' } }), { name: 'TypeError', message: 'host.node must be a non-empty string, or left out' })
  })

  it('refuses once every fetch started has ended', async () => {
    const open = stubFailingRegistry(TARBALLS, 'a', '1.0.0')
    await assert.rejects(build(), /^DeptreeError: "a@1\.0\.0": /u)
    assert.equal(open(), 0)
  })

  it('counts what it installs', async () => {
    stubRegistry(TARBALLS)
    const { stats } = await buildResult()
    assert.ok(stats.bytes > 0)
    assert.deepEqual({ ...stats, bytes: 0 }, { projects: 1, snapshots: 9, installed: 8, skipped: 1, incompatible: 0, tarballs: 8, patched: 1, files: 12, bytes: 0, links: 13 })
  })

  it('keeps each tarball and version document in a cache store given, and asks the registry for none it keeps', async () => {
    const store = memoryStore()
    const calls = stubRegistry(TARBALLS)
    const { installed } = await buildResult({ cache: store })
    assert.equal(store.kept.size, calls.length)
    assert.ok(calls.length > 0)
    const again = stubRegistry(TARBALLS)
    assert.deepEqual((await buildResult({ cache: store })).installed, installed)
    assert.deepEqual(again, [])
  })

  it('lists what it installs, as an SBOM would take it', async () => {
    const lodash = { gitHead: 'a'.repeat(40), repository: { type: 'git', url: 'git+https://github.com/lodash/lodash.git' }, homepage: 'https://lodash.com/' }
    stubRegistry(TARBALLS.map((t) => (t.name === 'lodash' ? { ...t, document: lodash } : t)))
    const listed = (name, version, { key = `${name}@${version}`, dir = key, dev = false, optional = false, patch, about = {} } = {}) => ({
      path: `node_modules/.pnpm/${dir}/node_modules/${name}`, key, name, version, integrity: I[name], directory: undefined, ...ABOUT, ...about, dev, optional, patch,
    })
    const { installed, stats } = await buildResult()
    assert.deepEqual(installed, [
      listed('Up', '1.0.0', { dir: UP }),
      listed('a', '1.0.0', { key: 'a@1.0.0(c@2.0.0)', dir: 'a@1.0.0_c@2.0.0' }),
      listed('b', '1.0.0'),
      listed('c', '2.0.0'),
      listed('d', '1.0.0'),
      listed('e', '1.0.0', { dev: true }),
      listed('lodash', '4.17.21', { about: { commit: lodash.gitHead, repository: { ...lodash.repository, directory: undefined }, homepage: lodash.homepage } }),
      listed('p', '1.0.0', { key: `p@1.0.0(patch_hash=${H})`, dir: P, patch: { hash: H, path: 'patches/p.patch' } }),
    ])
    assert.equal(installed.length, stats.installed)
    const tarballsOnly = stubRegistry(TARBALLS)
    const { installed: without } = await buildResult({ metadata: false })
    assert.ok(tarballsOnly.every((url) => url.endsWith('.tgz')), tarballsOnly.join(', '))
    assert.deepEqual(without, installed.map((copy) => ({ ...copy, ...ABOUT })))
    const { installed: wider } = await buildResult({ workspace: 'supportedArchitectures:\n  os: [current, darwin]\n' })
    assert.deepEqual(wider.find(({ name }) => name === 'mac'), listed('mac', '1.0.0', { optional: true }))
  })

  // z is reached by y, a devDependency, and by x, a dependency: only w,
  // which y alone reaches, is dev.
  it('lists as dev only what devDependencies alone reach', async () => {
    const more = await Promise.all([
      tarball('w', '1.0.0'),
      tarball('x', '1.0.0', {}, { manifest: { dependencies: { z: '1.0.0' } } }),
      tarball('y', '1.0.0', {}, { manifest: { dependencies: { w: '1.0.0', z: '1.0.0' } } }),
      tarball('z', '1.0.0'),
    ])
    stubRegistry(more)
    const { installed } = await buildPnpmTree({
      lockfile: small(`${dep('x')}    devDependencies:\n${dep('y')}`, `${more.map((t) => entry(t)).join('\n')}\n`, `  w@1.0.0: {}

  x@1.0.0:
    dependencies:
      z: 1.0.0

  y@1.0.0:
    dependencies:
      w: 1.0.0
      z: 1.0.0

  z@1.0.0: {}
`),
      manifests: { '.': JSON.stringify({ name: 'root', dependencies: { x: '1.0.0' }, devDependencies: { y: '1.0.0' } }) },
      host: HOST,
    })
    assert.deepEqual(installed.map(({ name, dev }) => [name, dev]), [['w', true], ['x', false], ['y', true], ['z', false]])
  })

  it('names long directories as pnpm 10 does', async () => {
    stubRegistry(TARBALLS)
    const vfs = await build({ workspace: 'virtualStoreDirMaxLength: 40\n' })
    assert.ok(vfs.isDirectory(`/node_modules/.pnpm/a@1.0.0_c@2.0.0/node_modules/a`))
    assert.ok(vfs.isDirectory(`/node_modules/.pnpm/p@1.0.0_${hex(`p@1.0.0_patch_hash=${H}`).slice(0, 32)}/node_modules/p`))
  })
})

describe('buildPnpmTree packages', () => {
  const BIN = { fields: '    hasBin: true\n' }
  const manifest = (dependencies) => JSON.stringify({ name: 'root', dependencies })

  it('fetches a package resolved under two sets of peers once', async () => {
    const more = await Promise.all([tarball('c', '2.1.0'), tarball('x', '1.0.0'), tarball('y', '1.0.0')])
    const calls = stubRegistry([...TARBALLS, ...more])
    const integrity = Object.fromEntries([...TARBALLS, ...more].map((t) => [`${t.name}@${t.version}`, t.integrity]))
    const peers = small(dep('x') + dep('y'), `  a@1.0.0:
    resolution: {integrity: ${integrity['a@1.0.0']}}
    peerDependencies:
      c: ^2.0.0

${['c@2.0.0', 'c@2.1.0', 'x@1.0.0', 'y@1.0.0'].map((id) => `  ${id}:\n    resolution: {integrity: ${integrity[id]}}\n`).join('\n')}
`, `  a@1.0.0(c@2.0.0):
    dependencies:
      c: 2.0.0

  a@1.0.0(c@2.1.0):
    dependencies:
      c: 2.1.0

  c@2.0.0: {}

  c@2.1.0: {}

  x@1.0.0:
    dependencies:
      a: 1.0.0(c@2.0.0)
      c: 2.0.0

  y@1.0.0:
    dependencies:
      a: 1.0.0(c@2.1.0)
      c: 2.1.0
`)
    const { vfs, stats } = await buildPnpmTree({ lockfile: peers, manifests: { '.': manifest({ x: '1.0.0', y: '1.0.0' }) }, host: HOST })
    assert.equal(calls.filter((url) => url.endsWith('/a-1.0.0.tgz')).length, 1)
    assert.equal(calls.filter((url) => url.endsWith('.tgz')).length, 5)
    assert.equal(calls.length, 10, 'and the version document of each')
    assert.equal(stats.tarballs, 5)
    assert.equal(stats.installed, 6)
    assert.equal(vfs.readText('/node_modules/.pnpm/a@1.0.0_c@2.0.0/node_modules/a/index.js'), 'a')
    assert.equal(vfs.readText('/node_modules/.pnpm/a@1.0.0_c@2.1.0/node_modules/a/index.js'), 'a')
  })

  // pnpm 10 to 12 unpack a .gitignore as it is, beside any .npmignore, where
  // npm renames it (npm.test.js).
  it('keeps a .gitignore as pnpm unpacks it, beside a .npmignore', async () => {
    const ignores = await tarball('g', '1.0.0', { '.gitignore': 'g', 'a/.npmignore': 'an', 'a/.gitignore': 'ag', 'b/.gitignore': 'bg', 'b/.npmignore': 'bn' })
    for (const host of [HOST, HOST_11, HOST_12]) {
      const { vfs } = await only([ignores], { host })
      const dir = '/node_modules/g'
      assert.deepEqual([vfs.readdir(dir), vfs.readdir(`${dir}/a`), vfs.readdir(`${dir}/b`)], [['.gitignore', 'a', 'b', 'package.json'], ['.gitignore', '.npmignore'], ['.gitignore', '.npmignore']], host.pnpm)
      assert.deepEqual(['.gitignore', 'a/.gitignore', 'a/.npmignore', 'b/.gitignore', 'b/.npmignore'].map((path) => vfs.readText(`${dir}/${path}`)), ['g', 'ag', 'an', 'bg', 'bn'], host.pnpm)
    }
  })

  // pnpm links `t` of t, whose name it is, over u's, and fixes only the
  // file it links: made executable, and its `#!` line ending in LF.
  it('leaves the files bins run as linking them leaves them', async () => {
    const bins = await Promise.all([
      tarball('t', '1.0.0', { 'cli.js': '#!/usr/bin/env node\r\nrun()\r\n', 'other.js': '#!/x\r\n' }, { manifest: { bin: { t: 'cli.js' } } }),
      tarball('u', '1.0.0', { 'u.js': '#!/usr/bin/env node\r\n' }, { manifest: { bin: { t: 'u.js' } } }),
    ])
    const { vfs } = await only(bins, BIN)
    const t = '/node_modules/.pnpm/t@1.0.0/node_modules/t'
    assert.equal(vfs.stat(`${t}/cli.js`).mode, 0o755)
    assert.equal(vfs.readText(`${t}/cli.js`), '#!/usr/bin/env node\nrun()\r\n')
    assert.equal(vfs.stat(`${t}/other.js`).mode, 0o644)
    assert.equal(vfs.readText(`${t}/other.js`), '#!/x\r\n')
    assert.equal(vfs.stat('/node_modules/.pnpm/u@1.0.0/node_modules/u/u.js').mode, 0o644)
    assert.equal(vfs.readText('/node_modules/.pnpm/u@1.0.0/node_modules/u/u.js'), '#!/usr/bin/env node\r\n')
  })

  // As pnpm 10.34.10 and 11.29.1 leave them where a path is found whatever its case, as on macOS.
  it('fixes a bin named in another case than its file, which pnpm finds on macOS', async () => {
    const cased = await Promise.all([
      tarball('a', '1.0.0', { 'bin/a.js': '#!a\n' }, { manifest: { bin: { a: 'Bin/A.js' } } }),
      tarball('b', '1.0.0', { 'tools/b.js': '#!b\n' }, { manifest: { directories: { bin: 'Tools' } } }),
    ])
    const bundling = await tarball('c', '1.0.0', { 'node_modules/q/package.json': '{"name":"q","version":"1.0.0","bin":"Q.js"}', 'node_modules/q/q.js': '#!q\n' }, { manifest: { bundleDependencies: ['q'] } })
    for (const given of [HOST, HOST_11, HOST_12]) {
      const modes = async (os) => {
        const host = { ...given, os, libc: os === 'darwin' ? 'unknown' : given.libc }
        const { vfs } = await only(cased, { ...BIN, host })
        const { vfs: bundled } = await only([bundling], { fields: '    bundledDependencies: [q]\n', host })
        const mode = (tree, path) => tree.stat(`/node_modules/${path}`).mode
        return [mode(vfs, 'a/bin/a.js'), mode(vfs, 'b/tools/b.js'), mode(bundled, 'c/node_modules/q/q.js')]
      }
      assert.deepEqual(await modes('darwin'), [0o755, 0o755, 0o755], given.pnpm)
      assert.deepEqual(await modes('linux'), [0o644, 0o644, 0o644], given.pnpm)
    }
  })

  // pnpm 11 and 12 link `node` with no fix of its file but where they link it again, for a dependency patched.
  it('makes the file a dependency\'s `node` runs executable where pnpm 12 links it again, and refuses it for pnpm 11', async () => {
    const p = TARBALLS.find((t) => t.name === 'p')
    const [n, u] = await Promise.all([
      tarball('n', '1.0.0', { 'n.js': '#!/usr/bin/env node\n' }, { manifest: { bin: { node: 'n.js' } } }),
      tarball('u', '1.0.0', {}, { manifest: { dependencies: { n: '1.0.0', p: '1.0.0' } } }),
    ])
    stubRegistry([n, u, p])
    const mode = async (host, patched) => {
      const key = patched ? `1.0.0(patch_hash=${H})` : '1.0.0'
      const locked = small(dep('u'), `${entry(n, '    hasBin: true\n')}\n${entry(p)}\n${entry(u)}\n`, `  n@1.0.0: {}\n\n  p@${key}: {}\n\n  u@1.0.0:\n    dependencies:\n      n: 1.0.0\n      p: ${key}\n`)
      const { vfs } = await buildPnpmTree({
        lockfile: patched ? locked.replace('\nimporters:\n', `\npatchedDependencies:\n  p@1.0.0: ${H}\n\nimporters:\n`) : locked,
        manifests: { '.': '{"name":"root","dependencies":{"u":"1.0.0"}}' },
        workspace: patched ? PATCHED_IN_YAML : undefined,
        patches: patched ? { 'patches/p.patch': PATCH } : undefined,
        host,
      })
      return vfs.stat('/node_modules/.pnpm/n@1.0.0/node_modules/n/n.js').mode
    }
    assert.deepEqual([await mode(HOST_11, false), await mode(HOST_12, false), await mode(HOST_12, true)], [0o644, 0o644, 0o755])
    await assert.rejects(mode(HOST_11, true), /^DeptreeError: "n@1\.0\.0": whether pnpm makes "n\.js" executable turns on whether pnpm 11 links it again as it builds$/u)
  })

  // pnpm reads a `bin` list as any object, by its keys: `["bin/foo"]`'s
  // command is `0`, and takes nothing from foo's `foo`, so both are fixed.
  it('takes a bin list\'s commands by their indexes, as pnpm does', async () => {
    const bins = await Promise.all([
      tarball('arr', '1.0.0', { 'bin/foo': '#!/usr/bin/env node\n' }, { manifest: { bin: ['bin/foo'] } }),
      tarball('foo', '1.0.0', { 'f.js': '#!/usr/bin/env node\n' }, { manifest: { bin: { foo: 'f.js' } } }),
    ])
    const { vfs } = await only(bins, BIN)
    assert.equal(vfs.stat('/node_modules/.pnpm/arr@1.0.0/node_modules/arr/bin/foo').mode, 0o755)
    assert.equal(vfs.stat('/node_modules/.pnpm/foo@1.0.0/node_modules/foo/f.js').mode, 0o755)
  })

  // pnpm looks for a Node to run a package's bins with where the first
  // Node of its engines.runtime is one to download, and fails on a list
  // with nothing where it reads a runtime.
  it('refuses the bins of a package whose engines.runtime has pnpm download a Node', async () => {
    const runtimes = [
      [{ name: 'node', onFail: 'warn' }, true],
      [[{ name: 'deno', onFail: 'download' }, { name: 'node', onFail: 'error' }, null], true],
      [[{ name: 'node', onFail: 'download' }], false],
      [{ name: 'node', version: '22', onFail: 'download' }, false],
      [[{ name: 'deno' }, null, { name: 'node' }], false],
    ]
    for (const [runtime, builds] of runtimes) {
      const r = await tarball('r', '1.0.0', { 'r.js': '#!/usr/bin/env node\n' }, { manifest: { bin: { r: 'r.js' }, engines: { runtime } } })
      const built = only([r], BIN)
      if (builds) assert.equal((await built).vfs.stat('/node_modules/r/r.js').mode, 0o755, JSON.stringify(runtime))
      else await assert.rejects(built, /^DeptreeError: "r@1\.0\.0": its engines\.runtime (?:has pnpm look for a Node|lists nothing where pnpm reads a runtime)/u, JSON.stringify(runtime))
    }
  })

  // pnpm 11 has npm own npx, and links into a project's .bin the bins of
  // the peers its dependencies require: h's peer p loses `cmd` to z beside
  // h, and wins it in the project's .bin.
  it('links bins as pnpm 11 does', async () => {
    const bins = await Promise.all([
      tarball('npm', '1.0.0', { 'n.js': '#!n\n' }, { manifest: { bin: { npx: 'n.js' } } }),
      tarball('zz', '1.0.0', { 'z.js': '#!zz\n' }, { manifest: { bin: { npx: 'z.js' } } }),
      tarball('h', '1.0.0', {}, { manifest: { peerDependencies: { p: '1.0.0' }, dependencies: { z: '1.0.0' } } }),
      tarball('p', '1.0.0', { 'p.js': '#!p\n' }, { manifest: { bin: { cmd: 'p.js' } } }),
      tarball('z', '1.0.0', { 'z.js': '#!z\n' }, { manifest: { bin: { cmd: 'z.js' } } }),
    ])
    stubRegistry(bins)
    const lock = small(dep('npm') + dep('zz') + dep('h', '1.0.0(p@1.0.0)', '1.0.0'), `${bins.map((t) => entry(t, t.name === 'h' ? '    peerDependencies:\n      p: 1.0.0\n' : '    hasBin: true\n')).join('\n')}\n`, '  h@1.0.0(p@1.0.0):\n    dependencies:\n      p: 1.0.0\n      z: 1.0.0\n\n  npm@1.0.0: {}\n\n  p@1.0.0: {}\n\n  z@1.0.0: {}\n\n  zz@1.0.0: {}\n')
    const mode = (vfs, key, file) => vfs.stat(`/node_modules/.pnpm/${key}/node_modules/${key.split('@')[0]}/${file}`).mode
    const options = { lockfile: lock, manifests: { '.': manifest({ npm: '1.0.0', zz: '1.0.0', h: '1.0.0' }) }, workspace: 'hoist: false\n' }
    const v11 = (await buildPnpmTree({ ...options, host: HOST_11 })).vfs
    assert.deepEqual([mode(v11, 'npm@1.0.0', 'n.js'), mode(v11, 'zz@1.0.0', 'z.js'), mode(v11, 'p@1.0.0', 'p.js')], [0o755, 0o644, 0o755])
    const v10 = (await buildPnpmTree({ ...options, host: HOST })).vfs
    assert.deepEqual([mode(v10, 'npm@1.0.0', 'n.js'), mode(v10, 'zz@1.0.0', 'z.js'), mode(v10, 'p@1.0.0', 'p.js')], [0o644, 0o755, 0o644])
  })

  // pnpm 12 links p's own bins beside a's in p's .bin, where a's `x` wins,
  // a's name sorting first, as it does beside q; where pnpm 11 links p's,
  // whose name sorts last, beside q. Beside a directories.bin, it reads a
  // null `bin` as its store has the package or not, and it fails on a bin
  // that is a directory.
  it('links bins as pnpm 12 does', async () => {
    const bins = await Promise.all([
      tarball('a', '1.0.0', { 'ax.js': '#!a\n' }, { manifest: { bin: { x: 'ax.js' } } }),
      tarball('p', '1.0.0', { 'x.js': '#!p\n' }, { manifest: { bin: { x: 'x.js' }, dependencies: { a: '1.0.0' } } }),
      tarball('q', '1.0.0', {}, { manifest: { dependencies: { p: '1.0.0', a: '1.0.0' } } }),
    ])
    stubRegistry(bins)
    const lock = small(dep('q'), `${bins.map((t) => entry(t, t.name === 'q' ? '' : '    hasBin: true\n')).join('\n')}\n`, '  a@1.0.0: {}\n\n  p@1.0.0:\n    dependencies:\n      a: 1.0.0\n\n  q@1.0.0:\n    dependencies:\n      a: 1.0.0\n      p: 1.0.0\n')
    const mode = (vfs, name, file) => vfs.stat(`/node_modules/.pnpm/${name}@1.0.0/node_modules/${name}/${file}`).mode
    const options = { lockfile: lock, manifests: { '.': manifest({ q: '1.0.0' }) }, workspace: 'hoist: false\n' }
    const modes = (vfs) => [mode(vfs, 'a', 'ax.js'), mode(vfs, 'p', 'x.js')]
    assert.deepEqual(modes((await buildPnpmTree({ ...options, host: HOST_12 })).vfs), [0o755, 0o644])
    assert.deepEqual(modes((await buildPnpmTree({ ...options, host: HOST_11 })).vfs), [0o755, 0o755])

    const nul = await tarball('nul', '1.0.0', { 'bin/n.js': '#!nul\n' }, { manifest: { bin: null, directories: { bin: 'bin' } } })
    await assert.rejects(only([nul], { ...BIN, host: HOST_12 }), /^DeptreeError: "nul@1\.0\.0": its bin is null beside a directories\.bin, which pnpm 12 links as its store has the package or not$/u)
    assert.equal(mode((await only([nul], { ...BIN, host: HOST_11 })).vfs, 'nul', 'bin/n.js'), 0o755)

    const dir = await tarball('d', '1.0.0', { 'dir/f.js': '' }, { manifest: { bin: { d: 'dir' } } })
    await assert.rejects(only([dir], { ...BIN, host: HOST_12 }), /^DeptreeError: "d@1\.0\.0": its bin "dir" is a directory, which pnpm 12 fails on$/u)
  })

})

// For a `bin` naming none beside a directories.bin, pnpm resolves hasBin
// as none, and pnpm 11 rewrites a snapshot as some: either is taken. pnpm
// links the directories.bin where `bin` is empty text, and pnpm 10 links
// a root project's direct dependency's bins whatever hasBin says.
describe('buildPnpmTree reads a package.json as pnpm writes the lockfile', () => {
  it('takes either hasBin for a bin that names none beside a directories.bin', async () => {
    for (const bin of [{}, '', true]) {
      const k = await tarball('k', '1.0.0', { 'bin/k.js': '#!k\n' }, { manifest: { bin, directories: { bin: 'bin' } } })
      for (const fields of ['', '    hasBin: true\n']) {
        const { vfs } = await only([k], { fields })
        assert.equal(vfs.stat('/node_modules/k/bin/k.js').mode, bin === '' ? 0o755 : 0o644, JSON.stringify([bin, fields]))
      }
    }
    const none = await tarball('k', '1.0.0', { 'bin/k.js': '#!k\n' }, { manifest: { directories: { bin: 'bin' } } })
    await assert.rejects(only([none]), /^DeptreeError: "k@1\.0\.0": package\.json has bins, and the lockfile says it has none$/u)
  })

  it('takes an empty list of bundled dependencies as pnpm 10 and pnpm 11 record it', async () => {
    const e = await tarball('e', '1.0.0', {}, { manifest: { bundleDependencies: [] } })
    for (const fields of ['', '    bundledDependencies: []\n']) {
      const { vfs } = await only([e], { fields })
      assert.equal(vfs.readText('/node_modules/e/package.json'), '{"name":"e","version":"1.0.0","bundleDependencies":[]}', JSON.stringify(fields))
    }
    await assert.rejects(only([e], { fields: '    bundledDependencies: [x]\n' }), /^DeptreeError: "e@1\.0\.0": package\.json bundles other than the lockfile says$/u)
  })

  // As react@16.14.0's package.json has it.
  it('takes bundleDependencies: false as none bundled', async () => {
    const e = await tarball('e', '1.0.0', {}, { manifest: { bundleDependencies: false } })
    const { vfs } = await only([e])
    assert.equal(vfs.readText('/node_modules/e/package.json'), '{"name":"e","version":"1.0.0","bundleDependencies":false}')
    await assert.rejects(only([e], { fields: '    bundledDependencies: [x]\n' }), /^DeptreeError: "e@1\.0\.0": package\.json bundles other than the lockfile says$/u)
  })

  // As pnpm 10.33.4 writes @oxfmt/binding-linux-x64-gnu@0.58.0, from npm's
  // abbreviated metadata, which has no libc.
  it('takes a lockfile without the libc its package.json has', async () => {
    const g = await tarball('g', '1.0.0', {}, { manifest: { os: ['linux'], cpu: ['x64'], libc: ['glibc'] } })
    const platform = '    cpu: [x64]\n    os: [linux]\n'
    for (const fields of [platform, `${platform}    libc: [glibc]\n`]) {
      const { vfs } = await only([g], { fields })
      assert.equal(vfs.readText('/node_modules/g/package.json'), '{"name":"g","version":"1.0.0","os":["linux"],"cpu":["x64"],"libc":["glibc"]}', JSON.stringify(fields))
    }
    await assert.rejects(only([g], { fields: `${platform}    libc: [musl]\n` }), /^DeptreeError: "g@1\.0\.0": package\.json's libc is not the lockfile's$/u)
    await assert.rejects(only([g], { fields: '    cpu: [x64]\n' }), /^DeptreeError: "g@1\.0\.0": package\.json's os is not the lockfile's$/u)
    const n = await tarball('n', '1.0.0', {}, { manifest: { os: ['linux'] } })
    await assert.rejects(only([n], { fields: '    os: [linux]\n    libc: [glibc]\n' }), /^DeptreeError: "n@1\.0\.0": package\.json's libc is not the lockfile's$/u)
  })

  // As sass-embedded-linux-x64's package.json has libc, and oxc-parser 0.8.0's bindings theirs.
  it('takes an os, cpu or libc given as a string, or with a null', async () => {
    const s = await tarball('s', '1.0.0', {}, { manifest: { os: 'linux', cpu: ['x64', null], libc: 'glibc' } })
    for (const fields of ['    os: linux\n    cpu: [x64, null]\n    libc: glibc\n', '    os: [linux]\n    cpu: [x64]\n']) {
      const { vfs } = await only([s], { fields })
      assert.ok(vfs.isFile('/node_modules/s/package.json'), fields)
    }
    await assert.rejects(only([s], { fields: '    os: linux\n    cpu: [x64]\n    libc: musl\n' }), /^DeptreeError: "s@1\.0\.0": package\.json's libc is not the lockfile's$/u)
  })

  it('passes over the specifier of a dependency it bundles', async () => {
    const m = await tarball('m', '1.0.0', { 'node_modules/x/package.json': '{"name":"x","version":"1.0.0"}' }, { manifest: { dependencies: { x: 'file:../../x' }, bundledDependencies: ['x'] } })
    const { vfs } = await only([m], { fields: '    bundledDependencies: [x]\n' })
    assert.equal(vfs.readText('/node_modules/m/node_modules/x/package.json'), '{"name":"x","version":"1.0.0"}')
  })

  // A fork's of what it wraps may be, overridden to the fork. pnpm leaves it out of the snapshot.
  it('passes over a dependency on the very version it is', async () => {
    const asks = (dependencies) => tarball('b', '1.0.0', {}, { manifest: { dependencies } })
    for (const host of [HOST, HOST_11, HOST_12]) {
      await only([await asks({ b: '^1.0.0', wrapped: 'npm:b@1.0.0' })], { host })
      for (const [name, spec] of [['b', '^2.0.0'], ['c', '^1.0.0'], ['b', 'npm:c@^1.0.0'], ['b', 'github:b/b']]) {
        await assert.rejects(only([await asks({ [name]: spec })], { host }), new RegExp(`^DeptreeError: "b@1\\.0\\.0": package\\.json asks for "${name}", which the lockfile does not give it$`, 'u'), spec)
      }
    }
  })
})

// A directory outside the tree whose bins are not known here — one a
// `link:` leads to with no package.json given, one outside the lockfile's
// directory, or a project by its directories.bin — may take any name in
// a .bin it is linked into, so a bin beside it that linking would fix is
// refused. t's bin is `cmd`, and so is v's, which sorts after and wins it.
describe('buildPnpmTree beside the bins of a directory outside the tree', () => {
  const lock = (importer, t) => small(importer, `${entry(t, '    hasBin: true\n')}\n`, '  t@1.0.0: {}\n')
  const bin = async (mode) => {
    const t = await tarball('t', '1.0.0', { 't.js': { data: '#!t\n', mode } }, { manifest: { bin: { cmd: 't.js' } } })
    stubRegistry([t])
    return t
  }
  const tMode = (vfs) => vfs.stat('/node_modules/.pnpm/t@1.0.0/node_modules/t/t.js').mode
  const UNKNOWN = /^DeptreeError: "t@1\.0\.0": whether pnpm makes "t\.js" executable turns on the bins of a directory outside the tree, which are not known here$/u

  describe('a link: that is no project', () => {
    const importers = (to) => `${dep('t')}${dep('v', `link:${to}`)}`
    const rootOf = (to) => JSON.stringify({ name: 'root', dependencies: { t: '1.0.0', v: `link:${to}` } })
    const linkedTo = async (mode, { to = 'vendor/v', project } = {}) => buildPnpmTree({ lockfile: lock(importers(to), await bin(mode)), manifests: { '.': rootOf(to) }, host: HOST, project })
    const given = (v) => createVfs({ 'package.json': rootOf('vendor/v'), 'vendor/v/package.json': JSON.stringify({ name: 'v', version: '1.0.0', bin: v }), 'vendor/v/v.js': '' })

    it('refuses a bin beside it that linking would fix, and takes one it would leave as it is', async () => {
      await assert.rejects(linkedTo(0o644), UNKNOWN)
      await assert.rejects(linkedTo(0o644, { to: '../v', project: given({ cmd: 'v.js' }) }), UNKNOWN)
      assert.equal(tMode((await linkedTo(0o755)).vfs), 0o755)
    })

    it('reads its bins from the project given', async () => {
      assert.equal(tMode((await linkedTo(0o644, { project: given({ cmd: 'v.js' }) })).vfs), 0o644)
      assert.equal(tMode((await linkedTo(0o644, { project: given({ other: 'v.js' }) })).vfs), 0o755)
    })

    // pnpm links to a directory that is not there all the same: pnpm 10 and
    // 11 warn as they resolve, and none does as a frozen install.
    it('refuses a directory the project does not hold, or holds with no package.json', async () => {
      const bare = (files = {}) => createVfs({ 'package.json': rootOf('vendor/v'), ...files })
      await assert.rejects(linkedTo(0o755, { project: bare() }), /^DeptreeError: "node_modules\/v": "vendor\/v" is not in the project given$/u)
      await assert.rejects(linkedTo(0o755, { project: bare({ 'vendor/v/v.js': '' }) }), /^DeptreeError: "node_modules\/v": "vendor\/v" holds no package\.json in the project given$/u)
    })
  })

  describe('a project', () => {
    const importers = (to) => `${dep('t')}${dep('v', `link:${to}`)}\n  packages/b: {}\n`
    const inWorkspace = async (mode, { to, top = {}, b = {} }) => buildPnpmTree({
      lockfile: lock(importers(to), await bin(mode)).replace('  .:\n', '  .: {}\n\n  packages/a:\n'),
      manifests: { '.': JSON.stringify({ name: 'v', ...top }), 'packages/a': JSON.stringify({ name: 'a', dependencies: { t: '1.0.0', v: `link:${to}` } }), 'packages/b': JSON.stringify({ name: 'b', ...b }) },
      workspace: `${WORKSPACE}hoist: false\n`,
      host: HOST,
    })

    it('refuses the link pnpm makes of npm:@scope/name@workspace:, a path from the project', async () => {
      await assert.rejects(inWorkspace(0o755, { to: 'npm:@repo/v@workspace:^' }), /^DeptreeError: "packages\/a\/node_modules\/v": pnpm takes "npm:@repo\/v@workspace:\^" for a path, for its "\/", and links to "packages\/a\/npm:@repo\/v@workspace:\^"; "workspace:@repo\/v@\^" is the spec that links the workspace package$/u)
    })

    it('takes the bins of the root project, where it is linked', async () => {
      assert.equal(tMode((await inWorkspace(0o644, { to: '../..', top: { bin: { cmd: 'cli.js' } } })).vfs), 0o644)
      assert.equal(tMode((await inWorkspace(0o644, { to: '../..' })).vfs), 0o755)
    })

    it('refuses a bin beside one whose bins are the files of its directories.bin', async () => {
      await assert.rejects(inWorkspace(0o644, { to: '../b', b: { directories: { bin: 'bin' } } }), UNKNOWN)
      assert.equal(tMode((await inWorkspace(0o644, { to: '../b', b: { directories: { bin: '../elsewhere' } } })).vfs), 0o755)
    })
  })
})

describe('buildPnpmTree refuses', () => {
  const refuses = async (options, pattern, ErrorType = DeptreeError) => {
    await assert.rejects(build(options), (error) => error instanceof ErrorType && pattern.test(error.message))
  }
  // `packed` is a tarball of entries as they are, not as npm packs one.
  const serving = (served) => {
    stubRegistry([...TARBALLS.filter((t) => t.name !== served.name), { ...served, integrity: sri(served.bytes) }])
    return lockfile().replace(I[served.name], sri(served.bytes))
  }
  const packed = async (name, version, entries, gzip = true) => ({ name, version, bytes: gzip ? await compress(pack(entries), 'gzip') : pack(entries) })

  it('a tarball that is not the one the lockfile pins', async () => {
    stubRegistry(TARBALLS.map((t) => (t.name === 'b' ? { ...t, served: new Uint8Array([...t.bytes, 0]) } : t)))
    await refuses({}, /^"b@1\.0\.0": getTarball: integrity mismatch/u)
  })

  it('a version document whose dist is not the lockfile\'s, unless none is fetched', async () => {
    stubRegistry(TARBALLS.map((t) => (t.name === 'b' ? { ...t, dist: { integrity: I.c } } : t)))
    await refuses({}, new RegExp(`^"b@1\\.0\\.0": getMeta: b@1\\.0\\.0 is ${RegExp.escape(I.c)} on the registry, not ${RegExp.escape(I.b)}$`, 'u'))
    assert.equal((await buildResult({ metadata: false })).stats.installed, 8)
  })

  // pnpm 10.34.10, 11.29.1 and 12.30.1 install redlock@5.0.0-beta.2, whose
  // package.json says `v5.0.0-beta.2`, and reinstall it from their stores;
  // pnpm 12.30.1 refuses `=1.0.0`, `v=1.0.0` and ` 1.0.0 ` there for 1.0.0.
  it('a tarball whose package.json is for another package', async () => {
    const other = async (manifest) => serving(await tarball('b', '1.0.0', { 'package.json': JSON.stringify(manifest) }))
    await refuses({ lockfile: await other({ name: 'bb', version: '1.0.0' }) }, /^"b@1\.0\.0": package.json is for "bb@1\.0\.0"/u)
    for (const version of ['1.0.1', 1, '=1.0.0', 'v=1.0.0', ' 1.0.0 ', '1.0.0+build', 'vv1.0.0']) {
      await refuses({ lockfile: await other({ name: 'b', version }) }, new RegExp(`^"b@1\\.0\\.0": package.json is for ${RegExp.escape(JSON.stringify(`b@${version}`))}$`, 'u'))
    }
    assert.equal((await buildResult({ lockfile: await other({ name: 'b', version: 'v1.0.0' }) })).stats.installed, 8)
  })

  // As pnpm 10.34.10, 11.29.1 and 12.31.0 lock and install express@3.0.0-rc5 and watch@0.3.0; pnpm 12 takes a
  // package.json's version so written from its store too, by a `v` or not.
  it('but takes one of an old version, named after it as published', async () => {
    for (const [version, published, at] of [['1.0.0-rc5', '1.0.0rc5', '-'], ['1.2.3', 'v01.002.0003', '-'], ['0.3.0', '0.3.0', '@']]) {
      const old = await tarball('b', version, { 'index.js': 'old' }, { manifest: { version: published } })
      const url = `https://registry.npmjs.org/b/-/b${at}${published.replace('v', '')}.tgz`
      const locked = small(dep('b', version), `  b@${version}:\n    resolution: {integrity: ${old.integrity}, tarball: ${url}}\n`, `  b@${version}: {}\n`)
      for (const host of [HOST, HOST_11, HOST_12]) {
        const calls = stubRegistry([{ ...old, dist: { tarball: url } }], () => url)
        const { vfs } = await buildPnpmTree({ lockfile: locked, manifests: { '.': JSON.stringify({ name: 'root', dependencies: { b: version } }) }, host })
        assert.equal(vfs.readText('/node_modules/b/index.js'), 'old')
        assert.deepEqual(calls.toSorted(), [url, `https://registry.npmjs.org/b/${version}`])
      }
    }
  })

  // pnpm passes over a symlink, and npm packs none: a tarball with one was
  // not packed by npm, and is refused as a hard link or a device is.
  it('a link of either kind in a tarball', async () => {
    const linked = (type, linkname) => packed('c', '2.0.0', [{ name: 'package/package.json', data: new TextEncoder().encode('{"name":"c","version":"2.0.0"}') }, { name: 'package/x', type, linkname }])
    await refuses({ lockfile: serving(await linked('symlink', 'package.json')) }, /^"c@2\.0\.0": "package\/x" is a symlink, which is not supported$/u)
    await refuses({ lockfile: serving(await linked('hardlink', 'package/package.json')) }, /^"c@2\.0\.0": "package\/x" is a hardlink/u)
  })

  // Real installs of pnpm 10.33.4 and 11.28.2 put `a\..\b` at `b`, `x.\y`
  // at `x./y`, `c\d` at `c\d` and `pkg\sub/w` at `sub/w`; 12.8.1 fails on
  // the first, and puts `c\d` at `c/d`. @preventive/archive refuses each
  // first, and package.js would after it.
  it('a name with a backslash, which pnpm may take for a separator', async () => {
    for (const name of ['package/a\\..\\b', 'package/x.\\y', 'package/c\\d', 'pkg\\sub/w']) {
      const bytes = await compress(rawTar([{ name: 'package/package.json', data: '{"name":"b","version":"1.0.0"}' }, { name, data: '' }]), 'gzip')
      const pattern = new RegExp(`^DeptreeError: "b@1\\.0\\.0": .*${RegExp.escape(JSON.stringify(name))}.* backslash`, 'u')
      for (const host of [HOST, HOST_11, HOST_12]) await assert.rejects(only([{ name: 'b', version: '1.0.0', bytes, integrity: sri(bytes) }], { host }), pattern)
    }
  })

  // Real installs of pnpm 12.17.0 and 12.25.1 fail on a `:` in a file's
  // path, but in its top directory's or a directory entry's; 11.29.0 takes it.
  it('a colon in a file\'s path, which pnpm 12 fails on', async () => {
    const json = { name: 'package/package.json', data: '{"name":"b","version":"1.0.0"}' }
    for (const name of ['package/a:b.js', 'package/C:x.js', 'package/d:x/a.js']) {
      const bytes = await compress(rawTar([json, { name, data: '' }]), 'gzip')
      const pattern = new RegExp(`^DeptreeError: "b@1\\.0\\.0": ${RegExp.escape(JSON.stringify(name))} has a colon, which pnpm 12 fails on$`, 'u')
      await assert.rejects(only([{ name: 'b', version: '1.0.0', bytes, integrity: sri(bytes) }], { host: HOST_12 }), pattern)
      await only([{ name: 'b', version: '1.0.0', bytes, integrity: sri(bytes) }], { host: HOST_11 })
    }
    const top = await compress(rawTar([{ name: 'pack:age/package.json', data: json.data }, { name: 'pack:age/a.js', data: '' }]), 'gzip')
    await only([{ name: 'b', version: '1.0.0', bytes: top, integrity: sri(top) }], { host: HOST_12 })
  })

  // As real installs of each pnpm put them (registry.js): no directory but where a file is, no .gitignore renamed.
  it('names with an empty segment past the package\'s directory, `//` folded', async () => {
    const bytes = await compress(rawTar(withEmptySegments('{"name":"b","version":"1.0.0"}')), 'gzip')
    const dir = '/node_modules/.pnpm/b@1.0.0/node_modules/b'
    for (const host of [HOST, HOST_11, HOST_12]) {
      const { vfs } = await only([{ name: 'b', version: '1.0.0', bytes, integrity: sri(bytes) }], { host })
      const files = [...vfs.walk(dir)].filter(({ type }) => type !== 'directory').map(({ path }) => `${path.slice(dir.length + 1)} ${(vfs.lstat(path).mode & 0o777).toString(8)} ${vfs.readText(path)}`)
      assert.deepEqual(files.toSorted(), ['a/b.js 644 ab', 'f/g/h.js 644 fgh', 'g/.gitignore 644 G-g', 'g/.npmignore 644 N-g', 'h/.gitignore 644 G-h', 'h/.npmignore 644 N-h', 'k/l.js 644 kl', 'package.json 644 {"name":"b","version":"1.0.0"}'], host.pnpm)
      assert.equal(vfs.readdir(dir).includes('m'), false, host.pnpm)
    }
  })

  // pnpm 10 and 11 file `package//e.js` by `/e.js` and `package/c///d.js` by `c//d.js`, writing each where it
  // resolves; pnpm 12 drops the first and puts the second at `c/d.js`.
  it('a name with an empty segment that folding `//` leaves', async () => {
    for (const name of ['package//e.js', 'package/c///d.js']) {
      const bytes = await compress(rawTar([{ name: 'package/package.json', data: '{"name":"b","version":"1.0.0"}' }, { name, data: '' }]), 'gzip')
      const pattern = new RegExp(`^DeptreeError: "b@1\\.0\\.0": ${RegExp.escape(JSON.stringify(name))} has an empty segment pnpm's releases read otherwise, which is not supported$`, 'u')
      for (const host of [HOST, HOST_11, HOST_12]) await assert.rejects(only([{ name: 'b', version: '1.0.0', bytes, integrity: sri(bytes) }], { host }), pattern)
    }
  })

  // Stricter than pnpm, which passes over most of these.
  it('a tarball that is not one npm packs, or whose package.json the lockfile does not agree with', async () => {
    const json = new TextEncoder().encode('{"name":"b","version":"1.0.0"}')
    const cases = [
      [await tarball('b', '1.0.0', {}, { manifest: { os: ['darwin'] } }), /package\.json's os is not the lockfile's$/u],
      [await tarball('b', '1.0.0', {}, { manifest: { bin: 'x.js' } }), /package\.json has bins, and the lockfile says it has none$/u],
      [await tarball('b', '1.0.0', {}, { manifest: { bundleDependencies: ['z'] } }), /package\.json bundles other than the lockfile says$/u],
      [await tarball('b', '1.0.0', {}, { manifest: { dependencies: { z: '1.0.0' } } }), /package\.json asks for "z", which the lockfile does not give it$/u],
      [await tarball('B', '1.0.0', {}), /package\.json is for "B@1\.0\.0"/u],
      [await tarball('b', '1.0.0', { 'package.json': '[]' }), /package\.json is not an object$/u],
      [await packed('b', '1.0.0', [{ name: 'package/package.json', data: json }, { name: 'other/x.js', data: json }]), /^"b@1\.0\.0": the tarball has files under more than one directory, or at its top$/u],
      [await packed('b', '1.0.0', [{ name: 'package.json', data: json }, { name: 'x.js', data: json }]), /^"b@1\.0\.0": the tarball has files under more than one directory, or at its top$/u],
      [await packed('b', '1.0.0', [{ name: 'package/package.json', data: json }], false), /^"b@1\.0\.0": the tarball is not gzipped$/u],
      [await tarball('b', '1.0.0', { 'x.js': 'x', 'package.json': undefined }), /^"b@1\.0\.0": the tarball has no package\.json$/u],
    ]
    for (const [served, pattern] of cases) await refuses({ lockfile: serving({ ...served, name: 'b' }) }, pattern)
  })

  it('a lockfile whose optional marks pnpm would not have written', async () => {
    await refuses({ lockfile: lockfile().replace('  mac@1.0.0:\n    optional: true\n', '  mac@1.0.0: {}\n') }, /^snapshots\["mac@1\.0\.0"\]: marked required where only optional dependencies reach it/u)
    await refuses({ lockfile: lockfile().replace('  c@2.0.0: {}\n', '  c@2.0.0:\n    optional: true\n') }, /^snapshots\["c@2\.0\.0"\]: marked optional where an importer requires it/u)
  })

  it('a project inside node_modules', async () => {
    const inside = lockfile().replace('importers:\n', 'importers:\n\n  node_modules/x: {}\n')
    await refuses({ lockfile: inside, manifests: { '.': root(), 'node_modules/x': '{}' } }, /^importers\["node_modules\/x"\]: a project inside node_modules/u)
    // macOS takes Node_Modules for node_modules.
    const mac = { ...HOST, os: 'darwin', libc: 'unknown' }
    const cased = lockfile().replace('importers:\n', 'importers:\n\n  Node_Modules/x: {}\n')
    const workspace = 'packages:\n  - "**"\n'
    await refuses({ lockfile: cased, manifests: { '.': root(), 'Node_Modules/x': '{}' }, host: mac, workspace }, /^importers\["Node_Modules\/x"\]: a project inside node_modules/u)
    // A project given with no importer, as pnpm 12 takes, too.
    await refuses({ manifests: { '.': root(), 'packages/node_modules/x': '{}' }, workspace }, /^importers\["packages\/node_modules\/x"\]: a project inside node_modules/u)
  })

  it('names that are one name on macOS, where the host is macOS', async () => {
    const both = serving(await tarball('b', '1.0.0', { 'Index.js': 'a', 'index.js': 'b' }))
    const vfs = await build({ lockfile: both })
    assert.deepEqual(vfs.readdir('/node_modules/.pnpm/b@1.0.0/node_modules/b'), ['Index.js', 'index.js', 'package.json'])
    await refuses({ lockfile: both, host: { ...HOST, os: 'darwin', libc: 'unknown' } }, /"Index\.js" and "index\.js" are one name on macOS$/u)
    // By Unicode's case folding, as macOS's, beyond lower case.
    for (const [a, b] of [['µ.js', 'μ.js'], ['ς.js', 'σ.js'], ['ẞ.js', 'ß.js']]) {
      const folded = serving(await tarball('b', '1.0.0', { [a]: 'a', [b]: 'b' }))
      await refuses({ lockfile: folded, host: { ...HOST, os: 'darwin', libc: 'unknown' } }, /" are one name on macOS$/u)
    }
  })

  it('a package from anywhere but the registry, before fetching anything', async () => {
    const calls = stubRegistry(TARBALLS)
    const git = lockfile()
      .replace('      c: ^2.0.0\n', '      c: ^2.0.0\n\n  g@git+https://example.com/g.git#0123456789abcdef0123456789abcdef01234567:\n    resolution: {commit: 0123456789abcdef0123456789abcdef01234567, repo: https://example.com/g.git, type: git}\n    version: 1.0.0\n')
      .replace('  b@1.0.0:\n    dependencies:\n', '  b@1.0.0:\n    dependencies:\n      g: git+https://example.com/g.git#0123456789abcdef0123456789abcdef01234567\n')
      .replace('  c@2.0.0: {}\n', '  c@2.0.0: {}\n\n  g@git+https://example.com/g.git#0123456789abcdef0123456789abcdef01234567: {}\n')
    await refuses({ lockfile: git }, /^"g@git\+https:.*only packages from https:\/\/registry\.npmjs\.org\/ are supported/u)
    assert.deepEqual(calls, [])
  })

  // pnpm hashes every patch it is configured with, and holds the lockfile
  // to the hashes and the paths.
  it('a patch that is not given, does not hash as the lockfile says, or is named elsewhere', async () => {
    stubRegistry(TARBALLS)
    await refuses({ patches: {} }, /^patchedDependencies\["p@1\.0\.0"\]: the patch "patches\/p\.patch" is not given, and pnpm reads every patch/u)
    await refuses({ patches: { 'patches/p.patch': PATCH.replace('= 2', '= 3') } }, /^patchedDependencies: the patches differ: "p@1\.0\.0" is "[\da-f]{64} patches\/p\.patch" in the lockfile and "[\da-f]{64} patches\/p\.patch" in the settings, which a frozen install refuses$/u)
    await refuses({ patches: { 'patches/p.patch': PATCH, 'patches/q.patch': PATCH } }, /^patches\["patches\/q\.patch"\]: no patchedDependencies setting names this patch/u)
    await refuses({ patches: { 'patches/p.patch': `${PATCH}\uDC00` } }, /^patches\["patches\/p\.patch"\]: expected well-formed text to hash$/u)
    await refuses({ manifest: root({ pnpm: { patchedDependencies: undefined } }), workspace: 'patchedDependencies:\n  p@1.0.0: other.patch\n', patches: { 'other.patch': PATCH } }, /^patchedDependencies: the patches differ: .* in the lockfile and "[\da-f]{64} other\.patch" in the settings/u)
    // The package.json's patches win over pnpm-workspace.yaml's.
    await refuses({ workspace: 'patchedDependencies:\n  p@1.0.0: other.patch\n', patches: { 'patches/p.patch': PATCH, 'other.patch': PATCH } }, /^patches\["other\.patch"\]: no patchedDependencies setting names this patch/u)
    await refuses({ manifest: root({ pnpm: { patchedDependencies: undefined } }) }, /^patches\["patches\/p\.patch"\]: no patchedDependencies setting names this patch/u)
    await refuses({ manifest: root({ pnpm: { patchedDependencies: undefined } }), patches: {} }, /^patchedDependencies: the patches differ: "p@1\.0\.0" is .* in the lockfile and nothing in the settings/u)
  })

  // pnpm hashes CRLF as LF and applies each selector's own patch file, so
  // two of one hash share a text only if it is the same.
  it('two patches of one hash that differ in line endings', async () => {
    const both = serving(await tarball('e', '1.0.0', { 'index.js': 'module.exports = 1\n' }))
      .replace('    path: patches/p.patch\n', `    path: patches/p.patch\n  e@1.0.0:\n    hash: ${H}\n    path: patches/e.patch\n`)
      .replace('      e:\n        specifier: 1.0.0\n        version: 1.0.0\n', `      e:\n        specifier: 1.0.0\n        version: 1.0.0(patch_hash=${H})\n`)
      .replace('  e@1.0.0: {}\n', `  e@1.0.0(patch_hash=${H}): {}\n`)
    const manifest = root({ pnpm: { patchedDependencies: { 'p@1.0.0': 'patches/p.patch', 'e@1.0.0': 'patches/e.patch' } } })
    const crlf = PATCH.replace('+module.exports = 2\n', '+module.exports = 2\r\n')
    assert.equal(hex(crlf.replaceAll('\r\n', '\n')), H)
    const vfs = await build({ lockfile: both, manifest, patches: { 'patches/p.patch': PATCH, 'patches/e.patch': PATCH } })
    assert.deepEqual(['p', 'e'].map((name) => vfs.readText(`/node_modules/${name}/index.js`)), ['module.exports = 2\n', 'module.exports = 2\n'])
    for (const [p, e] of [[PATCH, crlf], [crlf, PATCH]]) {
      await refuses({ lockfile: both, manifest, patches: { 'patches/p.patch': p, 'patches/e.patch': e } }, /^patches\["patches\/e\.patch"\]: it differs from "patches\/p\.patch" in line endings alone, so the two have one hash, and two texts under one hash are not supported$/u)
    }
  })

  it('reads the patch where pnpm-workspace.yaml names it instead', async () => {
    stubRegistry(TARBALLS)
    const vfs = await build({ manifest: root({ pnpm: { patchedDependencies: undefined } }), workspace: 'patchedDependencies:\n  p@1.0.0: ./patches/p.patch\n' })
    assert.equal(vfs.readText('/node_modules/p/index.js'), 'module.exports = 2\n')
  })

  it('a patch that does not apply exactly', async () => {
    stubRegistry(TARBALLS)
    const off = PATCH.replace('-module.exports = 1', '-module.exports = 1 ')
    await refuses({ lockfile: lockfile({ patchHash: hex(off) }), patches: { 'patches/p.patch': off } }, /"index\.js": the hunk at line 1 does not apply/u)
  })

  it('a host this does not build for', async () => {
    await refuses({ host: { ...HOST, pnpm: '9.15.9' } }, /^host\.pnpm: pnpm "9\.15\.9" is not supported: only pnpm 10, 11 and 12 are$/u)
    await refuses({ host: { ...HOST, os: 'win32' } }, /^host\.os: Windows is not supported/u)
    await assert.rejects(build({ host: { ...HOST, libc: undefined } }), TypeError)
  })

  it('an incompatible package where engineStrict has pnpm refuse one', async () => {
    const e = await tarball('e', '1.0.0', {}, { manifest: { os: ['darwin'] } })
    const strict = serving(e).replace(`{integrity: ${e.integrity}}\n`, `{integrity: ${e.integrity}}\n    os: [darwin]\n`)
    await refuses({ lockfile: strict, workspace: 'engineStrict: true\n' }, /^"e@1\.0\.0": the host does not take its os, cpu or libc/u)
    const vfs = await build({ lockfile: strict })
    assert.ok(vfs.isSymlink('/node_modules/e'), 'installed with a warning, as pnpm does')
  })

  it('nothing for a pnpm-workspace.yaml of comments alone', async () => {
    stubRegistry(TARBALLS)
    const vfs = await build({ workspace: '# nothing here\n\n' })
    assert.ok(vfs.isSymlink('/node_modules/a'))
  })

  it('a root package.json that is not a JSON object', async () => {
    await refuses({ manifest: '{' }, /^manifests\["\."\]: not JSON/u)
    await refuses({ manifest: '[]' }, /^manifests\["\."\]: expected an object$/u)
    await assert.rejects(build({ manifests: undefined }), TypeError)
    await assert.rejects(build({ manifest: 7 }), TypeError)
    await assert.rejects(build({ metadata: 'no' }), { name: 'TypeError', message: 'metadata must be a boolean, or left out' })
    await assert.rejects(build({ cache: {} }), { name: 'TypeError', message: 'cache must be false, or a store with read and write, or left out' })
  })

  it('a lockfile resolved with other settings', async () => {
    stubRegistry(TARBALLS)
    await refuses({ workspace: 'autoInstallPeers: false\n' }, /^settings\.autoInstallPeers: autoInstallPeers is true in the lockfile, which a frozen install refuses$/u)
    await refuses({ workspace: 'dedupePeers: true\n' }, /^settings\.dedupePeers:/u)
    await refuses({ npmrc: 'peers-suffix-max-length=100\n' }, /^settings\.peersSuffixMaxLength:/u)
    await refuses({ workspace: 'ignoredOptionalDependencies: [mac]\n' }, /^ignoredOptionalDependencies: the optional dependencies left out differ/u)
    await refuses({ workspace: 'packageExtensions:\n  a:\n    dependencies:\n      b: 1.0.0\n' }, /^packageExtensionsChecksum: the package extensions in the settings are not those the lockfile was resolved with, which a frozen install refuses$/u)
  })

  // NPM_TOKEN is taken to be set, so the rest of the file is read, and the
  // lockfile held to it.
  it('an .npmrc with the registry\'s token, read whole', async () => {
    stubRegistry(TARBALLS)
    const npmrc = '//registry.npmjs.org/:_authToken=${NPM_TOKEN}\nauto-install-peers=false\nhoist=false\n'
    const vfs = await build({ npmrc, lockfile: lockfile().replace('autoInstallPeers: true', 'autoInstallPeers: false') })
    assert.equal(vfs.isDirectory('/node_modules/.pnpm/node_modules'), false)
    await refuses({ npmrc }, /^settings\.autoInstallPeers: autoInstallPeers is true in the lockfile, which a frozen install refuses$/u)
  })

  it('a lockfile the lockfile reader refuses, or YAML it cannot read', async () => {
    const named = (pattern, Cause) => (error) => error instanceof DeptreeError && pattern.test(error.message) && error.cause instanceof Cause
    await assert.rejects(build({ lockfile: "lockfileVersion: '6.0'\n" }), named(/^pnpm-lock\.yaml: lockfileVersion: unsupported version/u, LockfileError))
    await assert.rejects(build({ lockfile: 'a:\n   b: 1\n  c: 2\n' }), named(/^pnpm-lock\.yaml: bad indentation at line 3$/u, YamlError))
    await assert.rejects(build({ workspace: 'a:\n   b: 1\n  c: 2\n' }), named(/^pnpm-workspace\.yaml: bad indentation at line 3$/u, YamlError))
  })

  // pnpm installs the projects it finds, and holds each to its importer:
  // one without the other is not the lockfile's tree.
  it('a project without its package.json, or one pnpm would not find', async () => {
    const two = lockfile().replace('importers:\n', 'importers:\n\n  packages/x: {}\n')
    await refuses({ lockfile: two }, /^importers\["packages\/x"\]: the package\.json of this project is not given$/u)
    await refuses({ manifests: { '.': root(), 'packages/y': '{}' } }, /^importers\["packages\/y"\]: pnpm-workspace\.yaml's packages are not set, so pnpm would not install it as a project$/u)
  })

  it('a lockfile not up to date with a package.json', async () => {
    stubRegistry(TARBALLS)
    await refuses({ manifest: root({ dependencies: { a: '^1.0.0' } }) }, /^manifests\["\."\]: the lockfile is not up to date with this package\.json, which a frozen install refuses: the specifiers differ/u)
    await refuses({ manifest: root({ peerDependencies: { b: '1.0.0' } }) }, /the specifiers differ: "b" is nothing in the lockfile and "1\.0\.0" in package\.json$/u)
    const vfs = await build({ manifest: root({ peerDependencies: { a: '1.0.0' } }), workspace: 'hoist: true\n' })
    assert.ok(vfs.isSymlink('/node_modules/a'), 'a peer the project lists as a dependency too asks for nothing more')
  })
})

const TWO = lockfile().replace('importers:\n', 'importers:\n\n  packages/x:\n    dependencies:\n      b:\n        specifier: 1.0.0\n        version: 1.0.0\n')
const WORKSPACE = 'packages:\n  - packages/*\n'

// The lockfile as pnpm 11 and 12 write it, each patch's hash alone.
const flatLockfile = ({ patchHash = H } = {}) => lockfile({ patchHash }).replace(`  p@1.0.0:\n    hash: ${patchHash}\n    path: patches/p.patch\n`, `  p@1.0.0: ${patchHash}\n`)
const PATCHED_IN_YAML = 'patchedDependencies:\n  p@1.0.0: patches/p.patch\n'
const UNPATCHED = root({ pnpm: { patchedDependencies: undefined } })

describe('buildPnpmTree up to date with the settings', () => {
  it('holds the lockfile to the catalogs and dedupePeers', async () => {
    stubRegistry(TARBALLS)
    const deduped = (locked) => locked.replace('  autoInstallPeers: true\n', '  autoInstallPeers: true\n  dedupePeers: true\n')
    const cataloged = (locked) => locked.replace('\nimporters:\n', '\ncatalogs:\n  default:\n    ms:\n      specifier: 2.1.3\n      version: 2.1.3\n\nimporters:\n')
    for (const change of [deduped, cataloged]) await assert.rejects(buildResult({ lockfile: change(lockfile()) }), /^DeptreeError: (?:settings\.dedupePeers|catalogs): /u)
  })
})

// pnpm 11 reads its settings from pnpm-workspace.yaml alone.
describe('buildPnpmTree for pnpm 11', () => {

  it('builds from settings in pnpm-workspace.yaml and pnpm 11\'s lockfile', async () => {
    stubRegistry(TARBALLS)
    const { vfs } = await buildResult({ lockfile: flatLockfile(), manifest: UNPATCHED, workspace: PATCHED_IN_YAML, host: HOST_11 })
    assert.equal(vfs.readText('/node_modules/p/index.js'), 'module.exports = 2\n')
  })

  // pnpm 11 checks a lockfile against the registry before it installs,
  // unless trustLockfile; this asks the registry for nothing but tarballs
  // and their versions' documents, no package's list of every version.
  it('follows the lockfile, whatever minimumReleaseAge says', async () => {
    const calls = stubRegistry(TARBALLS)
    const elsewhere = flatLockfile().replace(`  mac@1.0.0:\n    resolution: {integrity: ${I.mac}}`, `  mac@1.0.0:\n    resolution: {integrity: ${I.mac}, tarball: https://example.com/mac.tgz}`)
    const workspace = `${PATCHED_IN_YAML}minimumReleaseAge: 100000\nminimumReleaseAgeStrict: true\ntrustLockfile: false\n`
    const { vfs } = await buildResult({ lockfile: elsewhere, manifest: UNPATCHED, workspace, host: HOST_11 })
    assert.equal(vfs.readText('/node_modules/p/index.js'), 'module.exports = 2\n')
    assert.ok(calls.every((url) => url.endsWith('.tgz') || /^https:\/\/registry\.npmjs\.org\/[^/]+\/\d[^/]*$/u.test(url)), calls.join(', '))
  })

  // With engineStrict, pnpm 11 from 11.28.1 and 12 from 12.8.0 pass over the
  // engines the lockfile records of a patched package, and hold its
  // package.json, patched, to the Node instead; those before, the lockfile's.
  it('holds a patched package to its engines once patched, with engineStrict', async () => {
    const json = (node) => `{"name":"p","version":"1.0.0","engines":{"node":"${node}"}}\n`
    const p = await tarball('p', '1.0.0', { 'index.js': 'module.exports = 1\n', 'package.json': json('>=99') })
    stubRegistry([...TARBALLS.filter((t) => t.name !== 'p'), p])
    const ANY = `diff --git a/package.json b/package.json
--- a/package.json
+++ b/package.json
@@ -1 +1 @@
-${json('>=99')}+${json('*')}`
    const locked = (patch, major) => (major < 11 ? lockfile : flatLockfile)({ patchHash: hex(patch) }).replace(`{integrity: ${I.p}}\n`, `{integrity: ${p.integrity}}\n    engines: {node: '>=99'}\n`)
    const built = (patch, { host = HOST_11, workspace = `${PATCHED_IN_YAML}engineStrict: true\n` } = {}) => {
      const major = Number(host.pnpm.split('.')[0])
      const manifest = major < 11 ? root({ pnpm: { patchedDependencies: undefined } }) : root()
      return buildPnpmTree({ lockfile: locked(patch, major), manifests: { '.': manifest }, workspace, patches: { 'patches/p.patch': patch }, host })
    }
    assert.equal((await built(ANY)).vfs.readText('/node_modules/p/package.json'), json('*'))
    await assert.rejects(built(PATCH), /^DeptreeError: "p@1\.0\.0\(patch_hash=[\da-f]{64}\)": its package\.json, patched, has an engines\.node, ">=99", that does not take Node 24\.15\.0, which pnpm 11 refuses with engineStrict/u)
    assert.equal((await built(PATCH, { workspace: PATCHED_IN_YAML })).vfs.readText('/node_modules/p/index.js'), 'module.exports = 2\n')
    for (const pnpm of [HOST.pnpm, '11.0.0', '11.28.0', '12.0.0', '12.7.0']) await assert.rejects(built(ANY, { host: { ...HOST, pnpm } }), /^DeptreeError: "p@1\.0\.0\(patch_hash=[\da-f]{64}\)": the host does not take its engines\.node, which engineStrict refuses$/u, pnpm)
    for (const pnpm of ['11.28.1', '12.8.0']) assert.equal((await built(ANY, { host: { ...HOST, pnpm } })).vfs.readText('/node_modules/p/package.json'), json('*'), pnpm)
  })

  // pnpm 11 writes an env document before the lockfile, for config
  // dependencies and the pnpm a project pins; before anything is installed,
  // the env document alone.
  it('reads the env document before the lockfile, and refuses it alone', async () => {
    stubRegistry(TARBALLS)
    const env = (config = '') => `---\nlockfileVersion: '9.0'\n\nimporters:\n\n  .:\n${config}    packageManagerDependencies:\n      pnpm:\n        specifier: 11.28.2\n        version: 11.28.2\n\npackages:\n\n${config && `  c@2.0.0:\n    resolution: {integrity: ${I.c}}\n\n`}  pnpm@11.28.2:\n    resolution: {integrity: ${I.p}}\n\nsnapshots:\n\n${config && '  c@2.0.0: {}\n\n'}  pnpm@11.28.2: {}\n\n---\n`
    const built = (locked, host = HOST_11) => buildResult({ lockfile: locked, manifest: UNPATCHED, workspace: PATCHED_IN_YAML, host })
    assert.equal((await built(`${env()}${flatLockfile()}`)).vfs.readText('/node_modules/p/index.js'), 'module.exports = 2\n')
    await assert.rejects(built(env()), /^DeptreeError: pnpm-lock\.yaml: it holds the env document pnpm 11 writes alone, not the project's lockfile, which a frozen install cannot do without$/u)
    await assert.rejects(built(env(), HOST), /^DeptreeError: pnpm-lock\.yaml: it holds the env document pnpm 11 writes alone/u)
    await assert.rejects(built(`${env()}${flatLockfile()}`, HOST), /^DeptreeError: env: the env document pnpm 11 writes is not supported$/u)
    const config = '    configDependencies:\n      c:\n        specifier: 2.0.0\n        version: 2.0.0\n'
    await assert.rejects(built(`${env(config)}${flatLockfile()}`), /^DeptreeError: env\.importers\["\."\]\.configDependencies: config dependencies are not supported$/u)
  })

  it('reads no setting of the package.json', async () => {
    await assert.rejects(buildResult({ lockfile: flatLockfile(), host: HOST_11 }), /^DeptreeError: patches\["patches\/p\.patch"\]: no patchedDependencies setting names this patch$/u)
  })

  it('refuses a pnpm it is not built for', async () => {
    await assert.rejects(buildPnpmTree({ lockfile: flatLockfile(), manifests: { '.': root() }, host: { ...HOST, pnpm: '13.0.0' } }), /^DeptreeError: host\.pnpm: pnpm "13\.0\.0" is not supported: only pnpm 10, 11 and 12 are$/u)
  })
})

describe('buildPnpmTree for pnpm 12', () => {
  const env = (version = '12.8.1') => `---\nlockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    configDependencies: {}\n    packageManagerDependencies:\n      pnpm:\n        specifier: ${version}\n        version: ${version}\n\npackages:\n\n  pnpm@${version}:\n    resolution: {integrity: ${I.p}}\n\nsnapshots:\n\n  pnpm@${version}: {}\n\n---\n`
  const built = ({ locked = flatLockfile(), fields = {}, workspace = PATCHED_IN_YAML, host = HOST_12 } = {}) => buildResult({ lockfile: locked, manifest: root({ pnpm: { patchedDependencies: undefined }, ...fields }), workspace, host })
  const pinned = { packageManager: 'pnpm@12.8.1' }

  // pnpm 12 records a pin of pnpm 12 in the lockfile's env document, and a
  // frozen install fails where it is not there, or is another pnpm.
  it('holds the pnpm the root pins to the lockfile\'s record of it', async () => {
    stubRegistry(TARBALLS)
    assert.equal((await built({ locked: `${env()}${flatLockfile()}`, fields: pinned })).vfs.readText('/node_modules/p/index.js'), 'module.exports = 2\n')
    await assert.rejects(built({ fields: pinned }), /^DeptreeError: env\.importers\["\."\]\.packageManagerDependencies: the lockfile records no pnpm for manifests\["\."\]\.packageManager, which a frozen install of pnpm 12 fails on$/u)
    await assert.rejects(built({ locked: `${env('12.8.0')}${flatLockfile()}`, fields: pinned }), /^DeptreeError: env\.importers\["\."\]\.packageManagerDependencies\.pnpm: "pnpm@12\.8\.0" is not pnpm 12\.8\.1, which pnpm 12 would run or fail on$/u)
    const ranged = { devEngines: { packageManager: { name: 'pnpm', version: '^12.0.0' } } }
    assert.equal((await built({ locked: `${env()}${flatLockfile()}`, fields: ranged })).vfs.readText('/node_modules/p/index.js'), 'module.exports = 2\n')
    assert.equal((await built({ locked: `${env()}${flatLockfile()}`, fields: ranged, host: { ...HOST_12, pnpm: 'v12.8.1' } })).vfs.readText('/node_modules/p/index.js'), 'module.exports = 2\n')
    await assert.rejects(built({ fields: { devEngines: { packageManager: { name: 'pnpm', version: '^11.0.0', onFail: 'error' } } } }), /^DeptreeError: manifests\["\."\]\.devEngines\.packageManager: pnpm 12\.8\.1 is not in "\^11\.0\.0", which pnpm 12 switches from or refuses$/u)
    await assert.rejects(built({ fields: { devEngines: { packageManager: [{ name: 'yarn' }] } } }), /^DeptreeError: manifests\["\."\]\.devEngines\.packageManager: the project is installed by "yarn", which pnpm 12 refuses$/u)
    await built({ fields: { devEngines: { packageManager: [{ name: 'yarn' }, { name: 'npm' }] } } })
  })

  // pnpm 12 fails on a setting it does not know where the root pins the
  // pnpm that runs, and drops it otherwise.
  it('refuses a setting pnpm 12 does not know where the root pins it', async () => {
    stubRegistry(TARBALLS)
    for (const setting of ['shamefullyFlatten: false\n', 'alwaysAuth: true\n', 'foo-bar: 1\n']) {
      await assert.rejects(built({ locked: `${env()}${flatLockfile()}`, fields: pinned, workspace: `${PATCHED_IN_YAML}${setting}` }), /^DeptreeError: pnpm-workspace\.yaml: [\w-]+: pnpm 12 does not know it, and fails on it where the root package\.json pins the pnpm that runs$/u, setting)
      await built({ workspace: `${PATCHED_IN_YAML}${setting}` })
    }
    await built({ locked: `${env()}${flatLockfile()}`, fields: pinned, workspace: `${PATCHED_IN_YAML}node-linker: isolated\nautoDedupe: true\ncargo:\n  enabled: false\n` })
    await assert.rejects(built({ workspace: `${PATCHED_IN_YAML}cargo:\n  enabled: true\n` }), /^DeptreeError: pnpm-workspace\.yaml: cargo\.enabled: true is not supported: an install of Cargo or Python packages beside the tree is not supported$/u)
    await assert.rejects(built({ workspace: `${PATCHED_IN_YAML}hoistPattern: '*'\n` }), /^DeptreeError: pnpm-workspace\.yaml: hoistPattern: expected a list of strings, found "\*"$/u)
  })

  // As real frozen installs of pnpm 12.10.0 to 12.30.1 do, and of 11.29.1 do not.
  it('holds the lockfile to the settings it is to record', async () => {
    stubRegistry(TARBALLS)
    const four = { autoDedupe: false, dedupeInjectedDeps: true, dedupePeerDependents: true, linkWorkspacePackages: false }
    const on = 'lockfile:\n  includeResolutionSettings: true\n'
    const recording = (settings, workspace = '', host = HOST_12) => built({
      locked: flatLockfile().replace('  autoInstallPeers: true\n', (line) => `${line}${Object.entries(settings).map(([name, value]) => `  ${name}: ${value}\n`).join('')}`),
      workspace: `${PATCHED_IN_YAML}${workspace}`,
      host,
    })
    const refuses = (name, found, ...given) => assert.rejects(recording(...given), new RegExp(`^DeptreeError: settings\\.${name}: ${name} is ${found} in the lockfile, which a frozen install refuses$`, 'u'))
    assert.deepEqual(contents((await recording(four, on)).vfs), contents((await built()).vfs))
    for (const [name, value] of Object.entries(four)) {
      await refuses(name, 'not recorded', Object.fromEntries(Object.entries(four).filter(([other]) => other !== name)), on)
      await refuses(name, !value, { ...four, [name]: !value }, on)
      await recording({ [name]: !value })
    }
    await refuses('linkWorkspacePackages', true, { ...four, linkWorkspacePackages: true }, `${on}linkWorkspacePackages: deep\n`)
    for (const name of ['addMissingPeerTypes', 'projectScopedOptionalPeers']) {
      await recording({ [name]: true }, `${name}: true\n`)
      await refuses(name, 'not recorded', {}, `${name}: true\n`)
      await refuses(name, true, { [name]: true })
      await recording({ [name]: true }, '', HOST_11)
    }
  })

  // pnpm 11 installs the root alone.
  it('takes the root package.json\'s workspaces where there is no pnpm-workspace.yaml', async () => {
    stubRegistry(TARBALLS)
    const dependency = `    dependencies:\n      b:\n        specifier: 1.0.0\n        version: 1.0.0\n`
    const locked = `lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\nimporters:\n\n  .: {}\n\n  packages/x:\n${dependency}\npackages:\n\n  b@1.0.0:\n    resolution: {integrity: ${I.b}}\n\nsnapshots:\n\n  b@1.0.0: {}\n`
    const manifests = { '.': JSON.stringify({ name: 'root', workspaces: ['packages/*', ''] }), 'packages/x': JSON.stringify({ name: 'x', dependencies: { b: '1.0.0' } }) }
    const { vfs } = await buildPnpmTree({ lockfile: locked, manifests, host: HOST_12 })
    assert.equal(vfs.realpath('/packages/x/node_modules/b'), '/node_modules/.pnpm/b@1.0.0/node_modules/b')
    assert.equal(vfs.realpath('/node_modules/.pnpm/node_modules/x'), '/packages/x')
    const notSet = /^DeptreeError: importers\["packages\/x"\]: pnpm-workspace\.yaml's packages are not set, so pnpm would not install it as a project$/u
    await assert.rejects(buildPnpmTree({ lockfile: locked, manifests, workspace: '', host: HOST_12 }), notSet)
    await assert.rejects(buildPnpmTree({ lockfile: locked, manifests, host: HOST_11 }), notSet)
  })

  // Each pnpm 12 is taken; what an earlier one installs otherwise is refused
  // only where it does (production.test.js, packlist.test.js).
  it('takes a pnpm 12 before 12.8.1', async () => {
    stubRegistry(TARBALLS)
    for (const pnpm of ['12.0.0', '12.6.0', '12.8.0']) assert.equal((await built({ host: { ...HOST, pnpm } })).vfs.readText('/node_modules/p/index.js'), 'module.exports = 2\n', pnpm)
  })

  // pnpm 10 from 10.2.1 keeps a directory a patch's deletion empties in its side-effects cache, as pnpm 11 does;
  // 10.0 to 10.2.0 drop it there, as pnpm 12 does.
  it('keeps a directory a patch\'s deletion empties on pnpm 10 from 10.2.1 alone', async () => {
    const nested = await tarball('p', '1.0.0', { 'index.js': 'module.exports = 1\n', 'lib/x.js': 'x\n' })
    stubRegistry([...TARBALLS.filter((t) => t.name !== 'p'), nested])
    const patch = 'diff --git a/lib/x.js b/lib/x.js\ndeleted file mode 100644\nindex 1111111..0000000\n'
    const listing = async (pnpm) => (await buildPnpmTree({ lockfile: lockfile({ patchHash: hex(patch) }).replaceAll(I.p, nested.integrity), manifests: { '.': root() }, patches: { 'patches/p.patch': patch }, host: { ...HOST, pnpm } })).vfs.readdir('/node_modules/p')
    assert.deepEqual(await listing('10.2.0'), ['index.js', 'package.json'])
    assert.deepEqual(await listing('10.2.1'), ['index.js', 'lib', 'package.json'])
  })

  // A file a patch creates has the mode the patch gives it, as pnpm 11.x and
  // 12.21.0 install it; pnpm 12 before 12.11.0 writes it at 0o644, its bug, so
  // an executable created is refused there.
  it('writes a file a patch creates at the mode the patch gives it', async () => {
    stubRegistry(TARBALLS)
    const created = (path, mode, line) => `diff --git a/${path} b/${path}\nnew file mode ${mode}\nindex 0000000..2222222\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+${line}\n`
    const patch = `${PATCH}${created('run.sh', '100755', '#!/bin/sh')}${created('plain.txt', '100644', 'plain')}`
    const options = (host) => ({ lockfile: flatLockfile({ patchHash: hex(patch) }), manifests: { '.': UNPATCHED }, workspace: PATCHED_IN_YAML, patches: { 'patches/p.patch': patch }, host })
    const modes = (vfs) => ['run.sh', 'plain.txt'].map((path) => vfs.stat(`/node_modules/p/${path}`).mode)
    await assert.rejects(buildPnpmTree(options({ ...HOST, pnpm: '12.10.1' })), /the patch "patches\/p\.patch" sets a file's mode, which pnpm 12 before 12\.11 does not, which is not supported$/u)
    for (const pnpm of ['12.11.0', '12.21.0', '11.28.2']) {
      const host = { ...HOST, pnpm }
      assert.deepEqual(modes((await buildPnpmTree(options(host))).vfs), [0o755, 0o644], pnpm)
      const lazy = await buildPnpmTree({ ...options(host), lazy: true })
      await lazy.unpack([lazy.installed.find(({ name }) => name === 'p').path])
      assert.deepEqual(modes(lazy.vfs), [0o755, 0o644], `${pnpm} lazy`)
    }
  })
})

describe('buildPnpmTree with a workspace', () => {
  const manifests = (x) => ({ '.': root(), 'packages/x': JSON.stringify(x) })
  const buildTwo = (x, options) => build({ lockfile: TWO, manifests: manifests(x), workspace: WORKSPACE, ...options })

  it('links each project\'s dependencies, and hoists each named project by its name', async () => {
    stubRegistry(TARBALLS)
    const vfs = await buildTwo({ name: '@w/x', dependencies: { b: '1.0.0' } })
    assert.equal(vfs.readlink('/packages/x/node_modules/b'), '../../../node_modules/.pnpm/b@1.0.0/node_modules/b')
    assert.equal(vfs.readlink('/node_modules/.pnpm/node_modules/@w/x'), '../../../../packages/x')
    const unnamed = await buildTwo({ dependencies: { b: '1.0.0' } })
    assert.deepEqual(unnamed.readdir('/node_modules/.pnpm/node_modules'), ['Up', 'b', 'c', 'd'])
    const off = await buildTwo({ name: '@w/x', dependencies: { b: '1.0.0' } }, { workspace: `${WORKSPACE}hoistWorkspacePackages: false\n` })
    assert.equal(off.isSymlink('/node_modules/.pnpm/node_modules/@w/x'), false)
  })

  // e is the root's devDependency, and packages/x's dependency: no project
  // installed with --prod would leave it out.
  it('lists as dev only what no project\'s dependencies reach', async () => {
    stubRegistry(TARBALLS)
    const e = TWO.replace('      b:\n        specifier: 1.0.0\n        version: 1.0.0\n', '      e:\n        specifier: 1.0.0\n        version: 1.0.0\n')
    const { installed } = await buildResult({ lockfile: e, manifests: manifests({ name: '@w/x', dependencies: { e: '1.0.0' } }), workspace: WORKSPACE })
    assert.equal(installed.find(({ name }) => name === 'e').dev, false)
  })

  it('hoists a project over a package of its name', async () => {
    stubRegistry(TARBALLS)
    const vfs = await buildTwo({ name: 'd', dependencies: { b: '1.0.0' } })
    assert.equal(vfs.readlink('/node_modules/.pnpm/node_modules/d'), '../../../packages/x')
  })

  // As pnpm 10.34.10, 11.29.1 and 12.31.0 install it.
  it('hoists projects where no package is installed for pnpm 11 and 12, not 10', async () => {
    const none = `lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\nimporters:\n\n  .: {}\n\n  packages/x: {}\n`
    const x = { '.': '{"name":"root"}', 'packages/x': '{"name":"x"}' }
    for (const [host, hoisted] of [[HOST, false], [HOST_11, true], [HOST_12, true]]) {
      const inside = await build({ lockfile: none, manifests: x, workspace: WORKSPACE, patches: {}, host })
      assert.equal(inside.isSymlink('/node_modules/.pnpm/node_modules/x'), hoisted, host.pnpm)
      const flat = await build({ lockfile: none, manifests: x, workspace: `${WORKSPACE}shamefullyHoist: true\n`, patches: {}, host })
      assert.equal(flat.isSymlink('/node_modules/x'), hoisted, `${host.pnpm} with shamefullyHoist`)
    }
  })

  // As each pnpm named installs it: with no dependency, one on a project alone, or a dev one with --prod.
  it('hoists projects where no package is installed as host.pnpm does', async () => {
    const e = await tarball('e', '1.0.0')
    stubRegistry([e])
    const text = (importer, packages = '') => `lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\nimporters:\n\n  .:${importer}\n\n  packages/x: {}\n\n  packages/y: {}\n${packages}`
    const listing = (kind, name, specifier, version) => `\n    ${kind}:\n      ${name}:\n        specifier: ${specifier}\n        version: ${version}`
    const cases = {
      none: [text(' {}'), {}],
      link: [text(listing('dependencies', 'x', 'link:packages/x', 'link:packages/x')), { dependencies: { x: 'link:packages/x' } }],
      prod: [text(listing('devDependencies', 'e', '1.0.0', '1.0.0'), `\npackages:\n\n  e@1.0.0:\n    resolution: {integrity: ${e.integrity}}\n\nsnapshots:\n\n  e@1.0.0: {}\n`), { devDependencies: { e: '1.0.0' } }, { production: true }],
    }
    const hoistedBy = { '10.12.1': 'link prod', '10.12.2': '', '11.27.1': '', '11.28.0': 'none link prod', '12.4.1': 'prod', '12.4.2': '', '12.5.1': '', '12.6.0': 'none link prod' }
    for (const [pnpm, hoisted] of Object.entries(hoistedBy)) {
      const found = []
      for (const [name, [lock, manifest, options]] of Object.entries(cases)) {
        const vfs = await build({ lockfile: lock, manifests: { '.': JSON.stringify(manifest), 'packages/x': '{"name":"x"}', 'packages/y': '{"name":"y"}' }, workspace: WORKSPACE, patches: {}, host: { ...HOST, pnpm }, ...options })
        if (vfs.isSymlink('/node_modules/.pnpm/node_modules/y')) found.push(name)
      }
      assert.equal(found.join(' '), hoisted, pnpm)
    }
  })

  // As pnpm 10.34.10 installs it. t's optional u is left out where t is first reached through mac, which is.
  it('takes the projects as pnpm 10 is done reading their .npmrc files, but for the hoisted layout', async () => {
    const tarballs = await Promise.all([
      tarball('mac', '1.0.0', {}, { manifest: { os: ['darwin'], dependencies: { t: '1.0.0' } } }),
      tarball('t', '1.0.0', {}, { manifest: { optionalDependencies: { u: '1.0.0' } } }),
      tarball('u', '1.0.0'),
    ])
    stubRegistry(tarballs)
    const [mac, t, u] = tarballs.map(({ integrity }) => `resolution: {integrity: ${integrity}}`)
    const asks = (kind, name) => `    ${kind}:\n      ${name}:\n        specifier: 1.0.0\n        version: 1.0.0\n`
    const files = {
      'package.json': '{"name":"root","dependencies":{"t":"1.0.0"}}',
      'packages/x/package.json': '{"optionalDependencies":{"mac":"1.0.0"}}',
      'pnpm-lock.yaml': `lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\nimporters:\n\n  .:\n${asks('dependencies', 't')}\n  packages/x:\n${asks('optionalDependencies', 'mac')}\npackages:\n\n  mac@1.0.0:\n    ${mac}\n    os: [darwin]\n\n  t@1.0.0:\n    ${t}\n\n  u@1.0.0:\n    ${u}\n\nsnapshots:\n\n  mac@1.0.0:\n    dependencies:\n      t: 1.0.0\n    optional: true\n\n  t@1.0.0:\n    optionalDependencies:\n      u: 1.0.0\n\n  u@1.0.0:\n    optional: true\n`,
    }
    const names = async (more, workspace = '') => (await buildPnpmTree({ project: createVfs({ ...files, 'pnpm-workspace.yaml': `${WORKSPACE}${workspace}`, ...more }), host: HOST })).installed.map(({ name }) => name)
    assert.deepEqual(await names({}), ['t', 'u'])
    assert.deepEqual(await names({ '.npmrc': '' }), ['t'])
    assert.deepEqual(await names({ '.npmrc': '', 'packages/x/.npmrc': '' }), ['t', 'u'])
    assert.deepEqual(await names({ '.npmrc': '' }, 'nodeLinker: hoisted\npackageImportMethod: copy\n'), ['t', 'u'])
  })

  it('refuses a project not up to date with its package.json, or two projects of one name', async () => {
    await assert.rejects(buildTwo({ name: 'x', dependencies: { b: '^1.0.0' } }), /^DeptreeError: manifests\["packages\/x"\]: the lockfile is not up to date/u)
    const three = TWO.replace('importers:\n', 'importers:\n\n  packages/y: {}\n')
    await assert.rejects(buildResult({ lockfile: three, manifests: { ...manifests({ name: 'x', dependencies: { b: '1.0.0' } }), 'packages/y': '{"name":"x"}' }, workspace: WORKSPACE }), /^DeptreeError: manifests\["packages\/y"\]\.name: "x" is the name of another project too$/u)
  })

  it('takes only the projects pnpm-workspace.yaml\'s packages finds', async () => {
    stubRegistry(TARBALLS)
    const x = { name: 'x', dependencies: { b: '1.0.0' } }
    for (const globs of [['packages/*'], ['packages/**'], ['**'], ['./packages/x/'], ['packages/*', '!packages/y'], ['!packages/y', 'packages/*'], ['other/../packages/x']]) {
      const workspace = `packages:\n${globs.map((glob) => `  - '${glob}'\n`).join('')}`
      assert.equal((await buildTwo(x, { workspace })).isSymlink('/packages/x/node_modules/b'), true, globs.join(', '))
    }
    for (const globs of [[], ['packages'], ['packages/y'], ['packages/*/z'], ['*'], ['packages/*', '!packages/x'], ['!packages/x', 'packages/*'], ['packages/.*']]) {
      const workspace = `packages:${globs.length === 0 ? ' []' : ''}\n${globs.map((glob) => `  - '${glob}'\n`).join('')}`
      await assert.rejects(buildTwo(x, { workspace }), /^DeptreeError: importers\["packages\/x"\]: pnpm-workspace\.yaml's packages do not take this directory, so pnpm would not install it as a project$/u, globs.join(', '))
    }
    await assert.rejects(buildTwo(x, { workspace: undefined }), /^DeptreeError: importers\["packages\/x"\]: pnpm-workspace\.yaml's packages are not set/u)
    await assert.rejects(buildTwo(x, { workspace: 'hoist: true\n' }), /packages are not set/u)
  })

  it('holds a project findPnpmProjects finds that the lockfile has no importer for to an empty one', async () => {
    stubRegistry(TARBALLS)
    const x = JSON.stringify({ name: 'x', dependencies: { b: '1.0.0' } })
    const project = createVfs({ 'package.json': root(), 'pnpm-workspace.yaml': WORKSPACE, 'packages/x/package.json': x, 'patches/p.patch': PATCH })
    assert.deepEqual(findPnpmProjects({ project, host: HOST }), ['.', 'packages/x'])
    project.mkdir('/packages/y')
    const given = (y) => {
      project.writeFile('/packages/y/package.json', JSON.stringify(y))
      const ids = findPnpmProjects({ project, host: HOST })
      assert.deepEqual(ids, ['.', 'packages/x', 'packages/y'])
      return Object.fromEntries(ids.map((id) => [id, project.readText(`/${id === '.' ? '' : `${id}/`}package.json`)]))
    }
    const options = { lockfile: TWO, workspace: WORKSPACE }
    await assert.rejects(buildResult({ ...options, manifests: given({ name: 'y', dependencies: { b: '1.0.0' } }) }), /^DeptreeError: manifests\["packages\/y"\]: the lockfile is not up to date with this package\.json, which a frozen install refuses: the specifiers differ/u)
    const { vfs: tree, stats } = await buildResult({ ...options, manifests: given({ name: 'y' }) })
    assert.equal(tree.readlink('/node_modules/.pnpm/node_modules/y'), '../../../packages/y')
    assert.equal(stats.projects, 3)
  })

  // As the lockfile's own importers are keyed: a path pnpm could find the
  // project by, which a glob may take all the same.
  it('refuses a project the lockfile has no importer for by a path not in normal form', async () => {
    const workspace = 'packages:\n  - packages/**\n  - \'*\'\n'
    for (const id of ['packages//y', './packages/y', 'packages/y/', 'packages/./y', 'packages/x/../y', '/packages/y', 'packages/y\\z', '', 'C:y']) {
      const given = { '.': root(), 'packages/x': JSON.stringify({ name: 'x', dependencies: { b: '1.0.0' } }), [id]: '{"name":"y"}' }
      await assert.rejects(buildResult({ lockfile: TWO, manifests: given, workspace }), /^DeptreeError: manifests\[".*"\]: expected a directory under the lockfile's, by its path from there in normal form, as a lockfile can key an importer$/u, JSON.stringify(id))
    }
  })

  it('finds the projects as it reads pnpm-workspace.yaml, and refuses what buildPnpmTree refuses of it', () => {
    const projectWith = (files) => createVfs({ 'package.json': '{}', 'packages/x/package.json': '{}', ...files })
    for (const workspace of [undefined, '', '# none\n', 'hoist: true\n', 'packages: []\n']) {
      assert.deepEqual(findPnpmProjects({ project: projectWith(workspace === undefined ? {} : { 'pnpm-workspace.yaml': workspace }), host: HOST }), ['.'], JSON.stringify(workspace))
    }
    const project = projectWith({ 'pnpm-workspace.yaml': WORKSPACE })
    assert.deepEqual(findPnpmProjects({ project, host: { pnpm: '11.28.2' } }), ['.', 'packages/x'])
    const refused = [
      [{ 'pnpm-workspace.yaml': '- packages/*\n' }, /^DeptreeError: pnpm-workspace\.yaml: expected a mapping$/u],
      [{ 'pnpm-workspace.yaml': 'packages: packages/*\n' }, /^DeptreeError: pnpm-workspace\.yaml: packages: expected a list of non-empty strings/u],
      [{ 'pnpm-workspace.yaml': "packages:\n  - 'packages/{x,y}'\n" }, /^DeptreeError: pnpm-workspace\.yaml: packages: "packages\/\{x,y\}" is not supported/u],
      [{ 'pnpm-workspace.yaml': new Uint8Array([0xff]) }, /^DeptreeError: "pnpm-workspace\.yaml" is not UTF-8$/u],
      [{ 'pnpm-workspace.yaml': { type: 'directory' } }, /^DeptreeError: "pnpm-workspace\.yaml" is a directory, not a file$/u],
      [{ 'pnpm-workspace.yaml': 'packages:\n    - packages/*\n  - other/*\n' }, /^DeptreeError: pnpm-workspace\.yaml: bad indentation at line 3$/u],
    ]
    for (const [files, pattern] of refused) assert.throws(() => findPnpmProjects({ project: projectWith(files), host: HOST }), pattern, JSON.stringify(files))
    const wrong = [
      [{ host: { pnpm: '9.15.9' } }, /^DeptreeError: host\.pnpm: pnpm "9\.15\.9" is not supported: only pnpm 10, 11 and 12 are$/u],
      [{ host: { pnpm: '' } }, /^TypeError: host\.pnpm must be a non-empty string, or left out$/u],
      [{ host: null }, /^TypeError: host must be an object, or left out$/u],
      [{ host: {} }, /^TypeError: host\.pnpm must be given where the root package\.json's packageManager pins no pnpm$/u],
      [{ project: { readdir: () => [], lstat: () => ({}), stat: () => ({}) } }, /^TypeError: project must be a Vfs, or have its readdir, lstat, stat and readFile$/u],
    ]
    for (const [options, pattern] of wrong) assert.throws(() => findPnpmProjects({ project, host: HOST, ...options }), pattern, JSON.stringify(options))
    assert.throws(() => findPnpmProjects(), /^TypeError: project must be a Vfs/u)
  })

  // pnpm finds pnpm-workspace.yaml under other names too, and refuses it
  // there, where it finds none of its own name first.
  it('refuses a workspace manifest pnpm would refuse by its name', () => {
    for (const name of ['pnpm-workspace.yml', '.pnpm-workspaces.yaml']) {
      assert.throws(() => findPnpmProjects({ project: createVfs({ 'package.json': '{}', [name]: WORKSPACE }), host: HOST }), new RegExp(`^DeptreeError: "${name.replaceAll('.', '\\.')}": pnpm refuses a workspace manifest not named pnpm-workspace\\.yaml$`, 'u'))
    }
    assert.deepEqual(findPnpmProjects({ project: createVfs({ 'package.json': '{}', 'pnpm-workspace.yaml': WORKSPACE, 'pnpm-workspace.yml': '', 'packages/x/package.json': '{}' }), host: HOST }), ['.', 'packages/x'])
  })

  // pnpm 11 leaves out what a `!` glob takes, a name with a leading dot
  // among it, and pnpm 10 does not.
  it('finds the projects as the pnpm the root package.json pins does, where host.pnpm is left out', () => {
    const project = (packageManager) => createVfs({ 'package.json': JSON.stringify({ packageManager }), 'pnpm-workspace.yaml': "packages:\n  - '.a/*'\n  - '!**/b'\n", '.a/b/package.json': '{}' })
    assert.deepEqual(findPnpmProjects({ project: project('pnpm@10.33.4') }), ['.', '.a/b'])
    assert.deepEqual(findPnpmProjects({ project: project('pnpm@11.28.2+sha512.abc') }), ['.'])
    assert.deepEqual(findPnpmProjects({ project: project('pnpm@11.28.2'), host: HOST }), ['.', '.a/b'])
    for (const packageManager of [undefined, 'yarn@1.22.22', 'pnpm@11', 'pnpm@^11.0.0']) {
      assert.throws(() => findPnpmProjects({ project: project(packageManager) }), /^TypeError: host\.pnpm must be given where the root package\.json's packageManager pins no pnpm$/u, packageManager)
    }
    // Read for nothing else: with host.pnpm given, it is not parsed.
    for (const [data, pattern] of [['{', /^DeptreeError: manifests\["\."\]: not JSON/u], [new Uint8Array([0xff]), /^DeptreeError: manifests\["\."\]: "package\.json" is not UTF-8$/u]]) {
      const unread = createVfs({ 'package.json': data, 'pnpm-workspace.yaml': WORKSPACE, 'packages/x/package.json': '{}' })
      assert.deepEqual(findPnpmProjects({ project: unread, host: HOST }), ['.', 'packages/x'])
      assert.throws(() => findPnpmProjects({ project: unread }), pattern)
    }
  })

  it('refuses globs it does not read as tinyglobby does', async () => {
    for (const glob of ['packages/{x,y}', 'packages/?', 'packages/[xy]', 'packages/@(x)', 'packages\\x', '/packages/x', '../packages/x', 'packages/x**', '!!packages/x', 'packages/!x']) {
      await assert.rejects(buildTwo({}, { workspace: `packages:\n  - '${glob}'\n` }), /^DeptreeError: pnpm-workspace\.yaml: packages: ".*" (?:is not supported|reaches outside)/u, glob)
    }
    for (const workspace of ['packages: packages/*\n', 'packages:\n  - ""\n', 'packages:\n  - 1\n']) {
      await assert.rejects(buildTwo({}, { workspace }), /^DeptreeError: pnpm-workspace\.yaml: packages: expected a list of non-empty strings/u, workspace)
    }
  })
})

describe('buildPnpmTree into a given Vfs', () => {
  const x = JSON.stringify({ name: 'x', dependencies: { b: '1.0.0' } })
  const sources = { 'package.json': root(), 'pnpm-lock.yaml': TWO, 'packages/x/package.json': x, 'packages/x/index.js': 'x' }
  const into = (vfs, options) => buildResult({ lockfile: TWO, manifests: { '.': root(), 'packages/x': x }, workspace: WORKSPACE, vfs, ...options })
  const both = (files) => {
    const vfs = createVfs(files)
    return { project: vfs, vfs }
  }

  it('mounts the tree beside the projects\' own files', async () => {
    stubRegistry(TARBALLS)
    const target = createVfs(sources)
    const { vfs, stats } = await into(target)
    assert.equal(vfs, target)
    assert.equal(vfs.readText('/packages/x/index.js'), 'x')
    assert.equal(vfs.readText('/packages/x/node_modules/b/package.json'), '{"name":"b","version":"1.0.0"}')
    assert.equal(vfs.readText('/node_modules/p/index.js'), 'module.exports = 2\n')
    assert.equal(vfs.stat('/node_modules/.pnpm/d@1.0.0/node_modules/d/bin/d.js').mode, 0o755)
    assert.equal(vfs.realpath('/node_modules/.pnpm/node_modules/x'), '/packages/x')
    assert.equal(stats.projects, 2)
  })

  it('refuses a node_modules there already, anywhere, before it fetches anything', async () => {
    const calls = stubRegistry(TARBALLS)
    const there = [
      ['node_modules/q/index.js', '/node_modules'],
      ['packages/x/node_modules/.modules.yaml', '/packages/x/node_modules'],
      ['packages/unrelated/src/node_modules', '/packages/unrelated/src/node_modules'],
    ]
    for (const [path, found] of there) {
      const target = createVfs({ ...sources, [path]: '' })
      const before = paths(target)
      await assert.rejects(into(target), (error) => error instanceof DeptreeError && error.message === `vfs[${JSON.stringify(found)}]: a node_modules is there already, which is neither kept beside the tree nor removed`, path)
      assert.deepEqual(paths(target), before)
    }
    const linked = createVfs({ ...sources, 'other/node_modules': { type: 'symlink', target: '../elsewhere' } })
    await assert.rejects(into(linked), /^DeptreeError: vfs\["\/other\/node_modules"\]: a node_modules is there already/u)
    assert.equal(calls.length, 0)
  })

  it('refuses a link or a file where the tree has a directory, and writes nothing', async () => {
    stubRegistry(TARBALLS)
    const refused = [
      [{ 'package.json': root(), packages: { type: 'symlink', target: 'elsewhere' }, 'elsewhere/x/package.json': x }, /^DeptreeError: vfs\["\/packages"\]: a symlink is there already, where the tree has a directory$/u],
      [{ 'package.json': root(), 'packages/x': 'not a directory' }, /^DeptreeError: vfs\["\/packages\/x"\]: a file is there already, where the tree has a directory$/u],
    ]
    for (const [given, pattern] of refused) {
      const target = createVfs(given)
      const before = paths(target)
      await assert.rejects(into(target), pattern)
      assert.deepEqual(paths(target), before)
    }
  })

  it('writes nothing where the tree is refused as it is built', async () => {
    stubRegistry(TARBALLS.map((t) => (t.name === 'b' ? { ...t, served: new Uint8Array([...t.bytes, 0]) } : t)))
    const target = createVfs(sources)
    const before = paths(target)
    await assert.rejects(into(target), /integrity mismatch/u)
    assert.deepEqual(paths(target), before)
  })

  it('refuses on macOS a name there already that is one with a name of the tree', async () => {
    stubRegistry(TARBALLS)
    const mac = { ...HOST, os: 'darwin', cpu: 'arm64' }
    await assert.rejects(into(createVfs({ ...sources, 'lib/Node_Modules/x': '' }), { host: mac }), /^DeptreeError: vfs\["\/lib\/Node_Modules"\]: a node_modules is there already/u)
    await assert.rejects(into(createVfs({ 'package.json': root(), 'Packages/x/package.json': x }), { host: mac }), /^DeptreeError: vfs\["\/packages"\]: "Packages" is there already, which is one name with "packages" on macOS$/u)
    const linux = await into(createVfs({ ...sources, 'lib/Node_Modules/x': '' }))
    assert.equal(linux.vfs.isFile('/lib/Node_Modules/x'), true)
  })

  const app = tarball('app', '1.0.0', { 'index.js': 'app' }, { manifest: { dependencies: { foo: '^1.0.0' } } })

  describe('with an override to a directory', () => {
    const linked = async (spec, specifier, { v11 = false, appFoo = 'link:vendor/foo' } = {}) => {
      const locked = small(dep('app') + dep('foo', 'link:vendor/foo', specifier), `${entry(await app)}\n`, `  app@1.0.0:\n    dependencies:\n      foo: ${appFoo}\n`, `  foo: ${spec}\n`)
      return { overrides: `overrides:\n  foo: ${spec}\n`, lockfile: locked, manifest: JSON.stringify({ name: 'root', dependencies: { app: '1.0.0', foo: '^1.0.0' }, ...(v11 ? {} : { pnpm: { overrides: { foo: spec } } }) }) }
    }
    const vendored = { 'vendor/foo/package.json': '{"name":"foo","version":"1.5.0","bin":{"foo":"cli.js"}}', 'vendor/foo/cli.js': '#!/usr/bin/env node\n' }
    const buildLinked = ({ lockfile: locked, manifest, overrides }, { host = HOST, ...options } = {}) => buildPnpmTree({ lockfile: locked, manifests: { '.': manifest }, workspace: host === HOST ? undefined : overrides, host, ...options })

    it('links it where the project holds it, a path alone or by link:', async () => {
      stubRegistry([await app])
      for (const [spec, specifier, host] of [['./vendor/foo', './vendor/foo', HOST], ['link:./vendor/foo', 'link:vendor/foo', HOST], ['./vendor/foo', './vendor/foo', HOST_11]]) {
        const given = await linked(spec, specifier, { v11: host !== HOST })
        const { vfs } = await buildLinked(given, { ...both({ 'package.json': given.manifest, ...vendored }), host })
        assert.equal(vfs.realpath('/node_modules/foo'), '/vendor/foo', spec)
        assert.equal(vfs.realpath('/node_modules/.pnpm/app@1.0.0/node_modules/foo'), '/vendor/foo', spec)
        assert.equal(vfs.stat('/vendor/foo/cli.js').mode, 0o644, 'nothing outside node_modules is written')
      }
    })

    // pnpm 12.29 and later take another spelling of the path, lexically normalized, though not of the protocol.
    it('takes another spelling of its path than the lockfile\'s, as pnpm 12 does from 12.29.0', async () => {
      stubRegistry([await app])
      const configuredAs = (locked, configured, pnpm) => buildLinked({ ...locked, overrides: `overrides:\n  foo: ${configured}\n` }, { ...both({ 'package.json': locked.manifest, ...vendored }), host: { ...HOST, pnpm } })
      const spellings = [
        ['link:./vendor/foo', 'link:vendor/foo', 'link:./vendor/x/../foo/', /^DeptreeError: overrides: the overrides differ: "foo" is "link:\.\/vendor\/foo" in the lockfile and "link:\.\/vendor\/x\/\.\.\/foo\/" in the settings, which a frozen install refuses$/u],
        ['./vendor/foo', './vendor/foo', './vendor/./foo', /^DeptreeError: overrides: the overrides differ: "foo" is "\.\/vendor\/foo" in the lockfile and "\.\/vendor\/\.\/foo" in the settings/u],
      ]
      for (const [spec, specifier, respelled, refused] of spellings) {
        const locked = await linked(spec, specifier, { v11: true })
        await configuredAs(locked, spec, '12.28.0')
        const { vfs } = await configuredAs(locked, respelled, '12.29.0')
        assert.equal(vfs.realpath('/node_modules/foo'), '/vendor/foo', respelled)
        await assert.rejects(configuredAs(locked, respelled, '12.28.0'), refused, respelled)
      }
      const locked = await linked('link:./vendor/foo', 'link:vendor/foo', { v11: true })
      await assert.rejects(configuredAs(locked, 'file:./vendor/foo', '12.29.0'), /^DeptreeError: overrides: the overrides differ: "foo" is "link:\.\/vendor\/foo" in the lockfile and "file:\.\/vendor\/foo" in the settings/u)
    })

    // What the tree is mounted into is not read: the project is.
    it('refuses it without a project, or where the project does not hold it', async () => {
      stubRegistry([await app])
      const given = await linked('./vendor/foo', './vendor/foo')
      const unread = /^DeptreeError: overrides\["foo"\]: an override to a directory, "vendor\/foo", is read only from a project given$/u
      await assert.rejects(buildLinked(given), unread)
      await assert.rejects(buildLinked(given, { vfs: createVfs({ 'package.json': given.manifest, ...vendored }) }), unread)
      await assert.rejects(buildLinked(given, { project: createVfs({ 'package.json': given.manifest, 'vendor/foo/cli.js': '' }) }), /^DeptreeError: overrides\["foo"\]: "vendor\/foo" holds no package\.json in the project given$/u)
      await assert.rejects(buildLinked(await linked('file:./vendor/foo.tgz', 'file:vendor/foo.tgz'), { project: createVfs({ ...vendored, 'vendor/foo.tgz': '' }) }), /^DeptreeError: overrides\["foo"\]: "vendor\/foo\.tgz" is a file in the project given, and an override to a tarball is not supported$/u)
      const notUtf8 = createVfs({ 'package.json': given.manifest, ...vendored, 'vendor/foo/package.json': new Uint8Array([0xff]) })
      await assert.rejects(buildLinked(given, { project: notUtf8 }), /^DeptreeError: overrides\["foo"\]: "vendor\/foo\/package\.json" is not UTF-8$/u)
    })

    it('reads its package.json as pnpm does, one byte order mark dropped', async () => {
      stubRegistry([await app])
      const given = await linked('./vendor/foo', './vendor/foo')
      const marked = (count) => ({ 'package.json': given.manifest, ...vendored, 'vendor/foo/package.json': `${'\uFEFF'.repeat(count)}${vendored['vendor/foo/package.json']}` })
      assert.equal((await buildLinked(given, both(marked(1)))).vfs.realpath('/node_modules/foo'), '/vendor/foo')
      await assert.rejects(buildLinked(given, both(marked(2))), /^DeptreeError: overrides\["foo"\]: not JSON/u)
    })

    // pnpm takes `npm:@scope/name@workspace:^` for a path, for its `/`, which
    // no other resolver takes, and links to a directory of that name, which
    // is not there; by `workspace:@scope/name@^` it links the workspace
    // package.
    it('refuses an override to a workspace package by npm:, which pnpm links nowhere', async () => {
      stubRegistry([await app])
      const spec = 'npm:@repo/abc@workspace:^'
      const given = {
        lockfile: small(dep('app') + dep('foo', `link:${spec}`, spec), `${entry(await app)}\n`, `  app@1.0.0:\n    dependencies:\n      foo: link:${spec}\n`, `  foo: ${spec}\n`),
        manifest: JSON.stringify({ name: 'root', dependencies: { app: '1.0.0', foo: '^1.0.0' }, pnpm: { overrides: { foo: spec } } }),
      }
      const refused = (there) => new RegExp(`^DeptreeError: "node_modules/\\.pnpm/app@1\\.0\\.0/node_modules/foo": pnpm takes "npm:@repo/abc@workspace:\\^" for a path, for its "/", and links to "npm:@repo/abc@workspace:\\^"${there}; "workspace:@repo/abc@\\^" is the spec that links the workspace package$`, 'u')
      await assert.rejects(buildLinked(given, { project: createVfs({ 'package.json': given.manifest }) }), refused(', which is not there'))
      await assert.rejects(buildLinked(given), refused(''))
      // A directory of that very name, which pnpm links as any other.
      const named = await buildLinked(given, { project: createVfs({ 'package.json': given.manifest, [`${spec}/package.json`]: '{"name":"foo","version":"1.0.0"}' }) })
      assert.equal(named.vfs.readlink('/node_modules/.pnpm/app@1.0.0/node_modules/foo'), `../../../../${spec}`)
      const fixed = 'workspace:@repo/abc@^'
      const { vfs } = await buildPnpmTree({
        lockfile: small(dep('app'), `${entry(await app)}\n`, '  app@1.0.0:\n    dependencies:\n      foo: link:tools/abc\n', `  foo: ${fixed}\n`).replace('\npackages:\n', '\n  tools/abc: {}\n\npackages:\n'),
        manifests: { '.': JSON.stringify({ name: 'root', dependencies: { app: '1.0.0' }, pnpm: { overrides: { foo: fixed } } }), 'tools/abc': '{"name":"@repo/abc","version":"0.0.0"}' },
        workspace: 'packages:\n  - tools/*\n',
        host: HOST,
      })
      assert.equal(vfs.readlink('/node_modules/.pnpm/app@1.0.0/node_modules/foo'), '../../../../tools/abc')
    })

    // pnpm writes a package's dependency overridden to a directory as a link
    // to it, and links whatever the lockfile says.
    it('refuses a package\'s link to another directory than its override names', async () => {
      stubRegistry([await app])
      const elsewhere = { ...vendored, 'vendor/bar/package.json': '{"name":"foo","version":"1.5.0"}' }
      const given = await linked('./vendor/foo', './vendor/foo', { appFoo: 'link:vendor/bar' })
      await assert.rejects(buildLinked(given, { project: createVfs({ 'package.json': given.manifest, ...elsewhere }) }), /^DeptreeError: "app@1\.0\.0": the lockfile gives it "foo" as "link:vendor\/bar", and its package\.json, overridden, names "vendor\/foo"$/u)
    })

    // As pnpm 10.34.10, 11.29.1 and 12.31.0 lock one that is a dependency and a peer both.
    it('takes what fills a peer where an override names a directory for the dependency of that name', async () => {
      const ui = await tarball('ui', '1.0.0', {}, { manifest: { dependencies: { foo: '^1.0.0' }, peerDependencies: { foo: '^1.0.0' } } })
      const foo = await tarball('foo', '1.0.0')
      stubRegistry([ui, foo])
      const { vfs } = await buildLinked({
        lockfile: small(dep('foo') + dep('ui', '1.0.0(foo@1.0.0)', '1.0.0'), `${entry(foo)}\n${entry(ui, "    peerDependencies:\n      foo: ^1.0.0\n")}`, '  foo@1.0.0: {}\n\n  ui@1.0.0(foo@1.0.0):\n    dependencies:\n      foo: 1.0.0\n', '  ui>foo: link:vendor/foo\n'),
        manifest: JSON.stringify({ name: 'root', dependencies: { foo: '1.0.0', ui: '1.0.0' }, pnpm: { overrides: { 'ui>foo': 'link:vendor/foo' } } }),
      }, { project: createVfs(vendored) })
      assert.equal(vfs.readlink('/node_modules/.pnpm/ui@1.0.0_foo@1.0.0/node_modules/foo'), '../../foo@1.0.0/node_modules/foo')
    })
  })

  // pnpm installs a directory a `file:` override names as a package, of
  // the files npm-packlist picks, hardlinked from it.
  describe('with a file: override', () => {
    const DIRECTORY = '  foo@file:vendor/foo:\n    resolution: {directory: vendor/foo, type: directory}\n'
    const copied = async ({ hasBin = true, override = true } = {}) => small(dep('app') + dep('foo', 'file:vendor/foo'), `${entry(await app)}\n${DIRECTORY}${hasBin ? '    hasBin: true\n' : ''}`, '  app@1.0.0:\n    dependencies:\n      foo: file:vendor/foo\n\n  foo@file:vendor/foo: {}\n', override ? '  foo: file:./vendor/foo\n' : '')
    const rootWith = (fields) => JSON.stringify({ name: 'root', dependencies: { app: '1.0.0', foo: '^1.0.0' }, ...fields })
    const v10 = rootWith({ pnpm: { overrides: { foo: 'file:./vendor/foo' } } })
    const vendored = { 'vendor/foo/package.json': '{"name":"foo","version":"1.5.0","bin":{"foo":"cli.js"}}', 'vendor/foo/cli.js': '#!/usr/bin/env node\r\nrun()\n', 'vendor/foo/index.js': 'foo', 'vendor/foo/.npmrc': 'a=b\n' }
    const FOO = '/node_modules/.pnpm/foo@file+vendor+foo/node_modules/foo'

    it('installs the files npm-packlist picks, as pnpm 10 and 11 do', async () => {
      stubRegistry([await app])
      for (const [host, manifest, workspace] of [[HOST, v10, undefined], [HOST_11, rootWith(), 'overrides:\n  foo: file:./vendor/foo\n']]) {
        const { vfs, stats } = await buildPnpmTree({ lockfile: await copied(), manifests: { '.': manifest }, workspace, host, ...both({ 'package.json': manifest, ...vendored }) })
        assert.deepEqual(vfs.readdir(FOO), ['cli.js', 'index.js', 'package.json'], host.pnpm)
        assert.equal(vfs.realpath('/node_modules/foo'), FOO)
        assert.equal(vfs.realpath('/node_modules/.pnpm/app@1.0.0/node_modules/foo'), FOO)
        assert.equal(vfs.readText(`${FOO}/cli.js`), '#!/usr/bin/env node\nrun()\n')
        assert.equal(vfs.stat(`${FOO}/cli.js`).mode, 0o755)
        assert.equal(vfs.stat('/vendor/foo/cli.js').mode, 0o644, 'nothing outside node_modules is written')
        assert.equal(stats.tarballs, 1)
      }
    })

    // As pnpm 10.11.1, 10.12.0, 10.34.10, 11.29.1 and 12.31.0 have it, for a dependency by its name alone. The
    // path pnpm links has its peers in it where it is resolved with any, and leads nowhere then.
    it('links an optional directory the host cannot run itself, as pnpm 10 from 10.12.0 and 11 do, and leaves it out as pnpm 12 does', async () => {
      const pkg = await tarball('app', '1.0.0', {}, { manifest: { optionalDependencies: { al: '1.0.0', foo: '^1.0.0' } } })
      stubRegistry([pkg])
      const fields = { dependencies: { app: '1.0.0' }, optionalDependencies: { foo: '^1.0.0' } }
      const mac = (peers) => ({ ...vendored, 'vendor/foo/package.json': JSON.stringify({ name: 'foo', version: '1.5.0', bin: { foo: 'cli.js' }, os: ['darwin'], peerDependencies: peers }) })
      const written = (ref, peers = '', deps = '') => small(`${dep('app')}    optionalDependencies:\n${dep('foo', ref, 'file:vendor/foo')}`, `${entry(pkg)}\n${DIRECTORY}${peers}    os: [darwin]\n    hasBin: true\n`, `  app@1.0.0:\n    optionalDependencies:\n      al: foo@${ref}\n      foo: ${ref}\n\n  foo@${ref}:\n${deps}    optional: true\n`, '  al: file:./vendor/foo\n  foo: file:./vendor/foo\n')
      const peered = written('file:vendor/foo(app@1.0.0)', "    peerDependencies:\n      app: '*'\n", '    dependencies:\n      app: 1.0.0\n')
      const overrides = { al: 'file:./vendor/foo', foo: 'file:./vendor/foo' }
      const later = 'overrides:\n  al: file:./vendor/foo\n  foo: file:./vendor/foo\n'
      const early = rootWith({ ...fields, pnpm: { overrides } })
      for (const [host, manifest, workspace] of [[{ ...HOST, pnpm: '10.11.1' }, early], [{ ...HOST, pnpm: '10.12.0' }, early], [HOST_11, rootWith(fields), later], [HOST_12, rootWith(fields), later]]) {
        const built = (given, peers) => buildPnpmTree({ lockfile: given, manifests: { '.': manifest }, workspace, host, ...both({ 'package.json': manifest, ...mac(peers) }) })
        const { vfs, stats } = await built(written('file:vendor/foo'))
        const links = host === HOST_12 || host.pnpm === '10.11.1' ? [] : ['foo']
        assert.deepEqual(vfs.readdir('/node_modules'), ['.pnpm', 'app', ...links], host.pnpm)
        assert.deepEqual(vfs.readdir('/node_modules/.pnpm/app@1.0.0/node_modules'), ['app', ...links], host.pnpm)
        for (const at of links) for (const dir of ['', '/.pnpm/app@1.0.0/node_modules']) assert.equal(vfs.realpath(`/node_modules${dir}/${at}`), '/vendor/foo', host.pnpm)
        assert.deepEqual([stats.installed, stats.skipped], [1, 1], host.pnpm)
        if (links.length > 0) await assert.rejects(built(peered, { app: '*' }), /^DeptreeError: "node_modules\/\.pnpm\/app@1\.0\.0\/node_modules\/foo": "vendor\/foo\(app@1\.0\.0\)" is not in the project given$/u, host.pnpm)
      }
    })

    // pnpm writes a directory's lockfile entry from its package.json whole,
    // so a libc left out is not pnpm's, as it may be for a registry package.
    it('holds a directory\'s libc to the lockfile', async () => {
      stubRegistry([await app])
      const files = { 'package.json': v10, ...vendored, 'vendor/foo/package.json': '{"name":"foo","version":"1.5.0","bin":{"foo":"cli.js"},"libc":["glibc"]}' }
      await assert.rejects(buildPnpmTree({ lockfile: await copied(), manifests: { '.': v10 }, host: HOST, ...both(files) }), /^DeptreeError: "foo@file:vendor\/foo": package\.json's libc is not the lockfile's$/u)
      const locked = (await copied()).replace(DIRECTORY, `${DIRECTORY}    libc: [glibc]\n`)
      const { vfs } = await buildPnpmTree({ lockfile: locked, manifests: { '.': v10 }, host: HOST, ...both(files) })
      assert.deepEqual(vfs.readdir(FOO), ['cli.js', 'index.js', 'package.json'])
    })

    // As ExodusOSS/bytes has pnpm install its own directory: `files` beside
    // a .gitignore at the top, which none reads then, and a browser map.
    // Real installs of each keep these files.
    it('installs the files package.json lists, as each pnpm does', async () => {
      stubRegistry([await app])
      const fields = { name: 'foo', version: '1.5.0', bin: { foo: 'cli.js' }, browser: { './index.js': './browser.js' }, files: ['/index.js', '/lib/', '!/lib/*.test.js'] }
      const listed = { ...vendored, 'vendor/foo/package.json': JSON.stringify(fields), 'vendor/foo/lib/a.js': 'a', 'vendor/foo/lib/a.test.js': 't', 'vendor/foo/test/x.js': 'x', 'vendor/foo/README.md': 'r', 'vendor/foo/.gitignore': 'lib\n' }
      const later = 'overrides:\n  foo: file:./vendor/foo\n'
      for (const [host, manifest, workspace] of [[HOST, v10], [HOST_11, rootWith(), later], [HOST_12, rootWith(), later]]) {
        const { vfs } = await buildPnpmTree({ lockfile: await copied(), manifests: { '.': manifest }, workspace, host, project: createVfs({ 'package.json': manifest, ...listed }) })
        assert.deepEqual(vfs.readdir(FOO), ['README.md', 'cli.js', 'index.js', 'lib', 'package.json'], host.pnpm)
        assert.deepEqual(vfs.readdir(`${FOO}/lib`), ['a.js'], host.pnpm)
      }
    })

    // As real installs of a checkout under umask 002 have it: each file keeps
    // its mode, and a bin is made 0o755 by pnpm 10, 0o111 added by
    // pnpm 11 and 12.
    it('keeps a checkout\'s 664 and 775, and makes a bin executable as each pnpm does', async () => {
      stubRegistry([await app])
      const later = 'overrides:\n  foo: file:./vendor/foo\n'
      const [LF, CRLF] = ['#!/usr/bin/env node\nrun()\n', '#!/usr/bin/env node\r\nrun()\n']
      for (const [host, manifest, workspace, mode, text] of [[HOST, v10, undefined, 0o755, LF], [HOST_11, rootWith(), later, 0o775, LF], [HOST_12, rootWith(), later, 0o775, CRLF]]) {
        const project = createVfs({ 'package.json': manifest, ...vendored, 'vendor/foo/tool.sh': '#!/bin/sh\n' })
        for (const path of ['package.json', 'cli.js', 'index.js']) project.chmod(`/vendor/foo/${path}`, 0o664)
        project.chmod('/vendor/foo/tool.sh', 0o775)
        const { vfs } = await buildPnpmTree({ lockfile: await copied(), manifests: { '.': manifest }, workspace, host, project })
        assert.deepEqual(['cli.js', 'index.js', 'package.json', 'tool.sh'].map((path) => vfs.stat(`${FOO}/${path}`).mode), [mode, 0o664, 0o664, 0o775], host.pnpm)
        assert.equal(vfs.readText(`${FOO}/cli.js`), text, host.pnpm)
      }
    })

    // As real installs have it: pnpm 12.8.1 and 12.16.1 refuse, frozen, the
    // lockfile they wrote of one, and 12.7.0, 12.17.0 and 12.18.0 install it.
    it('extends a directory, but for pnpm 12 from 12.8.0 to before 12.17.0, which holds it to its package.json without the extension', async () => {
      stubRegistry([await app])
      const workspace = 'overrides:\n  foo: file:./vendor/foo\npackageExtensions:\n  foo:\n    dependencies:\n      app: 1.0.0\n'
      const locked = (await copied()).replace('  foo@file:vendor/foo: {}\n', '  foo@file:vendor/foo:\n    dependencies:\n      app: 1.0.0\n').replace('\nimporters:\n', '\npackageExtensionsChecksum: sha256-U/+Ow0dcju0RusOvTeXCpsV2MEkAumq8ugy5MllMp5I=\n\nimporters:\n')
      const extended = (host) => buildPnpmTree({ lockfile: locked, manifests: { '.': rootWith() }, workspace, host, project: createVfs({ 'package.json': rootWith(), ...vendored }) })
      for (const host of [HOST, HOST_11, { ...HOST, pnpm: '12.7.0' }, { ...HOST, pnpm: '12.17.0' }]) {
        const { vfs } = await extended(host)
        assert.equal(vfs.realpath('/node_modules/.pnpm/foo@file+vendor+foo/node_modules/app'), '/node_modules/.pnpm/app@1.0.0/node_modules/app', host.pnpm)
      }
      for (const pnpm of ['12.8.1', '12.16.1']) {
        await assert.rejects(extended({ ...HOST, pnpm }), /^DeptreeError: "foo@file:vendor\/foo": a package extension names it, and pnpm 12 before 12\.17\.0 holds a directory to its package\.json without one, which is not supported$/u, pnpm)
      }
    })

    it('lists it by its directory, with no version or integrity, as the lockfile has none', async () => {
      stubRegistry([await app])
      const { installed } = await buildPnpmTree({ lockfile: await copied(), manifests: { '.': v10 }, host: HOST, ...both({ 'package.json': v10, ...vendored }) })
      assert.deepEqual(installed.find(({ name }) => name === 'foo'), {
        path: FOO.slice(1), key: 'foo@file:vendor/foo', name: 'foo', version: undefined, integrity: undefined, directory: 'vendor/foo', ...ABOUT, dev: false, optional: false, patch: undefined,
      })
    })

    // Its cli.js is fixed as it is linked, which turns on the bins of the
    // other packages: app's, which the lockfile says has none, pnpm 10
    // reads all the same, as the root project depends on it.
    it('unpacks it with lazy as the full tree has it, fetching for its bin those whose bins pnpm reads', async () => {
      const later = 'overrides:\n  foo: file:./vendor/foo\n'
      for (const [host, manifest, workspace] of [[HOST, v10], [HOST_11, rootWith(), later], [HOST_12, rootWith(), later]]) {
        stubRegistry([await app])
        const project = createVfs({ 'package.json': manifest, ...vendored })
        const full = await buildPnpmTree({ lockfile: await copied(), manifests: { '.': manifest }, workspace, host, project })
        const calls = stubRegistry([await app])
        const lazy = await buildPnpmTree({ lockfile: await copied(), manifests: { '.': manifest }, workspace, host, project, lazy: true })
        assert.deepEqual(lazy.vfs.readdir(FOO), [], host.pnpm)
        assert.deepEqual(await lazy.unpack([FOO.slice(1)]), full.installed.filter(({ name }) => name === 'foo'), host.pnpm)
        assert.deepEqual(contents(lazy.vfs, FOO), contents(full.vfs, FOO), host.pnpm)
        assert.deepEqual(tgzs(calls), host === HOST ? [tgz('app', '1.0.0')] : [], host.pnpm)
      }
    })

    it('sizes it by the files it installs with sizeEstimateOnly, as read before a bin is fixed', async () => {
      const calls = stubRegistry([{ ...await app, dist: { unpackedSize: 3 } }])
      const project = createVfs({ 'package.json': v10, ...vendored })
      const { vfs, installed, stats } = await buildPnpmTree({ lockfile: await copied(), manifests: { '.': v10 }, host: HOST, project, sizeEstimateOnly: true })
      assert.deepEqual(vfs.readdir(FOO), [])
      const picked = ['cli.js', 'index.js', 'package.json'].reduce((sum, path) => sum + vendored[`vendor/foo/${path}`].length, 0)
      assert.deepEqual(installed.map(({ name, size }) => [name, size]), [['app', 3], ['foo', picked]])
      assert.deepEqual([calls, stats.tarballs], [['https://registry.npmjs.org/app/1.0.0'], 1])
    })

    // pnpm 10 records an empty list of bundled dependencies, and pnpm 11
    // leaves it out; npm-packlist bundles none by it.
    it('takes an empty list of bundled dependencies', async () => {
      stubRegistry([await app])
      const listed = { ...vendored, 'vendor/foo/package.json': '{"name":"foo","version":"1.5.0","bin":{"foo":"cli.js"},"bundleDependencies":[]}' }
      const lockfile10 = (await copied()).replace('    hasBin: true\n', '    bundledDependencies: []\n    hasBin: true\n')
      for (const [host, manifest, workspace, written] of [[HOST, v10, undefined, lockfile10], [HOST_11, rootWith(), 'overrides:\n  foo: file:./vendor/foo\n', await copied()]]) {
        const { vfs } = await buildPnpmTree({ lockfile: written, manifests: { '.': manifest }, workspace, host, project: createVfs({ 'package.json': manifest, ...listed }) })
        assert.deepEqual(vfs.readdir(FOO), ['cli.js', 'index.js', 'package.json'], host.pnpm)
      }
    })

    // foo under two peers, p@1 beside the root and p@2 beside app2: pnpm
    // links foo's `tool` into the root's .bin, and zz's over it into app2's.
    const twoSnapshots = async (fields, { host = HOST, workspace, files = {}, mode } = {}) => {
      const bins = await Promise.all([
        tarball('app2', '1.0.0', {}, { manifest: { dependencies: { foo: '^1.0.0', zz: '1.0.0', p: '2.0.0' } } }),
        tarball('p', '1.0.0'),
        tarball('p', '2.0.0'),
        tarball('zz', '1.0.0', { 'z.js': '#!z\n' }, { manifest: { bin: { tool: 'z.js' } } }),
      ])
      stubRegistry(bins)
      const manifest = rootWith({ dependencies: { app2: '1.0.0', foo: '^1.0.0', p: '1.0.0' }, ...host.pnpm.startsWith('10.') ? { pnpm: { overrides: { foo: 'file:./vendor/foo' } } } : {} })
      const foo = { name: 'foo', version: '1.5.0', peerDependencies: { p: '*' }, bin: { tool: 'cli.js' }, ...fields }
      const source = { 'vendor/foo/package.json': JSON.stringify(foo), 'vendor/foo/cli.js': '#!/usr/bin/env node\r\nrun()\n', ...files }
      const project = createVfs({ 'package.json': manifest, ...source })
      if (mode !== undefined) project.chmod('/vendor/foo/cli.js', mode)
      const { vfs } = await buildPnpmTree({ lockfile: twoPeers(bins), manifests: { '.': manifest }, workspace, host, project })
      const cli = (peer) => `/node_modules/.pnpm/foo@file+vendor+foo_p@${peer}/node_modules/foo/cli.js`
      return [1, 2].map((major) => [vfs.stat(cli(`${major}.0.0`)).mode, vfs.readText(cli(`${major}.0.0`))])
    }
    const twoPeers = (bins) => small(dep('app2') + dep('foo', 'file:vendor/foo(p@1.0.0)', 'file:vendor/foo') + dep('p'), `${entry(bins[0])}\n${DIRECTORY}    hasBin: true\n    peerDependencies:\n      p: '*'\n\n${entry(bins[1])}\n${entry(bins[2])}\n${entry(bins[3], '    hasBin: true\n')}`, `  app2@1.0.0:
    dependencies:
      foo: file:vendor/foo(p@2.0.0)
      p: 2.0.0
      zz: 1.0.0

  foo@file:vendor/foo(p@1.0.0):
    dependencies:
      p: 1.0.0

  foo@file:vendor/foo(p@2.0.0):
    dependencies:
      p: 2.0.0

  p@1.0.0: {}

  p@2.0.0: {}

  zz@1.0.0: {}
`, '  foo: file:./vendor/foo\n')

    // fixBin's chmod reaches foo's file in every snapshot, which are
    // hardlinks of it, and its CRLF rewrite the one it is run in alone.
    it('makes a bin executable in every snapshot, and rewrites it in the one linking fixes it in', async () => {
      assert.deepEqual(await twoSnapshots(), [[0o755, '#!/usr/bin/env node\nrun()\n'], [0o755, '#!/usr/bin/env node\r\nrun()\n']])
      const v11 = { host: HOST_11, workspace: 'overrides:\n  foo: file:./vendor/foo\n', mode: 0o664 }
      assert.deepEqual(await twoSnapshots({}, v11), [[0o775, '#!/usr/bin/env node\nrun()\n'], [0o775, '#!/usr/bin/env node\r\nrun()\n']])
      assert.deepEqual(await twoSnapshots({}, { mode: 0o664 }), [[0o755, '#!/usr/bin/env node\nrun()\n'], [0o755, '#!/usr/bin/env node\r\nrun()\n']])
    })

    // Where pnpm builds the package — an install script, or a binding.gyp
    // that pnpm 11 passes over with gypfile false — or, with pnpm 11,
    // packageImportMethod asks for copies, each snapshot has its own.
    it('makes a bin executable in its own snapshot alone where each has a copy of its own', async () => {
      const own = [[0o755, '#!/usr/bin/env node\nrun()\n'], [0o644, '#!/usr/bin/env node\r\nrun()\n']]
      const shared = [[0o755, '#!/usr/bin/env node\nrun()\n'], [0o755, '#!/usr/bin/env node\r\nrun()\n']]
      const v11 = { host: HOST_11, workspace: 'overrides:\n  foo: file:./vendor/foo\n' }
      assert.deepEqual(await twoSnapshots({ scripts: { postinstall: 'x' } }), own)
      assert.deepEqual(await twoSnapshots({ scripts: { postinstall: 'x' } }, v11), own)
      const gyp = { files: { 'vendor/foo/binding.gyp': '{}' } }
      assert.deepEqual(await twoSnapshots({ gypfile: false }, gyp), own)
      assert.deepEqual(await twoSnapshots({ gypfile: false }, { ...v11, ...gyp }), shared)
      assert.deepEqual(await twoSnapshots({}, { ...v11, workspace: `${v11.workspace}packageImportMethod: copy\n` }), own)
      assert.deepEqual(await twoSnapshots({}, { ...v11, workspace: `${v11.workspace}packageImportMethod: hardlink\n` }), shared)
      assert.deepEqual(await twoSnapshots({}, { workspace: 'packageImportMethod: copy\n' }), shared)
    })

    it('refuses a directory the lockfile is not up to date with for pnpm 12', async () => {
      stubRegistry([await app])
      const options = { lockfile: await copied(), manifests: { '.': rootWith() }, workspace: 'overrides:\n  foo: file:./vendor/foo\n', host: HOST_12 }
      const changed = (fields) => createVfs({ 'package.json': rootWith(), ...vendored, 'vendor/foo/package.json': JSON.stringify({ name: 'foo', version: '1.5.0', bin: { foo: 'cli.js' }, ...fields }) })
      await buildPnpmTree({ ...options, project: changed({}) })
      await assert.rejects(buildPnpmTree({ ...options, project: changed({ peerDependencies: { p: '*' } }) }), /^DeptreeError: "foo@file:vendor\/foo": the lockfile is not up to date with its package\.json, which a frozen install of pnpm 12 refuses: its peerDependencies are not the lockfile's: "p" is "\*" in its package\.json and nothing in the lockfile$/u)
    })

    // As real installs have it, 11.28.6 installs a stale directory snapshot and
    // 11.28.7 to 11.28.11 refuse it. Refused here for any pnpm.
    describe('held to its package.json', () => {
      const at = (pnpm) => ({ ...HOST, pnpm })
      const tarballs = Promise.all([app, tarball('p', '1.0.0'), tarball('q', '1.0.0'), tarball('above', '1.0.0', undefined, { manifest: { dependencies: { mid: '^1.0.0' } } })])
      const served = () => tarballs
      const pkgs = async (fooEntry = '', withP = true) => `${entry(await app)}\n${DIRECTORY}    hasBin: true\n${fooEntry}\n${withP ? `${entry((await tarballs)[1])}\n` : ''}`
      const locked = async (fooSnapshot = '    dependencies:\n      p: 1.0.0\n', { fooEntry, overrides = '', withP = true } = {}) => small(dep('app') + dep('foo', 'file:vendor/foo'), await pkgs(fooEntry, withP), `  app@1.0.0:\n    dependencies:\n      foo: file:vendor/foo\n\n  foo@file:vendor/foo:\n${fooSnapshot}${withP ? '\n  p@1.0.0: {}\n' : ''}`, `  foo: file:./vendor/foo\n${overrides}`)
      const foo = (fields, more = {}) => ({ ...vendored, 'vendor/foo/package.json': JSON.stringify({ name: 'foo', version: '1.5.0', bin: { foo: 'cli.js' }, ...fields }), ...more })
      // pnpm 10 reads its overrides from package.json.
      const built = async (pnpm, fields, { lockfile: given, overrides = {}, more, fields: rootFields = {}, autoInstallPeers = true, projects = {} } = {}) => {
        stubRegistry(await served())
        const all = { foo: 'file:./vendor/foo', ...overrides }
        const early = pnpm.startsWith('10.')
        const manifest = rootWith({ ...rootFields, ...early ? { pnpm: { overrides: all, autoInstallPeers } } : {} })
        const deep = Object.keys(projects).length > 0 ? 'packages:\n  - packages/*\nlinkWorkspacePackages: deep\n' : ''
        const workspace = early ? deep : `${deep}autoInstallPeers: ${autoInstallPeers}\noverrides:\n${Object.entries(all).map(([name, spec]) => `  ${name}: ${spec}\n`).join('')}`
        const written = (given ?? await locked()).replace('autoInstallPeers: true', `autoInstallPeers: ${autoInstallPeers}`)
        return buildPnpmTree({ lockfile: written, manifests: { '.': manifest, ...projects }, workspace, host: at(pnpm), project: createVfs({ 'package.json': manifest, ...foo(fields, more) }) })
      }
      const escape = (text) => text.replaceAll(/[.*+?^${}()|[\]\\/]/gu, '\\$&')
      const PHRASES = {
        pnpm: (pnpm) => `which a frozen install of pnpm ${pnpm} refuses`,
        12: () => 'which a frozen install of pnpm 12 refuses',
        strict: (pnpm) => `as no lockfile pnpm writes is, though a frozen install of pnpm ${pnpm} may take it`,
      }
      const PNPM_11 = ['11.28.7', '11.28.9', '11.28.11']
      const refused = (pnpm, why, { key = 'foo@file:vendor/foo', by = PNPM_11.includes(pnpm) || pnpm === '11.28.10' ? 'pnpm' : 'strict' } = {}) => new RegExp(`^DeptreeError: ${escape(JSON.stringify(key))}: the lockfile is not up to date with its package\\.json, ${escape(PHRASES[by](pnpm))}: ${escape(why)}$`, 'u')
      const STRICT = ['10.33.4', '11.28.2', '11.28.6']

      it('takes the lockfile each pnpm writes', async () => {
        for (const pnpm of [...STRICT, ...PNPM_11, '12.8.1']) {
          const { vfs } = await built(pnpm, { dependencies: { p: '1.0.0' } })
          assert.equal(vfs.realpath(`${FOO}/../p`), '/node_modules/.pnpm/p@1.0.0/node_modules/p', pnpm)
        }
      })

      it('refuses a dependency its package.json no longer asks for, as pnpm does from 11.28.7', async () => {
        for (const pnpm of [...STRICT, ...PNPM_11]) await assert.rejects(built(pnpm, {}), refused(pnpm, 'dependencies.p is not one it asks for'), pnpm)
        await assert.rejects(built('12.8.1', {}), refused('12.8.1', 'dependencies.p is not one it asks for', { by: 12 }))
      })

      // pnpm leaves it out of the snapshot it writes, and from 11.28.7 and 12.8.0 refuses that lockfile.
      it('takes one an override makes its own dependency, for pnpm before it holds a directory to its package.json', async () => {
        const fields = { dependencies: { p: '1.0.0', foo: '^1.0.0' } }
        for (const pnpm of [...STRICT, '12.7.0']) await built(pnpm, fields)
        for (const pnpm of PNPM_11) await assert.rejects(built(pnpm, fields), refused(pnpm, 'dependencies.foo is not in the lockfile'), pnpm)
        await assert.rejects(built('12.8.1', fields), refused('12.8.1', 'dependencies.foo is not in the lockfile', { by: 12 }))
      })

      it('holds each dependency to what it asks for', async () => {
        for (const pnpm of ['11.28.6', ...PNPM_11]) {
          await assert.rejects(built(pnpm, { dependencies: { p: '^2.0.0' } }), refused(pnpm, 'dependencies.p resolved to "p@1.0.0", which is not in "^2.0.0"'), pnpm)
          await assert.rejects(built(pnpm, { dependencies: { p: 'npm:q@1.0.0' } }), refused(pnpm, 'dependencies.p resolved to "p@1.0.0", which is not "q"'), pnpm)
          await assert.rejects(built(pnpm, { optionalDependencies: { p: '1.0.0' } }), refused(pnpm, 'optionalDependencies.p is among the lockfile\'s dependencies'), pnpm)
          for (const spec of ['^1.0.0', 'latest', 'npm:p@1', '^01.0.0']) await built(pnpm, { dependencies: { p: spec } })
          // pnpm checks only a range strict semver reads.
          await assert.rejects(built(pnpm, { dependencies: { p: '^02.0.0' } }), refused(pnpm, 'dependencies.p resolved to "p@1.0.0", which is not in "^02.0.0"', { by: 'strict' }), pnpm)
        }
        await assert.rejects(built('11.28.7', { dependencies: { p: 'github:p/p' } }), /^DeptreeError: "foo@file:vendor\/foo": dependencies\.p is "github:p\/p", which is no version, range or tag, and a directory's dependency of another sort that pnpm 11 holds to the lockfile is not supported$/u)
        await built('11.28.6', { dependencies: { p: 'github:p/p' } })
        await assert.rejects(built('11.28.7', { dependencies: { p: '1.0.0' }, engines: { runtime: { name: 'node', version: '24.0.0', onFail: 'download' } } }), /^DeptreeError: "foo@file:vendor\/foo": a node runtime pnpm 11 would hold it to is not supported$/u)
      })

      // pnpm 12 holds one at a full commit, a SHA-256 one from 12.30.0, or a tarball URL to the source it is locked to.
      it('refuses a git or URL dependency for pnpm 12', async () => {
        const commit = (length) => `#${'a'.repeat(length)}`
        for (const spec of [`github:p/p${commit(40)}`, `git+https://github.com/p/p.git${commit(64)}`, 'p/p', 'git@github.com:p/p.git', 'https://example.com/p-1.0.0.tgz']) {
          for (const pnpm of ['12.8.1', '12.30.0']) await assert.rejects(built(pnpm, { dependencies: { p: spec } }), /^DeptreeError: "foo@file:vendor\/foo": a git or URL dependency, "p", of a directory pnpm 12 holds to the lockfile is not supported$/u, `${pnpm} ${spec}`)
        }
        await built('12.30.0', { dependencies: { p: 'latest' } })
      })

      // A peer that is also a dependency may go unrecorded, but for pnpm 12 from 12.8.0 to before 12.12.0.
      it('holds its peers to the lockfile\'s as pnpm 11 does', async () => {
        const peered = await locked(undefined, { fooEntry: '    peerDependencies:\n      q: ^1.0.0\n    peerDependenciesMeta:\n      q:\n        optional: true\n' })
        const optionalQ = { dependencies: { p: '1.0.0' }, peerDependencies: { q: '^1.0.0' }, peerDependenciesMeta: { q: { optional: true } } }
        for (const pnpm of [...STRICT, ...PNPM_11]) {
          await built(pnpm, optionalQ, { lockfile: peered })
          await assert.rejects(built(pnpm, { dependencies: { p: '1.0.0' }, peerDependencies: { q: '^1.0.0' } }, { lockfile: peered }), refused(pnpm, 'its peer "q" is not optional, and optional in the lockfile'), pnpm)
          await assert.rejects(built(pnpm, { ...optionalQ, peerDependencies: { q: '>=1.0.0' } }, { lockfile: peered }), refused(pnpm, 'its peer "q" is ">=1.0.0", and "^1.0.0" in the lockfile'), pnpm)
          await assert.rejects(built(pnpm, { dependencies: { p: '1.0.0' }, peerDependencies: { q: '*' } }), refused(pnpm, 'its peer "q" is not in the lockfile'), pnpm)
          await built(pnpm, { dependencies: { p: '1.0.0' }, peerDependencies: { p: '*' } })
        }
        // It writes this lockfile for all but the first, and refuses it, as real installs have it.
        const own = { dependencies: { p: '1.0.0' }, peerDependencies: { p: '*' } }
        const optional = { ...own, peerDependenciesMeta: { p: { optional: true } } }
        for (const [fields, autoInstallPeers] of [[own, true], [own, false], [optional, true], [optional, false]]) {
          for (const pnpm of ['12.8.0', '12.8.1', '12.11.2']) await assert.rejects(built(pnpm, fields, { autoInstallPeers }), refused(pnpm, 'its peerDependencies are not the lockfile\'s: "p" is "*" in its package.json and nothing in the lockfile', { by: 12 }), pnpm)
          if (fields === optional || !autoInstallPeers) for (const pnpm of ['12.7.0', '12.12.0']) await built(pnpm, fields, { autoInstallPeers })
        }
      })

      // pnpm 12 before 12.9.0 and 12.15.0 refuses some of the lockfiles it writes here.
      it('takes the lockfile pnpm 12 writes of an optional peer, or of a dependency in both lists', async () => {
        const OPTIONAL_Q = "    peerDependencies:\n      q: '*'\n    peerDependenciesMeta:\n      q:\n        optional: true\n"
        const metaOnly = await locked(undefined, { fooEntry: OPTIONAL_Q })
        const meta = { dependencies: { p: '1.0.0' }, peerDependenciesMeta: { q: { optional: true } } }
        const peers = (why) => refused('12.8.1', `its peerDependencies are not the lockfile's: ${why}`, { by: 12 })
        await built('12.8.1', meta, { lockfile: metaOnly })
        await assert.rejects(built('12.8.1', meta, { lockfile: metaOnly.replace("q: '*'", 'q: ^1.0.0') }), peers('"q" is "*" in its package.json and "^1.0.0" in the lockfile'))
        await assert.rejects(built('12.8.1', meta), peers('"q" is "*" in its package.json and nothing in the lockfile'))
        // A peer the root provides, among the optional dependencies.
        const [, p1, q1] = await served()
        const provided = small(`${dep('foo', 'file:vendor/foo(q@1.0.0)', 'file:vendor/foo')}${dep('q')}`, `${DIRECTORY}    hasBin: true\n${OPTIONAL_Q}\n${entry(q1)}\n`, '  foo@file:vendor/foo(q@1.0.0):\n    optionalDependencies:\n      q: 1.0.0\n\n  q@1.0.0: {}\n', '  foo: file:./vendor/foo\n')
        for (const pnpm of ['10.33.4', '11.28.11', '12.8.1']) await built(pnpm, { peerDependencies: { q: '*' }, peerDependenciesMeta: { q: { optional: true } } }, { lockfile: provided, fields: { dependencies: { foo: '^1.0.0', q: '1.0.0' } } })
        // Optional, at the dependency's range.
        const inBoth = small(dep('app') + dep('foo', 'file:vendor/foo'), `${entry(await app)}\n${DIRECTORY}    hasBin: true\n\n${entry(p1)}\n`, '  app@1.0.0:\n    dependencies:\n      foo: file:vendor/foo\n\n  foo@file:vendor/foo:\n    optionalDependencies:\n      p: 1.0.0\n\n  p@1.0.0:\n    optional: true\n', '  foo: file:./vendor/foo\n')
        for (const pnpm of ['10.33.4', '11.28.11', '12.8.1']) await built(pnpm, { dependencies: { p: '^1.0.0' }, optionalDependencies: { p: '^2.0.0' } }, { lockfile: inBoth })
        await assert.rejects(built('12.8.1', { dependencies: { p: '^2.0.0' }, optionalDependencies: { p: '^1.0.0' } }, { lockfile: inBoth }), refused('12.8.1', 'optionalDependencies.p is not resolved as it asks', { by: 12 }))
        await assert.rejects(built('12.8.1', { dependencies: { p: '1.0.0' }, optionalDependencies: { p: '1.0.0' } }), refused('12.8.1', 'dependencies.p is not one it asks for', { by: 12 }))
      })

      // As real installs have it: 12.8.0 to 12.11.2 refuse the first lockfile, which each writes.
      it('takes a dependency that is an optional peer too as the peer the lockfile resolves', async () => {
        const [, p1] = await served()
        const optional = { peerDependencies: { p: '1' }, peerDependenciesMeta: { p: { optional: true } } }
        const recorded = "    peerDependencies:\n      p: '1'\n    peerDependenciesMeta:\n      p:\n        optional: true\n"
        const suffixed = (peer, to) => `  foo@file:vendor/foo(${peer}):\n    optionalDependencies:\n      p: ${to}\n`
        // An override makes the peer a dependency, but from 12.17.0.
        const local = small(dep('foo', 'file:vendor/foo(p@file:vendor/p)', 'file:vendor/foo') + dep('p', 'file:vendor/p'), `${DIRECTORY}    hasBin: true\n${recorded}\n  p@file:vendor/p:\n    resolution: {directory: vendor/p, type: directory}\n`, `${suffixed('p@file:vendor/p', 'file:vendor/p')}\n  p@file:vendor/p: {}\n`, '  foo: file:./vendor/foo\n  p: file:./vendor/p\n')
        const overridden = (pnpm) => built(pnpm, optional, { lockfile: local, fields: { dependencies: { foo: '^1.0.0', p: '1.0.0' } }, overrides: { p: 'file:./vendor/p' }, more: { 'vendor/p/package.json': '{"name":"p","version":"1.0.0"}' } })
        for (const pnpm of ['12.0.0', '12.7.0', '12.12.0', '12.14.0', '12.31.0']) await overridden(pnpm)
        await assert.rejects(overridden('12.8.0'), refused('12.8.0', 'dependencies.p is not in the lockfile', { key: 'foo@file:vendor/foo(p@file:vendor/p)', by: 12 }))
        // The root provides it, and not packages/x, whose app depends on the directory too.
        const above = small(`${dep('foo', 'file:vendor/foo(p@1.0.0)', 'file:vendor/foo')}${dep('p')}\n  packages/x:\n    dependencies:\n${dep('app', '1.0.0(p@1.0.0)', '1.0.0')}`, `${entry(await app)}\n${DIRECTORY}    hasBin: true\n${recorded}\n${entry(p1)}\n`, `  app@1.0.0(p@1.0.0):\n    dependencies:\n      foo: file:vendor/foo(p@1.0.0)\n    transitivePeerDependencies:\n      - p\n\n${suffixed('p@1.0.0', '1.0.0')}\n  p@1.0.0: {}\n`, '  foo: file:./vendor/foo\n')
        const provided = (pnpm, fields) => built(pnpm, { dependencies: { p: '^1.0.0' }, ...fields }, { lockfile: above, fields: { dependencies: { foo: '^1.0.0', p: '1.0.0' } }, projects: { 'packages/x': JSON.stringify({ dependencies: { app: '1.0.0' } }) } })
        for (const pnpm of ['12.14.0', '12.15.0', '12.16.0', '12.17.0', '12.31.0']) {
          const { vfs } = await provided(pnpm, optional)
          assert.equal(vfs.realpath('/node_modules/.pnpm/foo@file+vendor+foo_p@1.0.0/node_modules/p'), '/node_modules/.pnpm/p@1.0.0/node_modules/p', pnpm)
        }
        // Reached from packages/x by the directory app, or by the directory mid of a package of the registry, pnpm
        // holds foo to that path, refusing the lockfile it wrote.
        const transitive = '    transitivePeerDependencies:\n      - p\n'
        const [,,, over] = await served()
        const reached = (name) => {
          const [project, pkg, snapshot] = name === 'app' ? [dep('app', 'file:vendor/app(p@1.0.0)', 'file:../../vendor/app'), '', '']
            : [dep('above', '1.0.0(p@1.0.0)', '1.0.0'), `${entry(over)}\n`, `  above@1.0.0(p@1.0.0):\n    dependencies:\n      mid: file:vendor/mid(p@1.0.0)\n${transitive}\n`]
          const nested = small(`${dep('foo', 'file:vendor/foo(p@1.0.0)', 'file:vendor/foo')}${dep('p')}\n  packages/x:\n    dependencies:\n${project}`,
            `${pkg}  ${name}@file:vendor/${name}:\n    resolution: {directory: vendor/${name}, type: directory}\n\n${DIRECTORY}    hasBin: true\n${recorded}\n${entry(p1)}\n`,
            `${snapshot}  ${name}@file:vendor/${name}(p@1.0.0):\n    dependencies:\n      foo: file:vendor/foo(p@1.0.0)\n${transitive}\n${suffixed('p@1.0.0', '1.0.0')}\n  p@1.0.0: {}\n`, `  foo: file:./vendor/foo\n  ${name}: file:./vendor/${name}\n`)
          return (pnpm) => built(pnpm, { dependencies: { p: '^1.0.0' }, ...optional }, { lockfile: nested, fields: { dependencies: { foo: '^1.0.0', p: '1.0.0' } }, overrides: { [name]: `file:./vendor/${name}` }, projects: { 'packages/x': JSON.stringify({ dependencies: { [name === 'app' ? 'app' : 'above']: '1.0.0' } }) }, more: { [`vendor/${name}/package.json`]: JSON.stringify({ name, version: '1.0.0', dependencies: { foo: '1.0.0' } }) } })
        }
        for (const [name, taking, refusing] of [['app', ['12.14.0'], ['12.15.0', '12.17.0', '12.31.0']], ['mid', ['12.14.0', '12.16.0'], ['12.17.0', '12.31.0']]]) {
          const install = reached(name)
          for (const pnpm of taking) await install(pnpm)
          for (const pnpm of refusing) await assert.rejects(install(pnpm), refused(pnpm, 'dependencies.p is among the lockfile\'s optionalDependencies', { key: 'foo@file:vendor/foo(p@1.0.0)', by: 'pnpm' }))
        }
      })

      // Before 12.12.0 pnpm 12 refuses these lockfiles, each of which it writes.
      it('leaves a dependency that is a peer too to the peer for pnpm 12, from 12.12.0', async () => {
        const [, p1] = await served()
        const fooAlone = { dependencies: { foo: '^1.0.0' } }
        const alone = (peers, snapshot, suffix = '') => small(dep('foo', `file:vendor/foo${suffix}`, 'file:vendor/foo'), `${DIRECTORY}    hasBin: true\n${peers}\n${entry(p1)}\n`, `  foo@file:vendor/foo${suffix}:\n${snapshot}\n  p@1.0.0:${snapshot.includes('optional') ? '\n    optional: true' : ' {}'}\n`, '  foo: file:./vendor/foo\n')
        const inOptional = alone('', '    optionalDependencies:\n      p: 1.0.0\n')
        const provided = alone("    peerDependencies:\n      p: '1'\n", '    dependencies:\n      p: 1.0.0\n', '(p@1.0.0)')
        const written = [
          [{ optionalDependencies: { p: '1.0.0' }, peerDependencies: { p: '1' } }, inOptional, 'its peerDependencies are not the lockfile\'s: "p" is "1" in its package.json and nothing in the lockfile'],
          [{ optionalDependencies: { p: '1.0.0' }, peerDependenciesMeta: { p: { optional: true } } }, inOptional, 'its peerDependencies are not the lockfile\'s: "p" is "*" in its package.json and nothing in the lockfile'],
          [{ dependencies: { p: '^2.0.0' }, peerDependencies: { p: '1' } }, provided, 'dependencies.p is not resolved as it asks'],
        ]
        for (const [fields, given, why] of written) {
          await assert.rejects(built('12.11.0', fields, { lockfile: given, fields: fooAlone }), refused('12.11.0', why, { key: given === provided ? 'foo@file:vendor/foo(p@1.0.0)' : undefined, by: 12 }))
          for (const pnpm of ['10.33.4', '11.28.11', '12.12.0', '12.31.0']) await built(pnpm, fields, { lockfile: given, fields: fooAlone })
        }
        // The peer pnpm installs is one the lockfile has.
        for (const autoInstallPeers of [true, false]) {
          const taken = built('12.12.0', { dependencies: { p: '1.0.0' }, peerDependencies: { p: '*' } }, { autoInstallPeers })
          await (autoInstallPeers ? assert.rejects(taken, refused('12.12.0', 'its peer "p" is not in the lockfile', { by: 12 })) : taken)
        }
        // One above provides, not held to the lockfile before 12.15.0: 12.14.0 writes one without it.
        const two = small(dep('foo', 'file:vendor/foo'), `  bar@file:vendor/bar:\n    resolution: {directory: vendor/bar, type: directory}\n\n${DIRECTORY}    hasBin: true\n\n${entry(p1)}\n`, '  bar@file:vendor/bar:\n    dependencies:\n      p: 1.0.0\n\n  foo@file:vendor/foo:\n    dependencies:\n      bar: file:vendor/bar\n      p: 1.0.0\n\n  p@1.0.0: {}\n', '  foo: file:./vendor/foo\n  bar: file:./vendor/bar\n')
        const bar = { name: 'bar', version: '1.0.0', dependencies: { p: '1.0.0' }, peerDependencies: { p: '1' } }
        const below = (pnpm) => built(pnpm, { dependencies: { bar: '^1.0.0', p: '1.0.0' } }, { lockfile: two, fields: fooAlone, overrides: { bar: 'file:./vendor/bar' }, more: { 'vendor/bar/package.json': JSON.stringify(bar) }, autoInstallPeers: false })
        for (const pnpm of ['12.11.0', '12.14.0']) await below(pnpm)
        await assert.rejects(below('12.15.0'), refused('12.15.0', 'its peer "p" is not in the lockfile', { key: 'bar@file:vendor/bar' }))
      })

      // pnpm 11's own check reads an optional dependency at "" as one of the dependencies.
      it('takes an optional dependency at an empty range, which pnpm 11 refuses from 11.28.7', async () => {
        const given = (await locked()).replace('    dependencies:\n      p: 1.0.0\n', '    optionalDependencies:\n      p: 1.0.0\n').replace('  p@1.0.0: {}', '  p@1.0.0:\n    optional: true')
        for (const pnpm of [...STRICT, '12.8.1', '12.31.0']) await built(pnpm, { optionalDependencies: { p: '' } }, { lockfile: given })
        for (const pnpm of PNPM_11) await assert.rejects(built(pnpm, { optionalDependencies: { p: '' } }, { lockfile: given }), refused(pnpm, 'dependencies.p is among the lockfile\'s optionalDependencies'), pnpm)
      })

      it('walks into a directory a directory asks for by file:', async () => {
        const two = small(dep('app') + dep('foo', 'file:vendor/foo'), `${await pkgs()}\n  bar@file:vendor/bar:\n    resolution: {directory: vendor/bar, type: directory}\n`, '  app@1.0.0:\n    dependencies:\n      foo: file:vendor/foo\n\n  bar@file:vendor/bar:\n    dependencies:\n      p: 1.0.0\n\n  foo@file:vendor/foo:\n    dependencies:\n      bar: file:vendor/bar\n\n  p@1.0.0: {}\n', '  foo: file:./vendor/foo\n  bar: file:./vendor/bar\n')
        const bar = (fields) => ({ lockfile: two, overrides: { bar: 'file:./vendor/bar' }, more: { 'vendor/bar/package.json': JSON.stringify({ name: 'bar', version: '1.0.0', ...fields }) } })
        for (const pnpm of [...STRICT, ...PNPM_11, '12.8.1']) {
          await built(pnpm, { dependencies: { bar: '^1.0.0' } }, bar({ dependencies: { p: '1.0.0' } }))
          await assert.rejects(built(pnpm, { dependencies: { bar: '^1.0.0' } }, bar({})), refused(pnpm, 'dependencies.p is not one it asks for', { key: 'bar@file:vendor/bar' }), pnpm)
        }
      })

      it('holds a directory only a registry package depends on, as pnpm does from 11.28.10', async () => {
        const nested = small(dep('app'), await pkgs(), '  app@1.0.0:\n    dependencies:\n      foo: file:vendor/foo\n\n  foo@file:vendor/foo:\n    dependencies:\n      p: 1.0.0\n\n  p@1.0.0: {}\n', '  foo: file:./vendor/foo\n')
        const options = { lockfile: nested, fields: { dependencies: { app: '1.0.0' } } }
        for (const [pnpm, by] of [['11.28.6', 'strict'], ['11.28.9', 'strict'], ['11.28.10', 'pnpm'], ['11.28.11', 'pnpm'], ['12.8.1', 'strict']]) {
          await built(pnpm, { dependencies: { p: '1.0.0' } }, options)
          await assert.rejects(built(pnpm, {}, options), refused(pnpm, 'dependencies.p is not one it asks for', { by }), pnpm)
        }
      })

      // From 11.28.7 to 11.28.12, and in 12 before 12.22.0, pnpm refuses even the lockfile
      // it writes for this; else, the link has to be where the path leads.
      it('refuses a link to a path alone an override gives, as pnpm does from 11.28.7 to 11.28.12 and in 12 before 12.22.0', async () => {
        const linked = async (pnpm, spec) => {
          const written = await locked('    dependencies:\n      p: link:vendor/p\n', { overrides: `  p: ${spec}\n`, withP: false })
          return built(pnpm, { dependencies: { p: '1.0.0' } }, { lockfile: written, overrides: { p: spec }, more: { 'vendor/p/package.json': '{"name":"p","version":"3.0.0"}', 'vendor/q/package.json': '{"name":"p"}' } })
        }
        const linkOf = (result) => result.vfs.readlink('/node_modules/.pnpm/foo@file+vendor+foo/node_modules/p')
        for (const pnpm of [...STRICT, '11.28.13', '11.29.1', '12.22.0', '12.31.0']) assert.equal(linkOf(await linked(pnpm, './vendor/p')), '../../../../vendor/p', pnpm)
        await assert.rejects(linked('11.28.13', './vendor/q'), refused('11.28.13', 'dependencies.p is linked to "vendor/p", which is not where "../q" leads', { by: 'pnpm' }))
        await assert.rejects(linked('12.22.0', './vendor/q'), refused('12.22.0', 'dependencies.p is linked to "vendor/p", which is not where "../q" leads'))
        for (const pnpm of ['12.11.0', '12.21.0']) await assert.rejects(linked(pnpm, './vendor/p'), refused(pnpm, 'dependencies.p is not resolved as it asks', { by: 12 }), pnpm)
        for (const pnpm of PNPM_11) {
          await assert.rejects(linked(pnpm, './vendor/p'), refused(pnpm, 'dependencies.p is linked to "vendor/p", and pnpm 11 holds "../p", which is neither link: nor file:, to a package the lockfile resolves, refusing even the lockfile it writes'), pnpm)
          assert.equal(linkOf(await linked(pnpm, 'link:./vendor/p')), '../../../../vendor/p', pnpm)
        }
        // One of its own is read from the directory.
        const own = await locked('    dependencies:\n      p: link:vendor/p\n', { withP: false })
        for (const pnpm of ['12.22.0', '12.31.0']) {
          await assert.rejects(built(pnpm, { dependencies: { p: './vendor/p' } }, { lockfile: own, more: { 'vendor/p/package.json': '{"name":"p","version":"3.0.0"}' } }), refused(pnpm, 'dependencies.p is linked to "vendor/p", which is not where "./vendor/p" leads'), pnpm)
        }
      })

      // By real installs: read from the lockfile's directory at first, and from the directory from 11.28.13 and 12.23.0.
      // The releases between, from 11.28.7 and 12.8.0, refuse the lockfile they write.
      it('links a path of the directory\'s own where each pnpm does', async () => {
        const more = Object.fromEntries(['p', 'vendor/foo/p', 'vendor/p', 'vendor/q'].map((path) => [`${path}/package.json`, '{"name":"p","version":"3.0.0"}']))
        const linked = async (pnpm, spec, to) => {
          const { vfs } = await built(pnpm, { dependencies: { p: spec } }, { lockfile: await locked(`    dependencies:\n      p: link:${to}\n`, { withP: false }), more })
          assert.equal(vfs.readlink('/node_modules/.pnpm/foo@file+vendor+foo/node_modules/p'), `../../../../${to}`, `${pnpm} ${spec}`)
        }
        for (const [spec, early, late] of [['./p', 'p', 'vendor/foo/p'], ['link:./p', 'p', 'vendor/foo/p'], ['link:p', 'p', 'vendor/foo/p'], ['../p', '../p', 'vendor/p'], ['link:../p', '../p', 'vendor/p']]) {
          for (const pnpm of [...STRICT, '12.0.0', '12.7.0']) await linked(pnpm, spec, early)
          for (const pnpm of ['11.28.13', '11.29.1', '12.23.0', '12.31.0']) {
            await linked(pnpm, spec, late)
            await assert.rejects(linked(pnpm, spec, early), /is not up to date with its package\.json/u, `${pnpm} ${spec}`)
          }
          for (const pnpm of [...PNPM_11, '12.8.1', '12.12.0', '12.21.0']) {
            await assert.rejects(linked(pnpm, spec, early), /is not up to date with its package\.json/u, `${pnpm} ${spec}`)
            const taken = linked(pnpm, spec, late)
            await (spec.startsWith('link:') ? taken : assert.rejects(taken, /is not up to date with its package\.json/u, `${pnpm} ${spec}`))
          }
          for (const pnpm of [...STRICT, '12.7.0', '12.31.0']) await assert.rejects(linked(pnpm, spec, 'vendor/q'), /which is not where "(?:link:)?(?:\.\.?\/)?p" leads$/u, `${pnpm} ${spec}`)
        }
        await assert.rejects(built('10.33.4', { dependencies: { p: './p' } }, { more }), /^DeptreeError: "foo@file:vendor\/foo": the lockfile gives it "p" as "p@1\.0\.0", and its package\.json, overridden, names "vendor\/foo\/p"$/u)
      })

      // By real installs: pnpm refuses the lockfile it writes for this from 11.28.7 and in 12, and from 11.29.0 and
      // 12.23.0 holds the project to the range.
      it('takes a dependency linkWorkspacePackages: deep links to a project it is in the range of', async () => {
        const written = (await locked('    dependencies:\n      c: link:packages/c\n', { withP: false })).replace('\npackages:\n', '\n  packages/c: {}\n\npackages:\n')
        const linked = (pnpm, project = {}, spec = '^1.0.0') => built(pnpm, { dependencies: { c: spec } }, { lockfile: written, projects: { 'packages/c': JSON.stringify({ name: 'c', version: '1.2.0', ...project }) } })
        for (const pnpm of [...STRICT, '11.29.0', '12.23.0', '12.31.0']) {
          for (const spec of ['^1.0.0', '1.2.0', 'latest']) assert.equal((await linked(pnpm, {}, spec)).vfs.readlink('/node_modules/.pnpm/foo@file+vendor+foo/node_modules/c'), '../../../../packages/c', pnpm)
          const by = pnpm === '11.29.0' ? 'pnpm' : 'strict'
          await assert.rejects(linked(pnpm, { version: '2.0.0' }), refused(pnpm, 'dependencies.c is linked to "packages/c", which is "c@2.0.0", not "^1.0.0"', { by }), pnpm)
          await assert.rejects(linked(pnpm, { name: 'd' }), refused(pnpm, 'dependencies.c is linked to "packages/c", which is "d@1.2.0", not "^1.0.0"', { by }), pnpm)
        }
        for (const pnpm of [...PNPM_11, '11.28.13', '12.12.0', '12.22.0']) {
          await assert.rejects(linked(pnpm), refused(pnpm, `dependencies.c is linked to "packages/c", and pnpm ${pnpm.slice(0, 2)} holds "^1.0.0", which is neither link: nor file:, to a package the lockfile resolves, refusing even the lockfile it writes`, { by: 'pnpm' }), pnpm)
        }
        await assert.rejects(linked('12.11.0'), refused('12.11.0', 'dependencies.c is not resolved as it asks', { by: 12 }))
      })

      it('holds a directory to what a package extension adds to it', async () => {
        stubRegistry(await served())
        const workspace = 'overrides:\n  foo: file:./vendor/foo\npackageExtensions:\n  foo:\n    dependencies:\n      app: 1.0.0\n'
        const checksummed = (text) => text.replace('\nimporters:\n', '\npackageExtensionsChecksum: sha256-U/+Ow0dcju0RusOvTeXCpsV2MEkAumq8ugy5MllMp5I=\n\nimporters:\n')
        const extended = async (snapshot, pnpm) => buildPnpmTree({ lockfile: checksummed((await copied()).replace('  foo@file:vendor/foo: {}\n', snapshot)), manifests: { '.': rootWith() }, workspace, host: at(pnpm), project: createVfs({ 'package.json': rootWith(), ...vendored }) })
        for (const pnpm of PNPM_11) {
          await extended('  foo@file:vendor/foo:\n    dependencies:\n      app: 1.0.0\n', pnpm)
          await assert.rejects(extended('  foo@file:vendor/foo: {}\n', pnpm), refused(pnpm, 'dependencies.app is not in the lockfile'), pnpm)
        }
      })

      // By real installs: pnpm leaves out one it cannot resolve, but 12.30.0 and later fail on it, and a frozen
      // install of those takes no lockfile without it, nor one before 12.15.0 where it is in both lists.
      it('takes a directory without an optional dependency where a frozen install does', async () => {
        const optional = { dependencies: { p: '1.0.0' }, optionalDependencies: { q: '^2.0.0' } }
        const inBoth = { dependencies: { p: '1.0.0', q: '^2.0.0' }, optionalDependencies: { q: '^2.0.0' } }
        const why = 'optionalDependencies.q is not in the lockfile'
        for (const pnpm of [...STRICT, ...PNPM_11, '12.11.0', '12.14.0', '12.15.0', '12.29.0']) await built(pnpm, optional)
        for (const pnpm of [...STRICT, ...PNPM_11, '12.15.0', '12.29.0']) await built(pnpm, inBoth)
        for (const pnpm of ['12.30.0', '12.31.0']) await assert.rejects(built(pnpm, optional), refused(pnpm, why), pnpm)
        for (const pnpm of ['12.11.0', '12.14.0', '12.30.0']) await assert.rejects(built(pnpm, inBoth), refused(pnpm, why), pnpm)
      })

      // Where createPeerDrop has it that pnpm leaves such a dependency out.
      it('takes a dependency that is an optional peer too left out where pnpm may leave it out', async () => {
        const peered = await locked(undefined, { fooEntry: '    peerDependencies:\n      q: ^1.0.0\n    peerDependenciesMeta:\n      q:\n        optional: true\n' })
        const fields = { dependencies: { p: '1.0.0', q: '1.0.0' }, peerDependencies: { q: '^1.0.0' }, peerDependenciesMeta: { q: { optional: true } } }
        for (const pnpm of ['10.33.4', '11.28.2']) await built(pnpm, fields, { lockfile: peered })
        await assert.rejects(built('11.28.6', fields, { lockfile: peered }), refused('11.28.6', 'dependencies.q is not in the lockfile'))
        for (const pnpm of PNPM_11) await assert.rejects(built(pnpm, fields, { lockfile: peered }), refused(pnpm, 'dependencies.q is not in the lockfile'), pnpm)
      })

      // d's `p` is held to its range only by way of b. As real installs have it,
      // 11.28.8 always walks that way and 11.28.9 does or not by read order.
      it('refuses what pnpm refuses or not by the order it walks in, as from 11.28.9', async () => {
        const walked = small(`${dep('a', 'file:vendor/a')}${dep('b', 'file:vendor/b')}`, `${['a', 'b', 'c', 'd'].map((name) => `  ${name}@file:vendor/${name}:\n    resolution: {directory: vendor/${name}, type: directory}\n`).join('\n')}\n${entry((await served())[1])}\n`, `  a@file:vendor/a:
    dependencies:
      c: file:vendor/c
      p: 1.0.0

  b@file:vendor/b:
    dependencies:
      c: file:vendor/c

  c@file:vendor/c:
    dependencies:
      d: file:vendor/d

  d@file:vendor/d:
    dependencies:
      p: 1.0.0

  p@1.0.0: {}
`, ['a', 'b', 'c', 'd'].map((name) => `  ${name}: file:./vendor/${name}\n`).join('')).replace('autoInstallPeers: true', 'autoInstallPeers: false')
        const manifest = JSON.stringify({ name: 'root', dependencies: { a: '1.0.0', b: '1.0.0' } })
        const workspace = `autoInstallPeers: false\noverrides:\n${['a', 'b', 'c', 'd'].map((name) => `  ${name}: file:./vendor/${name}\n`).join('')}`
        const dirs = (d) => ({
          'vendor/a/package.json': '{"name":"a","version":"1.0.0","dependencies":{"c":"1.0.0","p":"1.0.0"}}',
          'vendor/b/package.json': '{"name":"b","version":"1.0.0","dependencies":{"c":"1.0.0"}}',
          'vendor/c/package.json': '{"name":"c","version":"1.0.0","dependencies":{"d":"1.0.0"}}',
          'vendor/d/package.json': JSON.stringify({ name: 'd', version: '1.0.0', ...d }),
        })
        const walk = async (pnpm, d) => {
          stubRegistry(await served())
          return buildPnpmTree({ lockfile: walked, manifests: { '.': manifest }, workspace, host: at(pnpm), project: createVfs({ 'package.json': manifest, ...dirs(d) }) })
        }
        for (const pnpm of ['11.28.8', '11.28.9']) await walk(pnpm, { dependencies: { p: '^1.0.0' }, peerDependencies: { p: '*' } })
        const stale = { dependencies: { p: '^2.0.0' }, peerDependencies: { p: '*' } }
        const why = 'dependencies.p resolved to "p@1.0.0", which is not in "^2.0.0"'
        await assert.rejects(walk('11.28.8', stale), refused('11.28.8', why, { key: 'd@file:vendor/d', by: 'pnpm' }))
        await assert.rejects(walk('11.28.9', stale), refused('11.28.9', why, { key: 'd@file:vendor/d', by: 'strict' }))
      })
    })

    it('refuses it without a project, or as the lockfile does not have it', async () => {
      stubRegistry([await app])
      await assert.rejects(buildPnpmTree({ lockfile: await copied(), manifests: { '.': v10 }, host: HOST }), /^DeptreeError: overrides\["foo"\]: an override to a directory, "vendor\/foo", is read only from a project given$/u)
      await assert.rejects(buildPnpmTree({ lockfile: await copied({ hasBin: false }), manifests: { '.': v10 }, host: HOST, project: createVfs({ 'package.json': v10, ...vendored }) }), /^DeptreeError: "foo@file:vendor\/foo": package\.json has bins, and the lockfile says it has none$/u)
      const other = { ...vendored, 'vendor/foo/package.json': '{"name":"bar","version":"1.5.0","bin":{"foo":"cli.js"}}' }
      await assert.rejects(buildPnpmTree({ lockfile: await copied(), manifests: { '.': v10 }, host: HOST, project: createVfs({ 'package.json': v10, ...other }) }), /^DeptreeError: "foo@file:vendor\/foo": its package\.json is for "bar"$/u)
    })

    it('refuses a dependency on a directory no file: override names', async () => {
      stubRegistry([await app])
      const direct = rootWith({ dependencies: { app: '1.0.0', foo: 'file:vendor/foo' } })
      await assert.rejects(buildPnpmTree({ lockfile: await copied({ override: false }), manifests: { '.': direct }, host: HOST, project: createVfs({ 'package.json': direct, ...vendored }) }), /^DeptreeError: "foo@file:vendor\/foo": a dependency on a local directory is supported only where a file: override names it$/u)
    })

    // pnpm 10 and 11 write the lockfile's own directory, which the root
    // project's `file:.` names, as an empty path, which pnpm 12 refuses as
    // broken; all of them take it written as `.`, and pnpm 11 and 12 name
    // its directory with a hash then. Its snapshot depends on what the root does.
    it('installs the lockfile\'s own directory as pnpm does, written empty or as `.`', async () => {
      const served = await app
      stubRegistry([served])
      const own = (path) => small(dep('app'), `${entry(served)}\n  'foo@file:${path}':\n    resolution: {directory: '${path}', type: directory}\n`, `  app@1.0.0:\n    dependencies:\n      foo: 'file:${path}'\n\n  'foo@file:${path}':\n    dependencies:\n      app: 1.0.0\n`, '  app>foo: file:.\n')
      const rootOf = (fields) => JSON.stringify({ name: 'foo', version: '1.5.0', dependencies: { app: '1.0.0' }, ...fields })
      const early = (host) => [host, rootOf({ pnpm: { overrides: { 'app>foo': 'file:.' } } }), undefined]
      const later = (host) => [host, rootOf(), 'overrides:\n  app>foo: file:.\n']
      const hashed = `foo@file++_${hex('foo@file+.').slice(0, 32)}`
      for (const [path, dir, host, manifest, workspace] of [
        ['', 'foo@file+', ...early(HOST)], ['', 'foo@file+', ...later(HOST_11)],
        ['.', 'foo@file+.', ...early(HOST)], ['.', hashed, ...later(HOST_11)], ['.', hashed, ...later(HOST_12)],
      ]) {
        const locked = own(path)
        const { vfs, installed } = await buildPnpmTree({ lockfile: locked, manifests: { '.': manifest }, workspace, host, ...both({ 'package.json': manifest, 'index.js': 'foo', 'pnpm-lock.yaml': locked }) })
        const self = `/node_modules/.pnpm/${dir}/node_modules/foo`
        assert.deepEqual(vfs.readdir(self), ['index.js', 'package.json'], `${host.pnpm} ${path}`)
        assert.equal(vfs.realpath('/node_modules/.pnpm/app@1.0.0/node_modules/foo'), self)
        assert.equal(vfs.realpath(`/node_modules/.pnpm/${dir}/node_modules/app`), '/node_modules/.pnpm/app@1.0.0/node_modules/app')
        assert.deepEqual(installed.find(({ name }) => name === 'foo'), {
          path: self.slice(1), key: `foo@file:${path}`, name: 'foo', version: undefined, integrity: undefined, directory: '.', ...ABOUT, dev: false, optional: false, patch: undefined,
        })
      }
      const v12 = { lockfile: own(''), manifests: { '.': rootOf() }, workspace: 'overrides:\n  app>foo: file:.\n', host: HOST_12, project: createVfs({ 'package.json': rootOf() }) }
      await assert.rejects(buildPnpmTree(v12), /^DeptreeError: "foo@file:": pnpm 12 refuses as broken a lockfile with `file:` and an empty path$/u)
    })
  })

  // pnpm links a package's dependency on its own name inside it only where
  // that leads to a package in its graph, and a directory is none: real
  // installs of pnpm 10 and 11 leave this one out, and so does this.
  it('leaves out a package\'s dependency on its own name overridden to a directory, as pnpm does', async () => {
    const foo = await tarball('foo', '1.0.0', { 'index.js': 'foo' }, { manifest: { dependencies: { foo: '^1.0.0' } } })
    stubRegistry([foo])
    const manifest = JSON.stringify({ name: 'root', dependencies: { foo: '1.0.0' }, pnpm: { overrides: { 'foo@1>foo': 'link:vendor/foo' } } })
    const selfLinked = small(dep('foo'), `${entry(foo)}\n`, '  foo@1.0.0:\n    dependencies:\n      foo: link:vendor/foo\n', '  foo@1>foo: link:vendor/foo\n')
    const { vfs } = await buildPnpmTree({ lockfile: selfLinked, manifests: { '.': manifest }, host: HOST, project: createVfs({ 'package.json': manifest, 'vendor/foo/package.json': '{"name":"foo","version":"2.0.0"}' }) })
    assert.deepEqual(vfs.readdir('/node_modules/.pnpm/foo@1.0.0/node_modules'), ['foo'])
    assert.equal(vfs.readdir('/node_modules/.pnpm/foo@1.0.0/node_modules/foo').includes('node_modules'), false)
    assert.equal(vfs.readText('/node_modules/foo/index.js'), 'foo')
  })

  // Where a package has a link to what is no package in its graph, pnpm 10 and 11 read its bins from the directory
  // of its links, and the package is there itself in the place of its dependency on its own name.
  it('leaves the bins of a package\'s dependency on its own name as they are where another is linked to a directory', async () => {
    const [bar, foo] = await Promise.all([
      tarball('bar', '1.0.0', { 'cli.js': '#!/usr/bin/env node\r\n' }, { manifest: { bin: { cmd: 'cli.js' } } }),
      tarball('foo', '1.0.0', {}, { manifest: { dependencies: { foo: 'npm:bar@1.0.0', v: '*' } } }),
    ])
    stubRegistry([bar, foo])
    const manifest = JSON.stringify({ name: 'root', dependencies: { foo: '1.0.0' }, pnpm: { overrides: { v: 'link:vendor/v' } } })
    const locked = small(dep('foo'), `${entry(bar, '    hasBin: true\n')}\n${entry(foo)}\n`, '  bar@1.0.0: {}\n\n  foo@1.0.0:\n    dependencies:\n      foo: bar@1.0.0\n      v: link:vendor/v\n', '  v: link:vendor/v\n')
    const project = createVfs({ 'package.json': manifest, 'vendor/v/package.json': '{"name":"v","version":"1.0.0"}' })
    for (const [host, workspace] of [[HOST, undefined], [HOST_11, 'overrides:\n  v: link:vendor/v\n']]) {
      const { vfs } = await buildPnpmTree({ lockfile: locked, manifests: { '.': manifest }, workspace, host, project })
      const bin = '/node_modules/.pnpm/foo@1.0.0/node_modules/foo/node_modules/foo/cli.js'
      assert.equal(vfs.stat(bin).mode, 0o644, host.pnpm)
      assert.equal(vfs.readText(bin), '#!/usr/bin/env node\r\n', host.pnpm)
    }
  })

  it('takes a Vfs and nothing else', async () => {
    await assert.rejects(into({}), (error) => error instanceof TypeError && error.message === 'vfs must be a Vfs, or left out')
  })
})

// Without the lockfile given, what an install reads is read from the
// project, as pnpm reads it from the lockfile's directory.
describe('buildPnpmTree reading the project', () => {
  const files = { 'pnpm-lock.yaml': lockfile(), 'package.json': root(), 'patches/p.patch': PATCH }
  const without = (path) => Object.fromEntries(Object.entries(files).filter(([name]) => name !== path))
  const fromProject = (more = {}, options = {}) => buildPnpmTree({ project: createVfs({ ...files, ...more }), host: HOST, ...options })
  const logging = (project, read = []) => ({ read, logged: { readdir: (path) => project.readdir(path), lstat: (path) => project.lstat(path), stat: (path) => { read.push(path); return project.stat(path) }, readFile: (path) => { read.push(path); return project.readFile(path) } } })

  it('builds the tree it builds from the same files given', async () => {
    stubRegistry(TARBALLS)
    const read = await fromProject({ '.npmrc': 'hoist=false\n', 'pnpm-workspace.yaml': 'shamefullyHoist: true\n' })
    const given = await buildResult({ npmrc: 'hoist=false\n', workspace: 'shamefullyHoist: true\n' })
    assert.deepEqual(paths(read.vfs), paths(given.vfs))
    assert.deepEqual(read.stats, given.stats)
    assert.equal(read.vfs.isSymlink('/node_modules/d'), true)
    assert.equal(read.vfs.isDirectory('/node_modules/.pnpm/node_modules'), false)
    assert.equal(read.vfs.readText('/node_modules/p/index.js'), 'module.exports = 2\n')
  })

  // pnpm 10 takes the package.json's pnpm.patchedDependencies over
  // pnpm-workspace.yaml's, whole, and reads only the patches it names.
  it('reads the patches the settings name, and no other', async () => {
    stubRegistry(TARBALLS)
    const workspace = 'patchedDependencies:\n  q@1.0.0: patches/q.patch\n'
    const { vfs } = await fromProject({ 'pnpm-workspace.yaml': workspace, 'patches/q.patch': 'not a patch\n' })
    assert.equal(vfs.readText('/node_modules/p/index.js'), 'module.exports = 2\n')
    await assert.rejects(buildResult({ workspace, patches: { 'patches/p.patch': PATCH, 'patches/q.patch': 'not a patch\n' } }), /^DeptreeError: patches\["patches\/q\.patch"\]: no patchedDependencies setting names this patch$/u)
    await assert.rejects(buildPnpmTree({ project: createVfs(without('patches/p.patch')), host: HOST }), /^DeptreeError: patchedDependencies\["p@1\.0\.0"\]: the patch "patches\/p\.patch" is not given, and pnpm reads every patch it is configured with$/u)
    const outside = root({ pnpm: { patchedDependencies: { 'p@1.0.0': 'patches/../../p.patch' } } })
    await assert.rejects(fromProject({ 'package.json': outside }), /^DeptreeError: patchedDependencies\["p@1\.0\.0"\]: the patch "patches\/\.\.\/\.\.\/p\.patch" is not in the project: it is outside the lockfile's directory$/u)
    // An absolute one, refused as a setting, before anything is read for it.
    for (const path of ['/patches/p.patch', '//patches/p.patch']) {
      const project = createVfs({ ...files, 'package.json': root({ pnpm: { patchedDependencies: { 'p@1.0.0': path } } }) })
      const { read, logged } = logging(project)
      await assert.rejects(buildPnpmTree({ project: logged, host: HOST }), /^DeptreeError: package\.json: pnpm\.patchedDependencies\["p@1\.0\.0"\]: an absolute patch path is not supported$/u, path)
      assert.deepEqual(read.filter((at) => at.includes('patch')), [], path)
    }
  })

  it('reads the package.json of every project pnpm finds', async () => {
    stubRegistry(TARBALLS)
    const workspace = { 'pnpm-lock.yaml': TWO, 'pnpm-workspace.yaml': WORKSPACE }
    const x = { 'packages/x/package.json': JSON.stringify({ name: 'x', dependencies: { b: '1.0.0' } }) }
    const { vfs, stats } = await fromProject({ ...workspace, ...x, 'packages/y/package.json': '{"name":"y"}' })
    assert.equal(stats.projects, 3)
    assert.equal(vfs.readlink('/packages/x/node_modules/b'), '../../../node_modules/.pnpm/b@1.0.0/node_modules/b')
    assert.equal(vfs.readlink('/node_modules/.pnpm/node_modules/y'), '../../../packages/y')
    await assert.rejects(fromProject({ ...workspace, ...x, 'packages/y/package.json': '{"name":"y","dependencies":{"b":"1.0.0"}}' }), /^DeptreeError: manifests\["packages\/y"\]: the lockfile is not up to date with this package\.json/u)
    await assert.rejects(fromProject({ ...workspace, ...x, 'pnpm-workspace.yaml': 'packages:\n  - other/*\n' }), /^DeptreeError: importers\["packages\/x"\]: pnpm-workspace\.yaml's packages do not take this directory/u)
    await assert.rejects(fromProject(workspace), /^DeptreeError: importers\["packages\/x"\]: the package\.json of this project is not given$/u)
  })

  it('refuses what is not there, and what it cannot read', async () => {
    await assert.rejects(buildPnpmTree({ project: createVfs(without('pnpm-lock.yaml')), host: HOST }), /^DeptreeError: the project has no pnpm-lock\.yaml, which a frozen install cannot do without$/u)
    await assert.rejects(buildPnpmTree({ project: createVfs(without('package.json')), host: HOST }), /^DeptreeError: "package\.json": pnpm takes a workspace with no manifest at its root/u)
    await assert.rejects(fromProject({ 'package.json': new Uint8Array([0xc3]) }), /^DeptreeError: manifests\["\."\]: "package\.json" is not UTF-8$/u)
    await assert.rejects(fromProject({ '.npmrc': { type: 'directory' } }), /^DeptreeError: "\.npmrc" is a directory, not a file$/u)
    await assert.rejects(fromProject({ 'pnpm-workspace.yml': '' }), /^DeptreeError: "pnpm-workspace\.yml": pnpm refuses a workspace manifest not named pnpm-workspace\.yaml$/u)
    await assert.rejects(fromProject({ 'pnpm-lock.yaml': `\uFEFF${lockfile()}` }), (error) => error instanceof DeptreeError && error.message === 'pnpm-lock.yaml: U+FEFF is not allowed at line 1' && error.cause instanceof YamlError)
    await assert.rejects(fromProject({ 'pnpm-workspace.yaml': 'packages:\n    - packages/*\n  - other/*\n' }), /^DeptreeError: pnpm-workspace\.yaml: bad indentation at line 3$/u)
  })

  it('reads nothing outside the lockfile\'s directory for an importer', async () => {
    const outside = lockfile().replace('importers:\n', 'importers:\n\n  ../other: {}\n')
    const project = createVfs({ ...files, 'pnpm-lock.yaml': outside })
    const { read, logged } = logging(project)
    await assert.rejects(buildPnpmTree({ project: logged, host: HOST }), /^DeptreeError: importers\["\.\.\/other"\]: a project outside the lockfile's directory is not supported$/u)
    assert.deepEqual(read.filter((path) => path.includes('..')), [])
  })

  // pnpm reads no package.json of an importer it does not find, here one
  // through a link out of the lockfile's directory.
  it('reads nothing for an importer pnpm does not find', async () => {
    const unlisted = lockfile().replace('importers:\n', 'importers:\n\n  vendor/x: {}\n')
    const project = createVfs({ ...files, 'pnpm-lock.yaml': unlisted, 'pnpm-workspace.yaml': WORKSPACE, vendor: { type: 'symlink', target: 'elsewhere' }, 'elsewhere/x/package.json': '{}' })
    const { read, logged } = logging(project)
    await assert.rejects(buildPnpmTree({ project: logged, host: HOST }), /^DeptreeError: importers\["vendor\/x"\]: pnpm-workspace\.yaml's packages do not take this directory, so pnpm would not install it as a project$/u)
    assert.deepEqual(read.filter((path) => path.startsWith('/vendor')), [])
  })

  // Refused, as any project's is, before it is read for the pnpm it pins.
  it('reads no root package.json through a link', async () => {
    const project = createVfs({ ...files, 'package.json': { type: 'symlink', target: 'elsewhere/package.json' }, 'elsewhere/package.json': root({ packageManager: 'pnpm@10.33.4' }) })
    const { read, logged } = logging(project)
    const linked = /^DeptreeError: "package\.json": a link pnpm would read a project's manifest through is not supported$/u
    await assert.rejects(buildPnpmTree({ project: logged, host: { ...HOST, pnpm: undefined } }), linked)
    assert.throws(() => findPnpmProjects({ project: logged }), linked)
    assert.deepEqual(read.filter((path) => path.endsWith('package.json')), [])
  })

  it('takes a project, and nothing it reads there given besides', async () => {
    const project = createVfs(files)
    await assert.rejects(buildPnpmTree({ host: HOST }), /^TypeError: lockfile must be the text of pnpm-lock\.yaml, or left out with a project given to read it from$/u)
    for (const name of ['manifests', 'workspace', 'npmrc', 'patches']) {
      await assert.rejects(buildPnpmTree({ project, host: HOST, [name]: {} }), new RegExp(`^TypeError: ${name} must be left out where lockfile is: both are read from project$`, 'u'))
    }
    await assert.rejects(buildPnpmTree({ project: { readdir: () => [], lstat: () => ({}), stat: () => ({}) }, host: HOST }), /^TypeError: project must be a Vfs, or have its readdir, lstat, stat and readFile$/u)
    const strings = { readdir: (path) => project.readdir(path), lstat: (path) => project.lstat(path), stat: (path) => project.stat(path), readFile: (path) => project.readText(path) }
    await assert.rejects(buildPnpmTree({ project: strings, host: HOST }), /^TypeError: project\.readFile must give back bytes$/u)
  })

  // pnpm switches to the pnpm packageManager pins, so that one installs.
  it('installs with the pnpm the root package.json pins, where host.pnpm is left out', async () => {
    stubRegistry(TARBALLS)
    const machine = { ...HOST, pnpm: undefined }
    const pinned = root({ packageManager: 'pnpm@10.33.4+sha512.abc' })
    assert.equal((await fromProject({ 'package.json': pinned }, { host: machine })).vfs.isSymlink('/node_modules/a'), true)
    assert.equal((await build({ manifest: pinned, host: machine })).isSymlink('/node_modules/a'), true)
    await assert.rejects(fromProject({}, { host: machine }), /^TypeError: host\.pnpm must be given where the root package\.json's packageManager pins no pnpm$/u)
    await assert.rejects(build({ host: machine }), /^TypeError: host\.pnpm must be given where the root package\.json's packageManager pins no pnpm$/u)
    await assert.rejects(build({ manifest: pinned, host: { ...HOST, pnpm: '10.34.6' } }), /^DeptreeError: manifests\["\."\]\.packageManager: the project is installed by pnpm 10\.33\.4, which pnpm switches to, not 10\.34\.6$/u)
    // host.pnpm as `v10.33.4` is the pinned pnpm, and a line break after the version no exact one.
    assert.equal((await build({ manifest: pinned, host: { ...HOST, pnpm: 'v10.33.4' } })).isSymlink('/node_modules/a'), true)
    await assert.rejects(build({ manifest: root({ packageManager: 'pnpm@10.33.4\n' }) }), /^DeptreeError: manifests\["\."\]\.packageManager: "pnpm@10\.33\.4\\n" is not pnpm at an exact version$/u)
  })
})

// The tree's directories and links alone, each package sized by its version
// document, of which nothing else is fetched. e's document names no size, as
// one published before the registry counted them.
describe('buildPnpmTree with sizeEstimateOnly', () => {
  const SIZES = { Up: 10, a: 20, b: 30, c: 40, d: 50, lodash: 1412415, p: 70 }
  const sized = () => TARBALLS.map((t) => (Object.hasOwn(SIZES, t.name) ? { ...t, dist: { unpackedSize: SIZES[t.name] } } : t))
  // Each path the tree has, a link with its target, but what is in a
  // package's own directory.
  const layoutOf = ({ vfs, installed }) => [...vfs.walk('/')]
    .filter(({ path }) => !installed.some((copy) => path.startsWith(`/${copy.path}/`)))
    .map(({ path, type }) => (type === 'symlink' ? `${path} -> ${vfs.readlink(path)}` : `${path} ${type}`))

  it('makes the directories and links of the tree, each package\'s empty, and fetches no tarball', async () => {
    stubRegistry(sized())
    const full = await buildResult()
    const calls = stubRegistry(sized())
    const laidOut = await buildResult({ sizeEstimateOnly: true })
    assert.equal(calls.length, 8, 'the version document of every package but the optional one the host cannot run')
    assert.ok(calls.every((url) => !url.endsWith('.tgz')), calls.join(', '))
    assert.deepEqual(layoutOf(laidOut), layoutOf(full))
    for (const { path } of laidOut.installed) assert.deepEqual(laidOut.vfs.readdir(`/${path}`), [], path)
    assert.ok(laidOut.vfs.isSymlink('/node_modules/p'))
  })

  it('lists each package with the size its document names, and adds them up', async () => {
    stubRegistry(sized())
    const full = await buildResult()
    stubRegistry(sized())
    const { installed, stats } = await buildResult({ sizeEstimateOnly: true })
    assert.deepEqual(installed, full.installed.map((copy) => ({ ...copy, size: SIZES[copy.name] })))
    assert.equal(installed.find(({ name }) => name === 'e').size, undefined)
    assert.deepEqual(stats, { ...full.stats, files: 0, bytes: Object.values(SIZES).reduce((sum, size) => sum + size, 0) })
  })

  it('fetches each document whatever metadata says, and gives what it says of the package', async () => {
    const lodash = { gitHead: 'a'.repeat(40), homepage: 'https://lodash.com/' }
    const calls = stubRegistry(sized().map((t) => (t.name === 'lodash' ? { ...t, document: lodash } : t)))
    const { installed } = await buildResult({ sizeEstimateOnly: true, metadata: false })
    assert.equal(calls.length, 8)
    assert.deepEqual(installed.find(({ name }) => name === 'lodash'), {
      path: 'node_modules/.pnpm/lodash@4.17.21/node_modules/lodash', key: 'lodash@4.17.21', name: 'lodash', version: '4.17.21', integrity: I.lodash, directory: undefined,
      ...ABOUT, commit: lodash.gitHead, homepage: lodash.homepage, dev: false, optional: false, patch: undefined, size: SIZES.lodash,
    })
  })

  it('keeps each document in a cache store given, and asks the registry for none it keeps', async () => {
    const store = memoryStore()
    const calls = stubRegistry(sized())
    const { installed } = await buildResult({ sizeEstimateOnly: true, cache: store })
    assert.deepEqual([...store.kept.keys()].toSorted(), calls.map((url) => `npm/versions ${url.slice('https://registry.npmjs.org/'.length).replace('/', '@')}`).toSorted())
    const again = stubRegistry(sized())
    assert.deepEqual((await buildResult({ sizeEstimateOnly: true, cache: store })).installed, installed)
    assert.deepEqual(again, [])
  })

  it('holds each document to the lockfile\'s integrity', async () => {
    const other = sri(new Uint8Array([1]))
    stubRegistry(sized().map((t) => (t.name === 'a' ? { ...t, dist: { integrity: other } } : t)))
    await assert.rejects(buildResult({ sizeEstimateOnly: true }), new RegExp(`^DeptreeError: "a@1\\.0\\.0": getMeta: a@1\\.0\\.0 is ${other.replaceAll('+', '\\+')} on the registry, not ${I.a.replaceAll('+', '\\+')}$`, 'u'))
  })

  // pnpm 11 and 12 read a patched package's engines from its package.json,
  // patched, which is not fetched: it is laid out all the same.
  it('lays out a patched package pnpm holds to the engines of its package.json with engineStrict', async () => {
    for (const host of [HOST_11, HOST_12]) {
      stubRegistry(sized())
      const { installed } = await buildResult({ lockfile: flatLockfile(), manifest: UNPATCHED, workspace: `${PATCHED_IN_YAML}engineStrict: true\n`, host, sizeEstimateOnly: true })
      assert.equal(installed.find(({ name }) => name === 'p').size, SIZES.p, host.pnpm)
    }
  })

  it('takes sizeEstimateOnly only as a boolean, and no Vfs to mount into', async () => {
    await assert.rejects(buildResult({ sizeEstimateOnly: 'yes' }), /^TypeError: sizeEstimateOnly must be a boolean, or left out$/u)
    await assert.rejects(buildResult({ sizeEstimateOnly: true, vfs: createVfs({}) }), /^TypeError: vfs is not taken with sizeEstimateOnly, whose tree has no files to mount$/u)
  })
})

// The tree's directories and links, as sizeEstimateOnly lays them out, with
// nothing fetched; each package unpacked into it once asked for.
describe('buildPnpmTree with lazy', () => {
  const LODASH = 'node_modules/.pnpm/lodash@4.17.21/node_modules/lodash'
  const A = 'node_modules/.pnpm/a@1.0.0_c@2.0.0/node_modules/a'
  const D = 'node_modules/.pnpm/d@1.0.0/node_modules/d'
  const told = TARBALLS.map((t) => (t.name === 'lodash' ? { ...t, document: { gitHead: 'a'.repeat(40), homepage: 'https://lodash.com/' } } : t))
  // pnpm 11 and 12 read the patches from pnpm-workspace.yaml.
  const versions = [[HOST], [HOST_11, { lockfile: flatLockfile(), manifest: UNPATCHED, workspace: PATCHED_IN_YAML }], [HOST_12, { lockfile: flatLockfile(), manifest: UNPATCHED, workspace: PATCHED_IN_YAML }]]
  const inPackages = (vfs, installed) => contents(vfs).filter((line) => installed.some(({ path }) => line.startsWith(`/${path}/`)))

  it('lays out the tree as sizeEstimateOnly does, each package\'s directory empty, and fetches nothing', async () => {
    stubRegistry(told)
    const full = await buildResult()
    const calls = stubRegistry(told)
    const lazy = await buildResult({ lazy: true })
    assert.deepEqual(calls, [])
    assert.deepEqual(contents(lazy.vfs), contents(full.vfs).filter((line) => !inPackages(full.vfs, full.installed).includes(line)))
    for (const { path } of lazy.installed) assert.deepEqual(lazy.vfs.readdir(`/${path}`), [], path)
    assert.deepEqual(lazy.installed, full.installed.map((copy) => ({ ...copy, ...ABOUT })))
    assert.deepEqual(lazy.stats, { ...full.stats, tarballs: 0, files: 0, bytes: 0 })
  })

  it('unpacks a package asked for as the full tree has it, fetching its tarball and document alone', async () => {
    stubRegistry(told)
    const full = await buildResult()
    const calls = stubRegistry(told)
    const lazy = await buildResult({ lazy: true })
    assert.deepEqual(await lazy.unpack([LODASH]), full.installed.filter(({ path }) => path === LODASH))
    assert.deepEqual(calls.toSorted(), [tgz('lodash', '4.17.21'), 'https://registry.npmjs.org/lodash/4.17.21'])
    assert.deepEqual(contents(lazy.vfs, `/${LODASH}/`), contents(full.vfs, `/${LODASH}/`))
    for (const { path } of lazy.installed) if (path !== LODASH) assert.deepEqual(lazy.vfs.readdir(`/${path}`), [], path)
    const files = contents(full.vfs, `/${LODASH}/`).filter((line) => line.includes(' file '))
    assert.deepEqual(lazy.stats, { ...full.stats, tarballs: 1, files: files.length, bytes: ['package.json', 'lodash.js'].reduce((sum, name) => sum + full.vfs.readFile(`/${LODASH}/${name}`).length, 0) })
    assert.equal(lazy.vfs.realpath('/node_modules/my-lodash/lodash.js'), `/${LODASH}/lodash.js`)
  })

  // As its tarball unpacked them: views of the one array it decompressed to, which nothing writes into.
  it('holds a package\'s files as its tarball unpacked them, not copied, in the full tree and lazily', async () => {
    stubRegistry(told)
    const full = await buildResult()
    const lazy = await buildResult({ lazy: true })
    await lazy.unpack([LODASH])
    for (const { vfs } of [full, lazy]) {
      const [manifest, code] = ['package.json', 'lodash.js'].map((name) => vfs.readFile(`/${LODASH}/${name}`))
      assert.equal(manifest.buffer, code.buffer)
      assert.ok(manifest.buffer.byteLength > manifest.length + code.length, 'the tar, headers and all')
    }
  })

  it('unpacks each package once, however often and at once it is asked for', async () => {
    stubRegistry(TARBALLS)
    const lazy = await buildResult({ lazy: true, metadata: false })
    const calls = stubRegistry(TARBALLS)
    const [twice, once] = await Promise.all([lazy.unpack([LODASH, A, LODASH]), lazy.unpack(new Set([A]))])
    assert.deepEqual(twice.map(({ path }) => path), [LODASH, A, LODASH])
    assert.equal(twice[0], twice[2])
    assert.equal(once[0], twice[1])
    await lazy.unpack([LODASH])
    assert.deepEqual(calls.toSorted(), [tgz('a', '1.0.0'), tgz('lodash', '4.17.21')])
    assert.equal(lazy.stats.tarballs, 2)
  })

  it('unpacks every package as the full tree has it, as each pnpm installs it', async () => {
    for (const [host, given] of versions) {
      stubRegistry(told)
      const full = await buildResult({ host, ...given })
      const lazy = await buildResult({ host, ...given, lazy: true })
      assert.deepEqual(await lazy.unpack(lazy.installed.map(({ path }) => path)), full.installed, host.pnpm)
      assert.deepEqual(contents(lazy.vfs), contents(full.vfs), host.pnpm)
      assert.deepEqual(lazy.stats, full.stats, host.pnpm)
    }
  })

  // pnpm links t's `t` over u's, and fixes t's file as it does, CRLF and all,
  // which turns on u's bins: t is unpacked once every package with bins is at
  // hand, as the full tree reads them, d read back from the tree. d's bin is
  // executable and LF already, which linking leaves as it is, whatever is
  // linked: it is unpacked alone.
  it('fetches the packages with bins to unpack one whose bin linking would fix, and none for one it leaves as it is', async () => {
    const bins = await Promise.all([
      tarball('t', '1.0.0', { 'cli.js': '#!/usr/bin/env node\r\nrun()\r\n' }, { manifest: { bin: { t: 'cli.js' } } }),
      tarball('u', '1.0.0', { 'u.js': '#!/usr/bin/env node\r\n' }, { manifest: { bin: { t: 'u.js' } } }),
      tarball('d', '1.0.0', { 'bin/d.js': { data: '#!/usr/bin/env node\n', mode: 0o755 } }, { manifest: { bin: { d: 'bin/d.js' } } }),
    ])
    const dir = (name) => `node_modules/.pnpm/${name}@1.0.0/node_modules/${name}`
    for (const host of [HOST, HOST_11, HOST_12]) {
      const full = await only(bins, { fields: '    hasBin: true\n', host })
      const lazy = await only(bins, { fields: '    hasBin: true\n', host, lazy: true, metadata: false })
      const calls = stubRegistry(bins)
      await lazy.unpack([dir('d')])
      assert.deepEqual(calls, [tgz('d', '1.0.0')], host.pnpm)
      await lazy.unpack([dir('t')])
      assert.deepEqual(tgzs(calls).toSorted(), ['d', 't', 'u'].map((name) => tgz(name, '1.0.0')), `${host.pnpm}: d is read back as it was unpacked, not fetched again`)
      const fetched = calls.length
      await lazy.unpack([dir('u')])
      assert.equal(calls.length, fetched, 'u is at hand already')
      assert.equal(lazy.stats.tarballs, 3, host.pnpm)
      assert.deepEqual(contents(lazy.vfs), contents(full.vfs), host.pnpm)
    }
  })

  // With a patch configured, pnpm builds p, patched, which links nothing it
  // did not link before. d's bin, which linking fixes, turns on the bins of
  // the packages the lockfile says have some, and of those pnpm reads
  // whatever it says: pnpm 10 the root project's dependencies', pnpm
  // 11 and 12 the peers of those.
  it('fetches only the packages whose bins pnpm reads to unpack one whose bin linking would fix', async () => {
    const loose = await tarball('d', '1.0.0', { 'bin/d.js': '#!/usr/bin/env node\n' }, { manifest: { bin: { d: 'bin/d.js' } } })
    const served = TARBALLS.map((t) => (t.name === 'd' ? loose : t))
    for (const [host, given] of versions) {
      const options = { host, ...given, lockfile: (given?.lockfile ?? lockfile()).replace(I.d, loose.integrity), metadata: false }
      stubRegistry(served)
      const full = await buildResult(options)
      assert.equal(full.vfs.stat(`/${D}/bin/d.js`).mode, 0o755, host.pnpm)
      const calls = stubRegistry(served)
      const lazy = await buildResult({ ...options, lazy: true })
      await lazy.unpack([D])
      const read = host === HOST ? ['Up', 'a', 'd', 'e', 'lodash', 'p'] : ['c', 'd']
      assert.deepEqual(tgzs(calls).toSorted(), served.filter((t) => read.includes(t.name)).map((t) => tgz(t.name, t.version)), host.pnpm)
      await lazy.unpack(lazy.installed.map(({ path }) => path))
      assert.deepEqual(contents(lazy.vfs), contents(full.vfs), host.pnpm)
      assert.deepEqual(lazy.stats, full.stats, host.pnpm)
    }
  })

  // k, under b, has bins the lockfile says it has none of: a `bin` of empty
  // text beside a directories.bin, which pnpm 10 links where it builds k, as
  // it has an install script and a patch is configured. Read as having none
  // for d's fixes, which turn on nothing of k's but its own, k has them read
  // again once it is unpacked; as has one whose engines.runtime the full tree
  // is refused for, which is refused then.
  it('reads the fixes again for a package read as having no bins, which it has once unpacked', async () => {
    const loose = await tarball('d', '1.0.0', { 'bin/d.js': '#!/usr/bin/env node\n' }, { manifest: { bin: { d: 'bin/d.js' } } })
    const K = 'node_modules/.pnpm/k@1.0.0/node_modules/k'
    const manifests = [{ bin: '', directories: { bin: 'bin' }, scripts: { postinstall: 'k' } }, { engines: { runtime: { name: 'node', onFail: 'download' } }, scripts: { postinstall: 'k' } }]
    for (const [i, manifest] of manifests.entries()) {
      const k = await tarball('k', '1.0.0', { 'bin/k.js': '#!k\n' }, { manifest })
      const served = [...TARBALLS.map((t) => (t.name === 'd' ? loose : t)), k]
      const locked = lockfile().replace(I.d, loose.integrity)
        .replace('  lodash@4.17.21:\n    resolution', `  k@1.0.0:\n    resolution: {integrity: ${k.integrity}}\n\n  lodash@4.17.21:\n    resolution`)
        .replace('      d: 1.0.0\n', '      d: 1.0.0\n      k: 1.0.0\n')
        .replace('  lodash@4.17.21: {}\n', '  k@1.0.0: {}\n\n  lodash@4.17.21: {}\n')
      stubRegistry(served)
      const full = await buildResult({ lockfile: locked, metadata: false }).catch((error) => error)
      const calls = stubRegistry(served)
      const lazy = await buildResult({ lockfile: locked, lazy: true, metadata: false })
      await lazy.unpack([D])
      assert.ok(!tgzs(calls).includes(tgz('k', '1.0.0')), 'k is read as having no bins')
      if (i === 1) {
        assert.match(full.message, /^"k@1\.0\.0": its engines\.runtime has pnpm look for a Node/u)
        await assert.rejects(lazy.unpack([K]), { name: 'DeptreeError', message: full.message })
        continue
      }
      assert.equal(full.vfs.stat(`/${K}/bin/k.js`).mode, 0o755)
      await lazy.unpack([K])
      assert.deepEqual(contents(lazy.vfs, `/${K}/`), contents(full.vfs, `/${K}/`))
      await lazy.unpack(lazy.installed.map(({ path }) => path))
      assert.deepEqual(contents(lazy.vfs), contents(full.vfs))
    }
  })

  it('refuses a package once it is unpacked, as the full tree refuses it, and leaves the others as they are', async () => {
    const broken = told.map((t) => (t.name === 'lodash' ? { ...t, served: TARBALLS[0].bytes } : t))
    stubRegistry(broken)
    const refused = await buildResult().then(() => assert.fail('the full tree is refused'), (error) => error)
    stubRegistry(broken)
    const lazy = await buildResult({ lazy: true })
    await assert.rejects(lazy.unpack([A, LODASH]), { name: 'DeptreeError', message: refused.message })
    await assert.rejects(lazy.unpack([LODASH]), { name: 'DeptreeError', message: refused.message })
    assert.deepEqual(lazy.vfs.readdir(`/${LODASH}`), [])
    assert.deepEqual(lazy.vfs.readdir(`/${A}`), ['index.js', 'package.json'])
  })

  it('holds a package unpacked to its package.json as the full tree does', async () => {
    const renamed = await tarball('lodash', '4.17.21', { 'lodash.js': 'lodash' }, { manifest: { name: 'not-lodash' } })
    const served = TARBALLS.map((t) => (t.name === 'lodash' ? { ...renamed, integrity: t.integrity, bytes: renamed.bytes, served: renamed.bytes } : t))
    const locked = lockfile().replace(`resolution: {integrity: ${I.lodash}}`, `resolution: {integrity: ${renamed.integrity}}`)
    stubRegistry(served.map((t) => (t.name === 'lodash' ? { ...t, integrity: renamed.integrity } : t)))
    const refused = await buildResult({ lockfile: locked }).then(() => assert.fail('the full tree is refused'), (error) => error)
    const lazy = await buildResult({ lockfile: locked, lazy: true })
    await assert.rejects(lazy.unpack([LODASH]), { name: 'DeptreeError', message: refused.message })
    assert.match(refused.message, /package\.json is for "not-lodash@4\.17\.21"$/u)
  })

  it('takes lazy only as a boolean, with neither sizeEstimateOnly nor a Vfs, and unpacks the packages the tree installs alone', async () => {
    await assert.rejects(buildResult({ lazy: 'yes' }), /^TypeError: lazy must be a boolean, or left out$/u)
    await assert.rejects(buildResult({ lazy: true, sizeEstimateOnly: true }), /^TypeError: lazy is not taken with sizeEstimateOnly, which fetches no tarball to unpack$/u)
    await assert.rejects(buildResult({ lazy: true, vfs: createVfs({}) }), /^TypeError: vfs is not taken with lazy, whose tree is unpacked a package at a time$/u)
    stubRegistry(TARBALLS)
    const { unpack } = await buildResult({ lazy: true })
    await assert.rejects(unpack(LODASH), /^TypeError: paths must be an iterable of the paths of packages the tree installs$/u)
    await assert.rejects(unpack(['node_modules/my-lodash']), /^TypeError: "node_modules\/my-lodash" is not the path of a package the tree installs$/u)
    await assert.rejects(unpack([1]), /^TypeError: "1" is not the path of a package the tree installs$/u)
    assert.equal((await buildResult()).unpack, undefined)
  })
})

// Each checksum is the one pnpm 10.34.9, 11.28.11, 12.8.1 and 12.18.0 write
// for the setting. Real installs by them link what an extension adds, and
// refuse, frozen, wherever the settings' extensions are not the lockfile's.
describe('buildPnpmTree with package extensions', () => {
  const EXTENDED = 'packageExtensions:\n  e:\n    dependencies:\n      c: 2.0.0\n'
  const CHECKSUM = 'sha256-bM2WVsTo4gGHM9iXkKUcZlw6W9mfbRmsjA6C+XxLXw0='
  const SERVED = Promise.all([tarball('c', '2.0.0'), tarball('e', '1.0.0')])
  const ROOT = JSON.stringify({ name: 'root', dependencies: { e: '1.0.0' } })
  const checksummed = (text, checksum) => text.replace('\nimporters:\n', `\npackageExtensionsChecksum: ${checksum}\n\nimporters:\n`)
  const locked = async ({ given = true } = {}) => {
    const [c, e] = await SERVED
    return small(dep('e'), `${(given ? [c, e] : [e]).map((t) => entry(t)).join('\n')}\n`, given ? '  c@2.0.0: {}\n\n  e@1.0.0:\n    dependencies:\n      c: 2.0.0\n' : '  e@1.0.0: {}\n')
  }
  const extended = async (options) => {
    stubRegistry(await SERVED)
    return buildPnpmTree({ lockfile: checksummed(await locked(), CHECKSUM), manifests: { '.': ROOT }, workspace: EXTENDED, host: HOST, ...options })
  }
  const refuses = (options, pattern) => assert.rejects(extended(options), (error) => error instanceof DeptreeError && pattern.test(error.message))

  it('links a package to what an extension adds to it, as pnpm 10, 11 and 12 do', async () => {
    for (const host of [HOST, HOST_11, HOST_12]) {
      const { vfs } = await extended({ host })
      assert.equal(vfs.readlink('/node_modules/.pnpm/e@1.0.0/node_modules/c'), '../../c@2.0.0/node_modules/c', host.pnpm)
    }
  })

  it('reads them from the package.json\'s `pnpm` field for pnpm 10, and not for pnpm 11', async () => {
    const manifest = JSON.stringify({ ...JSON.parse(ROOT), pnpm: { packageExtensions: { e: { dependencies: { c: '2.0.0' } } } } })
    const { vfs } = await extended({ manifests: { '.': manifest }, workspace: undefined })
    assert.ok(vfs.isSymlink('/node_modules/.pnpm/e@1.0.0/node_modules/c'))
    await refuses({ manifests: { '.': manifest }, workspace: undefined, host: HOST_11 }, /^packageExtensionsChecksum: the lockfile was resolved with package extensions, and the settings have none, which a frozen install refuses$/u)
  })

  it('refuses a lockfile resolved with other extensions, as a frozen install does', async () => {
    const outdated = /^packageExtensionsChecksum: the package extensions in the settings are not those the lockfile was resolved with, which a frozen install refuses$/u
    for (const host of [HOST, HOST_11, HOST_12]) {
      await refuses({ host, workspace: EXTENDED.replace('2.0.0', '^2.0.0') }, outdated)
      await refuses({ host, workspace: `${EXTENDED}  c:\n    peerDependencies:\n      e: '*'\n` }, outdated)
      await refuses({ host, workspace: undefined }, /^packageExtensionsChecksum: the lockfile was resolved with package extensions, and the settings have none, which a frozen install refuses$/u)
      await refuses({ host, lockfile: await locked() }, outdated)
    }
    const { vfs } = await extended({ workspace: `hoist: false\n${EXTENDED}` })
    assert.ok(vfs.isSymlink('/node_modules/.pnpm/e@1.0.0/node_modules/c'), 'whatever else the settings say')
  })

  // pnpm installs it all the same: it reads no package.json of a registry
  // package where it installs from a lockfile.
  it('refuses a snapshot without what an extension adds to its package.json, which pnpm does not', async () => {
    for (const host of [HOST, HOST_11, HOST_12]) {
      await refuses({ host, lockfile: checksummed(await locked({ given: false }), CHECKSUM) }, /^"e@1\.0\.0": package\.json asks for "c", which the lockfile does not give it$/u)
    }
  })

  it('refuses an extension it does not read as every pnpm does', async () => {
    await refuses({ workspace: 'packageExtensions:\n  e:\n    devDependencies:\n      c: 2.0.0\n' }, /^packageExtensions\["e"\]: "devDependencies" is not supported/u)
    await refuses({ workspace: 'packageExtensions:\n  e:\n    dependencies:\n      c: 2\n' }, /^packageExtensions\["e"\]\.dependencies\["c"\]: expected a string, found 2$/u)
    await refuses({ workspace: 'packageExtensions:\n  e@:\n    dependencies:\n      c: 2.0.0\n', host: HOST_12 }, /^packageExtensions\["e@"\]: pnpm 12 fails on the range "", or may read it otherwise than npm's semver, which is not supported$/u)
    await refuses({ workspace: 'packageExtensions: [e]\n' }, /^pnpm-workspace\.yaml: packageExtensions: expected a mapping, found a list$/u)
  })

  // As pnpm 10.34.9 resolves valibot, whose typescript is an optional peer,
  // with typescript added to its dependencies, and ajv-formats, which has
  // ajv as both itself: with neither. pnpm 11.28.11 and 12.18.0 keep both.
  describe('of a dependency the package.json has as an optional peer too', () => {
    const PEER = { peerDependencies: { c: '^2.0.0' }, peerDependenciesMeta: { c: { optional: true } } }
    const FIELDS = '    peerDependencies:\n      c: ^2.0.0\n    peerDependenciesMeta:\n      c:\n        optional: true\n'
    const without = async (manifest, { fields = FIELDS, auto = true, ...options } = {}) => {
      const a = await tarball('a', '1.0.0', {}, { manifest })
      stubRegistry([a])
      const bare = small(dep('a'), `${entry(a, fields)}\n`, '  a@1.0.0: {}\n').replace('autoInstallPeers: true', `autoInstallPeers: ${auto}`)
      return buildPnpmTree({ lockfile: bare, manifests: { '.': JSON.stringify({ name: 'root', dependencies: { a: '1.0.0' } }) }, workspace: `autoInstallPeers: ${auto}\n`, host: HOST, ...options })
    }
    const asks = /^DeptreeError: "a@1\.0\.0": package\.json asks for "c", which the lockfile does not give it$/u
    const BOTH = { dependencies: { c: '^2.0.0' }, ...PEER }

    it('takes a snapshot without it where pnpm drops it for the peer, installing peers by itself', async () => {
      for (const pnpm of ['10.33.4', '11.27.1']) {
        assert.equal((await without(BOTH, { host: { ...HOST, pnpm } })).stats.installed, 1, pnpm)
        await assert.rejects(without(BOTH, { host: { ...HOST, pnpm }, auto: false }), asks, pnpm)
      }
    })

    // By pnpm's changelog: 11.28.0 and 12.7.0 keep it, and 11.28.6 and 12.14.0
    // fix the graphs in which neither the dependency nor the peer was left.
    it('takes one where pnpm keeps it but not in every graph, and none from 11.28.6 and 12.14.0', async () => {
      for (const pnpm of ['11.28.0', '11.28.5', '12.8.1', '12.13.0']) {
        for (const auto of [true, false]) assert.equal((await without(BOTH, { host: { ...HOST, pnpm }, auto })).stats.installed, 1, pnpm)
      }
      for (const pnpm of ['11.28.6', '11.28.11', '12.14.0', '12.18.0']) await assert.rejects(without(BOTH, { host: { ...HOST, pnpm } }), asks, pnpm)
    })

    it('takes none without it where the peer is not optional or is in peerDependenciesMeta alone', async () => {
      const required = '    peerDependencies:\n      c: ^2.0.0\n'
      await assert.rejects(without({ dependencies: { c: '^2.0.0' }, peerDependencies: { c: '^2.0.0' } }, { fields: required }), asks)
      await assert.rejects(without({ dependencies: { c: '^2.0.0' }, peerDependenciesMeta: PEER.peerDependenciesMeta }, { fields: '' }), asks)
    })

    // As pnpm 10.34.10, 11.29.1 and 12.31.0 write of sqlite-vec@0.1.6, one of whose optional dependencies was never published.
    it('takes a snapshot without an optional dependency, which pnpm leaves out where it cannot resolve it', async () => {
      for (const host of [HOST, { ...HOST, pnpm: '11.29.1' }, { ...HOST, pnpm: '12.31.0' }]) {
        for (const manifest of [{ optionalDependencies: { c: '^2.0.0' } }, { dependencies: { c: '^2.0.0' }, optionalDependencies: { c: '^2.0.0' } }]) {
          assert.equal((await without(manifest, { fields: '', host })).stats.installed, 1, host.pnpm)
        }
      }
    })

    it('takes one where an extension adds the dependency, or the peer', async () => {
      const added = (workspace, checksum) => async (manifest, options) => {
        const a = await tarball('a', '1.0.0', {}, { manifest })
        stubRegistry([a])
        const bare = checksummed(small(dep('a'), `${entry(a, FIELDS)}\n`, '  a@1.0.0: {}\n'), checksum)
        return buildPnpmTree({ lockfile: bare, manifests: { '.': JSON.stringify({ name: 'root', dependencies: { a: '1.0.0' } }) }, workspace, host: HOST, ...options })
      }
      const dependency = added('packageExtensions:\n  a:\n    dependencies:\n      c: 2.0.0\n', 'sha256-qXzcen5HMqr57Ivv8Z9nLwmjo7meFor5ZmZQ+WvHlho=')
      assert.equal((await dependency(PEER)).stats.installed, 1)
      await assert.rejects(dependency(PEER, { host: { ...HOST, pnpm: '11.28.11' } }), asks)
      await assert.rejects(dependency({}), asks, 'no peer of the package.json\'s, as the lockfile says it has')
      const peer = added('packageExtensions:\n  a:\n    peerDependencies:\n      c: ^2.0.0\n    peerDependenciesMeta:\n      c:\n        optional: true\n', 'sha256-bivUUABQUXAHLyybvia8VKCTGdkkXgQkM9K+ims3zZI=')
      assert.equal((await peer({ dependencies: { c: '^2.0.0' } })).stats.installed, 1)
      await assert.rejects(peer({ dependencies: { c: '^2.0.0' } }, { host: { ...HOST, pnpm: '11.28.11' } }), asks)
    })
  })
})
