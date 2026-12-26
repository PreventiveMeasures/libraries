import assert from 'node:assert/strict'
import { cpuUsage } from 'node:process'
import { describe, it } from 'node:test'
import { parsePnpmLockfile } from '@preventive/lockfile/pnpm.js'
import { listExtensions } from '../src/pnpm/extensions.js'
import { checkLocalChildren, checkLocalPeers } from '../src/pnpm/local.js'
import { listOverrides, parseSelector, selects } from '../src/pnpm/overrides.js'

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

// pnpm 12 from 12.17.0 reads a `*` and a kind of dependency; before, it takes the `*` as it is, and refuses the kind.
describe('parseSelector for pnpm 12.17', () => {
  const read = (selector) => parseSelector(selector, 'x', true)

  it('reads a wildcard and a kind of dependency', () => {
    for (const [selector, kind] of [['foo:prod', 'dependencies'], ['foo:optional', 'optionalDependencies'], ['foo:peer', 'peerDependencies']]) assert.deepEqual(read(selector), { target: { name: 'foo', range: undefined, kind } })
    assert.deepEqual(read('bar@1>foo@^2:peer'), { parent: { name: 'bar', range: '1' }, target: { name: 'foo', range: '^2', kind: 'peerDependencies' } })
    const { parent, target } = read('*r@1>@s/*')
    assert.deepEqual([parent.name, parent.range, target.name], ['*r', '1', '@s/*'])
    assert.deepEqual(['bar', 'baz', undefined].map((name) => selects(parent, name)), [true, false, false])
    assert.deepEqual(['@s/a', '@s/', '@t/a'].map((name) => selects(target, name)), [true, true, false])
    assert.deepEqual(parseSelector('@s/*', 'x'), { target: { name: '@s/*', range: undefined } })
  })

  it('refuses a kind of a parent, and a `:` in a range', () => {
    for (const selector of ['bar:prod>foo', 'foo@npm:bar@1', 'foo@:peer', 'foo:dev', ':peer']) assert.throws(() => read(selector), /^DeptreeError: x: pnpm cannot parse the selector/u, selector)
    assert.throws(() => parseSelector('foo:peer', 'x'), /pnpm cannot parse the selector/u)
  })

  it('refuses one as converging, or to a catalog', () => {
    const list = (overrides) => listOverrides(overrides, { __proto__: null, default: { '@s/a': '1.0.0' } }, 12, '12.17.0')
    assert.throws(() => list({ '@s/*@': '1.0.0' }), /^DeptreeError: overrides\["@s\/\*@"\]: an empty range with a wildcard or a kind of dependency is refused by pnpm 12$/u)
    assert.throws(() => list({ '@s/*': 'catalog:' }), /^DeptreeError: overrides\["@s\/\*"\]: an override of a wildcard to a catalog is not supported$/u)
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

  // As pnpm 11.27.1, 11.28.0, 12.6.0 and 12.7.0 lock each, or fail on it.
  it('trims each selector and side of it from 11.28.0 and 12.7.0, as the lockfile records it', () => {
    const at = (pnpm, overrides) => listOverrides(overrides, {}, Number(pnpm.slice(0, 2)), pnpm)
    const read = (pnpm, override) => at(pnpm, { [override]: '1.0.0' }).map(({ selector, parent, target }) => ({ selector, parent, target }))[0]
    const [bar, foo] = ['bar', 'foo'].map((name) => ({ name, range: undefined }))
    for (const pnpm of ['11.28.0', '11.29.1', '12.7.0', '12.31.0']) {
      assert.deepEqual(read(pnpm, ' foo '), { selector: 'foo', parent: undefined, target: foo }, pnpm)
      assert.deepEqual(read(pnpm, ' bar>foo '), { selector: 'bar>foo', parent: bar, target: foo }, pnpm)
      assert.deepEqual(read(pnpm, 'bar> foo'), { selector: 'bar> foo', parent: bar, target: foo }, pnpm)
      assert.throws(() => at(pnpm, { 'bar >foo': '1.0.0' }), /pnpm cannot parse the selector "bar >foo"/u, pnpm)
      assert.throws(() => at(pnpm, { foo: '1.0.0', ' foo': '2.0.0' }), /"foo" is another selector's too, once pnpm trims them/u, pnpm)
    }
    for (const pnpm of ['10.34.10', '11.0.0', '11.27.1', '12.0.0', '12.6.0']) {
      for (const selector of [' foo ', ' bar>foo ', 'bar> foo']) assert.throws(() => at(pnpm, { [selector]: '1.0.0' }), /^DeptreeError: overrides\["[^"]*"\]: pnpm cannot parse the selector/u, `${pnpm} ${selector}`)
      assert.deepEqual(read(pnpm, 'foo@^1.0.0 '), { selector: 'foo@^1.0.0 ', parent: undefined, target: { name: 'foo', range: '^1.0.0 ' } }, pnpm)
    }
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
  const check = (lockfile, overrides = {}, extensions = {}) => checkLocalChildren(lockfile, { overrides: listOverrides(overrides, {}, 11), extensions: listExtensions(extensions, 11) })

  it('takes a project, a peer an importer links too, or what an override or a package extension names', async () => {
    check(await locked({ links: 'link:packages/p' }))
    check(await locked({ links: 'link:vendor/t', peer: true }))
    check(await locked({ links: 'link:vendor/t', peer: true, inner: true }))
    check(await locked({ links: 'link:vendor/t' }), { t: 'link:./vendor/t' })
    check(await locked({ links: 'link:vendor/t' }), { 'a@1>t': 'link:vendor/t/' })
    check(await locked(), { t: 'file:./vendor/t' })
    checkLocalChildren(await locked({ links: 'link:vendor/t' }), { overrides: listOverrides({ '*@1>t*': 'link:vendor/t' }, {}, 12, '12.31.0'), extensions: [] })
    check(await locked({ links: 'link:vendor/t' }), {}, { 'a@1': { dependencies: { t: 'link:vendor/t' } } })
  })

  // As pnpm 11.29.1 and 12.31.0 install and refuse them. `root` and `inner` are the names two projects depend on, of
  // `react`, a directory, `app` and `host`, a directory too, which depend on it, and `dom`, which has it as a peer.
  it('takes a directory package for a peer where each project that reaches it has it, or an override gives it one it reaches', async () => {
    const DIRECTORY = (name) => ({ version: `file:${name}`, entry: `  ${name}@file:${name}:\n    resolution: {directory: ${name}, type: directory}\n` })
    const PACKAGES = {
      app: { version: '1.0.0', entry: `  app@1.0.0:\n    resolution: {integrity: ${I}}\n`, needs: ['react'] },
      dom: { version: '1.0.0(react@file:react)', entry: `  dom@1.0.0:\n    resolution: {integrity: ${I}}\n    peerDependencies:\n      react: '*'\n`, needs: ['react'] },
      host: { ...DIRECTORY('host'), needs: ['dom', 'react'] },
      react: { ...DIRECTORY('react'), needs: [] },
    }
    const listed = (names, line) => (names.length === 0 ? ' {}\n' : `\n    dependencies:\n${names.map((name) => `      ${name}:${line(PACKAGES[name].version)}\n`).join('')}`)
    const importer = (names) => listed(names, (version) => `\n        specifier: x\n        version: ${version}`)
    const peered = async (root, inner = []) => {
      const reached = new Set([...root, ...inner])
      for (const name of reached) for (const needed of PACKAGES[name].needs) reached.add(needed)
      const names = [...reached].sort()
      return (await parsePnpmLockfile(`lockfileVersion: '9.0'\n\nimporters:\n\n  .:${importer(root)}\n  packages/p:${importer(inner)}\npackages:\n\n${names.map((name) => PACKAGES[name].entry).join('\n')}\nsnapshots:\n\n${names.map((name) => `  ${name}@${PACKAGES[name].version}:${listed(PACKAGES[name].needs, (version) => ` ${version}`)}`).join('\n')}`)).lockfile
    }
    const over = { 'app>react': 'file:react' }
    for (const lists of [[['react', 'dom']], [['host']], [['app', 'dom']], [['host'], ['react', 'dom']]]) check(await peered(...lists), over)
    check(await peered(['react', 'dom']), { ...over, 'react@^1.0.0': 'file:react' })
    const refused = new RegExp(`^DeptreeError: snapshots\\[${RegExp.escape('"dom@1.0.0(react@file:react)"')}\\]: its "react" is the directory "react", which no project, override or package extension gives it, and which pnpm 11 and 12 refuse$`, 'u')
    for (const lists of [[['dom']], [['react'], ['dom']], [['react', 'dom'], ['dom']], [['app'], ['dom']]]) {
      const lockfile = await peered(...lists)
      assert.throws(() => check(lockfile, over), refused, JSON.stringify(lists))
      check(lockfile, { react: 'file:react' })
    }
  })

  it('takes time linear in the projects and the packages each reaches', () => {
    const [projects, length] = [2000, 5000]
    const pkg = (name, fields) => ({ name, version: '1.0.0', resolution: {}, dependencies: {}, optionalDependencies: {}, peerDependencies: {}, peerDependenciesMeta: {}, ...fields })
    const lockfile = {
      importers: Object.fromEntries(Array.from({ length: projects }, (_, i) => [`p/${i}`, { dependencies: { c0: 'c0@1.0.0' }, devDependencies: {}, optionalDependencies: {} }])),
      packages: {
        ...Object.fromEntries(Array.from({ length }, (_, i) => [`c${i}@1.0.0`, pkg(`c${i}`, { dependencies: i + 1 < length ? { [`c${i + 1}`]: `c${i + 1}@1.0.0` } : { app: 'app@1.0.0' } })])),
        'app@1.0.0': pkg('app', { dependencies: { dom: 'dom@1.0.0(react@file:react)', react: 'react@file:react' } }),
        'dom@1.0.0(react@file:react)': pkg('dom', { dependencies: { react: 'react@file:react' }, peerDependencies: { react: '*' } }),
        'react@file:react': pkg('react', { version: undefined, resolution: { type: 'directory', directory: 'react' } }),
      },
    }
    const start = cpuUsage()
    check(lockfile, { 'app>react': 'file:react' })
    const { user, system } = cpuUsage(start)
    assert.ok(user + system < 1_000_000, `${(user + system) / 1000}ms`)
  })

  it('refuses any other', async () => {
    const refused = /^DeptreeError: snapshots\["a@1\.0\.0"\]: its "t" is the directory "vendor\/t", which no project, override or package extension gives it, and which pnpm 11 and 12 refuse$/u
    const linked = await locked({ links: 'link:vendor/t' })
    assert.throws(() => check(linked), refused)
    for (const lockfile of [await locked({ links: 'link:vendor/t', peer: false }), await locked({ links: 'link:vendor/t', inner: true }), await locked()]) assert.throws(() => check(lockfile), refused)
    assert.throws(() => check(linked, { 'b>t': 'link:vendor/t', t: 'link:vendor/u' }), refused)
    assert.throws(() => check(linked, {}, { 'a@2': { dependencies: { t: 'link:vendor/t' } } }), refused)
    assert.throws(() => check(linked, { 't@^1': 'link:vendor/t' }), /an override with a range for "t" names its directory/u)
  })
})

// As pnpm 11.29.1, 12.23.0 and 12.31.0 refuse the lockfile pnpm 11.28.13 writes, or install it, and 12.22.0 installs it.
describe('checkLocalPeers', () => {
  const REACT = 'workspace:/w/packages/react'
  const locked = (suffix, spec = REACT) => {
    const dom = { resolution: {}, dependencies: { react: 'link:packages/react' }, optionalDependencies: {}, peerDependencies: { react: spec }, peerDependenciesMeta: {} }
    return { packages: { [`dom@1.0.0${suffix}`]: dom } }
  }
  const check = (lockfile, pnpm) => checkLocalPeers(lockfile, { pnpm, major: Number(pnpm.split('.')[0]) })

  it('refuses a peer an override made a path, where it is resolved, for pnpm from 11.29 and 12.23', () => {
    for (const suffix of ['(react@packages+react)', '(patch_hash=a)(@s/x@1.0.0(y@1.0.0))(react@packages+react)', `(${'a'.repeat(32)})`]) {
      for (const pnpm of ['11.29.0', '12.23.0', '12.31.0']) assert.throws(() => check(locked(suffix), pnpm), new RegExp(`^DeptreeError: packages\\["dom@1\\.0\\.0"\\]: its peer "react" is a path, "${REACT}", which pnpm ${RegExp.escape(pnpm)} refuses$`, 'u'), suffix)
      for (const pnpm of ['10.34.10', '11.28.13', '12.22.0']) check(locked(suffix), pnpm)
    }
  })

  it('takes one that is a dependency too, and not resolved as a peer, or a range', () => {
    for (const suffix of ['', '(patch_hash=a)', '(x@1.0.0(react@packages+react))', '(react-dom@1.0.0)']) check(locked(suffix), '12.31.0')
    for (const spec of ['workspace:*', 'workspace:^1.0.0', '^1.0.0']) check(locked('(react@1.0.0)', spec), '12.31.0')
    const { packages } = locked('(react@packages+react)')
    check({ packages: { 'dom@file:dom(react@packages+react)': { ...packages['dom@1.0.0(react@packages+react)'], resolution: { type: 'directory', directory: 'dom' } } } }, '12.31.0')
  })
})
