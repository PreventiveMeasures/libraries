import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { buildPnpmTree } from '../pnpm.js'
import { HOST, stubRegistry, tarball } from './registry.js'

// A workspace of two projects, each with its own `c`, and `a`, a peer of
// which is `c`, so `a` has a snapshot for each; written as pnpm 12 writes
// it in v9 and in 13.0, which build the one tree. Then what is refused.

const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })

const TARBALLS = await Promise.all([
  tarball('a', '1.0.0', { 'index.js': 'a' }, { manifest: { peerDependencies: { c: '^2.0.0' }, dependencies: { b: '1.0.0' } } }),
  tarball('b', '1.0.0'),
  tarball('c', '2.0.0'),
  tarball('c', '2.1.0'),
])
const [A, B, C20, C21] = TARBALLS.map((t) => t.integrity)
const HOST_12 = { ...HOST, pnpm: '12.25.1' }

const V9 = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .: {}

  p/x:
    dependencies:
      a:
        specifier: 1.0.0
        version: 1.0.0(c@2.0.0)
      c:
        specifier: 2.0.0
        version: 2.0.0

  p/y:
    dependencies:
      a:
        specifier: 1.0.0
        version: 1.0.0(c@2.1.0)
      c:
        specifier: 2.1.0
        version: 2.1.0

packages:

  a@1.0.0:
    resolution: {integrity: ${A}}
    peerDependencies:
      c: ^2.0.0

  b@1.0.0:
    resolution: {integrity: ${B}}

  c@2.0.0:
    resolution: {integrity: ${C20}}

  c@2.1.0:
    resolution: {integrity: ${C21}}

snapshots:

  a@1.0.0(c@2.0.0):
    dependencies:
      b: 1.0.0
      c: 2.0.0

  a@1.0.0(c@2.1.0):
    dependencies:
      b: 1.0.0
      c: 2.1.0

  b@1.0.0: {}

  c@2.0.0: {}

  c@2.1.0: {}
`

// In 13.0's shape; lockfile's fixtures hold the text as pnpm writes it.
const V13 = `${JSON.stringify({
  lockfileVersion: '13.0',
  settings: { autoDedupe: false, autoInstallPeers: true, dedupeInjectedDeps: true, dedupePeerDependents: true, excludeLinksFromLockfile: false, linkWorkspacePackages: false },
  projects: { '.': {}, 'p/x': { dependencies: { a: '1.0.0', c: '2.0.0' } }, 'p/y': { dependencies: { a: '1.0.0', c: '2.1.0' } } },
  packages: {
    'a@1.0.0': { integrity: A, peerDependencies: { c: '^2.0.0' }, dependencies: { b: '1.0.0' }, snapshots: [{ peerDependencies: { c: { version: '2.0.0' } } }, { peerDependencies: { c: { version: '2.1.0' } } }] },
    'b@1.0.0': { integrity: B },
    'c@2.0.0': { integrity: C20 },
    'c@2.1.0': { integrity: C21 },
  },
}, null, '\t')}\n`

const project = (name, c) => JSON.stringify({ name, version: '1.0.0', dependencies: { a: '1.0.0', c } })
const MANIFESTS = { '.': JSON.stringify({ name: 'root', private: true }), 'p/x': project('x', '2.0.0'), 'p/y': project('y', '2.1.0') }
const WORKSPACE = 'packages:\n  - p/*\n'
const FORMAT_13 = `${WORKSPACE}lockfile:\n  format: v13\n`

const build = (lockfile, { host = HOST_12, workspace = WORKSPACE, manifests = MANIFESTS } = {}) => {
  stubRegistry(TARBALLS)
  return buildPnpmTree({ lockfile, manifests, workspace, host })
}

// Each path, with a link's target.
const listing = (vfs) => [...vfs.walk('/')].map(({ path, type }) => (type === 'symlink' ? `${path} -> ${vfs.readlink(path)}` : `${path} ${type}`)).toSorted()

describe('a lockfile of 13.0', () => {
  it('builds the tree its v9 equivalent does', async () => {
    const { vfs, stats } = await build(V13)
    assert.deepEqual(listing(vfs), listing((await build(V9)).vfs))
    assert.deepEqual(vfs.readdir('/node_modules/.pnpm').filter((name) => name.startsWith('a@')), ['a@1.0.0_c@2.0.0', 'a@1.0.0_c@2.1.0'])
    assert.equal(vfs.readlink('/p/y/node_modules/a'), '../../../node_modules/.pnpm/a@1.0.0_c@2.1.0/node_modules/a')
    assert.equal(stats.snapshots, 5)
  })

  it('with lockfile.format set, which leaves the tree as it is', async () => {
    const v9 = listing((await build(V9)).vfs)
    assert.deepEqual(listing((await build(V13, { workspace: FORMAT_13 })).vfs), v9)
    // Before 12.23, a lockfile of either format whatever the setting says.
    assert.deepEqual(listing((await build(V9, { workspace: FORMAT_13, host: { ...HOST, pnpm: '12.22.0' } })).vfs), v9)
  })

  it('held to the resolution settings it records, from 12.23 with lockfile.format v13', async () => {
    await assert.rejects(build(V9, { workspace: FORMAT_13 }), { message: 'settings.autoDedupe: autoDedupe is unrecorded in the lockfile and false in the settings, with lockfile.format v13, which a frozen install refuses' })
    await assert.rejects(build(V13, { workspace: `${FORMAT_13}dedupePeerDependents: false\n` }), { message: 'settings.dedupePeerDependents: dedupePeerDependents is true in the lockfile and false in the settings, with lockfile.format v13, which a frozen install refuses' })
    await assert.rejects(build(V13, { workspace: `${FORMAT_13}linkWorkspacePackages: deep\n` }), { message: 'settings.linkWorkspacePackages: linkWorkspacePackages is false in the lockfile and "deep" in the settings, with lockfile.format v13, which a frozen install refuses' })
    await build(V13, { workspace: `${WORKSPACE}dedupePeerDependents: false\n` })
  })

  it('held to addMissingPeerTypes, off, from 12.12, as pnpm 13 records it on', async () => {
    const added = V9.replace('excludeLinksFromLockfile: false\n', '$&  addMissingPeerTypes: true\n')
    await assert.rejects(build(added), { message: 'settings.addMissingPeerTypes: addMissingPeerTypes is true in the lockfile, which a frozen install refuses' })
    assert.deepEqual(listing((await build(added, { host: { ...HOST, pnpm: '12.11.0' } })).vfs), listing((await build(V9)).vfs))
  })

  it('as pnpm 12.23.0 and later read it alone', async () => {
    for (const [pnpm, reads] of [['12.22.0', 'reads its earlier variant'], ['12.19.0', 'reads its earlier variant'], ['12.18.0', 'does not read one'], ['11.28.2', 'does not read one']]) {
      await assert.rejects(build(V13, { host: { ...HOST, pnpm } }), { name: 'DeptreeError', message: `lockfileVersion: a lockfile of 13.0 is read as pnpm 12.23.0 and later write and read it, and pnpm "${pnpm}" ${reads}` })
    }
    await build(V13, { host: { ...HOST, pnpm: '12.23.0' } })
  })

  it('refuses lockfile.format before pnpm 12.19.0', async () => {
    await assert.rejects(build(V9, { host: { ...HOST, pnpm: '12.18.0' }, workspace: `${WORKSPACE}lockfile:\n  format: v9\n` }), { message: 'pnpm-workspace.yaml: lockfile.format: pnpm "12.18.0" fails on it, which pnpm has from 12.19.0' })
  })

  it('refuses a directory whose package.json it records', async () => {
    const doc = JSON.parse(V13)
    doc.projects['.'] = { dependencies: { d: 'file:d' } }
    doc.packages['d@file:d'] = {}
    const recorded = JSON.stringify(doc)
    const manifests = { ...MANIFESTS, '.': JSON.stringify({ name: 'root', private: true, dependencies: { d: 'file:d' } }) }
    await assert.rejects(build(recorded, { manifests }), { message: '"d@file:d": a directory whose package.json the lockfile records is not supported: pnpm holds a frozen install to it by a check of its own, which is not built here' })
  })
})
