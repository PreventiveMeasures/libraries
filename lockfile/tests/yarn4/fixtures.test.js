import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parseYarn4Lockfile } from '../../yarn4.js'
import { semver } from '../yarn1/semver.js'
import { FIXTURES } from './fixtures.js'

// The baseline: real lockfiles, unedited, as yarn 4 wrote them for public
// projects at the commits scripts/record-yarn4.js names: corepack's by
// yarn 4.18.0, version 10, and clipanion's by yarn 4.4.1, version 8. Its
// header says what is in them.

const read = (name, options) => parseYarn4Lockfile(FIXTURES[name].lock, options ?? { semver })
const plain = (value) => structuredClone(value)
const unique = (lock) => [...new Set(Object.values(lock.packages))]

// Every dependency of every entry leads to a key, of the name it is asked for by.
function checkGraph(lock) {
  for (const pkg of unique(lock)) {
    for (const [name, target] of Object.entries(pkg.dependencies)) {
      assert.ok(target in lock.packages, `${pkg.resolution}: ${name}`)
      assert.equal(target.slice(0, target.indexOf('@', 1)), name)
    }
  }
}

describe('corepack, as yarn 4.18.0 writes it', () => {
  const lock = read('corepack')
  const { packages } = lock

  it('version 10, of cache key 10c0, and its one workspace, the root', () => {
    assert.deepEqual([lock.version, lock.cacheKey, plain(lock.workspaces)], [10, '10c0', { '.': 'corepack@workspace:.' }])
    const root = packages['corepack@workspace:.']
    assert.deepEqual([root.name, root.version, root.linkType, root.languageName, root.checksum], ['corepack', '0.0.0-use.local', 'soft', 'unknown', undefined])
    assert.deepEqual(plain(root.source), { type: 'workspace', directory: '.' })
  })

  it('every entry, once by each of its keys', () => {
    assert.equal(Object.keys(packages).length, 426)
    assert.equal(unique(lock).length, 355)
    assert.ok(unique(lock).every((pkg) => pkg.descriptors.every((descriptor) => packages[descriptor] === pkg)))
    checkGraph(lock)
  })

  it('a registry package, its checksum after the cache key, and another version of it yarn has not deduplicated', () => {
    assert.equal(packages['acorn@npm:^8.16.0'].resolution, 'acorn@npm:8.17.0')
    const acorn = packages['acorn@npm:^8.15.0']
    assert.deepEqual([acorn.resolution, acorn.version, plain(acorn.source), plain(acorn.bin)], ['acorn@npm:8.16.0', '8.16.0', { type: 'npm', version: '8.16.0', archiveUrl: undefined }, { acorn: 'bin/acorn' }])
    assert.match(acorn.checksum, /^10c0\/[\da-f]{128}$/u)
  })

  it('typescript, which yarn\'s compat plugin patches wherever it is asked for', () => {
    const target = packages['corepack@workspace:.'].dependencies.typescript
    assert.equal(target, 'typescript@patch:typescript@npm%3A^5.7.3#optional!builtin<compat/typescript>')
    const { source, version } = packages[target]
    assert.deepEqual(plain(source), {
      type: 'patch', inner: { type: 'npm', version: '5.9.3', archiveUrl: undefined }, source: 'typescript@npm:5.9.3', patches: ['optional!builtin<compat/typescript>'], version: '5.9.3', hash: '5786d5', parent: undefined,
    })
    assert.equal(version, '5.9.3')
    assert.equal(packages['typescript@npm:^5.7.3'].resolution, 'typescript@npm:5.9.3')
  })

  it('a patch of the project\'s own', () => {
    const { source } = packages[packages['corepack@workspace:.'].dependencies.clipanion]
    assert.deepEqual([source.source, source.patches, source.hash], ['clipanion@npm:3.2.1', ['~/.yarn/patches/clipanion-npm-3.2.1-fc9187f56c.patch'], '687f75'])
  })

  it('platform packages and their conditions, a dependency built, peers optional', () => {
    assert.equal(packages['@esbuild/aix-ppc64@npm:0.28.2'].conditions, 'os=aix & cpu=ppc64')
    assert.deepEqual(plain(packages['corepack@workspace:.'].dependenciesMeta), { esbuild: { built: true, optional: undefined, unplugged: undefined } })
    const mocker = packages['@vitest/mocker@npm:4.1.11']
    assert.deepEqual(plain(mocker.peerDependencies), { msw: '^2.4.9', vite: '^6.0.0 || ^7.0.0 || ^8.0.0' })
    assert.deepEqual(plain(mocker.peerDependenciesMeta), { msw: { optional: true }, vite: { optional: true } })
  })

  it('the same without semver', () => {
    assert.deepEqual(plain(read('corepack', { checkVersions: false })), plain(lock))
  })
})

describe('clipanion, as yarn 4.4.1 writes it', () => {
  const lock = read('clipanion')
  const { packages } = lock

  it('version 8, of the same format', () => {
    assert.deepEqual([lock.version, lock.cacheKey, plain(lock.workspaces)], [8, '10c0', { '.': 'clipanion@workspace:.' }])
    assert.equal(Object.keys(packages).length, 825)
    assert.equal(unique(lock).length, 690)
    checkGraph(lock)
  })

  it('a git dependency on a workspace of another project, by GitHub\'s shorthand', () => {
    const pkg = packages['@yarnpkg/eslint-config@yarnpkg/berry#workspace=@yarnpkg/eslint-config']
    assert.equal(pkg.resolution, '@yarnpkg/eslint-config@https://github.com/yarnpkg/berry.git#workspace=%40yarnpkg%2Feslint-config&commit=f737f7c5ff633d078552f8e9f60cb845e594558f')
    assert.deepEqual(plain(pkg.source), { type: 'git', repo: 'https://github.com/yarnpkg/berry.git', commit: 'f737f7c5ff633d078552f8e9f60cb845e594558f', extra: { workspace: '@yarnpkg/eslint-config' } })
    assert.equal(Object.getPrototypeOf(pkg.source.extra), null)
  })

  it('one patch for two ranges, and fsevents optional where it is asked for', () => {
    const fsevents = packages['fsevents@patch:fsevents@npm%3A^2.3.2#optional!builtin<compat/fsevents>']
    assert.equal(fsevents, packages['fsevents@patch:fsevents@npm%3A~2.3.2#optional!builtin<compat/fsevents>'])
    const haste = packages['jest-haste-map@npm:^29.7.0']
    assert.equal(haste.dependencies.fsevents, 'fsevents@patch:fsevents@npm%3A^2.3.2#optional!builtin<compat/fsevents>')
    assert.equal(haste.dependenciesMeta.fsevents.optional, true)
  })

  it('the same without semver', () => {
    assert.deepEqual(plain(read('clipanion', { checkVersions: false })), plain(lock))
  })
})
