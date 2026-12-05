import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { parsePnpmLockfile } from '../../pnpm.js'
import { FIXTURES } from './fixtures.js'

// Real lockfiles of 13.0, each beside what pnpm read it as: the current
// lockfile it keeps in node_modules/.pnpm after a frozen install from it
// alone, in v9's shape, under 13.0, which is what pnpm installs from. Each
// is read to what that is read to, with `current`.
// The lockfiles: scripts/record-pnpm-13.js's, of peers in every way the
// format records them, by the latest pnpm, and
// scripts/record-pnpm.js's, `pnpm-13` and those after it, of the workspace
// the v9 fixtures are of, its config dependency and pinned pnpm, the
// small project its pnpmfile and package extension rewrite, and the
// project of directories with parentheses in their paths.

const lockfileOf = (name) => FIXTURES[name].lockfile

const plain = (value) => structuredClone(value)

describe('a lockfile of 13.0 reads to what pnpm reads it as', () => {
  for (const [name, { lockfile, read }] of Object.entries(FIXTURES)) {
    it(name, async () => {
      const ours = plain((await parsePnpmLockfile(lockfile)).lockfile)
      const theirs = plain((await parsePnpmLockfile(read, { current: true })).lockfile)
      assert.equal(ours.lockfileVersion, '13.0')
      // A lockfile of 13.0 keeps no deprecation, which pnpm read anew where
      // it resolved before.
      for (const pkg of Object.values(theirs.packages)) pkg.deprecated = undefined
      assert.deepEqual(ours, theirs)
    })
  }
})

describe('the workspace of the v9 fixtures, as pnpm 12 writes it in 13.0', async () => {
  const lock = (await parsePnpmLockfile(lockfileOf('pnpm-13'))).lockfile
  const v9 = (await parsePnpmLockfile(readFileSync(new URL('../fixtures/pnpm-12.yaml', import.meta.url), 'utf8'))).lockfile

  it('asks for the same, of the same importers', () => {
    assert.deepEqual(Object.keys(lock.importers), Object.keys(v9.importers))
    for (const id of Object.keys(v9.importers)) assert.deepEqual(plain(lock.importers[id].specifiers), plain(v9.importers[id].specifiers), id)
    assert.deepEqual(plain(lock.importers['.'].dependenciesMeta), plain(v9.importers['.'].dependenciesMeta))
  })

  it('records the settings v9 has as sections of their own, and the resolution settings', () => {
    assert.deepEqual(plain(lock.settings), { ...plain(v9.settings), autoDedupe: false, dedupeInjectedDeps: true, dedupePeerDependents: true, linkWorkspacePackages: false })
    assert.deepEqual(plain(lock.catalogs), plain(v9.catalogs))
    assert.deepEqual(plain(lock.overrides), plain(v9.overrides))
    assert.deepEqual(plain(lock.patchedDependencies), plain(v9.patchedDependencies))
  })

  it('records what a directory declares', () => {
    assert.deepEqual(plain(lock.packages['local-dir@file:local-dir'].specifiers), { dependencies: { 'is-number': '^7.0.0' }, optionalDependencies: {}, injected: [] })
    assert.deepEqual(plain(lock.packages['ws-a@file:packages/ws-a(react@18.2.0)'].specifiers.dependencies), { 'is-number': '7.0.0', 'ws-b': 'workspace:*' })
    assert.equal(v9.packages['local-dir@file:local-dir'].specifiers, undefined)
  })

  it('leads with the env document in v9, where there is one', async () => {
    const { env, lockfile } = await parsePnpmLockfile(lockfileOf('pnpm-13-env'))
    assert.equal(env.lockfileVersion, '9.0')
    assert.deepEqual(Object.keys(env.importers['.'].packageManagerDependencies), ['pnpm'])
    assert.equal(lockfile.lockfileVersion, '13.0')
  })

  it('the small project, with its checksums, ignored optional dependencies and publish times', async () => {
    const hooks = (await parsePnpmLockfile(lockfileOf('pnpm-13-hooks'))).lockfile
    assert.match(hooks.packageExtensionsChecksum, /^sha256-/u)
    assert.match(hooks.pnpmfileChecksum, /^sha256-/u)
    assert.deepEqual(plain(hooks.ignoredOptionalDependencies), ['fsevents', '@esbuild/*'])
    assert.deepEqual(Object.keys(hooks.time).sort(), ['is-odd@3.0.1', 'mkdirp@1.0.4', 'react-dom@18.2.0', 'react@18.2.0'])
    assert.equal(hooks.settings.peersSuffixMaxLength, 0)
  })
})

describe('directories with parentheses in their paths, as pnpm 12.25.1 writes them in 13.0 and v9', () => {
  it('read to the same keys and graph, those whose paths end in `(` or `)` keyed with a `/` after them', async () => {
    const v13 = plain((await parsePnpmLockfile(lockfileOf('pnpm-13-parentheses'))).lockfile)
    const v9 = plain((await parsePnpmLockfile(readFileSync(new URL('../fixtures/pnpm-12-parentheses.yaml', import.meta.url), 'utf8'))).lockfile)
    assert.deepEqual(v13.importers, v9.importers)
    for (const pkg of Object.values(v13.packages)) pkg.specifiers = undefined
    assert.deepEqual(v13.packages, v9.packages)
    assert.ok('tail@file:c/t(2)/' in v13.packages)
  })
})
