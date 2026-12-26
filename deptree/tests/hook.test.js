import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { listExtensions } from '../src/pnpm/extensions.js'
import { createHook } from '../src/pnpm/hook.js'
import { listOverrides } from '../src/pnpm/overrides.js'

// Checked against pnpm 10.33.4's own createVersionsOverrider on the cases
// in the commit that brought it, with no difference.
const hook = (overrides, ignored = []) => createHook({ overrides: listOverrides(overrides, {}), ignored })

describe('createHook', () => {
  it('replaces a dependency an override targets, and removes one overridden with -', () => {
    const read = hook({ chalk: '4.1.1', 'ms@^2.0.0': '2.1.2', debug: '-' })({ dependencies: { chalk: '4.1.2', ms: '^2.0.0', debug: '4.3.4' }, devDependencies: { ms: '1.0.0' } }, 'x')
    assert.deepEqual(read, { dependencies: { chalk: '4.1.1', ms: '2.1.2' }, devDependencies: { ms: '1.0.0' } })
  })

  // pnpm's "most specific" is its sort's: for `1.0.0` it takes `ms` alone
  // over `ms@<2`, which pnpm 10.33.4's own code does too.
  it('takes the override pnpm takes as most specific, and one scoped to the package over any', () => {
    const overrides = { 'ms@<2': '1.0.0', ms: '2.1.3', 'ms@^2.1.0': '2.1.2', 'root@^1>foo': '1.0.1', foo: '2.0.0' }
    assert.deepEqual(hook(overrides)({ name: 'root', version: '1.2.0', dependencies: { ms: '^2.1.0', foo: '^1.0.0' } }, 'x').dependencies, { ms: '2.1.2', foo: '1.0.1' })
    assert.deepEqual(hook(overrides)({ name: 'root', version: '2.0.0', dependencies: { ms: '1.0.0', foo: '^1.0.0' } }, 'x').dependencies, { ms: '2.1.3', foo: '2.0.0' })
  })

  // As pnpm 11.29.0 and 12.25.1 install, either order: the first that no
  // other is narrower than, as from 11.28.13 and 12.22.
  it('takes, for pnpm 11 and 12, the override no other is narrower than, whatever their order', () => {
    const hook11 = (overrides, major = 11) => createHook({ overrides: listOverrides(overrides, {}, major), ignored: [], major })
    for (const major of [11, 12]) {
      for (const overrides of [{ ms: '2.1.3', 'ms@^2.1.0': '2.1.2' }, { 'ms@^2.1.0': '2.1.2', ms: '2.1.3' }]) {
        assert.deepEqual(hook11(overrides, major)({ dependencies: { ms: '^2.1.0' } }, 'x').dependencies, { ms: '2.1.2' })
      }
      assert.deepEqual(hook11({ 'ms@<2': '1.0.0', ms: '2.1.3' }, major)({ dependencies: { ms: '1.0.0' } }, 'x').dependencies, { ms: '1.0.0' })
      // Neither is narrower than the other, by both ranges: the first is taken.
      assert.deepEqual(hook11({ 'root@^1>ms': '1.0.0', 'root>ms@^2': '2.0.0' }, major)({ name: 'root', version: '1.0.0', dependencies: { ms: '^2.0.0' } }, 'x').dependencies, { ms: '1.0.0' })
      assert.deepEqual(hook11({ 'root>ms@^2': '2.0.0', 'root@^1>ms': '1.0.0' }, major)({ name: 'root', version: '1.0.0', dependencies: { ms: '^2.0.0' } }, 'x').dependencies, { ms: '2.0.0' })
      assert.deepEqual(hook11({ 'ms@^2': '2.0.0', 'ms@2': '2.0.0' }, major)({ dependencies: { ms: '^2.0.0' } }, 'x').dependencies, { ms: '2.0.0' })
      assert.deepEqual(hook11({ 'ms@^2': '2.1.0', 'ms@2': '2.0.0' }, major)({ dependencies: { ms: '^2.0.0' } }, 'x').dependencies, { ms: '2.1.0' }, 'the same versions, written otherwise')
    }
  })

  // As pnpm 11.29.1 and 12.30.1 resolve, either order: by its isSubRange, a
  // range is narrower than another that holds every release and prerelease
  // it does, and not the other way; of two neither holds, the first is taken.
  it('takes, for pnpm 11 and 12, the override whose range another\'s holds', () => {
    const picked = (pair, spec, major) => ['AB', 'BA'].map((order) => {
      const name = pair[0][0].slice(0, pair[0][0].indexOf('@', 1))
      const overrides = Object.fromEntries(order === 'AB' ? pair : pair.toReversed())
      return createHook({ overrides: listOverrides(overrides, {}, major), ignored: [], major })({ dependencies: { [name]: spec } }, 'x').dependencies[name]
    })
    const cases = [
      [[['semver@<4.3.2', '4.3.2'], ['semver@>=2.0.0-alpha <5.7.2', '5.7.2']], '^4.0.0', ['4.3.2', '5.7.2']],
      [[['bl@<0.9.5', '0.9.5'], ['bl@<1.2.3', '1.2.3']], '^0.9.0', ['0.9.5', '0.9.5']],
      [[['vite@>=7.0.0 <7.3.8', '7.3.8'], ['vite@>=6.0.0 <6.4.6', '6.4.6']], '>=6.0.0 <8.0.0', ['7.3.8', '6.4.6']],
      [[['ms@>=2.0.0-alpha <3', '1.0.0'], ['ms@>=2.0.0 <3', '2.0.0']], '^2.0.0', ['2.0.0', '2.0.0']],
      [[['ms@>=2.0.0-alpha <3', '1.0.0'], ['ms@>=2.0.0-beta <3', '2.0.0']], '^2.0.0', ['2.0.0', '2.0.0']],
      [[['ms@>=1.2.3-beta.2 <2', '1.0.0'], ['ms@>=1.2.3-beta.10 <2', '2.0.0']], '^1.0.0', ['2.0.0', '2.0.0']],
      [[['ms@^1.2.3-beta.1', '1.0.0'], ['ms@>=1.2.3 <2', '2.0.0']], '^1.2.3', ['2.0.0', '2.0.0']],
      [[['ms@>=1.0.0 <1.5.0 || >=2.0.0 <2.5.0', '1.0.0'], ['ms@>=1.2.0 <1.4.0 || >=2.1.0 <2.2.0', '2.0.0']], '^1.0.0 || ^2.0.0', ['2.0.0', '2.0.0']],
      [[['ms@>=1.0.0 <1.5.0 || >=2.0.0 <2.5.0', '1.0.0'], ['ms@>=1.2.0 <1.4.0 || >=2.1.0 <3', '2.0.0']], '^1.0.0 || ^2.0.0', ['1.0.0', '2.0.0']],
      [[['ms@>1.0.0', '1.0.0'], ['ms@>=1.0.1', '2.0.0']], '^1.0.0', ['1.0.0', '2.0.0']],
      [[['ms@<2.0.0-0', '1.0.0'], ['ms@<2.0.0', '2.0.0']], '^1.0.0', ['1.0.0', '2.0.0']],
      [[['ms@<=1.0.0-rc.5', '1.0.0'], ['ms@<1.0.0-rc.5', '2.0.0']], '>=1.0.0-0 <1.0.1', ['2.0.0', '2.0.0']],
      [[['ms@1.x', '1.0.0'], ['ms@latest', '2.0.0']], '^1.0.0', ['1.0.0', '1.0.0']],
    ]
    for (const [pair, spec, wanted] of cases) {
      for (const major of [11, 12]) assert.deepEqual(picked(pair, spec, major), wanted, `${pair.map(([selector]) => selector).join(', ')} for ${spec}`)
    }
  })

  // As pnpm 11.28.11, 11.28.12, 12.19.0 and 12.20.0 resolve and hold a lockfile to.
  it('holds a range to the catalog entry a dependency names, for pnpm from 11.28.12 and 12.20', () => {
    const catalogs = { __proto__: null, default: { foo: '^1.0.0' }, next: { foo: '^2.0.0' } }
    const read = (overrides, pnpm, spec = 'catalog:') => {
      const major = Number(pnpm.split('.')[0])
      return createHook({ overrides: listOverrides(overrides, catalogs, major), ignored: [], major, pnpm, catalogs })({ name: 'root', version: '1.0.0', dependencies: { foo: spec } }, 'x').dependencies.foo
    }
    for (const pnpm of ['11.28.12', '11.29.1', '12.20.0', '12.31.0']) {
      assert.equal(read({ 'foo@<1.5.0': '>=1.5.0' }, pnpm), '>=1.5.0', pnpm)
      assert.equal(read({ 'root>foo@2': '1.0.0', 'foo@^2': '1.5.0' }, pnpm, 'catalog:next'), '1.0.0', pnpm)
      assert.equal(read({ 'foo@<1.0.0': '2.0.0' }, pnpm), 'catalog:', pnpm)
      assert.equal(read({ 'foo@<1.0.0': '2.0.0' }, pnpm, 'catalog:none'), 'catalog:none', pnpm)
    }
    for (const pnpm of ['10.34.10', '11.28.11', '12.19.0']) assert.equal(read({ 'foo@<1.5.0': '>=1.5.0' }, pnpm), 'catalog:', pnpm)
  })

  it('overrides a peer in place where the override is a range, and as a dependency where it is not', () => {
    const read = hook({ react: '18.2.0', 'react-dom': 'npm:react-dom@18.2.0', gone: '-' })({ peerDependencies: { react: '^18.0.0', 'react-dom': '^18.0.0', gone: '*' } }, 'x')
    assert.deepEqual(read, { peerDependencies: { react: '18.2.0', 'react-dom': '^18.0.0' }, dependencies: { 'react-dom': 'npm:react-dom@18.2.0' } })
  })

  // As pnpm 12.16.0, 12.17.0 and 12.31.0 resolve them.
  it('leaves a peer as it is where the override is no range, and removes an optional dependency for good, for pnpm from 12.17', () => {
    const read = (overrides, pnpm, manifest) => createHook({ overrides: listOverrides(overrides, {}, 12, pnpm), ignored: [], major: 12, pnpm })(manifest, 'x')
    const peer = { peerDependencies: { types: '*', react: '^18.0.0' }, peerDependenciesMeta: { types: { optional: true } } }
    const fork = { types: 'npm:fork@1.0.0', react: '18.2.0' }
    const both = { dependencies: { foo: '^1.0.0', bar: '1' }, optionalDependencies: { foo: '^2.0.0' } }
    for (const pnpm of ['12.17.0', '12.31.0']) {
      assert.deepEqual(read(fork, pnpm, peer), { ...peer, dependencies: {}, peerDependencies: { types: '*', react: '18.2.0' } }, pnpm)
      assert.deepEqual(read({ 'foo@^2': '-' }, pnpm, both), { dependencies: { bar: '1' }, optionalDependencies: {} }, pnpm)
    }
    assert.deepEqual(read(fork, '12.16.0', peer).dependencies, { types: 'npm:fork@1.0.0' })
    assert.deepEqual(read({ 'foo@^2': '-' }, '12.16.0', both), { dependencies: { foo: '^1.0.0', bar: '1' }, optionalDependencies: {} })
  })

  // As pnpm 12.17.0 and 12.31.0 resolve them, whatever the order they are listed in.
  it('takes a wildcard, and a kind of dependency, for pnpm from 12.17', () => {
    const manifest = { name: 'x', version: '1.0.0', dependencies: { '@s/a': '^1.0.0', c: '^1.0.0' }, devDependencies: { c: '^1.0.0' }, optionalDependencies: { '@s/b': '^1.0.0' }, peerDependencies: { c: '^2.0.0' } }
    const read = (overrides, pnpm = '12.17.0') => {
      const [given, turned] = [overrides, overrides.toReversed()].map((list) => {
        const { dependencies, devDependencies, optionalDependencies, peerDependencies } = createHook({ overrides: listOverrides(Object.fromEntries(list), {}, 12, pnpm), ignored: [], major: 12, pnpm })(manifest, 'x')
        return { ...dependencies, 'c dev': devDependencies.c, 'c peer': peerDependencies.c, ...optionalDependencies }
      })
      assert.deepEqual(given, turned)
      return given
    }
    const as = { '@s/a': '^1.0.0', '@s/b': '^1.0.0', c: '^1.0.0', 'c dev': '^1.0.0', 'c peer': '^2.0.0' }
    assert.deepEqual(read([]), as)
    assert.deepEqual(read([['@s/*', '1.0.0']]), { ...as, '@s/a': '1.0.0', '@s/b': '1.0.0' })
    assert.deepEqual(read([['@s/*', '1.0.0']], '12.16.0'), as)
    assert.deepEqual(read([['@s/*', '1.0.0'], ['@s/a', '1.1.0']]), { ...as, '@s/a': '1.1.0', '@s/b': '1.0.0' })
    assert.deepEqual(read([['@s/*@^1.1.0', '1.1.0'], ['*@>=1.0.0 <2', '1.2.0'], ['*@2', '-']]), { '@s/a': '1.1.0', '@s/b': '1.1.0', c: '1.2.0', 'c dev': '1.2.0', 'c peer': undefined })
    assert.deepEqual(read([['c:prod', '1.1.0'], ['c:peer', '1.2.0'], ['@s/*:optional', '-']]), { '@s/a': '^1.0.0', c: '1.1.0', 'c dev': '^1.0.0', 'c peer': '1.2.0' })
    assert.deepEqual(read([['c:prod', '1.1.0'], ['c', '1.0.0']]), { ...as, c: '1.1.0', 'c dev': '1.0.0', 'c peer': '1.0.0' })
    assert.deepEqual(read([['*>@s/a', '1.0.0'], ['x>@s/*', '1.1.0'], ['@s/a', '1.2.0'], ['x*@2>c', '1.0.0'], ['y*>c', '1.0.0']]), { ...as, '@s/a': '1.1.0', '@s/b': '1.1.0' })
    assert.deepEqual(read([['*>c', '1.1.0'], ['c@^1.0.0', '1.0.0']]), { ...as, c: '1.1.0', 'c dev': '1.1.0', 'c peer': '1.1.0' })
    for (const [name, c] of [['', '2.0.0'], [undefined, '1'], [null, '1'], [5, '1']]) {
      const { dependencies } = createHook({ overrides: listOverrides({ '*>c': '2.0.0' }, {}, 12, '12.31.0'), ignored: [], major: 12, pnpm: '12.31.0' })({ name, dependencies: { c: '1' } }, 'x')
      assert.equal(dependencies.c, c, `a wildcard is of no package that has no name: ${name}`)
    }
  })

  it('removes an ignored optional dependency, from dependencies too', () => {
    const read = hook({}, ['fsevents', '@esbuild/*'])({ dependencies: { fsevents: '2', a: '1' }, optionalDependencies: { fsevents: '2', '@esbuild/linux-x64': '1', b: '1' } }, 'x')
    assert.deepEqual(read, { dependencies: { a: '1' }, optionalDependencies: { b: '1' } })
  })

  // pnpm 10 does not take a path alone for a directory, so leaves it.
  it('writes an override to a directory into a project relative to it, and refuses a malformed package.json', () => {
    const local = hook({ a: 'link:vendor/a', b: 'file:./b/', c: './c' })
    assert.deepEqual(local({ dependencies: { a: '1', b: '1', c: '1' } }, 'x', { dir: 'packages/x' }).dependencies, { a: 'link:../../vendor/a', b: 'file:../../b', c: './c' })
    assert.deepEqual(local({ dependencies: { a: '1' } }, 'x', { dir: '.' }).dependencies, { a: 'link:vendor/a' })
    assert.deepEqual(local({ dependencies: { a: '1' } }, 'x').dependencies, { a: 'link:vendor/a' }, 'a package\'s is read by its names alone')
    assert.throws(() => hook({})({ dependencies: { a: 1 } }, 'x'), /^DeptreeError: x\.dependencies: expected a mapping of names to specifiers$/u)
  })

  // pnpm 11 converges where no other override is chosen, drops a peer's
  // meta with the peer, and writes a path alone relative to a project too.
  it('reads overrides as pnpm 11 does', () => {
    const hook11 = (overrides) => createHook({ overrides: listOverrides(overrides, {}, 11), ignored: [], major: 11 })
    const converging = hook11({ 'foo@': '1.2.3', 'bar@': '2.0.0', bar: '3.0.0' })({ dependencies: { foo: '^1.0.0', bar: '^2.0.0' }, devDependencies: { foo: '^2.0.0' }, peerDependencies: { foo: '1.x' } }, 'x')
    assert.deepEqual(converging, { dependencies: { foo: '1.2.3', bar: '3.0.0' }, devDependencies: { foo: '^2.0.0' }, peerDependencies: { foo: '1.2.3' } })
    const gone = hook11({ p: '-' })({ peerDependencies: { p: '1', q: '1' }, peerDependenciesMeta: { p: { optional: true }, q: { optional: true } } }, 'x')
    assert.deepEqual(gone, { dependencies: {}, peerDependencies: { q: '1' }, peerDependenciesMeta: { q: { optional: true } } })
    const local = hook11({ a: 'link:packages/a', b: 'file:./b/', c: './c' })
    assert.deepEqual(local({ dependencies: { a: '1', b: '1', c: '1' } }, 'x', { dir: 'packages/x' }).dependencies, { a: 'link:../a', b: 'file:../../b', c: '../../c' })
    assert.deepEqual(local({ dependencies: { a: '1', c: '1' } }, 'x', { dir: '.' }).dependencies, { a: 'link:packages/a', c: './c' })
    for (const spec of ['link:/abs', 'file:~/x', '~/x', '../d', 'link:a/../../d', 'link:C:/x']) {
      assert.throws(() => listOverrides({ a: spec }, {}, 11), /^DeptreeError: overrides\["a"\]: ".*" is not a directory under the lockfile's, which is not supported$/u, spec)
    }
  })

  // As pnpm 11.28.7, 12.15.0 and later record it. Before, the path is the project's own.
  it('writes an override to a `workspace:` path relative to a project, for pnpm from 11.28.7 and 12.15', () => {
    const read = (spec, pnpm, dir) => {
      const major = Number(pnpm.split('.')[0])
      return createHook({ overrides: listOverrides({ lib: spec }, {}, major, pnpm), ignored: [], major, pnpm })({ dependencies: { lib: '1' } }, 'x', { dir }).dependencies.lib
    }
    for (const pnpm of ['11.28.7', '11.29.1', '12.15.0', '12.31.0']) {
      const dirs = ['.', 'packages/a', 'packages/lib/sub', 'packages', undefined]
      assert.deepEqual(dirs.map((dir) => read('workspace:./packages/lib/', pnpm, dir)), ['workspace:./packages/lib', 'workspace:../lib', 'workspace:..', 'workspace:./lib', 'workspace:./packages/lib/'], pnpm)
      assert.equal(read('workspace:.', pnpm, 'packages/a'), 'workspace:../..', pnpm)
      for (const range of ['workspace:*', 'workspace:^1.0.0']) assert.equal(read(range, pnpm, 'packages/a'), range, pnpm)
      assert.equal(read('workspace:../lib', pnpm, '.'), 'workspace:../lib', pnpm)
    }
    for (const pnpm of ['10.34.10', '11.28.6', '12.14.0']) assert.equal(read('workspace:./packages/lib', pnpm, 'packages/a'), 'workspace:./packages/lib', pnpm)
  })

  it('leaves the package.json it is given as it was', () => {
    const manifest = { dependencies: { chalk: '4.1.2' } }
    hook({ chalk: '4.1.1' })(manifest, 'x')
    assert.deepEqual(manifest, { dependencies: { chalk: '4.1.2' } })
  })

  // semver throws a TypeError on such a version, as pnpm then fails.
  it('refuses a version that is no string where an override names the package with a range', () => {
    const scoped = hook({ 'root@^1>ms': '1.0.0' })
    for (const version of [1, { major: 1 }, true]) {
      assert.throws(() => scoped({ name: 'root', version, dependencies: { ms: '2.0.0' } }, 'x'), /^DeptreeError: x\.version: not a string, which pnpm fails on where an override names this package with a range$/u)
    }
    assert.deepEqual(scoped({ name: 'root', dependencies: { ms: '2.0.0' } }, 'x').dependencies, { ms: '2.0.0' })
    assert.deepEqual(hook({ 'root>ms': '1.0.0' })({ name: 'root', version: 1, dependencies: { ms: '2.0.0' } }, 'x').dependencies, { ms: '1.0.0' })
  })

  // structuredClone recurses, and runs out of stack on one some thousands deep.
  it('refuses a package.json nested deeper than any is, before it copies it', () => {
    let deep = {}
    for (let i = 0; i < 20_000; i++) deep = { x: deep }
    assert.throws(() => hook({})({ name: 'a', deep }, 'x'), /^DeptreeError: x: nested more than 100 deep, which is not supported$/u)
  })
})

// Checked against pnpm 10.34.9's own createPackageExtender, which pnpm
// 11.28.11 has too, on 20,000 random package.jsons and extensions, the order
// of the names among it. Real installs by pnpm 12 resolve alike.
describe('createHook with package extensions', () => {
  const extended = (packageExtensions, { overrides = {}, ignored = [], major = 10 } = {}) => createHook({ overrides: listOverrides(overrides, {}, major), extensions: listExtensions(packageExtensions, major), ignored, major })

  it('adds what an extension has to a package.json of the name it gives', () => {
    const read = extended({ a: { dependencies: { typescript: '5.9.3' }, peerDependencies: { react: '*' }, peerDependenciesMeta: { react: { optional: true } } }, b: { optionalDependencies: { x: '1' } } })
    assert.deepEqual(read({ name: 'a', version: '1.0.0' }, 'x'), { name: 'a', version: '1.0.0', dependencies: { typescript: '5.9.3' }, peerDependencies: { react: '*' }, peerDependenciesMeta: { react: { optional: true } } })
    assert.deepEqual(read({ name: 'b' }, 'x'), { name: 'b', optionalDependencies: { x: '1' } })
    assert.deepEqual(read({ name: 'c', dependencies: { y: '1' } }, 'x'), { name: 'c', dependencies: { y: '1' } })
    assert.deepEqual(read({ dependencies: { y: '1' } }, 'x'), { dependencies: { y: '1' } }, 'none has no name')
  })

  it('keeps a package.json\'s own entry in a field, and of two extensions the first\'s', () => {
    const read = extended({ 'a@1': { dependencies: { x: '1.1.0', y: '1.0.0' } }, a: { dependencies: { x: '2.0.0', z: '3.0.0' }, optionalDependencies: { y: '4.0.0' } } })
    const both = read({ name: 'a', version: '1.5.0', dependencies: { y: '9.9.9' }, devDependencies: { z: '0.0.1' } }, 'x')
    assert.deepEqual(both, { name: 'a', version: '1.5.0', dependencies: { x: '1.1.0', z: '3.0.0', y: '9.9.9' }, optionalDependencies: { y: '4.0.0' }, devDependencies: { z: '0.0.1' } })
    assert.deepEqual(Object.keys(both.dependencies), ['x', 'z', 'y'], 'in the order pnpm has them')
    assert.deepEqual(read({ name: 'a', version: '2.0.0' }, 'x').dependencies, { x: '2.0.0', z: '3.0.0' })
  })

  // An empty range is `*`, and one that is no range takes nothing.
  it('extends by a selector with a range the versions semver has in it', () => {
    const read = extended({ 'a@^1': { dependencies: { x: '1' } }, 'a@': { dependencies: { any: '1' } }, 'a@latest': { dependencies: { never: '1' } } })
    const added = (version) => Object.keys(read({ name: 'a', version }, 'x').dependencies ?? {})
    assert.deepEqual([added('1.5.0'), added('2.0.0'), added('1.0.0-beta.1'), added(undefined), added(''), added('nope')], [['any', 'x'], ['any'], [], [], [], []])
    for (const version of [1, { major: 1 }, true]) {
      assert.throws(() => read({ name: 'a', version }, 'x'), /^DeptreeError: x\.version: not a string, which pnpm fails on where an extension names this package with a range$/u)
    }
    assert.deepEqual(read({ name: 'b', version: 1 }, 'x'), { name: 'b', version: 1 })
  })

  it('extends before it overrides, and before it leaves optional dependencies out', () => {
    const read = extended({ a: { dependencies: { ms: '2.1.3', gone: '1' }, optionalDependencies: { fsevents: '2', kept: '1' } } }, { overrides: { ms: '2.0.0', gone: '-', 'a>kept': '3' }, ignored: ['fsevents'] })
    assert.deepEqual(read({ name: 'a', version: '1.0.0' }, 'x'), { name: 'a', version: '1.0.0', dependencies: { ms: '2.0.0' }, optionalDependencies: { kept: '3' } })
  })
})
