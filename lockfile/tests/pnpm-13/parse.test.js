import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { LockfileError, parsePnpmLockfile } from '../../pnpm.js'

// A small lockfile of 13.0: a package of two sets of peers, `t`, one in
// each of two projects, beside a package of none and a patched one; then
// one edit at a time, each read as pnpm 12.23 and later read it, or
// refused with a message that says where and why.

const I = 'sha512-z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg/SpIdNs6c5H0NE8XYXysP+DGNKHfuwvY7kxvUdBeoGlODJ6+SfaPg=='
const P = '25beca4d543c6a7ba195f72529648450abd9451553893a0dfa5a5fda314bf342'

// pnpm 12.23 and later record these in every lockfile of 13.0.
const RESOLUTION = { autoDedupe: false, dedupeInjectedDeps: true, dedupePeerDependents: true, linkWorkspacePackages: false }

const base = () => ({
  lockfileVersion: '13.0',
  settings: { ...RESOLUTION, autoInstallPeers: true, catalogs: { default: { r: '18.0.0' } }, patchedDependencies: { 'd@1.0.0': P } },
  projects: {
    '.': {},
    'p/a': { dependencies: { d: '1.0.0', r: '17.0.0', t: '1.0.0' } },
    'p/b': { dependencies: { r: 'catalog:', t: { specifier: '^1.0.0', version: '1.0.0' } } },
  },
  packages: {
    'd@1.0.0': { integrity: I },
    'r@17.0.0': { integrity: I },
    'r@18.0.0': { integrity: I },
    't@1.0.0': {
      integrity: I,
      peerDependencies: { r: '*' },
      dependencies: { d: '1.0.0' },
      snapshots: [{ peerDependencies: { r: { version: '17.0.0' } } }, { peerDependencies: { r: { version: '18.0.0' } } }],
    },
  },
})

const write = (doc) => `${JSON.stringify(doc, null, '\t')}\n`
const read = async (doc) => (await parsePnpmLockfile(write(doc))).lockfile
const edit = (change) => {
  const doc = base()
  change(doc)
  return doc
}
const plain = (value) => structuredClone(value)

async function refuses(change, message, where) {
  await assert.rejects(read(edit(change)), (error) => {
    assert.ok(error instanceof LockfileError, error.stack)
    assert.equal(error.where, where)
    assert.equal(error.message, `${where}: ${message}`)
    return true
  })
}

describe('a lockfile of 13.0', () => {
  it('reads to the snapshots pnpm installs, keyed with their peers', async () => {
    const lock = await read(base())
    assert.equal(lock.lockfileVersion, '13.0')
    assert.deepEqual(Object.keys(lock.packages), [`d@1.0.0(patch_hash=${P})`, 'r@17.0.0', 'r@18.0.0', 't@1.0.0(r@17.0.0)', 't@1.0.0(r@18.0.0)'])
    assert.deepEqual(plain(lock.packages['t@1.0.0(r@17.0.0)'].dependencies), { d: `d@1.0.0(patch_hash=${P})`, r: 'r@17.0.0' })
    assert.deepEqual(plain(lock.importers['p/a'].dependencies), { d: `d@1.0.0(patch_hash=${P})`, r: 'r@17.0.0', t: 't@1.0.0(r@17.0.0)' })
    assert.deepEqual(plain(lock.importers['p/b'].dependencies), { r: 'r@18.0.0', t: 't@1.0.0(r@18.0.0)' })
    assert.deepEqual(plain(lock.importers['p/b'].specifiers), { r: 'catalog:', t: '^1.0.0' })
    assert.deepEqual(plain(lock.catalogs), { default: { r: { specifier: '18.0.0', version: '18.0.0' } } })
    assert.deepEqual(plain(lock.patchedDependencies), { 'd@1.0.0': { hash: P, path: undefined } })
    assert.equal(lock.packages['t@1.0.0(r@17.0.0)'].peerDependencies.r, '*')
    assert.equal(lock.packages['t@1.0.0(r@17.0.0)'].deprecated, undefined)
  })

  it('the first snapshot where nothing tells them apart', async () => {
    assert.equal((await read(edit((doc) => (doc.projects['p/c'] = { dependencies: { t: '1.0.0' } })))).importers['p/c'].dependencies.t, 't@1.0.0(r@17.0.0)')
  })

  it('a peer under dedupePeers by name and version', async () => {
    const deduped = edit((doc) => {
      doc.settings.dedupePeers = true
      doc.packages['u@1.0.0'] = { integrity: I, peerDependencies: { t: { specifier: '*', version: '1.0.0' } } }
      doc.projects['p/a'].dependencies.u = '1.0.0'
    })
    assert.ok('u@1.0.0(t@1.0.0)' in (await read(deduped)).packages)
  })
})

describe('a lockfile of 13.0 is held to what pnpm writes', () => {
  it('in JSON, as pnpm reads it, a key given twice refused', async () => {
    const text = write(base())
    await assert.rejects(parsePnpmLockfile(text.replace('"settings"', '"lockfileVersion": "13.0",\n\t"settings"')), { name: 'YamlError', message: 'a key given twice in one mapping, which pnpm reads as its last' })
    await assert.rejects(parsePnpmLockfile(text.replace('"autoInstallPeers": true', '"autoInstallPeers": "\\u003a"')), { name: 'YamlError', message: 'an escape pnpm does not write at line 8' })
    await assert.rejects(parsePnpmLockfile(text.replace('{\n', '{\n,')), { name: 'YamlError', message: /^not JSON: .* at line 2$/u })
    await assert.rejects(parsePnpmLockfile(`${text}x`), { name: 'YamlError', message: `not JSON: Unexpected non-whitespace character after JSON at line ${text.split('\n').length}` })
    // A comma after the last entry, as pnpm writes one.
    assert.deepEqual(plain((await parsePnpmLockfile(text.replace('"autoInstallPeers": true,', '"autoInstallPeers": true,\n\t\t"dedupePeers": false,'))).lockfile.settings), { ...RESOLUTION, autoInstallPeers: true, dedupePeers: false })
  })

  it('of 13.0 in JSON alone, and the env document in YAML', async () => {
    await assert.rejects(parsePnpmLockfile("lockfileVersion: '13.0'\n"), { message: 'lockfileVersion: unsupported version: expected "9.0", found the string "13.0", as a lockfile of 13.0 is written in JSON' })
    await refuses((doc) => (doc.lockfileVersion = '9.0'), 'unsupported version: expected "13.0", found the string "9.0", as pnpm writes a lockfile in JSON of 13.0 alone', 'lockfileVersion')
    await assert.rejects(parsePnpmLockfile(`---\n${write(base())}---\n${write(base())}`), { message: 'expected the env document in YAML, as pnpm 12 writes it, found one in JSON, which pnpm writes from pnpm 14' })
    // pnpm's current lockfile of one of 13.0 is v9's shape under 13.0, in YAML.
    await assert.rejects(parsePnpmLockfile(write(base()), { current: true }), { message: 'expected YAML, in which pnpm keeps its current lockfile' })
  })

  it('of the latest variant alone, of pnpm 12.23 and later', async () => {
    await refuses((doc) => delete doc.settings.autoDedupe, 'expected it, as pnpm records it from 12.23: an earlier variant of the format is not read', 'settings.autoDedupe')
    await refuses((doc) => (doc.packages['d@1.0.0'].specifiers = {}), 'unsupported field "specifiers"', 'packages["d@1.0.0"]')
    await refuses((doc) => (doc.projects['p/a'].dependenciesMeta = {}), 'unsupported field "dependenciesMeta"', 'projects["p/a"]')
    assert.equal((await read(edit((doc) => (doc.settings.linkWorkspacePackages = 'deep')))).settings.linkWorkspacePackages, 'deep')
  })

  it('a directory\'s declarations in its maps, and an injected dependency', async () => {
    const directory = (dependencies) => (doc) => {
      doc.projects['.'] = { dependencies: { e: { specifier: 'file:e', injected: true } } }
      doc.packages['e@file:e'] = dependencies === undefined ? {} : { dependencies }
    }
    const e = async (change) => (await read(edit(change))).packages['e@file:e']
    assert.deepEqual(plain((await e(directory({ d: '1.0.0', r: { specifier: '^17.0.0', version: '17.0.0' } }))).specifiers), { dependencies: { d: '1.0.0', r: '^17.0.0' }, optionalDependencies: {}, injected: [] })
    assert.deepEqual(plain((await e(directory({ d: '1.0.0' }))).dependencies), { d: `d@1.0.0(patch_hash=${P})` })
    assert.deepEqual(plain((await e(directory(undefined))).specifiers), { dependencies: {}, optionalDependencies: {}, injected: [] })
    assert.equal((await e(directory({}))).specifiers, undefined)
    assert.equal((await e(directory({ d: { version: '1.0.0' } }))).specifiers, undefined)
    assert.deepEqual(plain((await e(directory({ w: { specifier: 'workspace:*', injected: true }, d: '1.0.0' }))).specifiers.injected), ['w'])
    await refuses(directory({ d: { specifier: '1.0.0', version: '1.0.0' } }), 'expected the specifier alone, as pnpm writes one that is its reference too', 'packages["e@file:e"].dependencies.d')
    await refuses(directory({ d: { version: '1.0.0', injected: true } }), 'injected in a directory whose declarations are not recorded', 'packages["e@file:e"].dependencies.d')
    assert.deepEqual(plain((await read(edit(directory({})))).importers['.'].dependenciesMeta), { e: { injected: true, node: undefined } })
  })

  it('a dependency whose version follows from its specifier as the specifier alone', async () => {
    await refuses((doc) => (doc.projects['p/a'].dependencies.d = { specifier: '1.0.0', version: '1.0.0' }), 'expected the specifier alone, as pnpm writes a dependency whose version follows from it', 'projects["p/a"].dependencies.d')
    await refuses((doc) => (doc.projects['p/a'].dependencies.d = '^1.0.0'), 'no version follows from "^1.0.0"', 'projects["p/a"].dependencies.d')
    await refuses((doc) => (doc.settings.catalogs.default.r = 'latest'), 'no version follows from "latest"', 'settings.catalogs.default.r')
    await refuses((doc) => (doc.projects['p/a'].dependencies.d = 'catalog:other'), 'no version follows from "catalog:other"', 'projects["p/a"].dependencies.d')
    await refuses((doc) => (doc.settings.catalogs.default.r = { specifier: '18.0.0', version: '18.0.0' }), 'expected the specifier alone, as pnpm writes an entry whose version follows from it', 'settings.catalogs.default.r')
  })

  it('a project\'s name where a workspace: dependency links to it, and nowhere else', async () => {
    const linked = (doc) => {
      doc.projects['p/a'].dependencies.w = { specifier: 'workspace:*', version: 'link:../b' }
    }
    await refuses(linked, 'expected the name "w", which a workspace: dependency links it by', 'projects["p/b"].name')
    const named = edit((doc) => {
      doc.projects['p/a'].dependencies.w = 'workspace:*'
      doc.projects['p/b'].name = 'w'
    })
    assert.equal((await read(named)).importers['p/a'].dependencies.w, 'link:p/b')
    await refuses((doc) => (doc.projects['p/b'].name = 'w'), 'no workspace: dependency links to it by this name', 'projects["p/b"].name')
  })

  it('references with no peers in them', async () => {
    await refuses((doc) => (doc.packages['t@1.0.0'].dependencies.d = '1.0.0(x@1.0.0)'), '"1.0.0(x@1.0.0)" carries a peer or patch group, which no reference does in lockfileVersion 13.0', 'packages["t@1.0.0"].dependencies.d')
    await refuses((doc) => (doc.projects['p/a'].dependencies.t = { specifier: '1.0.0', version: '1.0.0(r@17.0.0)' }), '"1.0.0(r@17.0.0)" carries a peer or patch group, which no reference does in lockfileVersion 13.0', 'projects["p/a"].dependencies.t.version')
  })

  it('what every snapshot shares, once, on the package', async () => {
    const t = (doc) => doc.packages['t@1.0.0']
    await refuses((doc) => (t(doc).snapshots = [t(doc).snapshots[0]]), 'expected more than one snapshot, as pnpm writes a package of one with none listed', 'packages["t@1.0.0"].snapshots')
    await refuses((doc) => (t(doc).snapshots[0].dependencies = { d: '1.0.0' }), '"d" is on the package already', 'packages["t@1.0.0"].snapshots[0].dependencies.d')
    await refuses((doc) => {
      delete t(doc).dependencies
      for (const snapshot of t(doc).snapshots) snapshot.dependencies = { d: '1.0.0' }
    }, 'every snapshot has "d" alike, which pnpm writes once, on the package', 'packages["t@1.0.0"].snapshots[0].dependencies')
    await refuses((doc) => {
      for (const snapshot of t(doc).snapshots) snapshot.optional = true
    }, 'every snapshot is optional, which pnpm writes once, on the package', 'packages["t@1.0.0"].snapshots')
  })

  it('a resolution as pnpm splits it', async () => {
    const d = (doc) => doc.packages['d@1.0.0']
    await refuses((doc) => (doc.packages['d@1.0.0'] = { resolution: { integrity: I } }), 'expected the integrity alone, as pnpm writes a registry package\'s resolution', 'packages["d@1.0.0"].resolution')
    await refuses((doc) => (d(doc).resolution = { tarball: 'https://example.com/d.tgz', integrity: I }), 'expected the integrity beside the resolution, as pnpm writes it', 'packages["d@1.0.0"].resolution.integrity')
    await refuses((doc) => (doc.packages['d@1.0.0'] = {}), 'records no resolution, and its key is no directory\'s', 'packages["d@1.0.0"]')
    await refuses((doc) => (d(doc).resolution = null), 'expected a mapping, found null', 'packages["d@1.0.0"].resolution')
    await refuses((doc) => (d(doc).deprecated = 'no'), 'pnpm writes no deprecation in lockfileVersion 13.0', 'packages["d@1.0.0"].deprecated')
    await refuses((doc) => (d(doc).integrity = 'sha1-x'), '"sha1-x" is not a sha1, sha256, sha384 or sha512 integrity', 'packages["d@1.0.0"].integrity')
  })

  it('a peer as its range alone where nothing more is said of it', async () => {
    await refuses((doc) => (doc.packages['t@1.0.0'].peerDependencies.r = { specifier: '*' }), 'expected the range alone, as pnpm writes a peer it says nothing more of', 'packages["t@1.0.0"].peerDependencies.r')
    await refuses((doc) => (doc.packages['t@1.0.0'].snapshots[0].peerDependencies.r.below = false), 'expected true, found the boolean false', 'packages["t@1.0.0"].snapshots[0].peerDependencies.r.below')
  })

  it('settings and versions read before the keys are built from them', async () => {
    await refuses((doc) => (doc.settings.peersSuffixMaxLength = {}), 'expected a non-negative integer, found a mapping', 'settings.peersSuffixMaxLength')
    await refuses((doc) => (doc.settings.patchedDependencies['d@1.0.0'] = {}), 'expected a string, found nothing', 'settings.patchedDependencies["d@1.0.0"].hash')
    await refuses((doc) => (doc.packages['d@1.0.0'].version = {}), 'expected a string, found a mapping', 'packages["d@1.0.0"].version')
  })

  it('refused where the v9 document it reads as is, at the entry of the package', async () => {
    await refuses((doc) => (doc.packages['t@1.0.0'].dependencies.d = '2.0.0'), '"2.0.0" leads to "d@2.0.0", which is not in snapshots', 'packages["t@1.0.0"]')
    await refuses((doc) => (doc.settings.patchedDependencies['x@1.0.0'] = P), 'patches no package in the lockfile, which pnpm refuses to install with', 'settings.patchedDependencies["x@1.0.0"]')
    await refuses((doc) => (doc.packages['x@1.0.0'] = { integrity: I }), 'no importer depends on it, directly or not', 'packages["x@1.0.0"]')
  })
})
