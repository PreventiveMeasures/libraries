import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parsePnpmLockfile } from '@preventive/lockfile/pnpm.js'
import { listExtensions } from '../src/pnpm/extensions.js'
import { checkLocalChildren } from '../src/pnpm/local.js'
import { listOverrides, parseSelector } from '../src/pnpm/overrides.js'
import { inTime } from './helpers.js'

// As pnpm 10 parses them (@pnpm/parse-overrides): a parent ends at a `>`
// that follows anything but a space, `|` or `@`.
describe('parseSelector', () => {
  const read = [
    ['foo', { target: { name: 'foo', range: undefined } }],
    ['foo@1', { target: { name: 'foo', range: '1' } }],
    ['@s/foo@^1.2.0', { target: { name: '@s/foo', range: '^1.2.0' } }],
    ['foo@>1 <2', { target: { name: 'foo', range: '>1 <2' } }],
    ['foo@1 || >2', { target: { name: 'foo', range: '1 || >2' } }],
    ['bar>foo', { parent: { name: 'bar', range: undefined }, target: { name: 'foo', range: undefined } }],
    ['bar@2>foo@1', { parent: { name: 'bar', range: '2' }, target: { name: 'foo', range: '1' } }],
    ['@s/bar@^2.1.0>@t/foo', { parent: { name: '@s/bar', range: '^2.1.0' }, target: { name: '@t/foo', range: undefined } }],
    ['foo@', { target: { name: 'foo', range: '' } }],
  ]
  for (const [selector, parsed] of read) {
    it(selector, () => assert.deepEqual(parseSelector(selector, 'x'), parsed))
  }

  // Yarn's globs among them, as pnpm reads `resolutions` as selectors.
  for (const selector of ['**/foo', 'foo/**/bar', '.foo', '_foo', 'node_modules', ' foo', 'a>b>c', '@s/', 'f o o']) {
    it(`refuses ${JSON.stringify(selector)}`, () => {
      assert.throws(() => parseSelector(selector, 'x'), /^DeptreeError: x: pnpm cannot parse the selector/u)
    })
  }
})

describe('parseSelector for pnpm 12', () => {
  it('reads a wildcard and a kind of dependency', () => {
    const { parent, target } = parseSelector('*r@1>@s/*@^2:peer', 'x', 12)
    assert.deepEqual([parent.name, parent.range, parent.kind], ['*r', '1', undefined])
    assert.deepEqual([target.name, target.range, target.kind], ['@s/*', '^2', 'peerDependencies'])
  })

  it('refuses a kind of a parent, and a `:` in a range', () => {
    for (const selector of ['bar:prod>foo', 'foo@npm:bar@1', 'foo@:peer', 'foo:dev', ':peer']) assert.throws(() => parseSelector(selector, 'x', 12), /^DeptreeError: x: pnpm cannot parse the selector/u, selector)
  })

  it('refuses one as converging, or to a catalog', () => {
    assert.throws(() => listOverrides({ '@s/*@': '1.0.0' }, {}, 12), /^DeptreeError: overrides\["@s\/\*@"\]: an empty range with a wildcard or a kind of dependency is refused by pnpm 12$/u)
    assert.throws(() => listOverrides({ '@s/*': 'catalog:' }, {}, 12), /^DeptreeError: overrides\["@s\/\*"\]: an override of a wildcard to a catalog is not supported$/u)
  })
})

describe('listOverrides', () => {
  const parseOverrides = (overrides, catalogs) => Object.fromEntries(listOverrides(overrides, catalogs).map(({ selector, spec }) => [selector, spec]))
  const catalogs = { __proto__: null, default: { foo: '^1.0.0', rec: 'catalog:', ws: 'workspace:*', ln: 'link:../x' }, next: { foo: '^2.0.0' } }

  it('resolves a catalog for the package a selector targets', () => {
    assert.deepEqual(parseOverrides({ foo: 'catalog:', 'bar>foo': 'catalog:next', baz: '1.0.0', qux: '-' }, catalogs), { foo: '^1.0.0', 'bar>foo': '^2.0.0', baz: '1.0.0', qux: '-' })
  })

  it('refuses a catalog pnpm cannot resolve', () => {
    assert.throws(() => parseOverrides({ bar: 'catalog:' }, catalogs), /^DeptreeError: overrides\["bar"\]: pnpm cannot resolve a catalog in the overrides: catalog "default" has no entry for "bar"$/u)
    assert.throws(() => parseOverrides({ rec: 'catalog:' }, catalogs), /is itself a catalog reference/u)
    assert.throws(() => parseOverrides({ ws: 'catalog:' }, catalogs), /uses a protocol pnpm refuses/u)
    assert.throws(() => parseOverrides({ ln: 'catalog:' }, catalogs), /uses a protocol pnpm refuses/u)
    assert.throws(() => parseOverrides({ foo: 'catalog:nope' }, catalogs), /catalog "nope" has no entry/u)
  })
})

describe('listOverrides for pnpm 11', () => {
  const list = (overrides, catalogs = {}) => listOverrides(overrides, catalogs, 11)

  it('trims each selector, as the lockfile records it', () => {
    assert.deepEqual(list({ ' foo ': '1.0.0' }).map(({ selector }) => selector), ['foo'])
    assert.deepEqual(list({ 'bar> foo': '1.0.0' }).map(({ selector, target }) => [selector, target.name]), [['bar> foo', 'foo']])
    assert.throws(() => list({ foo: '1.0.0', ' foo': '2.0.0' }), /"foo" is another selector's too, once pnpm 11 trims them/u)
  })

  it('takes a workspace: entry of a catalog', () => {
    assert.equal(list({ ws: 'catalog:' }, { __proto__: null, default: { ws: 'workspace:*' } })[0].spec, 'workspace:*')
  })

  it('reads name@ as converging on an exact version, and refuses it otherwise', () => {
    assert.deepEqual(list({ 'foo@': '1.2.3' }), [{ selector: 'foo@', target: { name: 'foo', range: '' }, spec: '1.2.3', converge: true }])
    assert.equal(listOverrides({ 'foo@': '1.2.3' }, {})[0].converge, undefined, 'pnpm 10 reads it as foo alone')
    assert.throws(() => list({ 'foo@': '^1.2.3' }), /"\^1\.2\.3" is not the exact version pnpm 11 holds a converging override to/u)
    assert.throws(() => list({ 'bar>foo@': '1.2.3' }), /an empty range with a parent is refused by pnpm 11/u)
  })
})

// As pnpm 11.29.0's and 12.25.1's frozen installs take them, or fail with
// ERR_PNPM_LOCAL_SUBDEP_NOT_ALLOWED, from a lockfile pnpm 10 wrote.
describe('checkLocalChildren', () => {
  const I = `sha512-${'A'.repeat(86)}==`
  // `links` is the snapshot's link; the root links t to vendor/t beside it, or packages/p does with `inner`.
  const locked = async ({ links = '', peer = '', inner = false } = {}) => (await parsePnpmLockfile(`lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      a:
        specifier: 1.0.0
        version: 1.0.0${links && !inner ? `\n      t:\n        specifier: link:vendor/t\n        version: link:vendor/t` : ''}

  packages/p:${inner ? `\n    dependencies:\n      t:\n        specifier: link:../../vendor/t\n        version: link:../../vendor/t` : ' {}'}

packages:

  a@1.0.0:
    resolution: {integrity: ${I}}${peer ? `\n    peerDependencies:\n      t: '*'` : ''}
${links ? '' : '\n  t@file:vendor/t:\n    resolution: {directory: vendor/t, type: directory}\n'}
snapshots:

  a@1.0.0:
    dependencies:
      t: ${links || 'file:vendor/t'}
${links ? '' : '\n  t@file:vendor/t: {}\n'}`)).lockfile
  const check = (lockfile, overrides = {}, extensions = {}) => checkLocalChildren(lockfile, { overrides: listOverrides(overrides, {}, 12), extensions: listExtensions(extensions, 11) })

  it('takes a project, a peer an importer links too, or what an override or a package extension names', async () => {
    check(await locked({ links: 'link:packages/p' }))
    check(await locked({ links: 'link:vendor/t', peer: true }))
    check(await locked({ links: 'link:vendor/t', peer: true, inner: true }))
    check(await locked({ links: 'link:vendor/t' }), { t: 'link:./vendor/t' })
    for (const selector of ['a@1>t', '*@1>t*']) check(await locked({ links: 'link:vendor/t' }), { [selector]: 'link:vendor/t/' })
    check(await locked(), { t: 'file:./vendor/t' })
    check(await locked({ links: 'link:vendor/t' }), {}, { 'a@1': { dependencies: { t: 'link:vendor/t' } } })
  })

  const pkg = (name, dependencies = {}, fields = {}) => ({ name, version: '1.0.0', resolution: {}, dependencies, optionalDependencies: {}, peerDependencies: {}, peerDependenciesMeta: {}, ...fields })
  const importer = (dependencies) => ({ dependencies, devDependencies: {}, optionalDependencies: {} })
  const directory = (name, dependencies) => pkg(name, dependencies, { resolution: { type: 'directory', directory: name } })
  // react and host are directories, and dom has react as a peer.
  const [react, dom, app, host] = ['react@file:react', 'dom@1.0.0(react@file:react)', 'app@1.0.0', 'host@file:host']
  const PEERED = { [react]: directory('react'), [dom]: pkg('dom', { react }, { peerDependencies: { react: '*' } }), [app]: pkg('app', { dom, react }), [host]: directory('host', { dom, react }) }

  it('takes a directory package for a peer where each project that reaches it has it, or an override gives it one it reaches', () => {
    const run = (root, inner = {}) => check({ importers: { '.': importer(root), 'packages/p': importer(inner) }, packages: PEERED }, { 'app>react': 'file:react' })
    for (const each of [[{ react, dom }], [{ host }], [{ app }], [{ host }, { react, dom }]]) run(...each)
    for (const each of [[{ dom }], [{ react }, { dom }], [{ app }, { dom }]]) {
      assert.throws(() => run(...each), /^DeptreeError: snapshots\["dom@1\.0\.0\(react@file:react\)"\]: its "react" is the directory "react", which no project, override or package extension gives it, and which pnpm 11 and 12 refuse$/u, JSON.stringify(each))
    }
  })

  it('takes time linear in the projects and the packages each reaches', () => {
    const chain = Array.from({ length: 2000 }, (_, i) => [`c${i}@1.0.0`, pkg(`c${i}`, i < 1999 ? { next: `c${i + 1}@1.0.0` } : { app })])
    const importers = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`p/${i}`, importer({ c: 'c0@1.0.0' })]))
    inTime(() => check({ importers, packages: { ...PEERED, ...Object.fromEntries(chain) } }, { 'app>react': 'file:react' }))
  })

  it('refuses a peer an override made a `workspace:` path, where it is resolved as one', () => {
    const run = (key, spec) => check({ importers: { 'packages/react': importer({}) }, packages: { [key]: pkg('dom', { react: 'link:packages/react' }, { peerDependencies: { react: spec } }) } })
    const path = 'workspace:/w/packages/react'
    for (const key of ['dom@1.0.0(react@packages+react)', `dom@1.0.0(${'a'.repeat(32)})`]) {
      assert.throws(() => run(key, path), /^DeptreeError: packages\["dom@1\.0\.0"\]: its peer "react" is a path, "workspace:\/w\/packages\/react", which pnpm 11 and 12 refuse$/u, key)
      run(key, 'workspace:*')
    }
    run('dom@1.0.0(x@1.0.0(react@packages+react))', path)
  })

  it('refuses any other', async () => {
    const refused = /^DeptreeError: snapshots\["a@1\.0\.0"\]: its "t" is the directory "vendor\/t", which no project, override or package extension gives it, and which pnpm 11 and 12 refuse$/u
    const linked = await locked({ links: 'link:vendor/t' })
    for (const lockfile of [linked, await locked({ links: 'link:vendor/t', inner: true }), await locked()]) assert.throws(() => check(lockfile), refused)
    assert.throws(() => check(linked, { 'b>t': 'link:vendor/t', t: 'link:vendor/u' }), refused)
    for (const selector of ['b*>t', 'a>u*']) assert.throws(() => check(linked, { [selector]: 'link:vendor/t' }), refused)
    assert.throws(() => check(linked, {}, { 'a@2': { dependencies: { t: 'link:vendor/t' } } }), refused)
    assert.throws(() => check(linked, { 't@^1': 'link:vendor/t' }), /an override with a range for "t" names its directory/u)
  })
})
