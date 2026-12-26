import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parsePnpmLockfile } from '@preventive/lockfile/pnpm.js'
import { listExtensions } from '../src/pnpm/extensions.js'
import { createHook } from '../src/pnpm/hook.js'
import { listOverrides } from '../src/pnpm/overrides.js'
import { checkProjects, readManifests } from '../src/pnpm/projects.js'
import { HOST } from './registry.js'

// As pnpm's satisfiesPackageManifest holds a project to its importer.

const I = 'sha512-z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg/SpIdNs6c5H0NE8XYXysP+DGNKHfuwvY7kxvUdBeoGlODJ6+SfaPg=='

const LOCKFILE = (await parsePnpmLockfile(`lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      q:
        specifier: ^1.0.0
        version: 1.2.0
      r:
        specifier: npm:q@1.2.0
        version: q@1.2.0
    devDependencies:
      l:
        specifier: link:../l
        version: link:../l

packages:

  q@1.2.0:
    resolution: {integrity: ${I}}

snapshots:

  q@1.2.0: {}
`)).lockfile

const MANIFEST = { dependencies: { q: '^1.0.0', r: 'npm:q@1.2.0' }, devDependencies: { l: 'link:../l' } }
const SETTINGS = { autoInstallPeers: true, engineStrict: false }
// structuredClone loses the null prototype the reader gives importers.
const cloned = () => { const lockfile = structuredClone(LOCKFILE); Object.setPrototypeOf(lockfile.importers, null); return lockfile }
const check = (manifest, { lockfile = LOCKFILE, hook = createHook({ overrides: [], ignored: [] }), host = { ...HOST, major: 10 }, ...settings } = {}) => {
  checkProjects(lockfile, new Map([['.', manifest]]), { hook, host, settings: { ...SETTINGS, ...settings } })
}

describe('checkProjects', () => {
  it('takes a package.json that asks for what the importer records', () => {
    check(MANIFEST)
    check({ ...MANIFEST, peerDependencies: { q: '^1.0.0' } })
    check({ ...MANIFEST, peerDependencies: { z: '1' } }, { autoInstallPeers: false })
  })

  const refused = [
    ['a changed specifier', { ...MANIFEST, dependencies: { ...MANIFEST.dependencies, q: '^1.1.0' } }, /the specifiers differ: "q" is "\^1\.0\.0" in the lockfile and "\^1\.1\.0" in package\.json/u],
    ['a dependency of another kind', { dependencies: { q: '^1.0.0' }, devDependencies: { ...MANIFEST.devDependencies, r: 'npm:q@1.2.0' } }, /dependencies in the lockfile do not match/u],
    ['a peer listed nowhere else', { ...MANIFEST, peerDependencies: { z: '1' } }, /"z" is nothing in the lockfile and "1" in package\.json/u],
    ['a publish directory', { ...MANIFEST, publishConfig: { directory: 'dist' } }, /publishDirectory/u],
    ['dependenciesMeta', { ...MANIFEST, dependenciesMeta: { q: { injected: true } } }, /dependenciesMeta differs/u],
    ['a specifier that is not a string', { ...MANIFEST, dependencies: { ...MANIFEST.dependencies, q: 1 } }, /^DeptreeError: manifests\["\."\]\.dependencies: expected a mapping of names to specifiers$/u],
    ['dependencies that are not a mapping', { ...MANIFEST, dependencies: ['q'] }, /^DeptreeError: manifests\["\."\]\.dependencies: expected a mapping of names to specifiers$/u],
  ]
  for (const [what, manifest, pattern] of refused) {
    it(`refuses ${what}`, () => assert.throws(() => check(manifest), pattern))
  }

  // pnpm runs package.json through its read-package hook first, so the
  // importer records an override of a direct dependency.
  it('holds an overridden or ignored direct dependency to the importer as pnpm reads it', () => {
    const hook = createHook({ overrides: listOverrides({ q: '^1.0.0', z: '-' }, {}), ignored: ['o'] })
    check({ ...MANIFEST, dependencies: { ...MANIFEST.dependencies, q: '^1.1.0', z: '1' }, optionalDependencies: { o: '1' } }, { hook })
    assert.throws(() => check({ ...MANIFEST, dependencies: { ...MANIFEST.dependencies, z: '1' } }), /"z" is nothing in the lockfile and "1" in package\.json/u)
    const local = createHook({ overrides: listOverrides({ q: 'link:vendor/q' }, {}), ignored: [] })
    assert.throws(() => check(MANIFEST, { hook: local }), /the specifiers differ: "q" is "\^1\.0\.0" in the lockfile and "link:vendor\/q" in package\.json/u)
  })

  // As real installs have it: each writes these lockfiles, and pnpm 12 before 12.4.0 refuses all but the root's.
  it('holds a project to a directory an override names, from where each pnpm takes it to be', async () => {
    const importer = (id, kind, spec, version) => `${id === '.' ? '' : '  .: {}\n\n'}  ${id}:\n    ${kind}:\n      c:\n        specifier: ${spec}\n        version: ${version}\n`
    const packages = '\npackages:\n\n  c@file:c:\n    resolution: {directory: c, type: directory}\n\nsnapshots:\n\n  c@file:c: {}\n'
    for (const protocol of ['file', 'link']) {
      for (const [id, kind, path] of [['.', 'dependencies', 'c'], ['packages/x', 'dependencies', '../../c'], ['packages/x', 'devDependencies', '../../c']]) {
        const spec = `${protocol}:${path}`
        const { lockfile } = await parsePnpmLockfile(`lockfileVersion: '9.0'\n\nimporters:\n\n${protocol === 'file' ? `${importer(id, kind, spec, 'file:c')}${packages}` : importer(id, kind, spec, spec)}`)
        const manifests = new Map([['.', {}], [id, { [kind]: { c: '1.0.0' } }]])
        for (const pnpm of ['10.34.10', '11.29.1', '12.0.0', '12.3.4', '12.4.0', '12.31.0']) {
          const major = Number(pnpm.slice(0, 2))
          const hook = createHook({ overrides: listOverrides({ c: `${protocol}:./c` }, {}, major, pnpm), ignored: [], major, pnpm })
          const holds = () => checkProjects(lockfile, manifests, { hook, host: { ...HOST, pnpm, major }, settings: SETTINGS })
          if (id === '.' || !['12.0.0', '12.3.4'].includes(pnpm)) holds()
          else assert.throws(holds, { name: 'DeptreeError', message: `manifests["packages/x"]: the lockfile is not up to date with this package.json, which a frozen install refuses: the specifiers differ: "c" is "${spec}" in the lockfile and "${protocol}:c" in package.json` }, pnpm)
        }
      }
    }
  })

  it('refuses a packageManager other than this pnpm, exactly', () => {
    check({ ...MANIFEST, packageManager: `pnpm@${HOST.pnpm}` })
    check({ ...MANIFEST, packageManager: `pnpm@${HOST.pnpm}+sha512.abc` })
    for (const packageManager of ['pnpm@10.0.0', 'pnpm@10', 'yarn@4.0.0', 'pnpm', 'pnpm@https://example.com/pnpm.tgz', 7]) {
      assert.throws(() => check({ ...MANIFEST, packageManager }), /^DeptreeError: manifests\["\."\]\.packageManager: /u, String(packageManager))
    }
  })

  // pnpm's packageIsInstallable for a project: a platform that does not
  // match only warns, and is found first, so the engines are not looked at.
  it('holds a project to its engines as pnpm does', () => {
    check({ ...MANIFEST, engines: { pnpm: '^10.0.0', node: '<10' } })
    assert.throws(() => check({ ...MANIFEST, engines: { pnpm: '>=11' } }), /its engines\.pnpm, ">=11", does not take pnpm 10\.33\.4, which pnpm refuses/u)
    assert.throws(() => check({ ...MANIFEST, engines: { node: '<10' } }, { engineStrict: true }), /its engines\.node, "<10", does not take Node 24\.15\.0, which engineStrict refuses/u)
    check({ ...MANIFEST, os: ['win32'], engines: { pnpm: '>=11' } })
    check({ ...MANIFEST, os: 'linux' })
  })

  it('holds a project to no engines.node for a Node unknown, but to a nodeVersion the settings name', () => {
    const engined = { ...MANIFEST, engines: { node: '<10' } }
    for (const major of [10, 12]) check(engined, { engineStrict: true, host: { ...HOST, pnpm: major === 10 ? HOST.pnpm : '12.8.1', node: undefined, major } })
    assert.throws(() => check(engined, { engineStrict: true, host: { ...HOST, node: undefined, major: 10 }, nodeVersion: '20.0.0' }), /its engines\.node, "<10", does not take Node 20\.0\.0, which engineStrict refuses/u)
  })

  it('refuses a runtime pnpm would download', () => {
    assert.throws(() => check({ ...MANIFEST, devEngines: { runtime: { name: 'node', version: '24.0.0', onFail: 'download' } } }), /^DeptreeError: manifests\["\."\]\.devEngines\.runtime: a node runtime to download is not supported$/u)
    check({ ...MANIFEST, devEngines: { runtime: { name: 'node', version: '24.0.0', onFail: 'warn' } } })
  })

  // pnpm 10 links what the lockfile says, but a lockfile pnpm writes links
  // a directory the package.json names there.
  it('refuses a link to another directory than the package.json names', () => {
    const lockfile = cloned()
    lockfile.importers['.'].devDependencies.l = 'link:../m'
    assert.throws(() => check(MANIFEST, { lockfile }), /^DeptreeError: manifests\["\."\]: the lockfile is not up to date with this package\.json, which a frozen install refuses: l is linked to "\.\.\/m", which is not where "link:\.\.\/l" leads$/u)
  })

  it('refuses a version the importer resolved outside its range', () => {
    const lockfile = cloned()
    lockfile.importers['.'].specifiers.q = '^2.0.0'
    assert.throws(() => check({ ...MANIFEST, dependencies: { ...MANIFEST.dependencies, q: '^2.0.0' } }, { lockfile }), /dependencies\.q resolved to "1\.2\.0", which is not in "\^2\.0\.0"/u)
  })

  const locked = async (spec, version = '1.3.0-beta.1') => (await parsePnpmLockfile(`lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      q:\n        specifier: '${spec}'\n        version: ${version}\n\npackages:\n\n  q@${version}:\n    resolution: {integrity: ${I}}\n\nsnapshots:\n\n  q@${version}: {}\n`)).lockfile
  const hostOf = (pnpm) => ({ ...HOST, pnpm, major: Number(pnpm.split('.')[0]) })

  it('checks no version before pnpm 10.15.0', async () => {
    const lockfile = await locked('^2.0.0', '1.2.0')
    check({ dependencies: { q: '^2.0.0' } }, { lockfile, host: hostOf('10.14.0') })
    assert.throws(() => check({ dependencies: { q: '^2.0.0' } }, { lockfile, host: hostOf('10.15.0') }), /dependencies\.q resolved to "1\.2\.0", which is not in "\^2\.0\.0"/u)
  })

  // pnpm resolves an any-version range to a prerelease `latest`, writing this lockfile, which pnpm takes from
  // 11.28.11, and pnpm 12 for `*` from 12.18.0 and for its other spellings from 12.30.0.
  it('takes a prerelease for an any-version range as each pnpm does', async () => {
    const taken = [
      ['10.14.0', ['*', 'x', '', '||', '>=1.0.0']],
      ['10.15.0', []],
      ['11.28.10', []],
      ['11.28.11', ['*', 'x', '', '||']],
      ['12.17.0', ['', '||']],
      ['12.18.0', ['*', '', '||']],
      ['12.29.0', ['*', '', '||']],
      ['12.30.0', ['*', 'x', '', '||']],
    ]
    for (const [pnpm, specs] of taken) {
      for (const spec of ['*', 'x', '', '||', '>=1.0.0']) {
        const run = async () => check({ dependencies: { q: spec } }, { lockfile: await locked(spec), host: hostOf(pnpm) })
        if (specs.includes(spec)) await run()
        else await assert.rejects(run, /dependencies\.q resolved to "1\.3\.0-beta\.1", which is not in "/u, `${pnpm} ${spec}`)
      }
    }
  })

  it('refuses an ill-formed range, which pnpm 12 reads loosely before 12.22', async () => {
    for (const spec of ['^1.0.0 || ', '1.2.0beta', '^1.0.0 foo']) {
      for (const pnpm of ['10.14.0', '12.21.0', '12.30.0']) {
        const lockfile = await locked(spec, '1.2.0')
        assert.throws(() => check({ dependencies: { q: spec } }, { lockfile, host: hostOf(pnpm) }), /^DeptreeError: manifests\["\."\]: not supported: "q" asks for ".+", an ill-formed range, which pnpm 12 reads loosely before 12\.22$/u)
      }
    }
  })

  // A package.json is a plain object, with Object.prototype's names in it.
  it('reads a dependency by a name Object.prototype has as package.json lists it', async () => {
    const importer = async (kind, version) => (await parsePnpmLockfile(`lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    ${kind}:\n      constructor:\n        specifier: ${version}\n        version: ${version}\n${version.startsWith('link:') ? '' : `\npackages:\n\n  constructor@1.0.0:\n    resolution: {integrity: ${I}}\n\nsnapshots:\n\n  constructor@1.0.0: {}\n`}`)).lockfile
    for (const host of [{ ...HOST, major: 10 }, { ...HOST, pnpm: '11.28.2', major: 11 }]) {
      check({ devDependencies: { constructor: '1.0.0' } }, { lockfile: await importer('devDependencies', '1.0.0'), host })
      check({ dependencies: { constructor: 'link:c' } }, { lockfile: await importer('dependencies', 'link:c'), host })
      const linked = await importer('dependencies', 'link:c')
      assert.throws(() => check({ devDependencies: { constructor: 'link:c' } }, { lockfile: linked, host }), /^DeptreeError: manifests\["\."\]: the lockfile is not up to date with this package\.json, which a frozen install refuses: devDependencies in the lockfile do not match the same field in package\.json$/u)
    }
  })
})

describe('checkProjects for pnpm 11', () => {
  const HOST_11 = { ...HOST, pnpm: '11.28.2', major: 11 }
  const check11 = (manifest, options) => check(manifest, { host: HOST_11, ...options })

  it('lets an optional dependency the importer has no specifier for go unresolved', () => {
    const manifest = { ...MANIFEST, optionalDependencies: { gone: '1.0.0' } }
    check11(manifest)
    assert.throws(() => check(manifest), /"gone" is nothing in the lockfile and "1\.0\.0" in package\.json/u, 'pnpm 10 refuses it')
  })

  it('takes git specifiers of one repository and commit alike', () => {
    const lockfile = cloned()
    lockfile.importers['.'].specifiers.r = 'github:o/r#v1'
    const manifest = (r) => ({ ...MANIFEST, dependencies: { ...MANIFEST.dependencies, r } })
    for (const same of ['o/r#v1', 'git+https://github.com/o/r.git#v1', 'https://github.com/o/r#v1', 'git://GitHub.com/o/r.git#v1']) check11(manifest(same), { lockfile })
    for (const other of ['o/r#v2', 'o/s#v1', 'git+https://example.com/o/r#v1']) assert.throws(() => check11(manifest(other), { lockfile }), /the specifiers differ/u, other)
    assert.throws(() => check(manifest('o/r#v1'), { lockfile }), /the specifiers differ/u, 'pnpm 10 takes only the same spelling')
  })

  it('holds a packageManager, or devEngines.packageManager, to what pnpm 11 runs', () => {
    check11({ ...MANIFEST, packageManager: 'pnpm@11.28.2' })
    assert.throws(() => check11({ ...MANIFEST, packageManager: 'pnpm@10.33.4' }), /packageManager: the project is installed by pnpm 10\.33\.4/u)
    check11({ ...MANIFEST, packageManager: 'pnpm@10.33.4' }, { pmOnFail: 'ignore' })
    check11({ ...MANIFEST, packageManager: 'yarn@4.0.0' }, { pmOnFail: 'warn' })
    const engine = (onFail) => ({ ...MANIFEST, devEngines: { packageManager: { name: 'pnpm', version: '^11.0.0', onFail } } })
    assert.throws(() => check11(engine('download')), /devEngines\.packageManager: not supported/u)
    assert.throws(() => check11(engine(undefined)), /devEngines\.packageManager: not supported/u)
    check11(engine('warn'))
    check11(engine('error'), { pmOnFail: 'ignore' })
    check11({ ...MANIFEST, devEngines: { packageManager: [{ name: 'pnpm' }, { name: 'yarn' }] } }, { pmOnFail: undefined })
  })

  it('checks the Node a root engines.runtime asks for with onFail error', () => {
    const runtime = (version, onFail = 'error') => ({ ...MANIFEST, engines: { runtime: { name: 'node', version, onFail } } })
    check11(runtime('>=24'))
    check11(runtime('<24', 'warn'))
    assert.throws(() => check11(runtime('<24')), /engines\.runtime: Node 24\.15\.0 is not in "<24", which pnpm 11 refuses/u)
    check11(runtime('<24'), { runtimeOnFail: 'ignore' })
    check11(runtime('<24'), { host: { ...HOST_11, node: undefined } })
    check(runtime('<24'))
    check11(runtime('>=20.x.0'), { host: { ...HOST_11, pnpm: '11.6.0' } })
    assert.throws(() => check11(runtime('>=20.x.0'), { host: { ...HOST_11, pnpm: '11.7.0' } }), /">=20\.x\.0" is not a range for Node, which pnpm 11 refuses/u)
    assert.throws(() => check11({ ...MANIFEST, devEngines: { runtime: { name: 'bun', version: '1', onFail: 'error' } } }), /the bun it runs on is checked by pnpm 11/u)
  })

  it('holds the importer\'s linkDirectory to publishConfig', () => {
    const lockfile = cloned()
    lockfile.importers['.'].publishDirectory = 'dist'
    const manifest = (linkDirectory) => ({ ...MANIFEST, publishConfig: { directory: 'dist', linkDirectory } })
    check11(manifest(undefined), { lockfile })
    assert.throws(() => check11(manifest(false), { lockfile }), /linkDirectory is true in the lockfile and publishConfig\.linkDirectory false/u)
    check(manifest(false), { lockfile })
  })
})

// pnpm 10.34.9, 11.28.11, 12.8.1 and 12.18.0 all add what such an extension
// has to the project's own dependencies, and so to its importer.
describe('checkProjects with package extensions', () => {
  const HOSTS = [{ ...HOST, major: 10 }, { ...HOST, pnpm: '11.28.2', major: 11 }, { ...HOST, pnpm: '12.8.1', major: 12 }]
  const extended = (manifest, packageExtensions, host = HOSTS[0]) => {
    const extensions = listExtensions(packageExtensions, host.major)
    checkProjects(LOCKFILE, new Map([['.', manifest]]), { hook: createHook({ overrides: [], extensions, ignored: [], major: host.major }), extensions, host, settings: SETTINGS })
  }

  it('refuses an extension that names a project, in its version', () => {
    const named = { name: 'app', version: '1.2.0', ...MANIFEST }
    for (const host of HOSTS) {
      for (const selector of ['app', 'app@^1', 'app@1.2.0']) {
        assert.throws(() => extended(named, { [selector]: { dependencies: { z: '1.0.0' } } }, host), /^DeptreeError: manifests\["\."\]: a package extension names this project, whose package\.json pnpm extends too, which is not supported$/u, selector)
      }
      extended(named, { 'app@^2': { dependencies: { z: '1.0.0' } }, q: { dependencies: { z: '1.0.0' } } }, host)
      extended(MANIFEST, { app: { dependencies: { z: '1.0.0' } } }, host)
    }
    assert.throws(() => extended({ ...named, version: 1 }, { 'app@^1': {} }), /^DeptreeError: manifests\["\."\]\.version: not a string, which pnpm fails on where an extension names this package with a range$/u)
  })
})

describe('checkProjects for pnpm 12', () => {
  const HOST_12 = { ...HOST, pnpm: '12.8.1', major: 12 }
  const check12 = (manifest, options) => check(manifest, { host: HOST_12, ...options })
  // `project` goes at packages/x, which the lockfile has no importer for.
  const run = (project, settings = {}) => {
    const lockfile = cloned()
    const manifests = readManifests({ '.': JSON.stringify(MANIFEST), 'packages/x': JSON.stringify(project) }, lockfile)
    checkProjects(lockfile, manifests, { hook: createHook({ overrides: [], ignored: [] }), host: HOST_12, settings: { ...SETTINGS, ...settings } })
  }

  it('holds every project to its engines.pnpm, and its engines.node with engineStrict alone, whatever its platform', () => {
    check12({ ...MANIFEST, engines: { pnpm: '>=12', node: '<10' } })
    assert.throws(() => check12({ ...MANIFEST, os: ['win32'], engines: { pnpm: '>=13' } }), /^DeptreeError: manifests\["\."\]: its engines\.pnpm, ">=13", does not take pnpm 12\.8\.1, which pnpm refuses$/u)
    assert.throws(() => check12({ ...MANIFEST, os: ['win32'], engines: { node: '<10' } }, { engineStrict: true }), /^DeptreeError: manifests\["\."\]: its engines\.node, "<10", does not take Node 24\.15\.0, which engineStrict refuses$/u)
    assert.throws(() => check12({ ...MANIFEST, engines: { node: 'node >= 0.8' } }, { engineStrict: true }), /pnpm 12 reads otherwise than npm's semver/u)
    assert.throws(() => check12({ ...MANIFEST, engines: { pnpm: 'pnpm >= 12' } }), /its engines\.pnpm, "pnpm >= 12", pnpm 12 reads otherwise than npm's semver/u)
    run({ engines: { node: '<10' } })
    assert.throws(() => run({ engines: { pnpm: '>=13' } }), /^DeptreeError: manifests\["packages\/x"\]: its engines\.pnpm, ">=13", does not take pnpm 12\.8\.1, which pnpm refuses$/u)
    assert.throws(() => run({ os: ['win32'], engines: { node: '<10' } }, { engineStrict: true }), /^DeptreeError: manifests\["packages\/x"\]: its engines\.node, "<10", does not take Node 24\.15\.0/u)
  })

  it('holds a pnpm 11 project to its engines whatever its platform', () => {
    const host = { ...HOST, pnpm: '11.28.0', major: 11 }
    assert.throws(() => check({ ...MANIFEST, os: ['win32'], engines: { pnpm: '>=12' } }, { host }), /^DeptreeError: manifests\["\."\]: its engines\.pnpm, ">=12", does not take pnpm 11\.28\.0, which pnpm refuses$/u)
    assert.throws(() => check({ ...MANIFEST, cpu: ['s390x'], engines: { node: '<10' } }, { host, engineStrict: true }), /^DeptreeError: manifests\["\."\]: its engines\.node, "<10"/u)
    check({ ...MANIFEST, os: ['win32'], engines: { pnpm: '>=12' } })
    check({ ...MANIFEST, engines: { pnpm: '>=10.x.0' } })
    assert.throws(() => check({ ...MANIFEST, engines: { pnpm: '>=10.x.0' } }, { host }), /its engines\.pnpm, ">=10\.x\.0", does not take pnpm 11\.28\.0/u)
  })

  // As pnpm 12.14.0, 12.15.0, 12.18.0, 12.19.0 and 12.31.0 installed each, or refused it as an outdated local dependency.
  it('holds a project linked by a range to that range and its name, from 12.15, and by a plain one from 12.19', async () => {
    const at = (version, more) => ({ name: 'a', ...(version === undefined ? {} : { version }), ...more })
    const published = { publishConfig: { directory: 'dist' } }
    const linked = [
      ['workspace:^', at('9.0.0')], ['workspace:*', at()], ['workspace:*', at('2.0.0-rc.1')], ['workspace:latest', at('2.0.0')],
      ['workspace:^1.0.0', at('1.5.0')], ['workspace:^1.0.0-rc.1', at('1.0.0-rc.3')], ['workspace:a@^1.0.0', at('1.2.0'), { alias: 'b' }],
      ['workspace:^1.0.0||^3.0.0', at('3.1.0')], ['workspace:>=1.0.0 <3.0.0', at('2.5.0')], ['workspace:a@1.0.0 - 2.0.0 || ^3.0.0', at('1.2.0'), { alias: 'b' }],
      ['workspace:./a', { name: 'c' }], ['link:./a', { name: 'c' }], ['file:./a', { name: 'c' }],
      ['workspace:^1.0.0', at('1.0.0', published), { target: 'a/dist' }],
      ['^1.0.0', at('2.0.0'), { linkWorkspacePackages: false }], ['^1.0.0', at('1.3.0')], ['*', at('2.0.0-rc.1')], ['npm:a@^1.0.0', at('1.2.0'), { alias: 'b' }], ['catalog:', at('2.0.0')],
    ]
    const stale = [
      ['workspace:^1.0.0', at('2.0.0')], ['workspace:^1.0.0', at()], ['workspace:^1.0.0', at('1.1.0-rc.1')], ['workspace:^1.0.0-rc.1', at('1.1.0-rc.3')],
      ['workspace:^1.0.0||^3.0.0', at('2.0.0')], ['workspace:>=1.0.0 <3.0.0', at('3.0.0')],
      ['workspace:*', { name: 'c', version: '1.0.0' }], ['workspace:*', { version: '1.0.0' }], ['workspace:~', { name: 'c', version: '1.0.0' }], ['workspace:a@^1.0.0', at('2.0.0'), { alias: 'b' }], ['workspace:a@*', { name: 'b', version: '1.0.0' }, { alias: 'b' }],
      ['workspace:^1.0.0', at('2.0.0', published), { target: 'a/dist' }], ['workspace:^1.0.0', at('2.0.0'), { kind: 'devDependencies' }], ['workspace:^1.0.0', at('2.0.0'), { kind: 'optionalDependencies' }],
      ['^1.0.0', at('2.0.0')], ['^1.0.0', at('2.0.0'), { linkWorkspacePackages: 'deep' }], ['npm:a@^1.0.0', at('2.0.0'), { alias: 'b' }],
    ]
    const holds = async (pnpm, [spec, project, { alias = 'a', kind = 'dependencies', target = 'a', linkWorkspacePackages = true } = {}]) => {
      const { lockfile } = await parsePnpmLockfile(`lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    ${kind}:\n      ${alias}:\n        specifier: '${spec}'\n        version: link:${target}\n\n  a:${project.publishConfig ? '\n    publishDirectory: dist' : ' {}'}\n`)
      const manifests = readManifests({ '.': JSON.stringify({ [kind]: { [alias]: spec } }), a: JSON.stringify(project) }, lockfile)
      checkProjects(lockfile, manifests, { hook: createHook({ overrides: [], ignored: [] }), host: { ...HOST_12, pnpm }, settings: { ...SETTINGS, linkWorkspacePackages } })
    }
    for (const item of linked) for (const pnpm of ['12.14.0', '12.15.0', '12.31.0']) await assert.doesNotReject(holds(pnpm, item), JSON.stringify([pnpm, item]))
    for (const item of stale) {
      const refused = /^DeptreeError: manifests\["\."\]: the lockfile is not up to date with this package\.json, which pnpm 12 refuses a frozen install for: [ab] is linked to "a(?:\/dist)?", which is "[abc]?@[^"]*", not "[^"]*"$/u
      const since = item[0].startsWith('workspace:') ? ['12.14.0', '12.15.0'] : ['12.18.0', '12.19.0']
      await assert.doesNotReject(holds(since[0], item), JSON.stringify(item))
      for (const pnpm of [since[1], '12.31.0']) await assert.rejects(holds(pnpm, item), refused, JSON.stringify([pnpm, item]))
    }
    // Before 12.22 it drops what of a range it cannot parse, and takes a blank one for none.
    for (const [spec, later] of [['workspace:^1.0.0||', true], ['workspace:||', true], ['workspace: ', true], ['workspace:>=01.0.0', false], ['workspace:^1.0.0||foo', false]]) {
      for (const pnpm of later ? ['12.14.0', '12.22.0', '12.31.0'] : ['12.14.0']) await assert.doesNotReject(holds(pnpm, [spec, at('1.5.0')]), `${pnpm} ${spec}`)
      for (const pnpm of ['12.15.0', '12.21.0']) await assert.rejects(holds(pnpm, [spec, at('1.5.0')]), /^DeptreeError: manifests\["\."\]: not supported: "a" asks for "workspace:[^"]*", an ill-formed range, which pnpm 12 reads loosely before 12\.22$/u, `${pnpm} ${spec}`)
    }
    await assert.rejects(holds('12.31.0', ['workspace:*', at('1.0.0'), { target: 'c' }]), /^DeptreeError: manifests\["\."\]\.dependencies\.a: it is linked to "c", which is no project, and whose package\.json pnpm 12 reads$/u)
  })

  // As each of these installed the lockfile it writes, or refused it as out of date.
  it('takes a project at a prerelease, or at no version, for a workspace: range as each pnpm does', async () => {
    const TOKENS = ['', '*', '^', '~', 'a@']
    const UNIONS = [' ', '* ', '||', '*||*', '^3.0.0||', '^3.0.0 || ~', 'latest||*']
    const RANGES = ['x', '>=0', '^1.0.0']
    const taken = [
      ['10.34.10', [...TOKENS, ...UNIONS, ...RANGES]],
      ['11.27.1', [...TOKENS, ...UNIONS, ...RANGES]],
      ['11.28.0', TOKENS.slice(1)],
      ['11.28.11', TOKENS.slice(1)],
      ['11.28.12', TOKENS],
      ['11.29.1', TOKENS],
      ['12.22.0', TOKENS],
      ['12.23.0', [...TOKENS, ...UNIONS]],
      ['12.31.0', [...TOKENS, ...UNIONS]],
    ]
    for (const project of [{ name: 'a', version: '1.0.0-beta.1' }, { name: 'a' }]) {
      for (const [pnpm, ranges] of taken) {
        for (const range of [...TOKENS, ...UNIONS, ...RANGES]) {
          const spec = `workspace:${range}`
          const { lockfile } = await parsePnpmLockfile(`lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      a:\n        specifier: '${spec}'\n        version: link:a\n\n  a: {}\n`)
          const manifests = new Map([['.', { dependencies: { a: spec } }], ['a', project]])
          const holds = () => checkProjects(lockfile, manifests, { hook: createHook({ overrides: [], ignored: [] }), host: { ...HOST, pnpm, major: Number(pnpm.slice(0, 2)) }, settings: SETTINGS })
          if (ranges.includes(range)) assert.doesNotThrow(holds, `${pnpm} ${spec}`)
          else assert.throws(holds, /^DeptreeError: manifests\["\."\]: the lockfile is not up to date with this package\.json, which pnpm 1[12] refuses a frozen install for: /u, `${pnpm} ${spec}`)
        }
      }
    }
  })

  it('takes a project the lockfile has no importer for where it has no dependencies, peers aside', () => {
    run({ peerDependencies: { q: '^1.0.0' } })
    run({ optionalDependencies: { gone: '1.0.0' } }, { ignoredOptionalDependencies: ['gone'] })
    for (const kind of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      assert.throws(() => run({ [kind]: { q: '^1.0.0' } }), /^DeptreeError: manifests\["packages\/x"\]: the lockfile has no importer for this project, which has dependencies, and pnpm 12 refuses it$/u, kind)
    }
  })

  const at = (pnpm) => ({ ...HOST_12, pnpm })

  // As pnpm 12.14.0, 12.19.0 and 12.31.0 refuse the lockfile each has just written, and 11.29.1 and 10.34.10 do not.
  it('refuses a peer the importer records that is an ignored optional dependency too', () => {
    const hook = createHook({ overrides: [], ignored: ['q'] })
    const both = (fields) => ({ ...MANIFEST, dependencies: { r: 'npm:q@1.2.0' }, peerDependencies: { q: '^1.0.0' }, ...fields })
    const ignoring = (manifest, host) => check(manifest, { hook, host, ignoredOptionalDependencies: ['q'] })
    const refused = /^DeptreeError: manifests\["\."\]: the lockfile is not up to date with this package\.json, which a frozen install refuses: the specifiers differ: "q" is "\^1\.0\.0" in the lockfile and nothing in package\.json$/u
    for (const fields of [{}, { dependencies: MANIFEST.dependencies }, { peerDependenciesMeta: { q: { optional: true } } }]) {
      const manifest = both({ optionalDependencies: { q: '1.2.0' }, ...fields })
      for (const pnpm of ['12.0.0', '12.31.0']) assert.throws(() => ignoring(manifest, at(pnpm)), refused, pnpm)
      for (const [pnpm, major] of [['10.33.4', 10], ['11.28.2', 11]]) ignoring(manifest, { ...HOST, pnpm, major })
    }
    ignoring(both({}), HOST_12)
    ignoring(MANIFEST, HOST_12)
    // As pnpm 12.0.0 and 12.31.0 install it: an override took the optional dependency out first.
    const removed = createHook({ overrides: listOverrides({ 'q@2': '-' }, {}, 12), ignored: ['q'], major: 12 })
    check(both({ optionalDependencies: { q: '2.0.0' } }), { hook: removed, host: HOST_12, ignoredOptionalDependencies: ['q'] })
  })

  // From 12.30.0 only a lockfile that records resolvePlatforms may lack one, and the lockfile reader refuses that.
  it('refuses an optional dependency the importer lacks, as pnpm does from 12.30.0', async () => {
    const manifest = { ...MANIFEST, optionalDependencies: { gone: '1.0.0' } }
    check12(manifest, { host: at('12.29.0') })
    assert.throws(() => check12(manifest, { host: at('12.30.0') }), /^DeptreeError: manifests\["\."\]: the lockfile is not up to date with this package\.json, which a frozen install refuses: the specifiers differ: "gone" is nothing in the lockfile and "1\.0\.0" in package\.json$/u)
    check12(manifest, { host: at('12.30.0'), hook: createHook({ overrides: [], ignored: ['gone'] }) })
    // Promise.try, as @preventive/lockfile 1.5.0's throws.
    await assert.rejects(Promise.try(parsePnpmLockfile, "lockfileVersion: '9.0'\n\nsettings:\n  resolvePlatforms: [linux-x64]\n\nimporters:\n\n  .: {}\n"), /^LockfileError: settings: unsupported field "resolvePlatforms"$/u)
  })

  // pnpm 11 checks a target that is a version alone; pnpm 12, from 12.26.0, an alias by its own version too.
  it('holds a catalog dependency to the version its catalog records, as pnpm 12 does from 12.26.0', () => {
    const cataloged = (q, r) => {
      const lockfile = cloned()
      Object.assign(lockfile.importers['.'].specifiers, { q: 'catalog:', r: 'catalog:' })
      lockfile.catalogs = { default: { q: { specifier: '^1.0.0', version: q }, r: { specifier: 'npm:q@^1.0.0', version: r } } }
      return lockfile
    }
    const manifest = { ...MANIFEST, dependencies: { q: 'catalog:', r: 'catalog:' } }
    for (const pnpm of ['12.25.0', '12.26.0']) check12(manifest, { lockfile: cataloged('1.2.0', '1.2.0'), host: at(pnpm) })
    check12(manifest, { lockfile: cataloged('1.3.0', '1.3.0'), host: at('12.25.0') })
    check(manifest, { lockfile: cataloged('1.2.0', '1.3.0'), host: { ...HOST, pnpm: '11.28.2', major: 11 } })
    const stale = (name, version) => new RegExp(`^DeptreeError: manifests\\["\\."\\]: "${name}" resolved to "1\\.2\\.0", and the lockfile's catalog "default" to "${version.replaceAll('.', '\\.')}", which pnpm 12 refuses a frozen install for$`, 'u')
    assert.throws(() => check12(manifest, { lockfile: cataloged('1.3.0', '1.2.0'), host: at('12.26.0') }), stale('q', '1.3.0'))
    assert.throws(() => check12(manifest, { lockfile: cataloged('1.2.0', '1.3.0'), host: at('12.26.0') }), stale('r', '1.3.0'))
  })

  // Before 12.15.0 pnpm 12 links whatever is there.
  it('holds a linked project to the range it is linked for, a workspace: one from pnpm 12.15.0 and a plain one from 12.19.0', () => {
    const linked = (spec, project, { pnpm = '12.31.0', alias = 'l', ...settings } = {}) => {
      const lockfile = cloned()
      lockfile.importers['.'] = { ...lockfile.importers['.'], specifiers: { [alias]: spec }, dependencies: { [alias]: 'link:packages/l' }, devDependencies: {} }
      lockfile.importers['packages/l'] = { ...cloned().importers['.'], specifiers: {}, dependencies: {}, devDependencies: {} }
      const manifests = new Map([['.', { dependencies: { [alias]: spec } }], ['packages/l', project]])
      checkProjects(lockfile, manifests, { hook: createHook({ overrides: [], ignored: [] }), host: at(pnpm), settings: { ...SETTINGS, ...settings } })
    }
    const outdated = (is, spec) => new RegExp(`^DeptreeError: manifests\\["\\."\\]: the lockfile is not up to date with this package\\.json, which pnpm 12 refuses a frozen install for: \\w+ is linked to "packages/l", which is "${RegExp.escape(is)}", not "${RegExp.escape(spec)}"$`, 'u')
    const plain = { linkWorkspacePackages: true }
    linked('workspace:^1.0.0', { name: 'l', version: '2.0.0' }, { pnpm: '12.14.0' })
    linked('^1.0.0', { name: 'l', version: '2.0.0' }, { ...plain, pnpm: '12.18.0' })
    linked('^1.0.0', { name: 'l', version: '2.0.0' })
    for (const [spec, project, options] of [
      ['workspace:^1.0.0', { name: 'l', version: '2.0.0' }, { pnpm: '12.15.0' }],
      ['workspace:^1.0.0', { name: 'l', version: '1.1.0-rc.0' }],
      ['workspace:^1.0.0', { name: 'l' }],
      ['workspace:*', { name: 'm', version: '1.0.0' }],
      ['workspace:l@^1.0.0', { name: 'l', version: '2.0.0' }, { alias: 'other' }],
      ['^1.0.0', { name: 'l', version: '2.0.0' }, { ...plain, pnpm: '12.19.0' }],
      ['^1.0.0', { name: 'm', version: '1.0.0' }, plain],
      ['npm:l@^1.0.0', { name: 'l', version: '2.0.0' }, { ...plain, alias: 'other' }],
    ]) assert.throws(() => linked(spec, project, options), outdated(`${project.name}@${project.version ?? ''}`, spec), spec)
    for (const spec of ['workspace:*', 'workspace:^', 'workspace:~', 'workspace:', 'workspace:next', 'workspace:^1.0.0-rc.0', 'workspace:./packages/l', 'link:packages/l', '*', 'next']) {
      linked(spec, { name: 'l', version: '1.0.0-rc.1' }, plain)
    }
    for (const spec of ['workspace:*', 'workspace:^']) linked(spec, { name: 'l' })
    linked('npm:l@^1.0.0', { name: 'l', version: '1.2.0' }, { ...plain, alias: 'other' })
  })

  // pnpm compares dependenciesMeta whole.
  it('holds dependenciesMeta to the importer, with what pnpm only copies', () => {
    const lockfile = cloned()
    lockfile.importers['.'].dependenciesMeta = { q: { injected: false, node: undefined, optional: true, built: false, unplugged: true } }
    const meta = (item) => ({ ...MANIFEST, dependenciesMeta: { q: item } })
    check(meta({ optional: true, built: false, unplugged: true }), { lockfile })
    for (const item of [{ built: false, unplugged: true }, { optional: true, unplugged: true }, { optional: true, built: true, unplugged: true }, { optional: true, built: false }]) assert.throws(() => check(meta(item), { lockfile }), /dependenciesMeta differs$/u)
  })

  // The lockfile reader refuses `tool`.
  it('refuses dependenciesMeta.*.optional from pnpm 12.29.0, and .tool from 12.30.0', () => {
    const flagged = (flags) => ({ ...MANIFEST, dependenciesMeta: { q: flags } })
    const unsupported = (flag, why) => new RegExp(`^DeptreeError: manifests\\["\\."\\]\\.dependenciesMeta\\["q"\\]\\.${flag}: not supported: ${why}$`, 'u')
    assert.throws(() => check12(flagged({ optional: true }), { host: at('12.28.0') }), /which a frozen install refuses: dependenciesMeta differs$/u)
    for (const optional of [true, false]) {
      assert.throws(() => check12(flagged({ optional }), { host: at('12.29.0') }), unsupported('optional', 'pnpm 12\\.29 and later make a direct dependency optional by it'))
    }
    assert.throws(() => check12(flagged({ tool: true }), { host: at('12.29.0') }), /which a frozen install refuses: dependenciesMeta differs$/u)
    assert.throws(() => check12(flagged({ tool: true }), { host: at('12.30.0') }), unsupported('tool', 'pnpm 12\\.30 and later link a direct dependency it marks under node_modules/\\.pnpm-tools, and hoist it nowhere'))
    check12({ ...MANIFEST, dependenciesMeta: {} }, { host: at('12.30.0') })
  })
})
