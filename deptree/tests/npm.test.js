import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'node:test'
import { compress } from '@preventive/archive/compression.js'
import { Vfs } from '@preventive/vfs'
import { DeptreeError, LockfileError, buildNpmTree, findNpmWorkspaces } from '../npm.js'
import { recalculates } from '../src/npm/manifests.js'
import { listing } from './listing.js'
import { ABOUT, memoryStore, rawTar, sri, stubRegistry, tarball, url, withEmptySegments } from './registry.js'

// A small project whose lockfile npm's own Arborist wrote, and whose tree
// real npm 11.12.1 and 10.9.9 installed with `npm ci --ignore-scripts` as
// the first tests expect, from the tarballs made here; then one change at
// a time, each refused with where and why.

const HOST = Object.freeze({ npm: '11.12.1', node: '24.15.0', os: 'linux', cpu: 'x64', libc: 'glibc' })
const NPM10 = Object.freeze({ ...HOST, npm: '10.9.9' })
const DARWIN = Object.freeze({ ...HOST, os: 'darwin', libc: undefined })

const TARBALLS = await Promise.all([
  tarball('a', '1.0.0', { 'bin/a.js': '#!/usr/bin/env node\r\nconsole.log(1)\r\n', 'x.sh': { data: 'x', mode: 0o700 }, '.gitignore': 'ignored\n' }, { manifest: { dependencies: { b: '^1.0.0' }, bin: { a: 'bin/a.js' } } }),
  tarball('a', '2.0.0', { 'a.js': '#!/bin/sh\n' }, { manifest: { bin: { a: 'a.js' } } }),
  tarball('b', '1.0.0', { 'index.js': 'b' }),
  tarball('c', '1.0.0', { 'index.js': 'c' }),
  tarball('d', '1.0.0', { 'cli.js': { data: 'd', mode: 0o600 } }, { manifest: { bin: { same: 'cli.js' } } }),
  tarball('@s/same', '1.0.0', { 'cli.js': { data: 's', mode: 0o600 } }, { manifest: { bin: { same: 'cli.js' } } }),
  tarball('mac', '1.0.0', {}, { manifest: { os: ['darwin'], dependencies: { '@m/dep': '1.0.0' } } }),
  tarball('@m/dep', '1.0.0'),
])
const T = Object.fromEntries(TARBALLS.map((t) => [`${t.name}@${t.version}`, t]))

beforeEach(() => { stubRegistry(TARBALLS) })

const ROOT = { name: 'proj', version: '1.0.0', workspaces: ['packages/*'], dependencies: { a: '^1.0.0', '@s/same': '1.0.0', x: 'npm:c@1.0.0' }, devDependencies: { d: '1.0.0' }, optionalDependencies: { mac: '1.0.0' } }
const WORKSPACE = { name: 'w', version: '1.0.0', dependencies: { a: '^2.0.0' } }

const entry = (id, rest = {}) => {
  const { name, version, integrity } = T[id]
  return { version, resolved: url(name, version), integrity, ...rest }
}

// As npm writes it: scalars before mappings, each in npm's order.
function LOCK() {
  return {
    name: 'proj',
    version: '1.0.0',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': { name: 'proj', version: '1.0.0', workspaces: ['packages/*'], dependencies: ROOT.dependencies, devDependencies: ROOT.devDependencies, optionalDependencies: ROOT.optionalDependencies },
      'node_modules/@m/dep': entry('@m/dep@1.0.0', { optional: true }),
      'node_modules/@s/same': entry('@s/same@1.0.0', { bin: { same: 'cli.js' } }),
      'node_modules/a': entry('a@1.0.0', { dependencies: { b: '^1.0.0' }, bin: { a: 'bin/a.js' } }),
      'node_modules/b': entry('b@1.0.0'),
      'node_modules/d': entry('d@1.0.0', { dev: true, bin: { same: 'cli.js' } }),
      'node_modules/mac': entry('mac@1.0.0', { optional: true, os: ['darwin'], dependencies: { '@m/dep': '1.0.0' } }),
      'node_modules/w': { resolved: 'packages/w', link: true },
      'node_modules/x': { name: 'c', ...entry('c@1.0.0') },
      'packages/w': { version: '1.0.0', dependencies: { a: '^2.0.0' } },
      'packages/w/node_modules/a': entry('a@2.0.0', { bin: { a: 'a.js' } }),
    },
  }
}

const write = (lock) => `${JSON.stringify(lock, null, 2)}\n`
const json = (value) => JSON.stringify(value, null, 2)

function given({ lock = LOCK(), root = ROOT, workspace = WORKSPACE, npmrc, host = HOST, ...rest } = {}) {
  return { lockfile: write(lock), manifests: { '.': json(root), 'packages/w': json(workspace) }, npmrc, host, ...rest }
}

const build = (options) => buildNpmTree(given(options))

// What npm 11.12.1 wrote, .bin and .package-lock.json aside.
const NPM_11 = {
  node_modules: 'dir 755',
  'node_modules/@s': 'dir 755',
  'node_modules/@s/same': 'dir 755',
  'node_modules/@s/same/cli.js': '755 s',
  'node_modules/@s/same/package.json': '644 {"name":"@s/same","version":"1.0.0","bin":{"same":"cli.js"}}',
  'node_modules/a': 'dir 755',
  'node_modules/a/.npmignore': '644 ignored\n',
  'node_modules/a/bin': 'dir 755',
  'node_modules/a/bin/a.js': '755 #!/usr/bin/env node\nconsole.log(1)\r\n',
  'node_modules/a/package.json': '644 {"name":"a","version":"1.0.0","dependencies":{"b":"^1.0.0"},"bin":{"a":"bin/a.js"}}',
  'node_modules/a/x.sh': '744 x',
  'node_modules/b': 'dir 755',
  'node_modules/b/index.js': '644 b',
  'node_modules/b/package.json': '644 {"name":"b","version":"1.0.0"}',
  'node_modules/d': 'dir 755',
  'node_modules/d/cli.js': '644 d',
  'node_modules/d/package.json': '644 {"name":"d","version":"1.0.0","bin":{"same":"cli.js"}}',
  'node_modules/w': 'link ../packages/w',
  'node_modules/x': 'dir 755',
  'node_modules/x/index.js': '644 c',
  'node_modules/x/package.json': '644 {"name":"c","version":"1.0.0"}',
  packages: 'dir 755',
  'packages/w': 'dir 755',
  'packages/w/node_modules': 'dir 755',
  'packages/w/node_modules/a': 'dir 755',
  'packages/w/node_modules/a/a.js': '755 #!/bin/sh\n',
  'packages/w/node_modules/a/package.json': '644 {"name":"a","version":"2.0.0","bin":{"a":"a.js"}}',
}
// npm 10.9.9 makes the scope of what it left out too.
const NPM_10 = { ...NPM_11, 'node_modules/@m': 'dir 755' }

const refuses = async (options, message, where, type = DeptreeError) => {
  await assert.rejects(buildNpmTree(options), (error) => {
    assert.ok(error instanceof type, error.stack)
    assert.equal(error.message, where === undefined ? message : `${where}: ${message}`)
    assert.equal(error.where, where)
    return true
  })
}

const refusesType = (options, message) => assert.rejects(buildNpmTree(options), { name: 'TypeError', message })

describe('the tree npm installs', () => {
  it('as npm 11.12.1 installs it', async () => {
    const { vfs, stats, installed } = await build()
    assert.deepEqual(listing(vfs), NPM_11)
    assert.deepEqual(stats, { packages: 8, installed: 6, skipped: 2, tarballs: 6, files: 14, bytes: 365, links: 1 })
    assert.deepEqual(installed.map(({ path, name, version, dev, optional, devOptional, peer }) => [path, `${name}@${version}`, dev, optional, devOptional, peer]), [
      ['node_modules/@s/same', '@s/same@1.0.0', false, false, false, false],
      ['node_modules/a', 'a@1.0.0', false, false, false, false],
      ['node_modules/b', 'b@1.0.0', false, false, false, false],
      ['node_modules/d', 'd@1.0.0', true, false, true, false],
      ['node_modules/x', 'c@1.0.0', false, false, false, false],
      ['packages/w/node_modules/a', 'a@2.0.0', false, false, false, false],
    ])
    assert.equal(installed.find(({ path }) => path === 'node_modules/a').integrity, T['a@1.0.0'].integrity)
  })

  it('lists the commit, repository, homepage and bugs each version document names, with the document fetched beside each tarball', async () => {
    const b = { gitHead: 'c'.repeat(40), repository: { type: 'git', url: 'git+https://github.com/o/b.git' }, homepage: 'https://github.com/o/b#readme', bugs: { url: 'https://github.com/o/b/issues' } }
    const served = TARBALLS.map((t) => (t.name === 'b' ? { ...t, document: b } : t.name === 'd' ? { ...t, document: { repository: 'o/d', bugs: 'https://example.com/d' } } : t))
    const calls = stubRegistry(served)
    const { installed } = await build()
    const documents = calls.filter((call) => !call.endsWith('.tgz')).sort()
    assert.deepEqual(documents, [...new Set(installed.map(({ name, version }) => `https://registry.npmjs.org/${name}/${version}`))].sort())
    const about = ({ commit, repository, homepage, bugs }) => ({ commit, repository, homepage, bugs })
    assert.deepEqual(installed.map((copy) => [copy.path, about(copy)]), [
      ['node_modules/@s/same', ABOUT],
      ['node_modules/a', ABOUT],
      ['node_modules/b', { commit: b.gitHead, repository: { ...b.repository, directory: undefined }, homepage: b.homepage, bugs: { url: b.bugs.url, email: undefined } }],
      ['node_modules/d', { ...ABOUT, repository: 'o/d', bugs: 'https://example.com/d' }],
      ['node_modules/x', ABOUT],
      ['packages/w/node_modules/a', ABOUT],
    ])
    const tarballsOnly = stubRegistry(served)
    const without = await build({ metadata: false })
    assert.ok(tarballsOnly.every((call) => call.endsWith('.tgz')), tarballsOnly.join(', '))
    for (const copy of without.installed) assert.deepEqual(about(copy), ABOUT, copy.path)
  })

  it('keeps each tarball and version document in a cache store given, and asks the registry for none it keeps', async () => {
    const store = memoryStore()
    const calls = stubRegistry(TARBALLS)
    const { installed } = await build({ cache: store })
    const ids = [...new Set(installed.map(({ name, version }) => `${name}@${version}`))]
    assert.deepEqual([...store.kept.keys()].sort(), ids.flatMap((id) => [`npm/tarballs ${id}`, `npm/versions ${id}`]).sort())
    assert.equal(calls.length, ids.length * 2)
    const again = stubRegistry(TARBALLS)
    assert.deepEqual((await build({ cache: store })).installed, installed)
    assert.deepEqual(again, [])
    const unkept = stubRegistry(TARBALLS)
    assert.deepEqual((await build({ cache: false })).installed, installed)
    assert.equal(unkept.length, ids.length * 2, 'false keeps nothing, so every tarball and document is asked for')
  })

  it('refused: a version document whose dist is not the lockfile\'s, unless none is fetched', async () => {
    const otherwise = (dist) => stubRegistry(TARBALLS.map((t) => (t.name === 'b' ? { ...t, dist } : t)))
    otherwise({ integrity: T['c@1.0.0'].integrity })
    await refuses(given(), `getMeta: b@1.0.0 is ${T['c@1.0.0'].integrity} on the registry, not ${T['b@1.0.0'].integrity}`, 'packages["node_modules/b"]')
    otherwise({ tarball: url('c', '1.0.0') })
    await assert.rejects(build(), /^DeptreeError: packages\["node_modules\/b"\]: getMeta: dist\.tarball must be https:\/\/registry\.npmjs\.org\/b\/-\/b-1\.0\.0\.tgz/u)
    otherwise({ integrity: T['c@1.0.0'].integrity })
    assert.equal((await build({ metadata: false })).stats.installed, 6)
  })

  it('as npm 10.9.9 installs it, the scope of what it left out made', async () => {
    assert.deepEqual(listing((await build({ host: NPM10 })).vfs), NPM_10)
  })
})

describe('read from a project', () => {
  const project = (files = {}) => {
    const vfs = new Vfs()
    const all = { 'package.json': json(ROOT), 'packages/w/package.json': json(WORKSPACE), 'package-lock.json': write(LOCK()), ...files }
    for (const [path, text] of Object.entries(all)) {
      if (text === undefined) continue
      vfs.mkdir(`/${path.split('/').slice(0, -1).join('/')}`, { recursive: true })
      vfs.writeFile(`/${path}`, text)
    }
    return vfs
  }

  it('as given, the tree mounted beside it', async () => {
    const vfs = project()
    assert.deepEqual(findNpmWorkspaces({ project: vfs }), ['.', 'packages/w'])
    const tree = await buildNpmTree({ project: vfs, host: HOST, vfs })
    assert.equal(tree.vfs, vfs)
    assert.deepEqual(listing(vfs), {
      ...NPM_11,
      'package.json': `644 ${json(ROOT)}`,
      'package-lock.json': `644 ${write(LOCK())}`,
      'packages/w/package.json': `644 ${json(WORKSPACE)}`,
    })
  })

  it('refused: a shrinkwrap, no lockfile, a workspace the lockfile lacks, a link the globs reach', async () => {
    await refuses({ project: project({ 'npm-shrinkwrap.json': '{}' }), host: HOST }, 'an npm-shrinkwrap.json, which npm reads in place of package-lock.json, is not supported', 'npm-shrinkwrap.json')
    await refuses({ project: project({ 'package-lock.json': undefined }), host: HOST }, 'the project has no package-lock.json, which npm ci cannot do without')
    await refuses({ project: project({ 'packages/v/package.json': json({ name: 'v', version: '1.0.0' }) }), host: HOST }, 'asks for "v" as workspace "file:packages/v", and the lockfile as nothing, which npm ci refuses or resolves again', 'manifests["."]')
    const linked = project()
    linked.symlink('w', '/packages/u')
    await refuses({ project: linked, host: HOST }, 'a link where npm looks for workspaces is not supported', '"packages/u"')
  })

  it('with a workspace glob that ends in a "/", which npm takes as without', async () => {
    const root = { ...ROOT, workspaces: ['packages/*/'] }
    const lock = LOCK()
    lock.packages[''].workspaces = root.workspaces
    const { vfs } = await buildNpmTree({ project: project({ 'package.json': json(root), 'package-lock.json': write(lock) }), host: HOST })
    assert.deepEqual(listing(vfs), NPM_11)
  })

  it('refused for a glob not read here', () => {
    for (const glob of ['!packages/x', 'packages//x', 'packages/*/.', '.']) {
      const vfs = project({ 'package.json': json({ ...ROOT, workspaces: ['packages/*', glob] }) })
      assert.throws(() => findNpmWorkspaces({ project: vfs }), { name: 'DeptreeError', message: `manifests["."].workspaces: "${glob}" is a glob not read here` })
    }
  })

  it('refused on macOS in another case than a glob has it, but past a `**`', () => {
    const found = (glob, os) => findNpmWorkspaces({ os, project: project({ 'package.json': json({ ...ROOT, workspaces: [glob] }), 'packages/w/package.json': undefined, 'Packages/W/package.json': json(WORKSPACE) }) })
    assert.deepEqual(found('packages/*'), ['.'])
    assert.throws(() => found('packages/*', 'darwin'), { name: 'DeptreeError', message: '"Packages/W": a workspace in another case than "packages/*" has it is not supported' })
    assert.deepEqual(found('Packages/w*', 'darwin'), ['.'])
    assert.deepEqual(found('**/w*', 'darwin'), ['.', 'Packages/W'])
  })

  it('not given with it', async () => {
    await refusesType({ project: project(), lockfile: write(LOCK()), host: HOST }, 'project must be left out where lockfile is given')
    await refusesType({ project: project(), npmrc: '', host: HOST }, 'npmrc must be left out where lockfile is: both are read from project')
    await refusesType({ host: HOST }, 'lockfile must be the text of package-lock.json, or left out with a project given to read it from')
    await refusesType(given({ metadata: 'no' }), 'metadata must be a boolean, or left out')
    for (const cache of [null, true, {}, { read() {} }]) {
      await refusesType(given({ cache }), 'cache must be false, or a store with read and write, or left out')
    }
  })
})

describe('the host', () => {
  it('an npm supported, Linux with its libc, no Windows', async () => {
    await refuses(given({ host: { ...HOST, npm: '9.9.4' } }), 'npm "9.9.4" is not supported: only 10.9.3 to 10.9.9, and 11.11.1 to 11.21.0', 'host.npm')
    await refuses(given({ host: { ...HOST, os: 'win32', libc: undefined } }), 'Windows is not supported: npm links bins there with shims, and workspaces with junctions', 'host.os')
    await refuses(given({ host: { ...HOST, node: '24' } }), '"24" is not an exact version', 'host.node')
    await refusesType(given({ host: { ...HOST, libc: undefined } }), 'host.libc must be glibc or musl on Linux')
    await refusesType(given({ host: { ...HOST, os: 'darwin' } }), 'host.libc must be left out but on Linux')
  })

  it('on macOS, the optional package installed', async () => {
    const { vfs, stats } = await build({ host: DARWIN })
    assert.equal(stats.skipped, 0)
    assert.deepEqual(listing(vfs), {
      ...NPM_11,
      'node_modules/@m': 'dir 755',
      'node_modules/@m/dep': 'dir 755',
      'node_modules/@m/dep/package.json': '644 {"name":"@m/dep","version":"1.0.0"}',
      'node_modules/mac': 'dir 755',
      'node_modules/mac/package.json': '644 {"name":"mac","version":"1.0.0","os":["darwin"],"dependencies":{"@m/dep":"1.0.0"}}',
    })
  })

  it('a platform or engines the root and workspaces ask for', async () => {
    await refuses(given({ root: { ...ROOT, os: ['darwin'] } }), 'its os, "[\\"darwin\\"]", is not the host\'s, which npm fails on', 'manifests["."]')
    await refuses(given({ workspace: { ...WORKSPACE, libc: 'musl' } }), 'its libc, "\\"musl\\"", is not the host\'s, which npm fails on', 'manifests["packages/w"]')
    await build({ workspace: { ...WORKSPACE, engines: { node: '<10' } } })
    await refuses(given({ workspace: { ...WORKSPACE, engines: { node: '<10' } }, npmrc: 'engine-strict=true\n' }), 'its engines.node, "<10", does not take Node 24.15.0, which npm fails on with engine-strict', 'manifests["packages/w"]')
  })

  // A Node unknown takes every engines.node and devEngines.runtime version:
  // nothing refused for it, and no optional package left out for it.
  it('a Node unknown, host.node left out', async () => {
    const unknown = { ...HOST, node: undefined }
    await build({ workspace: { ...WORKSPACE, engines: { node: '<10' } }, npmrc: 'engine-strict=true\n', host: unknown })
    await build({ root: { ...ROOT, devEngines: { runtime: { name: 'node', version: '<24' } } }, host: unknown })
    await refuses(given({ root: { ...ROOT, devEngines: { runtime: { name: 'bun' } } }, host: unknown }), 'the host\'s runtime is not one it takes, which npm fails on', 'manifests["."].devEngines.runtime')
    const lock = LOCK()
    lock.packages['node_modules/mac'] = { ...lock.packages['node_modules/mac'], engines: { node: '<10' } }
    assert.equal((await build({ lock, host: DARWIN })).stats.skipped, 2, 'left out with its dependency for Node 24.15.0')
    assert.equal((await build({ lock, host: { ...DARWIN, node: undefined } })).stats.skipped, 0)
    await refusesType(given({ host: { ...HOST, node: '' } }), 'host.node must be a non-empty string, or left out')
  })

  // npm 11.17 bundles a semver that takes these for no range.
  it('a number after a wildcard in engines, by the semver of host.npm', async () => {
    for (const [npm, node, count] of [['11.16.0', '>=10.x.0', 0], ['11.17.0', '>=10.x.0', 2], ['11.17.0', '^24.x.0', 0], ['11.17.0', '10.x.0 - 24.x.0', 0]]) {
      const lock = LOCK()
      lock.packages['node_modules/mac'].engines = { node }
      assert.equal((await build({ lock, host: { ...DARWIN, npm } })).stats.skipped, count, `${npm} ${node}`)
    }
    const dev = (npm) => given({ root: { ...ROOT, devEngines: { runtime: { name: 'node', version: '>=20.x.0' } } }, host: { ...HOST, npm } })
    await buildNpmTree(dev('11.16.0'))
    await refuses(dev('11.17.0'), 'the host\'s runtime is not one it takes, which npm fails on', 'manifests["."].devEngines.runtime')
  })

  it('the root\'s devEngines', async () => {
    const dev = (devEngines, host) => given({ root: { ...ROOT, devEngines }, host })
    await buildNpmTree(dev({ runtime: { name: 'node', version: '>=24' }, packageManager: [{ name: 'yarn' }, { name: 'npm', version: '11.12.1' }], os: { name: 'darwin', onFail: 'warn' } }))
    await refuses(dev({ runtime: { name: 'node', version: '<24' } }), 'the host\'s runtime is not one it takes, which npm fails on', 'manifests["."].devEngines.runtime')
    await refuses(dev({ os: { name: 'linux', version: '>=6' } }), 'a version of the os, which npm takes from the kernel, is not known here', 'manifests["."].devEngines.os')
    await refuses(dev({ libc: { name: 'glibc' } }, DARWIN), 'the host has none, which npm fails on', 'manifests["."].devEngines.libc')
    await refuses(dev({ editor: { name: 'vim' } }), '"editor" is not an engine npm knows, which it fails on', 'manifests["."].devEngines')
    await refuses(dev({ cpu: { name: 'x64', arch: 'x' } }), '"arch" is not a field npm knows, which npm fails on', 'manifests["."].devEngines.cpu')
  })
})

describe('the .npmrc', () => {
  it('bin-links=false leaves every bin as it is unpacked', async () => {
    const { vfs } = await build({ npmrc: 'bin-links=false\n' })
    assert.deepEqual(listing(vfs), {
      ...NPM_11,
      'node_modules/@s/same/cli.js': '644 s',
      'node_modules/a/bin/a.js': '644 #!/usr/bin/env node\r\nconsole.log(1)\r\n',
      'packages/w/node_modules/a/a.js': '644 #!/bin/sh\n',
    })
  })

  it('passed over where it changes nothing', async () => {
    const npmrc = '; comment\n# comment\nfund=false\naudit=false\ninstall-strategy=hoisted\nlockfile-version=3\n//registry.npmjs.org/:_authToken=${TOKEN}\n@s:registry=https://example.com/\nlegacy-peer-deps=false\nengine-strict=true\n'
    assert.deepEqual(listing((await build({ npmrc })).vfs), NPM_11)
  })

  // Where it may change the tree, or is read otherwise.
  for (const [npmrc, where, message] of [
    ['omit=dev\n', '.npmrc:1', '"omit" is a setting not supported here: it may change what npm installs'],
    ['\n_authToken=x\n', '.npmrc:2', '"_authToken" is a setting not supported here: it may change what npm installs'],
    ['bin-links=0\n', '.npmrc:1', 'expected true or false for "bin-links"'],
    ['bin-links="false"\n', '.npmrc:1', 'expected true or false for "bin-links"'],
    ['install-strategy=nested\n', '.npmrc:1', 'expected hoisted for "install-strategy"'],
    ['force[]=false\n', '.npmrc:1', 'expected false for "force"'],
    ['"omit"=dev\n', '.npmrc:1', '"\\"omit\\"" is quoted, escaped, commented or taken from the environment, which is not read here'],
    ['${KEY}=true\n', '.npmrc:1', '"${KEY}" is quoted, escaped, commented or taken from the environment, which is not read here'],
    ['save-dev=true\nsave-prod=false\n', '.npmrc', '"save-dev" and "save-prod" are both set, which npm fails on'],
    ['[section]\nx=1\n', '.npmrc:1', 'a section is not supported'],
    ['allow-git=none\n', '.npmrc:1', 'expected all for "allow-git"'],
    ['allow-scripts=esbuild\n', '.npmrc:1', '"allow-scripts" is a setting not supported here: it may change what npm installs'],
    ['prefer-online=true\nprefer-offline=true\n', '.npmrc', '"prefer-online" and "prefer-offline" are both set, which npm fails on'],
  ]) it(`refused with ${JSON.stringify(npmrc)}`, () => refuses(given({ npmrc }), message, where))

  it('legacy-peer-deps, with which npm loads no peer', async () => {
    const lock = LOCK()
    lock.packages['node_modules/b'].peerDependencies = { nowhere: '1.0.0' }
    await refuses(given({ lock }), '"1.0.0" is met by nothing where npm looks for "nowhere", so npm would install it', 'packages["node_modules/b"].peerDependencies.nowhere', LockfileError)
    assert.deepEqual(listing((await build({ lock, npmrc: 'legacy-peer-deps=true\n' })).vfs), NPM_11)
  })
})

describe('the project held to the lockfile', () => {
  it('each package.json asks for what the lockfile does', async () => {
    await refuses(given({ root: { ...ROOT, dependencies: { ...ROOT.dependencies, a: '^1.0.1' } } }), 'asks for "a" as prod "^1.0.1", and the lockfile as prod "^1.0.0", which npm ci refuses or resolves again', 'manifests["."]')
    await refuses(given({ workspace: { ...WORKSPACE, devDependencies: { b: '1.0.0' } } }), 'asks for "b" as dev "1.0.0", and the lockfile as nothing, which npm ci refuses or resolves again', 'manifests["packages/w"]')
    await refuses(given({ root: { ...ROOT, dependencies: [] } }), 'expected a mapping of names to specs, which npm fails without', 'manifests["."].dependencies')
  })

  // npm 10 checks the root's edges against the lockfile before the lockfile is read.
  it('refuses a root list of the lockfile that is no mapping, with npm 10 as with npm 11', async () => {
    for (const list of ['devDependencies', 'optionalDependencies', 'peerDependenciesMeta']) {
      const lock = LOCK()
      lock.packages[''][list] = null
      for (const host of [HOST, NPM10]) await refuses(given({ lock, host }), 'expected a mapping, found null', `packages[""].${list}`, LockfileError)
    }
  })

  it('each workspace its name and version', async () => {
    await refuses(given({ workspace: { ...WORKSPACE, version: '1.0.1' } }), 'is "1.0.1", and the lockfile has "1.0.0", which npm ci refuses', 'manifests["packages/w"].version')
    await refuses({ ...given(), manifests: { '.': json(ROOT) } }, 'a workspace of the lockfile npm does not find', 'manifests["packages/w"]')
  })

  it('refused: allowScripts, which npm 11.16 on reads, and workspace bins in its node_modules', async () => {
    await build({ root: { ...ROOT, allowScripts: { a: false } } })
    await refuses(given({ root: { ...ROOT, allowScripts: { a: false } }, host: { ...HOST, npm: '11.16.0' } }), 'allowScripts, which npm reads for whose bins to link, is not supported', 'manifests["."].allowScripts')
    await refuses(given({ workspace: { ...WORKSPACE, bin: './node_modules/a/a.js' } }), 'a bin in its own node_modules, which is another package\'s, is not supported', 'manifests["packages/w"].bin')
    await refuses(given({ workspace: { ...WORKSPACE, directories: { bin: 'bin' } } }), 'directories.bin, which npm reads otherwise across its releases, is not supported', 'manifests["packages/w"].directories.bin')
  })

  it('refused: what npm\'s releases read otherwise', async () => {
    const wild = LOCK()
    wild.packages['node_modules/a'].dependencies.b = '1.x.0'
    await refuses(given({ lock: wild }), '"1.x.0" has a wildcard before a number, which npm\'s releases read otherwise', 'packages["node_modules/a"].dependencies["b"]')
    const peer = LOCK()
    peer.packages['node_modules/a'].peerDependencies = { x: '^2.0.0' }
    peer.packages['node_modules/a'].peerDependenciesMeta = { x: { optional: true } }
    await refuses(given({ lock: peer, host: NPM10 }), '"^2.0.0" is an optional peer the lockfile does not meet, which npm 10 resolves again', 'packages["node_modules/a"].peerDependencies["x"]')
    await build({ lock: peer })
  })

  it('the root\'s overrides, as npm 11 applies them', async () => {
    // a asks for a b the overrides take past, as npm wrote it.
    const lock = LOCK()
    lock.packages['node_modules/a'].dependencies.b = '0.5.0'
    const root = { ...ROOT, overrides: { 'b@0': '^1.0.0', 'b@<0.1.0': '0.1.0' } }
    await refuses(given({ lock }), '"0.5.0" is not satisfied by "node_modules/b", 1.0.0, so npm would install another', 'packages["node_modules/a"].dependencies.b', LockfileError)
    assert.deepEqual(listing((await build({ lock, root })).vfs), NPM_11)
    await refuses(given({ lock, root, host: NPM10 }), 'overrides, which npm 10 applies otherwise than npm 11, are not supported with npm 10', 'manifests["."].overrides')
    await build({ root: { ...ROOT, overrides: {} } })
    await build({ root: { ...ROOT, overrides: { '.': '1.0.0' } }, host: NPM10 })
    await build({ root: { ...ROOT, overrides: { '@_ts/max': '1.0.0', '@s/_b@1': '1.0.0' } } })
    // npm 11.14 and later pass them on to a workspace at times, where a@2.0.0 meets none.
    const ref = { ...ROOT, overrides: { a: '$a' } }
    await build({ root: ref })
    await refuses(given({ root: ref, host: { ...HOST, npm: '11.14.0' } }), '"^2.0.0" is met without an override and not by the override "a", either of which npm may apply by where it reaches the package from or by its release, which is not followed here', 'packages["packages/w"].dependencies.a', LockfileError)
    // Under legacy-peer-deps no edge holds a peer `$q` reads to package.json; a workspace's counts where the root has none.
    const peers = (lockRoot, ownRoot, lockWorkspace, ownWorkspace) => {
      const peered = LOCK()
      peered.packages[''].peerDependencies = lockRoot && { q: lockRoot }
      peered.packages['packages/w'].peerDependencies = lockWorkspace && { q: lockWorkspace }
      const project = { ...ROOT, peerDependencies: ownRoot && { q: ownRoot }, overrides: { b: '$q' } }
      return given({ lock: peered, root: project, workspace: { ...WORKSPACE, peerDependencies: ownWorkspace && { q: ownWorkspace } }, npmrc: 'legacy-peer-deps=true\n' })
    }
    await refuses(peers('1.0.0', '^1.0.0'), 'asks for "q" as "^1.0.0", and the lockfile as "1.0.0", and npm reads "$q" in the overrides from package.json', 'manifests["."].peerDependencies["q"]')
    await buildNpmTree(peers('^1.0.0', '^1.0.0', '^1.0.0', '2.0.0'))
    await refuses(peers(undefined, undefined, '^1.0.0', '2.0.0'), 'asks for "q" as "2.0.0", and the lockfile as "^1.0.0", and npm reads "$q" in the overrides from package.json', 'manifests["packages/w"].peerDependencies["q"]')
  })

  it('refused: overrides npm reads otherwise or fails on, acceptDependencies', async () => {
    const at = (overrides, message, key) => refuses(given({ root: { ...ROOT, overrides } }), message, `manifests["."].overrides${key === undefined ? '' : `[${JSON.stringify(key)}]`}`)
    await at('1.0.0', 'expected a mapping of names to specs, which npm reads otherwise')
    await at({ b: { '.': '1.0.0' } }, 'a nested override, which npm\'s releases apply otherwise, is not supported', 'b')
    for (const name of ['.b', '_b']) await at({ [name]: '1.0.0' }, `"${name}" is not a package name, which npm fails on`, name)
    await at({ 'b@latest': '1.0.0' }, '"latest" is a range npm compares no version with, and fails on', 'b@latest')
    await at({ 'b@1.x.0': '1.0.0' }, '"1.x.0" has a wildcard before a number, which npm\'s releases read otherwise', 'b@1.x.0')
    await at({ b: '1.x.0' }, '"1.x.0" has a wildcard before a number, which npm\'s releases read otherwise', 'b')
    await refuses(given({ root: { ...ROOT, overrides: { a: '^2.0.0' } } }), '"^1.0.0" is overridden by "a" as "^2.0.0", and npm refuses to override what the project asks for itself', 'packages[""].dependencies.a', LockfileError)
    await refuses(given({ workspace: { ...WORKSPACE, acceptDependencies: {} } }), 'acceptDependencies, which npm reads otherwise for devDependencies, is not supported', 'manifests["packages/w"].acceptDependencies')
  })
})

describe('the packages', () => {
  const swapped = (location, change) => {
    const lock = LOCK()
    change(lock.packages[location])
    return given({ lock })
  }

  it('from the registry alone', async () => {
    await refuses(swapped('node_modules/b', (b) => (b.resolved = 'https://example.com/b-1.0.0.tgz')), 'only the registry\'s own tarball of b@1.0.0, https://registry.npmjs.org/b/-/b-1.0.0.tgz, is supported', 'packages["node_modules/b"]')
    await refuses(swapped('node_modules/b', (b) => delete b.resolved), 'a package with no resolved URL, which npm fetches by the registry\'s packument, whose bins it makes executable, is not supported', 'packages["node_modules/b"]')
    await refuses(swapped('node_modules/b', (b) => (b.integrity = 'sha1-2jmj7l5rSw0yVb/vlWAYkK/YBwk=')), 'a tarball with no sha512 integrity is not supported', 'packages["node_modules/b"]')
    const mirrored = swapped('node_modules/@s/same', (s) => (s.resolved = 'https://registry.yarnpkg.com/@s%2fsame/-/same-1.0.0.tgz'))
    assert.deepEqual(listing((await buildNpmTree(mirrored)).vfs), NPM_11)
    const old = 'https://registry.npmjs.org/b/-/b@1.0.0.tgz'
    stubRegistry(TARBALLS.map((t) => (t.name === 'b' ? { ...t, dist: { tarball: old } } : t)), (name, version) => (name === 'b' ? old : url(name, version)))
    assert.deepEqual(listing((await buildNpmTree(swapped('node_modules/b', (b) => (b.resolved = old)))).vfs), NPM_11)
  })

  // The lockfile, and the links, npm 11.12.1 writes of these.
  it('links a workspace whose scope ends in node_modules', async () => {
    const names = { v: '@node_modules/w', w: '@x_node_modules/w' }
    const root = { name: 'proj', version: '1.0.0', workspaces: ['packages/*'] }
    const w = { name: names.w, version: '1.0.0', dependencies: { [names.v]: '1.0.0' } }
    const v = { name: names.v, version: '1.0.0' }
    const packages = {
      '': root,
      [`node_modules/${names.v}`]: { resolved: 'packages/v', link: true },
      [`node_modules/${names.w}`]: { resolved: 'packages/w', link: true },
      'packages/v': v,
      'packages/w': w,
    }
    const { vfs } = await buildNpmTree({ lockfile: write({ name: 'proj', version: '1.0.0', lockfileVersion: 3, requires: true, packages }), manifests: { '.': json(root), 'packages/v': json(v), 'packages/w': json(w) }, host: HOST })
    assert.deepEqual(Object.values(names).map((name) => vfs.readlink(`/node_modules/${name}`)), ['../../packages/v', '../../packages/w'])
  })

  it('refused: a link but to a workspace, one elsewhere', async () => {
    const lock = LOCK()
    lock.packages['node_modules/b'] = { resolved: 'node_modules/x', link: true }
    await refuses(given({ lock }), 'a link to a package is not supported', 'packages["node_modules/b"]')
    const self = LOCK()
    self.packages[''].dependencies = { ...ROOT.dependencies, proj: 'file:.' }
    self.packages['node_modules/proj'] = { resolved: '', link: true }
    await refuses(given({ lock: self, root: { ...ROOT, dependencies: self.packages[''].dependencies } }), 'a link to the project is not supported', 'packages["node_modules/proj"]')
    const own = LOCK()
    own.packages[''].workspaces = ['.', 'packages/*']
    own.packages['node_modules/proj'] = { resolved: '', link: true }
    await refuses(given({ lock: own, root: { ...ROOT, workspaces: ['.', 'packages/*'] } }), 'the project as a workspace of its own, which npm links in its node_modules, is not supported', 'manifests["."].workspaces')
  })

  // The project with `bytes` as b's tarball, and `fields` in b's entry of the lockfile.
  const withB = (bytes, fields = {}) => {
    const integrity = sri(bytes)
    const lock = LOCK()
    Object.assign(lock.packages['node_modules/b'], { integrity, ...fields })
    stubRegistry([...TARBALLS.filter(({ name }) => name !== 'b'), { name: 'b', version: '1.0.0', bytes, integrity }])
    return given({ lock })
  }
  const packed = async (files, manifest = {}) => withB((await tarball('b', '1.0.0', files, { manifest })).bytes, manifest)
  const raw = async (entries) => withB(await compress(rawTar(entries), 'gzip'))

  it('unpacked as npm\'s tar unpacks it', async () => {
    const options = await packed({ 'run.sh': { data: 'r', mode: 0o751 }, 'ro.txt': { data: 'o', mode: 0o400 }, '.npmignore': 'n', '.gitignore': 'g', 'lib/.gitignore': { data: 'l', mode: 0o700 } })
    const { vfs } = await buildNpmTree(options)
    assert.deepEqual(listing(vfs, '/node_modules/b'), {
      '.': 'dir 755',
      '.npmignore': '644 n',
      lib: 'dir 755',
      'lib/.npmignore': '744 l',
      'package.json': '644 {"name":"b","version":"1.0.0"}',
      'ro.txt': '644 o',
      'run.sh': '755 r',
    })
    // A .npmignore after a .gitignore renamed to it: tar writes its bytes
    // into the first's file, which keeps its mode. `.GITIGNORE` is no
    // .gitignore, and stays as it is.
    const after = await buildNpmTree(await packed({ '.gitignore': { data: 'g', mode: 0o700 }, '.npmignore': 'n', 'lib/.GITIGNORE': 'u' }))
    assert.deepEqual(listing(after.vfs, '/node_modules/b'), {
      '.': 'dir 755',
      '.npmignore': '744 n',
      lib: 'dir 755',
      'lib/.GITIGNORE': '644 u',
      'package.json': '644 {"name":"b","version":"1.0.0"}',
    })
  })

  it('refused: what npm never packs', async () => {
    await refuses(await packed({ 'x.js': { data: 'x', mode: 0o4755 } }), '"package/x.js" has a setuid, setgid or sticky bit, which is not supported', 'packages["node_modules/b"]')
    await refuses(await packed({ 'node_modules/y/index.js': 'y' }), '"package/node_modules/y/index.js" is in the package\'s own node_modules, where npm installs its dependencies, which is not supported', 'packages["node_modules/b"]')
    await refuses(await packed({ 'Node_Modules/y/index.js': 'y' }), '"package/Node_Modules/y/index.js" is in the package\'s own node_modules, where npm installs its dependencies, which is not supported', 'packages["node_modules/b"]')
    await refuses(await raw([{ name: 'package/package.json', data: '{}' }, { name: 'other/x', data: '\0' }]), 'the tarball has entries under more than one directory', 'packages["node_modules/b"]')
  })

  // A pax header and the entry it is for, as npm's tar packs it: `size`
  // is the header's, the pax size the data's.
  const record = (key, value) => {
    const rest = ` ${key}=${value}\n`
    let length = rest.length + 1
    while (`${length}${rest}`.length !== length) length++
    return `${length}${rest}`
  }
  const MANIFEST = '{"name":"b","version":"1.0.0"}'
  const paxed = (name, data, { size, path = true } = {}) => [
    { name: `PaxHeader/${name}`, type: 'x', data: `${path ? record('path', name) : ''}${record('size', data.length)}` },
    { name, data, size },
  ]

  // As every tar release npm bundles reads it, from 6.2.1 to 7.5.22.
  it('a pax size, over the header\'s', async () => {
    const options = await raw([...paxed('package/package.json', MANIFEST), ...paxed('package/index.js', 'b', { size: 0 })])
    assert.deepEqual(listing((await buildNpmTree(options)).vfs, '/node_modules/b'), {
      '.': 'dir 755',
      'index.js': '644 b',
      'package.json': `644 ${MANIFEST}`,
    })
  })

  // tar 7.5.15 and before read the header between by the pax size, and the
  // last block of index.js as a header.
  it('refused: a pax size ahead of a long name, a long link or a global header', async () => {
    const between = [
      [{ name: '././@LongLink', type: 'L', data: 'package/index.js\0' }, false],
      [{ name: '././@LongLink', type: 'K', data: '\0' }, true],
      [{ name: 'PaxHeader/global', type: 'g', data: '' }, true],
    ]
    for (const [header, path] of between) {
      const [pax, file] = paxed('package/index.js', 'b'.repeat(600), { path })
      await refuses(await raw([...paxed('package/package.json', MANIFEST), pax, header, file]), '"package/index.js" has a pax size ahead of another extended header, which tar\'s releases read otherwise', 'packages["node_modules/b"]')
    }
  })

  // git archive writes its commit as one, as ftp@0.3.10 has it: tar's releases keep the comment on each entry and
  // extract by nothing of it.
  const global = (data) => ({ name: 'pax_global_header', type: 'g', data })
  it('a global pax header of a comment alone', async () => {
    const options = await raw([global(record('comment', '0bdc6384b4ebc3dea8a0e3a3ee2c41ed0f1bb4c8')), { name: 'package/package.json', data: MANIFEST }, { name: 'package/index.js', data: 'b' }])
    assert.deepEqual(listing((await buildNpmTree(options)).vfs, '/node_modules/b'), {
      '.': 'dir 755',
      'index.js': '644 b',
      'package.json': `644 ${MANIFEST}`,
    })
  })

  // tar reads a global mode into each header after it, reads `12 mode=511` after a comment's newline as a record of
  // its own, and merges a global header into the one before, where the archive reader keeps the second alone.
  it('refused: any other global pax header', async () => {
    for (const headers of [
      [global(record('mode', '511'))],
      [global(`${record('comment', 'c')}${record('uname', 'u')}`)],
      [global(record('comment', 'c\n12 mode=511'))],
      [global(record('mode', '511')), global(record('comment', 'c'))],
    ]) {
      await refuses(await raw([...headers, { name: 'package/package.json', data: MANIFEST }]), '"package/package.json" has a pax header tar\'s releases read otherwise', 'packages["node_modules/b"]')
    }
  })

  // As real installs of npm put them (registry.js), with no directory but where a file is, and `c///d.js` at `c/d.js`.
  it('names with an empty segment past the package\'s directory, as tar resolves them', async () => {
    const options = await raw([...withEmptySegments(MANIFEST), { name: 'package/c///d.js', data: 'cd' }])
    assert.deepEqual(listing((await buildNpmTree(options)).vfs, '/node_modules/b'), {
      '.': 'dir 755',
      a: 'dir 755',
      'a/b.js': '644 ab',
      c: 'dir 755',
      'c/d.js': '644 cd',
      f: 'dir 755',
      'f/g': 'dir 755',
      'f/g/h.js': '644 fgh',
      g: 'dir 755',
      'g/.npmignore': '644 G-g',
      h: 'dir 755',
      'h/.npmignore': '644 G-h',
      k: 'dir 755',
      'k/l.js': '644 kl',
      'package.json': `644 ${MANIFEST}`,
    })
  })

  // Stripped of `package`, `package//e.js` is `/e.js`, which tar 6.2.1, as npm 10.9.4 has it, drops as escaping the
  // package, and tar 7.5.11, as npm 11.12.1 has it, extracts at `e.js`.
  it('refused: an empty segment right after the package\'s directory', async () => {
    for (const name of ['package//e.js', 'package///e.js', 'package//']) {
      const type = name.endsWith('/') ? '5' : '0'
      await refuses(await raw([{ name: 'package/package.json', data: MANIFEST }, { name, data: '', type }]), `${JSON.stringify(name)} has an empty segment after its top directory, which tar's releases read otherwise`, 'packages["node_modules/b"]')
    }
  })

  it('refused: a drive letter right after the package\'s directory', async () => {
    const at = (name) => raw([{ name: 'package/package.json', data: MANIFEST }, { name, data: '' }])
    await refuses(await at('package/c:index.js'), '"package/c:index.js" has a drive letter after its top directory, which tar\'s releases read otherwise', 'packages["node_modules/b"]')
    await buildNpmTree(await at('package/lib/c:x.js'))
  })

  it('refused: bins npm fails on, or does not leave as here', async () => {
    await refuses(await packed({ 'b.js': 'x' }, { bin: { b: 'b.js/x' } }), '"b.js/x" runs through a file, which npm fails on', 'packages["node_modules/b"].bin')
    await refuses(await packed({ 'lib/x.js': 'x' }, { bin: { b: 'lib' } }), '"lib" is a directory, which is not supported', 'packages["node_modules/b"].bin')
    await refuses(await packed({}, { bin: { b: 'node_modules/c/c.js' } }), '"node_modules/c/c.js" is in the package\'s own node_modules, where npm installs its dependencies, which is not supported', 'packages["node_modules/b"].bin')
    await refuses(await packed({}, { bin: { b: 'NODE_MODULES/c/c.js' } }), '"NODE_MODULES/c/c.js" is in the package\'s own node_modules, where npm installs its dependencies, which is not supported', 'packages["node_modules/b"].bin')
    await refuses(await packed({ 'b.js': { data: new Uint8Array([0x23, 0x21, 0x78, 0x0d, 0x0a, 0xff]) } }, { bin: { b: 'b.js' } }), 'a bin with a CRLF shebang that is not UTF-8, which npm rewrites with replacement characters, is not supported', 'packages["node_modules/b"].bin')
  })

  it('a bin in another case than its file, which npm finds on macOS', async () => {
    const options = await packed({ 'bin/b.js': 'b' }, { bin: { b: 'Bin/b.js' } })
    for (const [host, mode] of [[DARWIN, 0o755], [HOST, 0o644]]) assert.equal((await buildNpmTree({ ...options, host })).vfs.lstat('/node_modules/b/bin/b.js').mode, mode)
  })

  // npm finds a child whatever the case of its name: b's optional peer W is
  // the link w, walked to as such.
  it('a peer met in another case', async () => {
    const peer = { peerDependencies: { W: '*' }, peerDependenciesMeta: { W: { optional: true } } }
    const options = await packed({}, peer)
    for (const host of [HOST, NPM10]) {
      const { vfs } = await buildNpmTree({ ...options, host })
      assert.deepEqual(Object.entries(listing(vfs)).filter(([path]) => /^node_modules\/w/iu.test(path)), [['node_modules/w', 'link ../packages/w']], host.npm)
    }
  })

  it('a tarball npm 10.9.9\'s tar gives up on', async () => {
    const options = await packed({ zeros: { data: new Uint8Array(4 * 1024 * 1024) } })
    await assert.rejects(buildNpmTree({ ...options, host: NPM10 }), { name: 'DeptreeError', where: 'packages["node_modules/b"]', message: /^packages\["node_modules\/b"\]: the tarball inflates \d+ times its (?:length|first \d+ bytes), which npm's tar may give up at$/u })
    await buildNpmTree(options)
  })
})

describe('the Vfs mounted into', () => {
  it('none of a node_modules there, before anything is fetched', async () => {
    const vfs = new Vfs()
    vfs.mkdir('/packages/w/node_modules', { recursive: true })
    const calls = stubRegistry(TARBALLS)
    await refuses(given({ vfs }), 'a node_modules is there already, which is neither kept beside the tree nor removed', 'vfs["/packages/w/node_modules"]')
    assert.deepEqual(calls, [])
  })
})

describe('the lockfile', () => {
  it('refused as the lockfile reader refuses it', async () => {
    await refuses({ ...given({ host: NPM10 }), lockfile: '{' }, 'expected "{" alone on the first line and an indented key on the next, as npm writes the file at line 1', undefined, LockfileError)
  })

  it('of version 1, which has no package.json of its packages, refused', async () => {
    const lockfile = `${JSON.stringify({ name: 'proj', version: '1.0.0', lockfileVersion: 1, requires: true }, null, 2)}\n`
    await refuses({ ...given(), lockfile }, 'of lockfileVersion 1, which has no package.json of its packages, npm fetching each from the registry: not supported', 'package-lock.json')
  })
})

// npm 10 works every flag out again unless the root's edges are its lists to
// the letter; a list is a plain object, with Object.prototype's names in it.
describe('the root\'s lists', () => {
  it('read for their own names alone', () => {
    const edges = new Map([['a', { type: 'prod', spec: '1.0.0' }]])
    assert.equal(recalculates(JSON.parse('{"dependencies":{"a":"1.0.0"}}'), edges), false)
    assert.equal(recalculates(JSON.parse('{"dependencies":{"a":"1.0.0"},"peerDependenciesMeta":{"constructor":{"optional":true}}}'), edges), false)
    assert.equal(recalculates(JSON.parse('{"dependencies":{"a":"1.0.0"},"peerDependencies":{"b":"1"}}'), edges), true)
    const workspace = new Map([['w', { type: 'workspace', spec: 'file:packages/w' }]])
    assert.equal(recalculates({ workspaces: ['packages/*', 'apps/*/'] }, workspace), false)
    assert.equal(recalculates({ workspaces: ['packages/*/', 'apps/*'] }, workspace), true)
  })

  it('walked by npm 10 in package.json\'s order, not the lockfile\'s', async () => {
    const lists = (...dev) => ({ dependencies: { a: '*', b: '*', c: '*' }, devDependencies: Object.fromEntries(dev.map((name) => [name, '*'])) })
    const packages = {
      '': lists('a', 'c'),
      'node_modules/a': entry('a@1.0.0', { devOptional: true, optionalDependencies: { c: '*' } }),
      'node_modules/b': entry('b@1.0.0', { optionalDependencies: { a: '*' } }),
      'node_modules/c': entry('c@1.0.0', { devOptional: true, dependencies: { b: '*' } }),
    }
    const at = (host, ...dev) => buildNpmTree({ lockfile: write({ name: 'r', lockfileVersion: 3, requires: true, packages }), manifests: { '.': json(lists(...dev)) }, host })
    await at(NPM10, 'a', 'c')
    await at(HOST, 'c', 'a')
    await assert.rejects(at(NPM10, 'c', 'a'), { name: 'LockfileError', message: 'packages["node_modules/c"].dev: expected true, as npm 10.9.9 sets it from what depends on it' })
  })
})

const PACKAGES = ['node_modules/@s/same', 'node_modules/a', 'node_modules/b', 'node_modules/d', 'node_modules/x', 'packages/w/node_modules/a']
// Of a listing, what is in the package's directory at `path`, and what is in none's.
const inside = (tree, path) => Object.fromEntries(Object.entries(tree).filter(([at]) => at.startsWith(`${path}/`)))
const laidOut = (tree) => Object.fromEntries(Object.entries(tree).filter(([at]) => !PACKAGES.some((path) => at.startsWith(`${path}/`))))

// The tree's directories and links alone, each package sized by its version
// document, of which nothing else is fetched. b's document names no size, as
// one published before the registry counted them.
describe('the layout alone', () => {
  const SIZES = { '@s/same@1.0.0': 10, 'a@1.0.0': 20, 'a@2.0.0': 30, 'c@1.0.0': 40, 'd@1.0.0': 50 }
  const sized = () => TARBALLS.map((t) => (Object.hasOwn(SIZES, `${t.name}@${t.version}`) ? { ...t, dist: { unpackedSize: SIZES[`${t.name}@${t.version}`] } } : t))

  it('makes the directories and links of the tree, each package\'s empty, and fetches no tarball', async () => {
    const calls = stubRegistry(sized())
    const { vfs } = await build({ sizeEstimateOnly: true })
    assert.ok(calls.every((call) => !call.endsWith('.tgz')), calls.join(', '))
    assert.equal(calls.length, 6)
    assert.deepEqual(listing(vfs), laidOut(NPM_11))
    assert.deepEqual(listing((await build({ host: NPM10, sizeEstimateOnly: true })).vfs), laidOut(NPM_10))
  })

  it('lists each package with the size its document names, and adds them up', async () => {
    stubRegistry(sized())
    const full = await build()
    const { installed, stats } = await build({ sizeEstimateOnly: true, metadata: false })
    assert.deepEqual(installed, full.installed.map((copy) => ({ ...copy, size: SIZES[`${copy.name}@${copy.version}`] })))
    assert.equal(installed.find(({ name }) => name === 'b').size, undefined)
    assert.deepEqual(stats, { ...full.stats, files: 0, bytes: 10 + 20 + 30 + 40 + 50 })
  })

  it('holds each document to the lockfile\'s integrity, whatever metadata says', async () => {
    stubRegistry(sized().map((t) => (t.name === 'b' ? { ...t, dist: { integrity: T['c@1.0.0'].integrity } } : t)))
    await refuses(given({ sizeEstimateOnly: true, metadata: false }), `getMeta: b@1.0.0 is ${T['c@1.0.0'].integrity} on the registry, not ${T['b@1.0.0'].integrity}`, 'packages["node_modules/b"]')
  })

  it('takes sizeEstimateOnly only as a boolean, and no Vfs to mount into', async () => {
    await refusesType(given({ sizeEstimateOnly: 1 }), 'sizeEstimateOnly must be a boolean, or left out')
    await refusesType(given({ sizeEstimateOnly: true, vfs: new Vfs() }), 'vfs is not taken with sizeEstimateOnly, whose tree has no files to mount')
  })
})

// The same layout, with nothing fetched; each package unpacked into it
// once asked for, the bins the lockfile says it links fixed.
describe('the layout, unpacked lazily', () => {
  const told = () => TARBALLS.map((t) => (t.name === 'b' ? { ...t, document: { gitHead: 'b'.repeat(40) } } : t))

  it('makes the directories and links of the tree, each package\'s empty, and fetches nothing', async () => {
    stubRegistry(told())
    const full = await build()
    const calls = stubRegistry(told())
    const lazy = await build({ lazy: true })
    assert.deepEqual(calls, [])
    assert.deepEqual(listing(lazy.vfs), laidOut(NPM_11))
    assert.deepEqual(lazy.installed, full.installed.map((copy) => ({ ...copy, ...ABOUT })))
    assert.deepEqual(lazy.stats, { ...full.stats, tarballs: 0, files: 0, bytes: 0 })
  })

  // @s/same claims `same` first, so d's cli.js is left as it is; a's bin is
  // linked, and its CRLF made LF.
  it('unpacks a package asked for as the full tree has it, fetching its tarball and document alone', async () => {
    stubRegistry(told())
    const full = await build()
    const lazy = await build({ lazy: true })
    for (const path of ['node_modules/d', 'node_modules/a', 'node_modules/b']) {
      const calls = stubRegistry(told())
      const [{ name, version }] = await lazy.unpack([path])
      assert.deepEqual(calls.toSorted(), [url(name, version), `https://registry.npmjs.org/${name}/${version}`], path)
      assert.deepEqual(inside(listing(lazy.vfs), path), inside(NPM_11, path), path)
    }
    assert.deepEqual(await lazy.unpack(['node_modules/b']), full.installed.filter(({ path }) => path === 'node_modules/b'))
    assert.equal(lazy.stats.tarballs, 3)
    assert.deepEqual(lazy.vfs.readdir('/node_modules/@s/same'), [], 'one not asked for is left empty')
  })

  it('unpacks every package as the full tree has it, as npm 10 and 11 install it', async () => {
    for (const host of [HOST, NPM10]) {
      stubRegistry(told())
      const full = await build({ host })
      const lazy = await build({ host, lazy: true })
      assert.deepEqual(await lazy.unpack(lazy.installed.map(({ path }) => path).toReversed()), full.installed.toReversed(), host.npm)
      assert.deepEqual(listing(lazy.vfs), listing(full.vfs), host.npm)
      assert.deepEqual(lazy.stats, full.stats, host.npm)
    }
  })

  it('unpacks each package once, however often and at once it is asked for', async () => {
    const lazy = await build({ lazy: true, metadata: false })
    const calls = stubRegistry(TARBALLS)
    const [twice, once] = await Promise.all([lazy.unpack(['node_modules/b', 'node_modules/x', 'node_modules/b']), lazy.unpack(new Set(['node_modules/x']))])
    assert.equal(twice[0], twice[2])
    assert.equal(once[0], twice[1])
    assert.deepEqual(calls.toSorted(), [url('b', '1.0.0'), url('c', '1.0.0')])
  })

  it('refuses a package once it is unpacked, as the full tree refuses it, and leaves the others as they are', async () => {
    stubRegistry(TARBALLS.map((t) => (t.name === 'b' ? { ...t, served: T['c@1.0.0'].bytes } : t)))
    const refused = await build().then(() => assert.fail('the full tree is refused'), (error) => error)
    const lazy = await build({ lazy: true })
    await assert.rejects(lazy.unpack(['node_modules/x', 'node_modules/b']), { name: 'DeptreeError', message: refused.message })
    await assert.rejects(lazy.unpack(['node_modules/b']), { name: 'DeptreeError', message: refused.message })
    assert.deepEqual(lazy.vfs.readdir('/node_modules/b'), [])
    assert.deepEqual(lazy.vfs.readdir('/node_modules/x'), ['index.js', 'package.json'])
  })

  it('takes lazy only as a boolean, with neither sizeEstimateOnly nor a Vfs, and unpacks the packages the tree installs alone', async () => {
    await refusesType(given({ lazy: 1 }), 'lazy must be a boolean, or left out')
    await refusesType(given({ lazy: true, sizeEstimateOnly: true }), 'lazy is not taken with sizeEstimateOnly, which fetches no tarball to unpack')
    await refusesType(given({ lazy: true, vfs: new Vfs() }), 'vfs is not taken with lazy, whose tree is unpacked a package at a time')
    const { unpack } = await build({ lazy: true })
    await assert.rejects(unpack(['node_modules/w']), /^TypeError: "node_modules\/w" is not the path of a package the tree installs$/u)
  })
})
