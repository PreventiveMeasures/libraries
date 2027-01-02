import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createVfs } from '@preventive/vfs'
import { buildPnpmTree } from '../pnpm.js'
import { HAS_BIN, HOST_11, HOST_12, contents, dep, entry, lockfileOf, rootOf, tgzs } from './helpers.js'
import { ABOUT, HOST, sha256, stubRegistry, tarball, url as tgz } from './registry.js'

// buildPnpmTree where the project's `overrides` name a directory in it: linked
// where it is, or installed from it as a package, by `file:`.

const [APP, P1, Q] = await Promise.all([
  tarball('app', '1.0.0', { 'index.js': 'app' }, { manifest: { dependencies: { foo: '^1.0.0' } } }),
  tarball('p', '1.0.0'),
  tarball('q', '1.0.0'),
])
const WORKSPACE = 'packages:\n  - packages/*\n'
// The overrides as the lockfile and pnpm-workspace.yaml have them, which pnpm
// 10 reads from the package.json here.
const overridesOf = (overrides) => `overrides:\n${Object.entries(overrides).map(([name, spec]) => `  ${name}: ${spec}\n`).join('')}`
const inManifest = (host, overrides) => (host.pnpm.startsWith('10.') ? { pnpm: { overrides } } : {})
const inWorkspace = (host, overrides) => (host.pnpm.startsWith('10.') ? undefined : overridesOf(overrides))

describe('buildPnpmTree with an override to a directory', () => {
  const vendored = { 'vendor/foo/package.json': '{"name":"foo","version":"1.5.0","bin":{"foo":"cli.js"}}', 'vendor/foo/cli.js': '#!/usr/bin/env node\n' }
  // foo is overridden by `spec` in the lockfile and `configured` in the
  // settings, and resolved to `link` for the root and `appFoo` for app. The
  // project given has `files`, or there is none, and `mount` puts the tree in it.
  const buildLinked = (spec, { specifier = spec, link = 'link:vendor/foo', appFoo = link, configured = spec, host = HOST, files, mount = false, ...options } = {}) => {
    stubRegistry([APP])
    const manifest = rootOf({ app: '1.0.0', foo: '^1.0.0' }, inManifest(host, { foo: configured }))
    const project = files && createVfs({ 'package.json': manifest, ...files })
    return buildPnpmTree({
      lockfile: lockfileOf([dep('app'), dep('foo', link, specifier)], [entry(APP)], { 'app@1.0.0': { foo: appFoo } }, { fields: overridesOf({ foo: spec }) }),
      manifests: { '.': manifest },
      workspace: inWorkspace(host, { foo: configured }),
      host,
      project,
      vfs: mount ? project : undefined,
      ...options,
    })
  }

  it('links it where the project holds it, a path alone or by link:', async () => {
    for (const [spec, specifier, host] of [['./vendor/foo', './vendor/foo', HOST], ['link:./vendor/foo', 'link:vendor/foo', HOST], ['./vendor/foo', './vendor/foo', HOST_11]]) {
      const { vfs } = await buildLinked(spec, { specifier, host, files: vendored, mount: true })
      assert.equal(vfs.realpath('/node_modules/foo'), '/vendor/foo', spec)
      assert.equal(vfs.realpath('/node_modules/.pnpm/app@1.0.0/node_modules/foo'), '/vendor/foo', spec)
      assert.equal(vfs.stat('/vendor/foo/cli.js').mode, 0o644, 'nothing outside node_modules is written')
    }
  })

  // pnpm 12.29 and later take another spelling of the path, lexically normalized, though not of the protocol.
  it('takes another spelling of its path than the lockfile\'s, as pnpm 12 does from 12.29.0', async () => {
    const spellings = [
      ['link:./vendor/foo', 'link:vendor/foo', 'link:./vendor/x/../foo/', /^DeptreeError: overrides: the overrides differ: "foo" is "link:\.\/vendor\/foo" in the lockfile and "link:\.\/vendor\/x\/\.\.\/foo\/" in the settings, which a frozen install refuses$/u],
      ['./vendor/foo', './vendor/foo', './vendor/./foo', /^DeptreeError: overrides: the overrides differ: "foo" is "\.\/vendor\/foo" in the lockfile and "\.\/vendor\/\.\/foo" in the settings/u],
    ]
    for (const [spec, specifier, respelled, refused] of spellings) {
      const configuredAs = (configured, pnpm) => buildLinked(spec, { specifier, configured, host: { ...HOST, pnpm }, files: vendored, mount: true })
      await configuredAs(spec, '12.28.0')
      const { vfs } = await configuredAs(respelled, '12.29.0')
      assert.equal(vfs.realpath('/node_modules/foo'), '/vendor/foo', respelled)
      await assert.rejects(configuredAs(respelled, '12.28.0'), refused, respelled)
    }
    await assert.rejects(buildLinked('link:./vendor/foo', { specifier: 'link:vendor/foo', configured: 'file:./vendor/foo', host: { ...HOST, pnpm: '12.29.0' }, files: vendored }), /^DeptreeError: overrides: the overrides differ: "foo" is "link:\.\/vendor\/foo" in the lockfile and "file:\.\/vendor\/foo" in the settings/u)
  })

  // What the tree is mounted into is not read: the project is.
  it('refuses it without a project, or where the project does not hold it', async () => {
    const unread = /^DeptreeError: overrides\["foo"\]: an override to a directory, "vendor\/foo", is read only from a project given$/u
    await assert.rejects(buildLinked('./vendor/foo'), unread)
    await assert.rejects(buildLinked('./vendor/foo', { vfs: createVfs(vendored) }), unread)
    await assert.rejects(buildLinked('./vendor/foo', { files: { 'vendor/foo/cli.js': '' } }), /^DeptreeError: overrides\["foo"\]: "vendor\/foo" holds no package\.json in the project given$/u)
    await assert.rejects(buildLinked('file:./vendor/foo.tgz', { specifier: 'file:vendor/foo.tgz', files: { ...vendored, 'vendor/foo.tgz': '' } }), /^DeptreeError: overrides\["foo"\]: "vendor\/foo\.tgz" is a file in the project given, and an override to a tarball is not supported$/u)
    await assert.rejects(buildLinked('./vendor/foo', { files: { 'vendor/foo/package.json': new Uint8Array([0xff]) } }), /^DeptreeError: overrides\["foo"\]: "vendor\/foo\/package\.json" is not UTF-8$/u)
  })

  it('reads its package.json as pnpm does, one byte order mark dropped', async () => {
    const marked = (count) => buildLinked('./vendor/foo', { files: { ...vendored, 'vendor/foo/package.json': `${'\uFEFF'.repeat(count)}${vendored['vendor/foo/package.json']}` }, mount: true })
    assert.equal((await marked(1)).vfs.realpath('/node_modules/foo'), '/vendor/foo')
    await assert.rejects(marked(2), /^DeptreeError: overrides\["foo"\]: not JSON/u)
  })

  // pnpm takes `npm:@scope/name@workspace:^` for a path, for its `/`, which
  // no other resolver takes, and links to a directory of that name, which
  // is not there; by `workspace:@scope/name@^` it links the workspace
  // package.
  it('refuses an override to a workspace package by npm:, which pnpm links nowhere', async () => {
    const spec = 'npm:@repo/abc@workspace:^'
    const link = `link:${spec}`
    const refused = (there) => new RegExp(`^DeptreeError: "node_modules/\\.pnpm/app@1\\.0\\.0/node_modules/foo": pnpm takes "npm:@repo/abc@workspace:\\^" for a path, for its "/", and links to "npm:@repo/abc@workspace:\\^"${there}; "workspace:@repo/abc@\\^" is the spec that links the workspace package$`, 'u')
    await assert.rejects(buildLinked(spec, { link, files: {} }), refused(', which is not there'))
    await assert.rejects(buildLinked(spec, { link }), refused(''))
    // A directory of that very name, which pnpm links as any other.
    const named = await buildLinked(spec, { link, files: { [`${spec}/package.json`]: '{"name":"foo","version":"1.0.0"}' } })
    assert.equal(named.vfs.readlink('/node_modules/.pnpm/app@1.0.0/node_modules/foo'), `../../../../${spec}`)
    const fixed = 'workspace:@repo/abc@^'
    const { vfs } = await buildPnpmTree({
      lockfile: lockfileOf({ '.': { dependencies: [dep('app')] }, 'tools/abc': {} }, [entry(APP)], { 'app@1.0.0': { foo: 'link:tools/abc' } }, { fields: overridesOf({ foo: fixed }) }),
      manifests: { '.': rootOf({ app: '1.0.0' }, { pnpm: { overrides: { foo: fixed } } }), 'tools/abc': '{"name":"@repo/abc","version":"0.0.0"}' },
      workspace: 'packages:\n  - tools/*\n',
      host: HOST,
    })
    assert.equal(vfs.readlink('/node_modules/.pnpm/app@1.0.0/node_modules/foo'), '../../../../tools/abc')
  })

  // pnpm writes a package's dependency overridden to a directory as a link
  // to it, and links whatever the lockfile says.
  it('refuses a package\'s link to another directory than its override names', async () => {
    const files = { ...vendored, 'vendor/bar/package.json': '{"name":"foo","version":"1.5.0"}' }
    await assert.rejects(buildLinked('./vendor/foo', { appFoo: 'link:vendor/bar', files }), /^DeptreeError: "app@1\.0\.0": the lockfile gives it "foo" as "link:vendor\/bar", and its package\.json, overridden, names "vendor\/foo"$/u)
  })

  // pnpm links a package's dependency on its own name inside it only where
  // that leads to a package in its graph, and a directory is none: real
  // installs of pnpm 10 and 11 leave this one out, and so does this.
  it('leaves out a package\'s dependency on its own name overridden to a directory, as pnpm does', async () => {
    const foo = await tarball('foo', '1.0.0', { 'index.js': 'foo' }, { manifest: { dependencies: { foo: '^1.0.0' } } })
    stubRegistry([foo])
    const overrides = { 'foo@1>foo': 'link:vendor/foo' }
    const manifest = rootOf({ foo: '1.0.0' }, { pnpm: { overrides } })
    const locked = lockfileOf([dep('foo')], [entry(foo)], { 'foo@1.0.0': { foo: 'link:vendor/foo' } }, { fields: overridesOf(overrides) })
    const { vfs } = await buildPnpmTree({ lockfile: locked, manifests: { '.': manifest }, host: HOST, project: createVfs({ 'package.json': manifest, 'vendor/foo/package.json': '{"name":"foo","version":"2.0.0"}' }) })
    assert.deepEqual(vfs.readdir('/node_modules/.pnpm/foo@1.0.0/node_modules'), ['foo'])
    assert.equal(vfs.readdir('/node_modules/.pnpm/foo@1.0.0/node_modules/foo').includes('node_modules'), false)
    assert.equal(vfs.readText('/node_modules/foo/index.js'), 'foo')
  })

  it('takes what fills a peer where an override names a directory for the dependency of that name', async () => {
    const ui = await tarball('ui', '1.0.0', {}, { manifest: { dependencies: { p: '^1.0.0' }, peerDependencies: { p: '^1.0.0' } } })
    stubRegistry([P1, ui])
    const overrides = { 'ui>p': 'link:vendor/foo' }
    const manifest = rootOf({ p: '1.0.0', ui: '1.0.0' }, { pnpm: { overrides } })
    const locked = lockfileOf([dep('p'), dep('ui', '1.0.0(p@1.0.0)', '1.0.0')], [entry(P1), entry(ui, '    peerDependencies:\n      p: ^1.0.0\n')], { 'p@1.0.0': {}, 'ui@1.0.0(p@1.0.0)': { p: '1.0.0' } }, { fields: overridesOf(overrides) })
    const { vfs } = await buildPnpmTree({ lockfile: locked, manifests: { '.': manifest }, host: HOST, project: createVfs({ 'package.json': manifest, ...vendored }) })
    assert.equal(vfs.realpath('/node_modules/.pnpm/ui@1.0.0_p@1.0.0/node_modules/p'), '/node_modules/.pnpm/p@1.0.0/node_modules/p')
  })
})

// pnpm installs a directory a `file:` override names as a package, of
// the files npm-packlist picks, hardlinked from it.
describe('buildPnpmTree with a file: override', () => {
  const TO_FOO = { foo: 'file:./vendor/foo' }
  const OVERRIDES = overridesOf(TO_FOO)
  const DIRECTORY = '  foo@file:vendor/foo:\n    resolution: {directory: vendor/foo, type: directory}\n'
  const FOO = '/node_modules/.pnpm/foo@file+vendor+foo/node_modules/foo'
  const MANIFEST = { name: 'foo', version: '1.5.0', bin: { foo: 'cli.js' } }
  const vendored = { 'vendor/foo/package.json': JSON.stringify(MANIFEST), 'vendor/foo/cli.js': '#!/usr/bin/env node\r\nrun()\n', 'vendor/foo/index.js': 'foo', 'vendor/foo/.npmrc': 'a=b\n' }
  const rootWith = (fields) => rootOf({ app: '1.0.0', foo: '^1.0.0' }, fields)
  // foo's entry has `fooFields`, and its snapshot depends on `foo`.
  const copied = ({ fooFields = HAS_BIN, foo = {}, fields = OVERRIDES } = {}) => lockfileOf([dep('app'), dep('foo', 'file:vendor/foo')], [entry(APP), `${DIRECTORY}${fooFields}`], { 'app@1.0.0': { foo: 'file:vendor/foo' }, 'foo@file:vendor/foo': foo }, { fields })
  // The tree of a project with `files` beside foo's own or over them, put in
  // it by `mount`, and with the manifests of more `projects`.
  const buildCopied = ({ host = HOST, manifest = rootWith(inManifest(host, TO_FOO)), workspace = inWorkspace(host, TO_FOO), projects, files, mount = false, ...options } = {}) => {
    const project = createVfs({ 'package.json': manifest, ...vendored, ...files })
    return buildPnpmTree({ lockfile: copied(), manifests: { '.': manifest, ...projects }, workspace, host, project, vfs: mount ? project : undefined, ...options })
  }

  it('installs the files npm-packlist picks, as pnpm 10 and 11 do', async () => {
    stubRegistry([APP])
    for (const host of [HOST, HOST_11]) {
      const { vfs, stats } = await buildCopied({ host, mount: true })
      assert.deepEqual(vfs.readdir(FOO), ['cli.js', 'index.js', 'package.json'], host.pnpm)
      assert.equal(vfs.realpath('/node_modules/foo'), FOO)
      assert.equal(vfs.realpath('/node_modules/.pnpm/app@1.0.0/node_modules/foo'), FOO)
      assert.equal(vfs.readText(`${FOO}/cli.js`), '#!/usr/bin/env node\nrun()\n')
      assert.equal(vfs.stat(`${FOO}/cli.js`).mode, 0o755)
      assert.equal(vfs.stat('/vendor/foo/cli.js').mode, 0o644, 'nothing outside node_modules is written')
      assert.equal(stats.tarballs, 1)
    }
  })

  // pnpm writes a directory's lockfile entry from its package.json whole,
  // so a libc left out is not pnpm's, as it may be for a registry package.
  it('holds a directory\'s libc to the lockfile', async () => {
    stubRegistry([APP])
    const files = { 'vendor/foo/package.json': JSON.stringify({ ...MANIFEST, libc: ['glibc'] }) }
    await assert.rejects(buildCopied({ files }), /^DeptreeError: "foo@file:vendor\/foo": package\.json's libc is not the lockfile's$/u)
    const { vfs } = await buildCopied({ files, lockfile: copied({ fooFields: `    libc: [glibc]\n${HAS_BIN}` }) })
    assert.deepEqual(vfs.readdir(FOO), ['cli.js', 'index.js', 'package.json'])
  })

  it('links an optional directory the host cannot run itself, by its name alone, as pnpm 10 and 11 do, and leaves it out as pnpm 12 does', async () => {
    const app = await tarball('app', '1.0.0', {}, { manifest: { optionalDependencies: { al: '1.0.0', foo: '^1.0.0' } } })
    stubRegistry([app])
    const overrides = { al: 'file:./vendor/foo', ...TO_FOO }
    const locked = lockfileOf({ '.': { dependencies: [dep('app')], optionalDependencies: [dep('foo', 'file:vendor/foo')] } }, [entry(app), `${DIRECTORY}    os: [darwin]\n${HAS_BIN}`], {
      'app@1.0.0': '    optionalDependencies:\n      al: foo@file:vendor/foo\n      foo: file:vendor/foo\n',
      'foo@file:vendor/foo': '    optional: true\n',
    }, { fields: overridesOf(overrides) })
    for (const [host, links] of [[HOST, ['foo']], [HOST_11, ['foo']], [HOST_12, []]]) {
      const { vfs, stats } = await buildCopied({
        host,
        lockfile: locked,
        manifest: rootOf({ app: '1.0.0' }, { optionalDependencies: { foo: '^1.0.0' }, ...inManifest(host, overrides) }),
        workspace: inWorkspace(host, overrides),
        files: { 'vendor/foo/package.json': JSON.stringify({ ...MANIFEST, os: ['darwin'] }) },
        mount: true,
      })
      assert.deepEqual([vfs.readdir('/node_modules'), vfs.readdir('/node_modules/.pnpm/app@1.0.0/node_modules'), stats.skipped], [['.pnpm', 'app', ...links], ['app', ...links], 1], host.pnpm)
      for (const name of links) assert.equal(vfs.realpath(`/node_modules/${name}`), '/vendor/foo', host.pnpm)
    }
  })

  // As ExodusOSS/bytes has pnpm install its own directory: `files` beside
  // a .gitignore at the top, which none reads then, and a browser map.
  // Real installs of each keep these files.
  it('installs the files package.json lists, as each pnpm does', async () => {
    stubRegistry([APP])
    const listed = { ...MANIFEST, browser: { './index.js': './browser.js' }, files: ['/index.js', '/lib/', '!/lib/*.test.js'] }
    const files = { 'vendor/foo/package.json': JSON.stringify(listed), 'vendor/foo/lib/a.js': 'a', 'vendor/foo/lib/a.test.js': 't', 'vendor/foo/test/x.js': 'x', 'vendor/foo/README.md': 'r', 'vendor/foo/.gitignore': 'lib\n' }
    for (const host of [HOST, HOST_11, HOST_12]) {
      const { vfs } = await buildCopied({ host, files })
      assert.deepEqual(vfs.readdir(FOO), ['README.md', 'cli.js', 'index.js', 'lib', 'package.json'], host.pnpm)
      assert.deepEqual(vfs.readdir(`${FOO}/lib`), ['a.js'], host.pnpm)
    }
  })

  const [LF, CRLF] = ['#!/usr/bin/env node\nrun()\n', '#!/usr/bin/env node\r\nrun()\n']

  // As real installs of a checkout under umask 002 have it: each file keeps
  // its mode, and a bin is made 0o755 by pnpm 10, 0o111 added by
  // pnpm 11 and 12.
  it('keeps a checkout\'s 664 and 775, and makes a bin executable as each pnpm does', async () => {
    stubRegistry([APP])
    const files = { 'vendor/foo/tool.sh': { type: 'file', data: '#!/bin/sh\n', mode: 0o775 } }
    for (const name of ['package.json', 'cli.js', 'index.js']) files[`vendor/foo/${name}`] = { type: 'file', data: vendored[`vendor/foo/${name}`], mode: 0o664 }
    for (const [host, mode, text] of [[HOST, 0o755, LF], [HOST_11, 0o775, LF], [HOST_12, 0o775, CRLF]]) {
      const { vfs } = await buildCopied({ host, files })
      assert.deepEqual(['cli.js', 'index.js', 'package.json', 'tool.sh'].map((path) => vfs.stat(`${FOO}/${path}`).mode), [mode, 0o664, 0o664, 0o775], host.pnpm)
      assert.equal(vfs.readText(`${FOO}/cli.js`), text, host.pnpm)
    }
  })

  // An extension that adds app to foo, and what the lockfile has of it.
  const EXTENSION = `${OVERRIDES}packageExtensions:\n  foo:\n    dependencies:\n      app: 1.0.0\n`
  const EXTENDED = `${OVERRIDES}\npackageExtensionsChecksum: sha256-U/+Ow0dcju0RusOvTeXCpsV2MEkAumq8ugy5MllMp5I=\n`

  it('extends a directory', async () => {
    stubRegistry([APP])
    for (const host of [HOST, HOST_11, HOST_12]) {
      const { vfs } = await buildCopied({ host, lockfile: copied({ foo: { app: '1.0.0' }, fields: EXTENDED }), manifest: rootWith(), workspace: EXTENSION })
      assert.equal(vfs.realpath('/node_modules/.pnpm/foo@file+vendor+foo/node_modules/app'), '/node_modules/.pnpm/app@1.0.0/node_modules/app', host.pnpm)
    }
  })

  it('lists it by its directory, with no version or integrity, as the lockfile has none', async () => {
    stubRegistry([APP])
    const { installed } = await buildCopied()
    assert.deepEqual(installed.find(({ name }) => name === 'foo'), {
      path: FOO.slice(1), key: 'foo@file:vendor/foo', name: 'foo', version: undefined, integrity: undefined, directory: 'vendor/foo', ...ABOUT, dev: false, optional: false, patch: undefined,
    })
  })

  // Its cli.js is fixed as it is linked, which turns on the bins of the
  // other packages: app's, which the lockfile says has none, pnpm 10
  // reads all the same, as the root project depends on it.
  it('unpacks it with lazy as the full tree has it, fetching for its bin those whose bins pnpm reads', async () => {
    for (const host of [HOST, HOST_11, HOST_12]) {
      stubRegistry([APP])
      const full = await buildCopied({ host })
      const calls = stubRegistry([APP])
      const lazy = await buildCopied({ host, lazy: true })
      assert.deepEqual(lazy.vfs.readdir(FOO), [], host.pnpm)
      assert.deepEqual(await lazy.unpack([FOO.slice(1)]), full.installed.filter(({ name }) => name === 'foo'), host.pnpm)
      assert.deepEqual(contents(lazy.vfs, FOO), contents(full.vfs, FOO), host.pnpm)
      assert.deepEqual(tgzs(calls), host === HOST ? [tgz('app', '1.0.0')] : [], host.pnpm)
    }
  })

  it('sizes it by the files it installs with sizeEstimateOnly, as read before a bin is fixed', async () => {
    const calls = stubRegistry([{ ...APP, dist: { unpackedSize: 3 } }])
    const { vfs, installed, stats } = await buildCopied({ sizeEstimateOnly: true })
    assert.deepEqual(vfs.readdir(FOO), [])
    const picked = ['cli.js', 'index.js', 'package.json'].reduce((sum, path) => sum + vendored[`vendor/foo/${path}`].length, 0)
    assert.deepEqual(installed.map(({ name, size }) => [name, size]), [['app', 3], ['foo', picked]])
    assert.deepEqual([calls, stats.tarballs], [['https://registry.npmjs.org/app/1.0.0'], 1])
  })

  // pnpm 10 records an empty list of bundled dependencies, and pnpm 11
  // leaves it out; npm-packlist bundles none by it.
  it('takes an empty list of bundled dependencies', async () => {
    stubRegistry([APP])
    const files = { 'vendor/foo/package.json': JSON.stringify({ ...MANIFEST, bundleDependencies: [] }) }
    for (const [host, fooFields] of [[HOST, `    bundledDependencies: []\n${HAS_BIN}`], [HOST_11, HAS_BIN]]) {
      const { vfs } = await buildCopied({ host, files, lockfile: copied({ fooFields }) })
      assert.deepEqual(vfs.readdir(FOO), ['cli.js', 'index.js', 'package.json'], host.pnpm)
    }
  })

  // foo under two peers, p@1 beside the root and p@2 beside app2: pnpm
  // links foo's `tool` into the root's .bin, and zz's over it into app2's.
  const twoSnapshots = async (fields, { host = HOST, workspace, files, mode = 0o644 } = {}) => {
    const [app2, p2, zz] = await Promise.all([
      tarball('app2', '1.0.0', {}, { manifest: { dependencies: { foo: '^1.0.0', zz: '1.0.0', p: '2.0.0' } } }),
      tarball('p', '2.0.0'),
      tarball('zz', '1.0.0', { 'z.js': '#!z\n' }, { manifest: { bin: { tool: 'z.js' } } }),
    ])
    stubRegistry([app2, P1, p2, zz])
    const locked = lockfileOf([dep('app2'), dep('foo', 'file:vendor/foo(p@1.0.0)', 'file:vendor/foo'), dep('p')], [entry(app2), `${DIRECTORY}${HAS_BIN}    peerDependencies:\n      p: '*'\n`, entry(P1), entry(p2), entry(zz, HAS_BIN)], {
      'app2@1.0.0': { foo: 'file:vendor/foo(p@2.0.0)', p: '2.0.0', zz: '1.0.0' },
      'foo@file:vendor/foo(p@1.0.0)': { p: '1.0.0' },
      'foo@file:vendor/foo(p@2.0.0)': { p: '2.0.0' },
      'p@1.0.0': {},
      'p@2.0.0': {},
      'zz@1.0.0': {},
    }, { fields: OVERRIDES })
    const { vfs } = await buildCopied({
      host,
      lockfile: locked,
      manifest: rootOf({ app2: '1.0.0', foo: '^1.0.0', p: '1.0.0' }, inManifest(host, TO_FOO)),
      workspace,
      files: { 'vendor/foo/package.json': JSON.stringify({ name: 'foo', version: '1.5.0', peerDependencies: { p: '*' }, bin: { tool: 'cli.js' }, ...fields }), 'vendor/foo/cli.js': { type: 'file', data: vendored['vendor/foo/cli.js'], mode }, ...files },
    })
    return ['1.0.0', '2.0.0'].map((p) => `/node_modules/.pnpm/foo@file+vendor+foo_p@${p}/node_modules/foo/cli.js`).map((path) => [vfs.stat(path).mode, vfs.readText(path)])
  }

  // fixBin's chmod reaches foo's file in every snapshot, which are
  // hardlinks of it, and its CRLF rewrite the one it is run in alone.
  it('makes a bin executable in every snapshot, and rewrites it in the one linking fixes it in', async () => {
    assert.deepEqual(await twoSnapshots(), [[0o755, LF], [0o755, CRLF]])
    assert.deepEqual(await twoSnapshots({}, { host: HOST_11, mode: 0o664 }), [[0o775, LF], [0o775, CRLF]])
    assert.deepEqual(await twoSnapshots({}, { mode: 0o664 }), [[0o755, LF], [0o755, CRLF]])
  })

  // Where pnpm builds the package — an install script, or a binding.gyp
  // that pnpm 11 passes over with gypfile false — or, with pnpm 11,
  // packageImportMethod asks for copies, each snapshot has its own.
  it('makes a bin executable in its own snapshot alone where each has a copy of its own', async () => {
    const own = [[0o755, LF], [0o644, CRLF]]
    const shared = [[0o755, LF], [0o755, CRLF]]
    assert.deepEqual(await twoSnapshots({ scripts: { postinstall: 'x' } }), own)
    assert.deepEqual(await twoSnapshots({ scripts: { postinstall: 'x' } }, { host: HOST_11 }), own)
    const gyp = { files: { 'vendor/foo/binding.gyp': '{}' } }
    assert.deepEqual(await twoSnapshots({ gypfile: false }, gyp), own)
    assert.deepEqual(await twoSnapshots({ gypfile: false }, { host: HOST_11, ...gyp }), shared)
    assert.deepEqual(await twoSnapshots({}, { host: HOST_11, workspace: `${OVERRIDES}packageImportMethod: copy\n` }), own)
    assert.deepEqual(await twoSnapshots({}, { host: HOST_11, workspace: `${OVERRIDES}packageImportMethod: hardlink\n` }), shared)
    assert.deepEqual(await twoSnapshots({}, { workspace: 'packageImportMethod: copy\n' }), shared)
  })

  it('refuses a directory the lockfile is not up to date with for pnpm 12', async () => {
    stubRegistry([APP])
    const built = (fields) => buildCopied({ host: HOST_12, files: { 'vendor/foo/package.json': JSON.stringify({ ...MANIFEST, ...fields }) } })
    await built({})
    await assert.rejects(built({ peerDependencies: { p: '*' } }), /^DeptreeError: "foo@file:vendor\/foo": the lockfile is not up to date with its package\.json, which a frozen install of pnpm 12\.8\.1 refuses: its peer "p" is not in the lockfile$/u)
  })

  // As real installs have it, 11.28.6 installs a stale directory snapshot and
  // 11.28.7 to 11.28.11 refuse it. Refused here for any pnpm.
  describe('held to its package.json', () => {
    const at = (pnpm) => ({ ...HOST, pnpm })
    const OPTIONAL_Q = (range) => `    peerDependencies:\n      q: ${range}\n    peerDependenciesMeta:\n      q:\n        optional: true\n`
    // foo's entry has `fooFields`, and its snapshot depends on `foo`.
    const locked = ({ fooFields = '', foo = { p: '1.0.0' }, overrides } = {}) => lockfileOf(
      [dep('app'), dep('foo', 'file:vendor/foo')],
      [entry(APP), `${DIRECTORY}${HAS_BIN}${fooFields}`, entry(P1)],
      { 'app@1.0.0': { foo: 'file:vendor/foo' }, 'foo@file:vendor/foo': foo, 'p@1.0.0': {} },
      { fields: overridesOf({ ...TO_FOO, ...overrides }) },
    )
    const P_OPTIONAL = locked({ foo: '    optionalDependencies:\n      p: 1.0.0\n' }).replace('  p@1.0.0: {}\n', '  p@1.0.0:\n    optional: true\n')
    // foo's package.json has `fields` more.
    const built = (pnpm, fields, { lockfile: given = locked(), overrides, more, dependencies = { app: '1.0.0', foo: '^1.0.0' }, projects, autoInstallPeers = true } = {}) => {
      stubRegistry([APP, P1, Q])
      const host = at(pnpm)
      const all = { ...TO_FOO, ...overrides }
      return buildCopied({
        host,
        lockfile: given.replace('autoInstallPeers: true', `autoInstallPeers: ${autoInstallPeers}`),
        manifest: rootOf(dependencies, inManifest(host, all)),
        projects,
        workspace: `${projects ? WORKSPACE : ''}autoInstallPeers: ${autoInstallPeers}\n${inWorkspace(host, all) ?? ''}`,
        files: { 'vendor/foo/package.json': JSON.stringify({ ...MANIFEST, ...fields }), ...more },
      })
    }
    const PHRASES = {
      pnpm: (pnpm) => `which a frozen install of pnpm ${pnpm} refuses`,
      strict: (pnpm) => `as no lockfile pnpm writes is, though a frozen install of pnpm ${pnpm} may take it`,
    }
    const PNPM_11 = ['11.28.7', '11.28.9', '11.28.11']
    const refused = (pnpm, why, { key = 'foo@file:vendor/foo', by = STRICT.includes(pnpm) ? 'strict' : 'pnpm' } = {}) => new RegExp(`^${RegExp.escape(`DeptreeError: ${JSON.stringify(key)}: the lockfile is not up to date with its package.json, ${PHRASES[by](pnpm)}: ${why}`)}$`, 'u')
    const STRICT = ['10.33.4', '11.28.2', '11.28.6']
    // Of a lockfile `locked` gives, p linked to `dir` for foo, and in no package.
    const linking = (alias, dir, options) => locked({ foo: { [alias]: `link:${dir}` }, ...options }).replace(`${entry(P1)}\n`, '').replace('\n  p@1.0.0: {}\n', '')
    const linkOf = ({ vfs }, alias) => vfs.readlink(`/node_modules/.pnpm/foo@file+vendor+foo/node_modules/${alias}`)

    it('takes the lockfile each pnpm writes', async () => {
      for (const pnpm of [...STRICT, ...PNPM_11, '12.8.1']) {
        const { vfs } = await built(pnpm, { dependencies: { p: '1.0.0' } })
        assert.equal(vfs.realpath(`${FOO}/../p`), '/node_modules/.pnpm/p@1.0.0/node_modules/p', pnpm)
      }
    })

    it('refuses a dependency its package.json no longer asks for, as pnpm does from 11.28.7', async () => {
      for (const pnpm of [...STRICT, ...PNPM_11, '12.8.1']) await assert.rejects(built(pnpm, {}), refused(pnpm, 'dependencies.p is not one it asks for'), pnpm)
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
        for (const pnpm of ['12.8.1', '12.30.0']) await assert.rejects(built(pnpm, { dependencies: { p: spec } }), /^DeptreeError: "foo@file:vendor\/foo": dependencies\.p is ".*", which is no version, range or tag, and a directory's dependency of another sort that pnpm 12 holds to the lockfile is not supported$/u, `${pnpm} ${spec}`)
      }
      await built('12.30.0', { dependencies: { p: 'latest' } })
    })

    // A peer that is also a dependency may go unrecorded; for pnpm 12, but where it installs the peer.
    it('holds its peers to the lockfile\'s as pnpm 11 does', async () => {
      const peered = locked({ fooFields: OPTIONAL_Q('^1.0.0') })
      const optionalQ = { dependencies: { p: '1.0.0' }, peerDependencies: { q: '^1.0.0' }, peerDependenciesMeta: { q: { optional: true } } }
      for (const pnpm of [...STRICT, ...PNPM_11]) {
        await built(pnpm, optionalQ, { lockfile: peered })
        await assert.rejects(built(pnpm, { dependencies: { p: '1.0.0' }, peerDependencies: { q: '^1.0.0' } }, { lockfile: peered }), refused(pnpm, 'its peer "q" is not optional, and optional in the lockfile'), pnpm)
        await assert.rejects(built(pnpm, { ...optionalQ, peerDependencies: { q: '>=1.0.0' } }, { lockfile: peered }), refused(pnpm, 'its peer "q" is ">=1.0.0", and "^1.0.0" in the lockfile'), pnpm)
        await assert.rejects(built(pnpm, { dependencies: { p: '1.0.0' }, peerDependencies: { q: '*' } }), refused(pnpm, 'its peer "q" is not in the lockfile'), pnpm)
        await built(pnpm, { dependencies: { p: '1.0.0' }, peerDependencies: { p: '*' } })
      }
      await assert.rejects(built('12.8.1', { dependencies: { p: '1.0.0' }, peerDependencies: { p: '*' } }), refused('12.8.1', 'its peer "p" is not in the lockfile'))
      await built('12.8.1', { dependencies: { p: '1.0.0' }, peerDependencies: { p: '*' }, peerDependenciesMeta: { p: { optional: true } } })
      await built('12.8.1', { dependencies: { p: '1.0.0' }, peerDependencies: { p: '*' } }, { autoInstallPeers: false })
    })

    // pnpm 12 before 12.9.0 and 12.15.0 refuses some of the lockfiles it writes here.
    it('takes the lockfile pnpm 12 writes of an optional peer, or of a dependency in both lists', async () => {
      const metaOnly = locked({ fooFields: OPTIONAL_Q("'*'") })
      const meta = { dependencies: { p: '1.0.0' }, peerDependenciesMeta: { q: { optional: true } } }
      await built('12.8.1', meta, { lockfile: metaOnly })
      await assert.rejects(built('12.8.1', meta, { lockfile: metaOnly.replace("q: '*'", 'q: ^1.0.0') }), refused('12.8.1', 'its peer "q" is "*", and "^1.0.0" in the lockfile'))
      await assert.rejects(built('12.8.1', meta), refused('12.8.1', 'its peer "q" is not in the lockfile'))
      // A peer the root provides, among the optional dependencies.
      const provided = lockfileOf([dep('foo', 'file:vendor/foo(q@1.0.0)', 'file:vendor/foo'), dep('q')], [`${DIRECTORY}${HAS_BIN}${OPTIONAL_Q("'*'")}`, entry(Q)], { 'foo@file:vendor/foo(q@1.0.0)': '    optionalDependencies:\n      q: 1.0.0\n', 'q@1.0.0': {} }, { fields: OVERRIDES })
      for (const pnpm of ['10.33.4', '11.28.11', '12.8.1']) await built(pnpm, { peerDependencies: { q: '*' }, peerDependenciesMeta: { q: { optional: true } } }, { lockfile: provided, dependencies: { foo: '^1.0.0', q: '1.0.0' } })
      // Optional, at the dependency's range.
      for (const pnpm of ['10.33.4', '11.28.11', '12.8.1']) await built(pnpm, { dependencies: { p: '^1.0.0' }, optionalDependencies: { p: '^2.0.0' } }, { lockfile: P_OPTIONAL })
      await assert.rejects(built('12.8.1', { dependencies: { p: '^2.0.0' }, optionalDependencies: { p: '^1.0.0' } }, { lockfile: P_OPTIONAL }), refused('12.8.1', 'optionalDependencies.p resolved to "p@1.0.0", which is not in "^2.0.0"'))
      await assert.rejects(built('12.8.1', { dependencies: { p: '1.0.0' }, optionalDependencies: { p: '1.0.0' } }), refused('12.8.1', 'optionalDependencies.p is among the lockfile\'s dependencies'))
      // A dependency that is a peer too is left to the peer.
      await built('12.8.1', { optionalDependencies: { p: '1.0.0' }, peerDependencies: { p: '1' } }, { lockfile: P_OPTIONAL })
      const left = lockfileOf([dep('foo', 'file:vendor/foo(p@1.0.0)', 'file:vendor/foo')], [`${DIRECTORY}${HAS_BIN}    peerDependencies:\n      p: '1'\n`, entry(P1)], { 'foo@file:vendor/foo(p@1.0.0)': { p: '1.0.0' }, 'p@1.0.0': {} }, { fields: OVERRIDES })
      await built('12.8.1', { dependencies: { p: '^2.0.0' }, peerDependencies: { p: '1' } }, { lockfile: left, dependencies: { foo: '^1.0.0' } })
    })

    it('walks into a directory a directory asks for by file:', async () => {
      const two = lockfileOf([dep('app'), dep('foo', 'file:vendor/foo')], [entry(APP), `${DIRECTORY}${HAS_BIN}`, entry(P1), '  bar@file:vendor/bar:\n    resolution: {directory: vendor/bar, type: directory}\n'], {
        'app@1.0.0': { foo: 'file:vendor/foo' },
        'bar@file:vendor/bar': { p: '1.0.0' },
        'foo@file:vendor/foo': { bar: 'file:vendor/bar' },
        'p@1.0.0': {},
      }, { fields: overridesOf({ ...TO_FOO, bar: 'file:./vendor/bar' }) })
      const bar = (fields) => ({ lockfile: two, overrides: { bar: 'file:./vendor/bar' }, more: { 'vendor/bar/package.json': JSON.stringify({ name: 'bar', version: '1.0.0', ...fields }) } })
      for (const pnpm of [...STRICT, ...PNPM_11, '12.8.1']) {
        await built(pnpm, { dependencies: { bar: '^1.0.0' } }, bar({ dependencies: { p: '1.0.0' } }))
        await assert.rejects(built(pnpm, { dependencies: { bar: '^1.0.0' } }, bar({})), refused(pnpm, 'dependencies.p is not one it asks for', { key: 'bar@file:vendor/bar' }), pnpm)
      }
    })

    it('holds a directory only a registry package depends on, as pnpm does from 11.28.10', async () => {
      const options = { lockfile: locked().replace(dep('foo', 'file:vendor/foo'), ''), dependencies: { app: '1.0.0' } }
      for (const [pnpm, by] of [['11.28.6', 'strict'], ['11.28.9', 'strict'], ['11.28.10', 'pnpm'], ['11.28.11', 'pnpm'], ['12.8.1', 'pnpm']]) {
        await built(pnpm, { dependencies: { p: '1.0.0' } }, options)
        await assert.rejects(built(pnpm, {}, options), refused(pnpm, 'dependencies.p is not one it asks for', { by }), pnpm)
      }
    })

    it('takes a link to a path alone an override gives, or by link:', async () => {
      const more = { 'vendor/p/package.json': '{"name":"p","version":"3.0.0"}', 'vendor/q/package.json': '{"name":"p"}' }
      const linked = (pnpm, spec) => built(pnpm, { dependencies: { p: '1.0.0' } }, { lockfile: linking('p', 'vendor/p', { overrides: { p: spec } }), overrides: { p: spec }, more })
      for (const pnpm of [...STRICT, ...PNPM_11, '12.8.1']) {
        for (const spec of ['./vendor/p', 'link:./vendor/p']) assert.equal(linkOf(await linked(pnpm, spec), 'p'), '../../../../vendor/p', `${pnpm} ${spec}`)
      }
      for (const pnpm of ['11.29.1', '12.31.0']) await assert.rejects(linked(pnpm, './vendor/q'), refused(pnpm, 'dependencies.p is "link:vendor/p" in the lockfile, which is not where "../q" leads'), pnpm)
    })

    it('links a path of the directory\'s own from it, and as pnpm 10 does from the lockfile\'s', async () => {
      const more = Object.fromEntries(['p', 'vendor/foo/p'].map((path) => [`${path}/package.json`, '{"name":"p","version":"3.0.0"}']))
      const linked = async (pnpm, spec, to) => linkOf(await built(pnpm, { dependencies: { p: spec } }, { lockfile: linking('p', to), more }), 'p')
      for (const [pnpm, spec, to] of [['10.33.4', './p', 'p'], ['11.29.1', './p', 'vendor/foo/p'], ['12.31.0', 'link:p', 'vendor/foo/p']]) assert.equal(await linked(pnpm, spec, to), `../../../../${to}`, pnpm)
      for (const pnpm of ['11.29.1', '12.31.0']) await assert.rejects(linked(pnpm, './p', 'p'), refused(pnpm, 'dependencies.p is "link:p" in the lockfile, which is not where "./p" leads'), pnpm)
      await assert.rejects(built('12.31.0', { dependencies: { p: './p' } }), refused('12.31.0', 'dependencies.p is "p@1.0.0" in the lockfile, which is not where "./p" leads'))
    })

    it('takes a dependency linkWorkspacePackages: deep links to a project it is in the range of', async () => {
      const linked = (pnpm, spec) => built(pnpm, { dependencies: { c: spec } }, { lockfile: linking('c', 'packages/c').replace('importers:\n', 'importers:\n\n  packages/c: {}\n'), projects: { 'packages/c': '{"name":"c","version":"1.2.0"}' } })
      for (const pnpm of ['10.33.4', '11.29.1', '12.31.0']) {
        for (const spec of ['^1.0.0', 'latest']) assert.equal(linkOf(await linked(pnpm, spec), 'c'), '../../../../packages/c', pnpm)
        await assert.rejects(linked(pnpm, '^2.0.0'), refused(pnpm, 'dependencies.c is linked to "packages/c", which is no project that "^2.0.0" takes'), pnpm)
      }
    })

    // pnpm leaves out an optional one it cannot resolve, and 10 the directory itself; 11 takes one at "" for required.
    it('takes a directory without a dependency, or with one that is optional, where a frozen install does', async () => {
      const optional = { dependencies: { p: '1.0.0' }, optionalDependencies: { q: '^2.0.0' } }
      const itself = { dependencies: { p: '1.0.0', foo: '^1.0.0' } }
      const empty = { optionalDependencies: { p: '' } }
      const [noQ, noFoo, inOptional] = ['optionalDependencies.q is not in the lockfile', 'dependencies.foo is not in the lockfile', 'dependencies.p is among the lockfile\'s optionalDependencies']
      for (const [fields, given, whys] of [[optional, locked(), [undefined, undefined, noQ]], [itself, locked(), [undefined, noFoo, noFoo]], [empty, P_OPTIONAL, [undefined, inOptional, undefined]]]) {
        for (const [index, pnpm] of ['10.33.4', '11.29.1', '12.31.0'].entries()) {
          const taken = built(pnpm, fields, { lockfile: given })
          await (whys[index] === undefined ? taken : assert.rejects(taken, refused(pnpm, whys[index]), pnpm))
        }
      }
    })

    // The root provides foo's optional peer, and not packages/x, which pnpm 12 walks to foo from only by way of
    // another directory.
    it('takes a dependency that is an optional peer too as the peer the lockfile resolves', async () => {
      const fields = { dependencies: { p: '^1.0.0' }, peerDependencies: { p: '1' }, peerDependenciesMeta: { p: { optional: true } } }
      const mid = await tarball('mid', '1.0.0', {}, { manifest: { dependencies: { bar: '^1.0.0' } } })
      const through = (name, version) => `    dependencies:\n      ${name}: ${version}\n    transitivePeerDependencies:\n      - p\n`
      const run = (t, packages, graph) => {
        stubRegistry([t, P1])
        const overrides = { ...TO_FOO, bar: 'file:./vendor/bar' }
        return buildCopied({
          host: at('12.31.0'),
          lockfile: lockfileOf({ '.': { dependencies: [dep('foo', 'file:vendor/foo(p@1.0.0)', 'file:vendor/foo'), dep('p')] }, 'packages/x': { dependencies: [dep(t.name, '1.0.0(p@1.0.0)', '1.0.0')] } }, [
            entry(t), ...packages, `${DIRECTORY}${HAS_BIN}    peerDependencies:\n      p: '1'\n    peerDependenciesMeta:\n      p:\n        optional: true\n`, entry(P1),
          ], { ...graph, 'foo@file:vendor/foo(p@1.0.0)': '    optionalDependencies:\n      p: 1.0.0\n', 'p@1.0.0': {} }, { fields: overridesOf(overrides) }),
          manifest: rootOf({ foo: '^1.0.0', p: '1.0.0' }),
          projects: { 'packages/x': JSON.stringify({ dependencies: { [t.name]: '1.0.0' } }) },
          workspace: `${WORKSPACE}${overridesOf(overrides)}`,
          files: { 'vendor/foo/package.json': JSON.stringify({ ...MANIFEST, ...fields }), 'vendor/bar/package.json': '{"name":"bar","version":"1.0.0","dependencies":{"foo":"1.0.0"}}' },
        })
      }
      const { vfs } = await run(APP, [], { 'app@1.0.0(p@1.0.0)': through('foo', 'file:vendor/foo(p@1.0.0)') })
      assert.equal(vfs.realpath('/node_modules/.pnpm/foo@file+vendor+foo_p@1.0.0/node_modules/p'), '/node_modules/.pnpm/p@1.0.0/node_modules/p')
      await assert.rejects(run(mid, ['  bar@file:vendor/bar:\n    resolution: {directory: vendor/bar, type: directory}\n'], {
        'bar@file:vendor/bar(p@1.0.0)': through('foo', 'file:vendor/foo(p@1.0.0)'),
        'mid@1.0.0(p@1.0.0)': through('bar', 'file:vendor/bar(p@1.0.0)'),
      }), refused('12.31.0', 'dependencies.p is among the lockfile\'s optionalDependencies', { key: 'foo@file:vendor/foo(p@1.0.0)' }))
    })

    it('holds a directory to what a package extension adds to it', async () => {
      stubRegistry([APP])
      const extended = (pnpm, foo) => buildCopied({ host: at(pnpm), lockfile: copied({ foo, fields: EXTENDED }), workspace: EXTENSION })
      for (const pnpm of PNPM_11) {
        await extended(pnpm, { app: '1.0.0' })
        await assert.rejects(extended(pnpm, {}), refused(pnpm, 'dependencies.app is not in the lockfile'), pnpm)
      }
    })

    // Where createPeerDrop has it that pnpm leaves such a dependency out.
    it('takes a dependency that is an optional peer too left out where pnpm may leave it out', async () => {
      const peered = locked({ fooFields: OPTIONAL_Q('^1.0.0') })
      const fields = { dependencies: { p: '1.0.0', q: '1.0.0' }, peerDependencies: { q: '^1.0.0' }, peerDependenciesMeta: { q: { optional: true } } }
      for (const pnpm of ['10.33.4', '11.28.2']) await built(pnpm, fields, { lockfile: peered })
      await assert.rejects(built('11.28.6', fields, { lockfile: peered }), refused('11.28.6', 'dependencies.q is not in the lockfile'))
      for (const pnpm of PNPM_11) await assert.rejects(built(pnpm, fields, { lockfile: peered }), refused(pnpm, 'dependencies.q is not in the lockfile'), pnpm)
    })

    // d's `p` is held to its range only by way of b. As real installs have it,
    // 11.28.8 always walks that way and 11.28.9 does or not by read order.
    it('refuses what pnpm refuses or not by the order it walks in, as from 11.28.9', async () => {
      const names = ['a', 'b', 'c', 'd']
      const overrides = overridesOf(Object.fromEntries(names.map((name) => [name, `file:./vendor/${name}`])))
      const walked = lockfileOf([dep('a', 'file:vendor/a'), dep('b', 'file:vendor/b')], [...names.map((name) => `  ${name}@file:vendor/${name}:\n    resolution: {directory: vendor/${name}, type: directory}\n`), entry(P1)], {
        'a@file:vendor/a': { c: 'file:vendor/c', p: '1.0.0' },
        'b@file:vendor/b': { c: 'file:vendor/c' },
        'c@file:vendor/c': { d: 'file:vendor/d' },
        'd@file:vendor/d': { p: '1.0.0' },
        'p@1.0.0': {},
      }, { fields: overrides, autoInstallPeers: false })
      const manifest = rootOf({ a: '1.0.0', b: '1.0.0' })
      const dirs = (d) => ({
        'vendor/a/package.json': '{"name":"a","version":"1.0.0","dependencies":{"c":"1.0.0","p":"1.0.0"}}',
        'vendor/b/package.json': '{"name":"b","version":"1.0.0","dependencies":{"c":"1.0.0"}}',
        'vendor/c/package.json': '{"name":"c","version":"1.0.0","dependencies":{"d":"1.0.0"}}',
        'vendor/d/package.json': JSON.stringify({ name: 'd', version: '1.0.0', ...d }),
      })
      const walk = (pnpm, d) => {
        stubRegistry([P1])
        return buildPnpmTree({ lockfile: walked, manifests: { '.': manifest }, workspace: `autoInstallPeers: false\n${overrides}`, host: at(pnpm), project: createVfs({ 'package.json': manifest, ...dirs(d) }) })
      }
      for (const pnpm of ['11.28.8', '11.28.9']) await walk(pnpm, { dependencies: { p: '^1.0.0' }, peerDependencies: { p: '*' } })
      const stale = { dependencies: { p: '^2.0.0' }, peerDependencies: { p: '*' } }
      const why = 'dependencies.p resolved to "p@1.0.0", which is not in "^2.0.0"'
      await assert.rejects(walk('11.28.8', stale), refused('11.28.8', why, { key: 'd@file:vendor/d', by: 'pnpm' }))
      await assert.rejects(walk('11.28.9', stale), refused('11.28.9', why, { key: 'd@file:vendor/d', by: 'strict' }))
    })
  })

  it('refuses it without a project, or as the lockfile does not have it', async () => {
    stubRegistry([APP])
    await assert.rejects(buildCopied({ project: undefined }), /^DeptreeError: overrides\["foo"\]: an override to a directory, "vendor\/foo", is read only from a project given$/u)
    await assert.rejects(buildCopied({ lockfile: copied({ fooFields: '' }) }), /^DeptreeError: "foo@file:vendor\/foo": package\.json has bins, and the lockfile says it has none$/u)
    await assert.rejects(buildCopied({ files: { 'vendor/foo/package.json': JSON.stringify({ ...MANIFEST, name: 'bar' }) } }), /^DeptreeError: "foo@file:vendor\/foo": its package\.json is for "bar"$/u)
  })

  it('refuses a dependency on a directory no file: override names', async () => {
    stubRegistry([APP])
    await assert.rejects(buildCopied({ lockfile: copied({ fields: '' }), manifest: rootOf({ app: '1.0.0', foo: 'file:vendor/foo' }) }), /^DeptreeError: "foo@file:vendor\/foo": a dependency on a local directory is supported only where a file: override names it$/u)
  })

  // pnpm 10 and 11 write the lockfile's own directory, which the root
  // project's `file:.` names, as an empty path, which pnpm 12 refuses as
  // broken; all of them take it written as `.`, and pnpm 11 and 12 name
  // its directory with a hash then. Its snapshot depends on what the root does.
  it('installs the lockfile\'s own directory as pnpm does, written empty or as `.`', async () => {
    stubRegistry([APP])
    const overrides = { 'app>foo': 'file:.' }
    const own = (path) => lockfileOf([dep('app')], [entry(APP), `  'foo@file:${path}':\n    resolution: {directory: '${path}', type: directory}\n`], { 'app@1.0.0': { foo: `'file:${path}'` }, [`'foo@file:${path}'`]: { app: '1.0.0' } }, { fields: overridesOf(overrides) })
    const built = (path, host) => {
      const manifest = JSON.stringify({ name: 'foo', version: '1.5.0', dependencies: { app: '1.0.0' }, ...inManifest(host, overrides) })
      const project = createVfs({ 'package.json': manifest, 'index.js': 'foo', 'pnpm-lock.yaml': own(path) })
      return buildPnpmTree({ lockfile: own(path), manifests: { '.': manifest }, workspace: inWorkspace(host, overrides), host, project, vfs: project })
    }
    const hashed = `foo@file++_${sha256('foo@file+.').slice(0, 32)}`
    for (const [path, dir, host] of [['', 'foo@file+', HOST], ['', 'foo@file+', HOST_11], ['.', 'foo@file+.', HOST], ['.', hashed, HOST_11], ['.', hashed, HOST_12]]) {
      const { vfs, installed } = await built(path, host)
      const self = `/node_modules/.pnpm/${dir}/node_modules/foo`
      assert.deepEqual(vfs.readdir(self), ['index.js', 'package.json'], `${host.pnpm} ${path}`)
      assert.equal(vfs.realpath('/node_modules/.pnpm/app@1.0.0/node_modules/foo'), self)
      assert.equal(vfs.realpath(`/node_modules/.pnpm/${dir}/node_modules/app`), '/node_modules/.pnpm/app@1.0.0/node_modules/app')
      assert.deepEqual(installed.find(({ name }) => name === 'foo'), {
        path: self.slice(1), key: `foo@file:${path}`, name: 'foo', version: undefined, integrity: undefined, directory: '.', ...ABOUT, dev: false, optional: false, patch: undefined,
      })
    }
    await assert.rejects(built('', HOST_12), /^DeptreeError: "foo@file:": pnpm 12 refuses as broken a lockfile with `file:` and an empty path$/u)
  })
})
