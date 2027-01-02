import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parsePnpmLockfile } from '@preventive/lockfile/pnpm.js'
import { listExtensions } from '../src/pnpm/extensions.js'
import { createHook } from '../src/pnpm/hook.js'
import { listOverrides } from '../src/pnpm/overrides.js'
import { checkProjects, readManifests } from '../src/pnpm/projects.js'
import { I, dep, entry, lockfileOf } from './helpers.js'
import { HOST } from './registry.js'

// As pnpm's satisfiesPackageManifest holds a project to its importer.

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
const hostOf = (pnpm) => ({ ...HOST, pnpm, major: Number(pnpm.split('.')[0]) })
const HOST_10 = hostOf(HOST.pnpm)
const HOST_11 = hostOf('11.28.2')
const HOST_12 = hostOf('12.8.1')
const PLAIN = createHook({ overrides: [], ignored: [] })
// structuredClone loses the null prototype the reader gives importers.
const cloned = () => { const lockfile = structuredClone(LOCKFILE); Object.setPrototypeOf(lockfile.importers, null); return lockfile }
const check = (manifest, { lockfile = LOCKFILE, hook = PLAIN, host = HOST_10, ...settings } = {}) => {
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
    check({ ...MANIFEST, engines: { pnpm: '>=10.x.0' } })
  })

  it('holds a project to no engines.node for a Node unknown, but to a nodeVersion the settings name', () => {
    const engined = { ...MANIFEST, engines: { node: '<10' } }
    for (const host of [HOST_10, HOST_12]) check(engined, { engineStrict: true, host: { ...host, node: undefined } })
    assert.throws(() => check(engined, { engineStrict: true, host: { ...HOST_10, node: undefined }, nodeVersion: '20.0.0' }), /its engines\.node, "<10", does not take Node 20\.0\.0, which engineStrict refuses/u)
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

  // The lockfile of a root with one dependency, a link or from the registry.
  const locked = async (name, specifier, version, kind = 'dependencies') => {
    const fetched = version.startsWith('link:') ? [] : [{ name, version, integrity: I }]
    const text = lockfileOf({ '.': { [kind]: [dep(name, version, `'${specifier}'`)] } }, fetched.map((t) => entry(t)), Object.fromEntries(fetched.map(() => [`${name}@${version}`, {}])))
    return (await parsePnpmLockfile(text)).lockfile
  }

  it('checks no version before pnpm 10.15.0', async () => {
    const lockfile = await locked('q', '^2.0.0', '1.2.0')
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
        const run = async () => check({ dependencies: { q: spec } }, { lockfile: await locked('q', spec, '1.3.0-beta.1'), host: hostOf(pnpm) })
        if (specs.includes(spec)) await run()
        else await assert.rejects(run, /dependencies\.q resolved to "1\.3\.0-beta\.1", which is not in "/u, `${pnpm} ${spec}`)
      }
    }
  })

  it('holds no version to an ill-formed range', async () => {
    for (const spec of ['^1.0.0 || ', '1.2.0beta', '^1.0.0 foo']) {
      for (const host of [HOST_10, HOST_11, HOST_12]) check({ dependencies: { q: spec } }, { lockfile: await locked('q', spec, '2.0.0'), host })
    }
  })

  // A package.json is a plain object, with Object.prototype's names in it.
  it('reads a dependency by a name Object.prototype has as package.json lists it', async () => {
    const exact = await locked('constructor', '1.0.0', '1.0.0', 'devDependencies')
    const linked = await locked('constructor', 'link:c', 'link:c')
    for (const host of [HOST_10, HOST_11]) {
      check({ devDependencies: { constructor: '1.0.0' } }, { lockfile: exact, host })
      check({ dependencies: { constructor: 'link:c' } }, { lockfile: linked, host })
      assert.throws(() => check({ devDependencies: { constructor: 'link:c' } }, { lockfile: linked, host }), /^DeptreeError: manifests\["\."\]: the lockfile is not up to date with this package\.json, which a frozen install refuses: devDependencies in the lockfile do not match the same field in package\.json$/u)
    }
  })
})

describe('checkProjects for pnpm 11', () => {
  const check11 = (manifest, options) => check(manifest, { host: HOST_11, ...options })

  it('lets an optional dependency the importer has no specifier for go unresolved', () => {
    const manifest = { ...MANIFEST, optionalDependencies: { gone: '1.0.0' } }
    check11(manifest)
    assert.throws(() => check(manifest), /"gone" is nothing in the lockfile and "1\.0\.0" in package\.json/u, 'pnpm 10 refuses it')
  })

  it('holds a project to its engines whatever its platform', () => {
    assert.throws(() => check11({ ...MANIFEST, os: ['win32'], engines: { pnpm: '>=12' } }), /^DeptreeError: manifests\["\."\]: its engines\.pnpm, ">=12", does not take pnpm 11\.28\.2, which pnpm refuses$/u)
    assert.throws(() => check11({ ...MANIFEST, cpu: ['s390x'], engines: { node: '<10' } }, { engineStrict: true }), /^DeptreeError: manifests\["\."\]: its engines\.node, "<10"/u)
    assert.throws(() => check11({ ...MANIFEST, engines: { pnpm: '>=10.x.0' } }), /its engines\.pnpm, ">=10\.x\.0", does not take pnpm 11\.28\.2/u)
    // pnpm 10 passes over the engines of a project of another platform.
    check({ ...MANIFEST, os: ['win32'], engines: { pnpm: '>=12' } })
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
    assert.throws(() => check11(runtime('>=20.x.0')), /">=20\.x\.0" is not a range for Node, which pnpm 11 refuses/u)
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
  const extended = (manifest, packageExtensions, host = HOST_10) => {
    const extensions = listExtensions(packageExtensions, host.major)
    checkProjects(LOCKFILE, new Map([['.', manifest]]), { hook: createHook({ overrides: [], extensions, ignored: [], major: host.major }), extensions, host, settings: SETTINGS })
  }

  it('refuses an extension that names a project, in its version', () => {
    const named = { name: 'app', version: '1.2.0', ...MANIFEST }
    for (const host of [HOST_10, HOST_11, HOST_12]) {
      for (const selector of ['app', 'app@^1', 'app@1.2.0']) {
        assert.throws(() => extended(named, { [selector]: { dependencies: { z: '1.0.0' } } }, host), /^DeptreeError: manifests\["\."\]: a package extension names this project, whose package\.json pnpm extends too, which is not supported$/u, selector)
      }
      extended(named, { 'app@^2': { dependencies: { z: '1.0.0' } }, q: { dependencies: { z: '1.0.0' } } }, host)
      extended(MANIFEST, { app: { dependencies: { z: '1.0.0' } } }, host)
    }
    assert.throws(() => extended({ ...named, version: 1 }, { 'app@^1': {} }), /^DeptreeError: manifests\["\."\]\.version: not a string, which pnpm fails on where an extension names this package with a range$/u)
  })
})

describe('checkProjects with a linked project', () => {
  const [ONE, TWO, RC, BARE] = [{ name: 'a', version: '1.5.0' }, { name: 'a', version: '2.0.0' }, { name: 'a', version: '1.0.0-rc.1' }, { name: 'a' }]
  const OTHER = { name: 'c', version: '1.5.0' }
  // What each links by the range it asks for, but where pnpm 11 and pnpm 12, in turn, do not.
  const cases = [
    ['workspace:^1.0.0', ONE], ['workspace:^1.0.0', TWO, false, false], ['workspace:^1.0.0', BARE, false, false],
    ['workspace:>=1.0.0 <2.0.0', ONE], ['workspace:>=1.0.0 <2.0.0', TWO, false, false],
    ['workspace:', RC], ['workspace:*', BARE], ['workspace:^3.0.0 || ~', RC, false], ['workspace:>=0', RC, false, false],
    ['workspace:~', OTHER, true, false], ['workspace:c@^1.0.0', OTHER], ['workspace:c@^2.0.0', OTHER, false, false], ['workspace:c@*', ONE, true, false],
    ['workspace:./a', OTHER], ['workspace:latest', TWO], ['^1.0.0', TWO, false, false],
  ]
  const holds = async (spec, project, pnpm, version = 'link:a') => {
    const { lockfile } = await parsePnpmLockfile(lockfileOf({ '.': { dependencies: [dep('a', version, `'${spec}'`)] }, a: {} }, [], {}))
    const manifests = new Map([['.', { dependencies: { a: spec } }], ['a', project]])
    checkProjects(lockfile, manifests, { hook: PLAIN, host: hostOf(pnpm), settings: { ...SETTINGS, linkWorkspacePackages: true } })
  }

  it('holds it to its name and to the range it is linked by', async () => {
    for (const [spec, project, ...takes] of cases) {
      for (const [i, pnpm] of ['11.29.1', '12.31.0'].entries()) {
        const what = JSON.stringify([pnpm, spec, project])
        if (takes[i] ?? true) await assert.doesNotReject(holds(spec, project, pnpm), what)
        else await assert.rejects(holds(spec, project, pnpm), /^DeptreeError: manifests\["\."\]: the lockfile is not up to date with this package\.json, which pnpm 1[12] refuses a frozen install for: /u, what)
      }
    }
    await assert.rejects(holds('workspace:*', ONE, '12.31.0', 'link:c'), /\.a: it is linked to "c", which is no project, and whose package\.json pnpm 12 reads$/u)
  })
})

describe('checkProjects for pnpm 12', () => {
  const check12 = (manifest, options) => check(manifest, { host: HOST_12, ...options })
  // `project` goes at packages/x, which the lockfile has no importer for.
  const run = (project, settings = {}) => {
    const lockfile = cloned()
    const manifests = readManifests({ '.': JSON.stringify(MANIFEST), 'packages/x': JSON.stringify(project) }, lockfile)
    checkProjects(lockfile, manifests, { hook: PLAIN, host: HOST_12, settings: { ...SETTINGS, ...settings } })
  }

  it('holds every project to its engines.pnpm, and its engines.node with engineStrict alone, whatever its platform', () => {
    check12({ ...MANIFEST, engines: { pnpm: '>=12', node: '<10' } })
    assert.throws(() => check12({ ...MANIFEST, os: ['win32'], engines: { pnpm: '>=13' } }), /^DeptreeError: manifests\["\."\]: its engines\.pnpm, ">=13", does not take pnpm 12\.8\.1, which pnpm refuses$/u)
    assert.throws(() => check12({ ...MANIFEST, os: ['win32'], engines: { node: '<10' } }, { engineStrict: true }), /^DeptreeError: manifests\["\."\]: its engines\.node, "<10", does not take Node 24\.15\.0, which engineStrict refuses$/u)
    assert.throws(() => check12({ ...MANIFEST, engines: { node: 'node >= 0.8' } }, { engineStrict: true }), /its engines\.node, "node >= 0\.8", does not take Node 24\.15\.0/u)
    assert.throws(() => check12({ ...MANIFEST, engines: { pnpm: 'pnpm >= 12' } }), /its engines\.pnpm, "pnpm >= 12", does not take pnpm 12\.8\.1/u)
    run({ engines: { node: '<10' } })
    assert.throws(() => run({ engines: { pnpm: '>=13' } }), /^DeptreeError: manifests\["packages\/x"\]: its engines\.pnpm, ">=13", does not take pnpm 12\.8\.1, which pnpm refuses$/u)
    assert.throws(() => run({ os: ['win32'], engines: { node: '<10' } }, { engineStrict: true }), /^DeptreeError: manifests\["packages\/x"\]: its engines\.node, "<10", does not take Node 24\.15\.0/u)
  })

  it('takes a project the lockfile has no importer for where it has no dependencies, peers aside', () => {
    run({ peerDependencies: { q: '^1.0.0' } })
    run({ optionalDependencies: { gone: '1.0.0' } }, { ignoredOptionalDependencies: ['gone'] })
    for (const kind of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      assert.throws(() => run({ [kind]: { q: '^1.0.0' } }), /^DeptreeError: manifests\["packages\/x"\]: the lockfile has no importer for this project, which has dependencies, and pnpm 12 refuses it$/u, kind)
    }
  })

  // From 12.30.0 only a lockfile that records resolvePlatforms may lack one, and the lockfile reader refuses that.
  it('refuses an optional dependency the importer lacks, as pnpm does from 12.30.0', async () => {
    const manifest = { ...MANIFEST, optionalDependencies: { gone: '1.0.0' } }
    check12(manifest, { host: hostOf('12.29.0') })
    assert.throws(() => check12(manifest, { host: hostOf('12.30.0') }), /^DeptreeError: manifests\["\."\]: the lockfile is not up to date with this package\.json, which a frozen install refuses: the specifiers differ: "gone" is nothing in the lockfile and "1\.0\.0" in package\.json$/u)
    check12(manifest, { host: hostOf('12.30.0'), hook: createHook({ overrides: [], ignored: ['gone'] }) })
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
    for (const pnpm of ['12.25.0', '12.26.0']) check12(manifest, { lockfile: cataloged('1.2.0', '1.2.0'), host: hostOf(pnpm) })
    check12(manifest, { lockfile: cataloged('1.3.0', '1.3.0'), host: hostOf('12.25.0') })
    check(manifest, { lockfile: cataloged('1.2.0', '1.3.0'), host: HOST_11 })
    const stale = (name) => new RegExp(`^DeptreeError: manifests\\["\\."\\]: "${name}" resolved to "1\\.2\\.0", and the lockfile's catalog "default" to "1\\.3\\.0", which pnpm 12 refuses a frozen install for$`, 'u')
    assert.throws(() => check12(manifest, { lockfile: cataloged('1.3.0', '1.2.0'), host: hostOf('12.26.0') }), stale('q'))
    assert.throws(() => check12(manifest, { lockfile: cataloged('1.2.0', '1.3.0'), host: hostOf('12.26.0') }), stale('r'))
  })

  it('refuses a peer the importer records that is an ignored optional dependency too', () => {
    const manifest = { ...MANIFEST, dependencies: { r: 'npm:q@1.2.0' }, optionalDependencies: { q: '2.0.0' }, peerDependencies: { q: '^1.0.0' } }
    const hooked = (overrides, host) => ({ hook: createHook({ overrides: listOverrides(overrides, {}, 12), ignored: ['q'], major: host.major }), host })
    assert.throws(() => check(manifest, hooked({}, HOST_12)), /the specifiers differ: "q" is "\^1\.0\.0" in the lockfile and nothing in package\.json$/u)
    check(manifest, hooked({}, HOST_11))
    // An override that removes the dependency does so before it can be ignored.
    check(manifest, hooked({ 'q@2': '-' }, HOST_12))
  })

  it('holds dependenciesMeta to the importer, with what pnpm only copies', () => {
    const lockfile = cloned()
    lockfile.importers['.'].dependenciesMeta = { q: { injected: false, node: undefined, optional: true, built: false, unplugged: true } }
    const meta = (item) => check({ ...MANIFEST, dependenciesMeta: { q: item } }, { lockfile })
    meta({ optional: true, built: false, unplugged: true })
    for (const item of [{ built: false, unplugged: true }, { optional: true, unplugged: true }, { optional: true, built: false }]) assert.throws(() => meta(item), /dependenciesMeta differs$/u)
  })

  it('refuses dependenciesMeta.*.optional and .tool', () => {
    const flagged = (flags) => ({ ...MANIFEST, dependenciesMeta: { q: flags } })
    const unsupported = (flag, why) => new RegExp(`^DeptreeError: manifests\\["\\."\\]\\.dependenciesMeta\\["q"\\]\\.${flag}: not supported: ${why}$`, 'u')
    for (const optional of [true, false]) assert.throws(() => check12(flagged({ optional })), unsupported('optional', 'pnpm 12 makes a direct dependency optional by it'))
    assert.throws(() => check12(flagged({ tool: true })), unsupported('tool', 'pnpm 12 links a direct dependency it marks under node_modules/\\.pnpm-tools, and hoists it nowhere'))
    check12({ ...MANIFEST, dependenciesMeta: {} })
  })
})
