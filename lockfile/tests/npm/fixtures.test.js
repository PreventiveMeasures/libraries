import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { LockfileError } from '../../npm.js'
import { fixture, parse, plain } from './base.js'

// The baseline: real lockfiles. npm 9, 10, 11 and 12 wrote one workspace
// that pulls in every kind of dependency a lockfile records; npm 11 a plain
// project indented with a tab, with CRLF line ends, once more with the
// registry's URLs left out; a project of peers and of packages both dev and
// optional; one that asks for a directory out of it; and one an override
// gives a version of a package its dependent does not ask for. Each but
// the plain one and the override's again as lockfileVersion 2, as npm 9 to
// 12 write it when set to, and the workspace as npm 8 writes it by default.
// And of version 1: the workspace as npm 11 writes it when set to, and the
// workspace's project, the plain and the flags ones as npm 6 writes them.
// scripts/record-npm.js records them into fixtures.json.br; its header
// says what is in them.

const read = (name, options) => parse(fixture(name), options)
const VERSIONS = ['npm-9', 'npm-10', 'npm-11', 'npm-12']

const flags = (node) => ['dev', 'optional', 'devOptional', 'peer'].filter((flag) => node[flag])

describe('every version reads to the same workspace', () => {
  const locks = Object.fromEntries(VERSIONS.map((name) => [name, read(name)]))
  const base = locks['npm-11']

  it('the same packages, where npm installs them, from the same places', () => {
    assert.equal(Object.keys(base.packages).length, 23)
    for (const name of VERSIONS) {
      const lock = locks[name]
      assert.deepEqual(Object.keys(lock.packages), Object.keys(base.packages), name)
      for (const [location, pkg] of Object.entries(lock.packages)) {
        const { name: pkgName, version, resolution } = base.packages[location]
        assert.deepEqual([pkg.name, pkg.version], [pkgName, version], `${name} ${location}`)
        if (resolution?.type !== 'git') assert.deepEqual(pkg.resolution, resolution, `${name} ${location}`)
      }
    }
  })

  it('the same importers, links and edges', () => {
    for (const name of VERSIONS) {
      const lock = locks[name]
      assert.deepEqual(plain(lock.links), plain(base.links), name)
      assert.deepEqual(Object.keys(lock.importers), ['.', 'local-dir', 'packages/ws-a', 'packages/ws-b', 'packages/ws-c'], name)
      for (const [location, node] of [...Object.entries(lock.importers), ...Object.entries(lock.packages)]) {
        const other = base.importers[location] ?? base.packages[location]
        assert.deepEqual(plain(node.edges), plain(other.edges), `${name} ${location}`)
        assert.deepEqual(flags(node), flags(other), `${name} ${location}`)
      }
    }
  })

  it('a repository on GitHub by ssh, and by https from npm 12', () => {
    for (const name of VERSIONS) {
      const { resolution } = locks[name].packages['node_modules/isarray']
      const repo = name === 'npm-12' ? 'git+https://github.com/juliangruber/isarray.git' : 'git+ssh://git@github.com/juliangruber/isarray.git'
      assert.deepEqual(resolution, { type: 'git', repo, commit: '63ea4ca0a0d6b0574d6a470ebd26880c3026db4a' }, name)
    }
  })

  it('licenses from npm 10, libc from npm 11', () => {
    const sharp = (name) => locks[name].packages['node_modules/@img/sharp-linux-x64']
    assert.deepEqual(VERSIONS.map((name) => sharp(name).license), [undefined, 'Apache-2.0', 'Apache-2.0', 'Apache-2.0'])
    assert.deepEqual(VERSIONS.map((name) => sharp(name).libc), [undefined, undefined, ['glibc'], ['glibc']])
  })
})

describe('a workspace, as npm 11 writes it', () => {
  const { importers, packages, links } = read('npm-11')
  const root = importers['.']

  it('the workspaces, linked from the project\'s node_modules, one under another name', () => {
    assert.deepEqual(['packages/ws-a', 'packages/ws-b', 'packages/ws-c', 'local-dir'].map((dir) => importers[dir].workspace), [true, true, true, false])
    assert.equal(links['node_modules/@fixture/ws-c'], 'packages/ws-c')
    assert.equal(importers['packages/ws-c'].name, '@fixture/ws-c')
    assert.deepEqual(plain(root.edges['@fixture/ws-c']), { type: 'workspace', spec: 'file:packages/ws-c', accept: undefined, target: 'link:packages/ws-c' })
    assert.equal(root.edges['ws-a'].type, 'workspace')
  })

  it('a dependency nested where two versions meet, in a workspace and in a package', () => {
    assert.equal(importers['packages/ws-a'].edges['is-number'].target, 'packages/ws-a/node_modules/is-number')
    assert.equal(importers['packages/ws-b'].edges['is-number'].target, 'node_modules/is-number')
    assert.equal(packages['node_modules/local-tgz'].edges['is-number'].target, 'node_modules/local-tgz/node_modules/is-number')
    assert.deepEqual([packages['node_modules/is-number'].version, packages['packages/ws-a/node_modules/is-number'].version], ['6.0.0', '7.0.0'])
  })

  it('a directory, linked, with what it asks for in its own node_modules', () => {
    assert.equal(root.edges['local-dir'].target, 'link:local-dir')
    assert.equal(importers['local-dir'].edges['is-number'].target, 'local-dir/node_modules/is-number')
  })

  it('a tarball by URL, under its name and an alias, and an npm alias', () => {
    assert.deepEqual([packages['node_modules/odd-alias'].name, packages['node_modules/my-q'].name], ['is-odd', 'q'])
    assert.deepEqual(packages['node_modules/odd-alias'].resolution, packages['node_modules/is-odd'].resolution)
    assert.equal(root.edges['my-q'].spec, 'npm:q@1.5.1')
  })

  it('a local tarball with a bin and an install script, and one that bundles a package', () => {
    const tgz = packages['node_modules/local-tgz']
    assert.deepEqual([plain(tgz.bin), tgz.hasInstallScript, tgz.resolution.tarball], [{ 'local-tgz': 'cli.js' }, true, 'file:vendor/local-tgz-1.0.0.tgz'])
    assert.deepEqual(packages['node_modules/bundler'].bundleDependencies, ['is-number'])
    const bundled = packages['node_modules/bundler/node_modules/is-number']
    assert.deepEqual([bundled.inBundle, bundled.resolution], [true, undefined])
    assert.equal(packages['node_modules/bundler'].edges['is-odd'].target, 'node_modules/is-odd')
  })

  it('peers, an optional one left out, dev and optional ones and platform packages', () => {
    assert.equal(packages['node_modules/react-dom'].edges.react.type, 'peer')
    assert.deepEqual(plain(packages['node_modules/ws'].edges.bufferutil), { type: 'peerOptional', spec: '^4.0.1', accept: undefined, target: undefined })
    assert.deepEqual(flags(packages['node_modules/mkdirp']), ['dev', 'devOptional'])
    const fsevents = packages['node_modules/fsevents']
    assert.deepEqual([flags(fsevents), fsevents.os, fsevents.hasInstallScript], [['optional', 'devOptional'], ['darwin'], true])
    assert.deepEqual(flags(packages['node_modules/@img/sharp-libvips-linux-x64']), ['optional', 'devOptional'])
    assert.deepEqual(flags(packages['node_modules/is-number']), [])
  })

  it('a deprecated package', () => {
    assert.equal(packages['node_modules/left-pad'].deprecated, 'use String.prototype.padStart()')
  })
})

describe('a plain project, as npm 11 writes it', () => {
  it('indented with a tab, with CRLF line ends, as its package.json is', () => {
    assert.match(fixture('npm-11-plain'), /^\{\r\n\t"name": "plain",\r\n/u)
    assert.equal(Object.keys(read('npm-11-plain').packages).length, 3)
  })

  it('with the registry\'s URLs left out, the same but for them', () => {
    const omitted = read('npm-11-plain-omitted')
    const full = read('npm-11-plain')
    for (const [location, pkg] of Object.entries(full.packages)) {
      assert.deepEqual(omitted.packages[location].resolution, { ...pkg.resolution, tarball: undefined }, location)
    }
  })
})

describe('the flags npm works out', () => {
  const { importers, packages } = read('npm-11-flags')

  it('a peer npm installs, of a dependency\'s', () => {
    assert.deepEqual([packages['node_modules/react'].version, flags(packages['node_modules/react'])], ['18.3.1', ['peer']])
  })

  it('a package both dev and optional', () => {
    assert.deepEqual(flags(packages['node_modules/is-number']), ['devOptional'])
    assert.deepEqual(flags(packages['node_modules/to-regex-range']), ['dev', 'devOptional'])
  })

  it('a name both in dependencies and in devDependencies, a dev dependency alone', () => {
    assert.equal(importers['.'].edges['left-pad'].type, 'dev')
    assert.deepEqual(flags(packages['node_modules/left-pad']), ['dev', 'devOptional'])
  })
})

describe('a directory out of the project', () => {
  it('linked, and what it asks for left to it', () => {
    const { importers, links } = read('npm-11-outside')
    assert.equal(links['node_modules/outside'], '../outside')
    assert.deepEqual(Object.values(importers['../outside'].edges).map((edge) => edge.target), [undefined, undefined])
  })
})

describe('an override, which the lockfile does not record', () => {
  it('refused where versions are checked, and read where not', () => {
    assert.throws(() => read('npm-11-overrides'), (error) => error instanceof LockfileError && error.message === 'packages["node_modules/react-dom"].dependencies.scheduler: "^0.23.0" is not satisfied by "node_modules/scheduler", 0.20.2, so npm would install another')
    assert.equal(read('npm-11-overrides', { checkVersions: false }).packages['node_modules/scheduler'].version, '0.20.2')
  })
})

describe('a lockfile of version 2, as npm writes it beside one of version 3', () => {
  const PAIRS = [
    ['npm-9-v2', 'npm-9'], ['npm-10-v2', 'npm-10'], ['npm-11-v2', 'npm-11'], ['npm-12-v2', 'npm-12'], ['npm-8', 'npm-9'],
    ['npm-11-plain-omitted-v2', 'npm-11-plain-omitted'], ['npm-11-flags-v2', 'npm-11-flags'], ['npm-11-outside-v2', 'npm-11-outside'],
  ]

  it('reads to the same project, packages and links', () => {
    for (const [v2, v3] of PAIRS) assert.deepEqual(plain(read(v2)), { ...plain(read(v3)), lockfileVersion: 2 }, v2)
  })

  it('as npm 8 writes it by default, npm 9 when set to', () => {
    assert.equal(fixture('npm-8'), fixture('npm-9-v2'))
  })

  it('a repository with what was asked for, and a tarball by URL by its URL', () => {
    const { dependencies } = JSON.parse(fixture('npm-11-v2'))
    assert.deepEqual(dependencies.isarray, { version: 'git+ssh://git@github.com/juliangruber/isarray.git#63ea4ca0a0d6b0574d6a470ebd26880c3026db4a', from: 'isarray@git+https://github.com/juliangruber/isarray.git#v2.0.5' })
    assert.equal(dependencies['odd-alias'].version, 'https://registry.npmjs.org/is-odd/-/is-odd-3.0.1.tgz')
  })

  it('refused with the tree for npm 6 otherwise than npm writes it', () => {
    const text = fixture('npm-11-v2').replace('"from": "isarray@git+https://github.com/juliangruber/isarray.git#v2.0.5"', '"from": "isarray@*"')
    assert.throws(() => parse(text), (error) => error instanceof LockfileError && error.where === 'dependencies.isarray.from')
  })
})

describe('a lockfile of version 1, as npm 11 writes it when set to, and npm 6', () => {
  it('reads to the packages, links and edges of version 3, where it has them', () => {
    const v1 = read('npm-11-v1')
    const v3 = read('npm-11')
    assert.deepEqual(Object.keys(v1.packages).toSorted(), Object.keys(v3.packages).toSorted())
    assert.deepEqual(plain(v1.links), plain(v3.links))
    for (const [location, pkg] of Object.entries(v1.packages)) {
      const other = v3.packages[location]
      if (pkg.version !== undefined) assert.deepEqual([pkg.name, pkg.version], [other.name, other.version], location)
      assert.deepEqual([plain(pkg.resolution), ...flags(pkg), pkg.inBundle], [plain(other.resolution), ...flags(other), other.inBundle], location)
    }
    for (const [location, node] of [...Object.entries(v1.packages), ...Object.entries(v1.importers)]) {
      const { edges } = v3.packages[location] ?? v3.importers[location]
      for (const [name, edge] of Object.entries(node.requires)) assert.deepEqual([edge.spec, edge.target], [edges[name].spec, edges[name].target], `${location} ${name}`)
    }
  })

  it('a tarball and a repository of no name or version, a repository by its shortcut by its ssh URL', () => {
    const { packages } = read('npm-6')
    for (const location of ['node_modules/isarray', 'node_modules/odd-alias', 'node_modules/local-tgz']) assert.deepEqual([packages[location].name, packages[location].version], [undefined, undefined], location)
    assert.equal(packages['node_modules/isarray'].resolution.repo, 'git+https://github.com/juliangruber/isarray.git')
    assert.deepEqual(plain(packages['node_modules/isarray-hub'].resolution), { type: 'git', repo: 'git+ssh://git@github.com/juliangruber/isarray.git', commit: '4a2ac854d773a8016654489dd3ce9f00ad32217d' })
    assert.deepEqual([packages['node_modules/my-q'].name, packages['node_modules/my-q'].version], ['q', '1.5.1'])
  })

  it('a bundled package, and a range of the registry met by a tarball by URL', () => {
    const { packages } = read('npm-6')
    assert.deepEqual([packages['node_modules/bundler/node_modules/is-number'].inBundle, packages['node_modules/bundler/node_modules/is-number'].resolution], [true, undefined])
    assert.deepEqual(plain(packages['node_modules/bundler'].requires['is-odd']), { spec: '3.0.1', target: 'node_modules/is-odd' })
  })

  it('a directory only a dev dependency asks for, dev, and what it asks for found above it', () => {
    const { importers, links } = read('npm-6')
    assert.equal(links['node_modules/dev-dir'], 'dev-dir')
    assert.deepEqual([importers['dev-dir'].dev, importers['dev-dir'].requires['to-regex-range'].target], [true, 'node_modules/to-regex-range'])
  })

  it('the flags of npm 6, which marks neither what a dev and an optional dependency reach', () => {
    const { packages } = read('npm-6-flags')
    assert.deepEqual(flags(packages['node_modules/to-regex-range']), ['dev', 'devOptional'])
    assert.deepEqual(flags(packages['node_modules/is-number']), [])
    assert.deepEqual(flags(read('npm-11-flags').packages['node_modules/is-number']), ['devOptional'])
  })

  it('indented with a tab, with CRLF line ends, as its package.json is', () => {
    assert.ok(fixture('npm-6-plain').startsWith('{\r\n\t"name": "plain",'))
    assert.deepEqual(Object.keys(read('npm-6-plain').packages), ['node_modules/is-number', 'node_modules/is-odd', 'node_modules/mkdirp'])
  })
})
