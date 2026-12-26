import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parseYaml } from '@preventive/lockfile/yaml.js'
import { DeptreeError } from '../pnpm.js'
import { parseNpmrc } from '../src/npmrc.js'
import { readSettings } from '../src/pnpm/settings.js'

const read = ({ workspace, npmrc, manifest = {}, major, pnpm = '10.33.4' } = {}) => readSettings({ workspace: workspace === undefined ? undefined : parseYaml(workspace), npmrc, manifest, major, pnpm })

const DEFAULTS = {
  virtualStoreDirMaxLength: 120,
  hoistPattern: ['*'],
  publicHoistPattern: [],
  hoistWorkspacePackages: true,
  engineStrict: false,
  nodeVersion: undefined,
  runtimeNodeVersion: undefined,
  supportedArchitectures: undefined,
  patchedDependencies: undefined,
  overrides: undefined,
  catalogs: Object.create(null),
  packageExtensions: undefined,
  ignoredOptionalDependencies: [],
  autoInstallPeers: true,
  resolvePeersFromWorkspaceRoot: true,
  dedupePeers: false,
  peersSuffixMaxLength: 1000,
  packages: undefined,
  linkWorkspacePackages: false,
  recorded: { addMissingPeerTypes: undefined, projectScopedOptionalPeers: undefined },
  pmOnFail: undefined,
  runtimeOnFail: undefined,
  packageImportMethod: 'auto',
  nodeLinker: 'isolated',
  hoistingLimits: 'none',
  externalDependencies: [],
}

describe('parseNpmrc', () => {
  it('reads keys, values, lists and comments as ini does', () => {
    assert.deepEqual(parseNpmrc('# c\n; c\n a = b \nflag\nlist[]=x\r\nlist[]=y\n'), [
      { key: 'a', value: 'b', list: false, line: 3 },
      { key: 'flag', value: 'true', list: false, line: 4 },
      { key: 'list', value: 'x', list: true, line: 5 },
      { key: 'list', value: 'y', list: true, line: 6 },
    ])
  })

  it('refuses a section', () => {
    assert.throws(() => parseNpmrc('[s]\n'), /^DeptreeError: \.npmrc:1: a section is not supported$/u)
  })
})

describe('readSettings', () => {
  it('is pnpm 10\'s defaults with nothing set', () => {
    assert.deepEqual(read(), DEFAULTS)
  })

  it('reads the .npmrc, and pnpm-workspace.yaml over it', () => {
    const npmrc = 'hoist-pattern[]=*\nhoist-pattern[]=!a\npublic-hoist-pattern=*types*\nvirtual-store-dir-max-length=60\nengine-strict=true\n'
    assert.deepEqual(read({ npmrc }), { ...DEFAULTS, hoistPattern: ['*', '!a'], publicHoistPattern: ['*types*'], virtualStoreDirMaxLength: 60, engineStrict: true })
    assert.deepEqual(read({ npmrc, workspace: 'virtualStoreDirMaxLength: 90\nhoistPattern: b\n' }).virtualStoreDirMaxLength, 90)
    assert.deepEqual(read({ npmrc, workspace: 'hoistPattern: b\n' }).hoistPattern, ['b'])
  })

  it('derives the patterns as pnpm does', () => {
    assert.equal(read({ npmrc: 'hoist=false\n' }).hoistPattern, undefined)
    assert.deepEqual(read({ workspace: 'shamefullyHoist: true\n' }).publicHoistPattern, ['*'])
    assert.equal(read({ workspace: 'shamefullyHoist: false\n' }).publicHoistPattern, undefined)
    assert.equal(read({ npmrc: 'public-hoist-pattern=\n' }).publicHoistPattern, undefined)
  })

  // As real installs by each of these took or passed over each.
  it('reads of pnpm-workspace.yaml what each pnpm 10 does', () => {
    const picked = { ignoredOptionalDependencies: ['b'], packageExtensions: { b: {} }, patchedDependencies: { b: 'b.patch' }, supportedArchitectures: { os: ['darwin'] } }
    const overrides = { overrides: { b: '2.0.0' } }
    const plain = { hoistPattern: ['b'], nodeLinker: 'hoisted', autoInstallPeers: false, engineStrict: true, virtualStoreDirMaxLength: 40 }
    const all = { ...picked, ...overrides, ...plain, dedupePeers: true }
    const always = { packages: ['x'], catalogs: { default: { a: '1.0.0' } } }
    const plainly = (settings) => JSON.parse(JSON.stringify(settings))
    const taken = [
      ['10.0.0', {}], ['10.4.1', {}], ['10.5.0', picked], ['10.5.1', { ...picked, ...overrides }], ['10.5.2', { ...picked, ...overrides }],
      ['10.6.0', { ...picked, ...overrides, ...plain }], ['10.32.1', { ...picked, ...overrides, ...plain }], ['10.33.0', all],
    ]
    const workspace = Object.entries({ packages: ['x'], catalog: { a: '1.0.0' }, ...all }).map(([name, value]) => `${name}: ${JSON.stringify(value).replaceAll('":', '": ')}\n`).join('')
    for (const [pnpm, read10] of taken) assert.deepEqual(plainly(read({ workspace, pnpm })), plainly({ ...DEFAULTS, ...always, ...read10 }), pnpm)
    const others = (pnpm) => read({ workspace: 'packages: [x]\nmodulesDir: nm\nzork: 1\n', pnpm })
    assert.deepEqual(others('10.5.2'), { ...DEFAULTS, packages: ['x'] })
    assert.throws(() => others('10.6.0'), /^DeptreeError: pnpm-workspace\.yaml: zork: unsupported setting$/u)
    // 10.5 installs these, into node_modules/.pnpm-config.
    const configured = (pnpm) => read({ workspace: 'packages: [x]\nconfigDependencies:\n  c: 1.0.0+sha512-abc\n', pnpm })
    assert.deepEqual(configured('10.4.1'), { ...DEFAULTS, packages: ['x'] })
    for (const pnpm of ['10.5.0', '10.5.2', '10.6.0']) assert.throws(() => configured(pnpm), /^DeptreeError: pnpm-workspace\.yaml: configDependencies: unsupported setting$/u, pnpm)
    for (const pnpm of ['10.0.0', '10.4.1']) assert.throws(() => read({ workspace: 'nodeLinker: hoisted\n', pnpm }), /^DeptreeError: pnpm-workspace\.yaml: it lists no packages, which pnpm 10 fails on before 10\.5\.0$/u)
    assert.deepEqual(read({ workspace: 'nodeLinker: hoisted\n', pnpm: '10.5.0' }), DEFAULTS)
  })

  it('derives the patterns from the .npmrc alone before pnpm 10.8.1', () => {
    const patterns = (pnpm, options) => { const { hoistPattern, publicHoistPattern } = read({ pnpm, ...options }); return [hoistPattern, publicHoistPattern] }
    const cases = [
      [{ workspace: 'hoist: false\nshamefullyHoist: true\n' }, [['*'], []], [undefined, ['*']]],
      [{ workspace: 'shamefullyHoist: false\npublicHoistPattern: [b]\n' }, [['*'], ['b']], [['*'], undefined]],
      [{ npmrc: 'hoist=false\nshamefully-hoist=true\n', workspace: 'hoist: true\nshamefullyHoist: false\n' }, [undefined, ['*']], [['*'], undefined]],
      [{ npmrc: 'hoist=false\nshamefully-hoist=true\n', workspace: 'hoistPattern: [c]\npublicHoistPattern: [b]\n' }, [['c'], ['b']], [undefined, ['*']]],
    ]
    for (const [options, before, from] of cases) {
      for (const pnpm of ['10.6.0', '10.8.0']) assert.deepEqual(patterns(pnpm, options), before, pnpm)
      assert.deepEqual(patterns('10.8.1', options), from)
    }
  })

  // Whether a package installed from a directory is one copy or many.
  it('reads nodeLinker, hoisted for pnpm 10, 11 and 12', () => {
    assert.equal(read({ npmrc: 'node-linker=hoisted\n' }).nodeLinker, 'hoisted')
    assert.equal(read({ workspace: 'nodeLinker: hoisted\n' }).nodeLinker, 'hoisted')
    assert.equal(read({ workspace: 'nodeLinker: hoisted\n', major: 11 }).nodeLinker, 'hoisted')
    assert.equal(read({ workspace: 'nodeLinker: isolated\n', major: 11 }).nodeLinker, 'isolated')
    assert.equal(read({ workspace: 'nodeLinker: hoisted\n', major: 12 }).nodeLinker, 'hoisted')
  })

  // pnpm 12's hoisted linker reads them, which leave an isolated tree as it is.
  it('reads hoistingLimits and externalDependencies for pnpm 12', () => {
    const read12 = read({ workspace: 'hoistingLimits: workspaces\nexternalDependencies:\n  - a\n', major: 12 })
    assert.deepEqual([read12.hoistingLimits, read12.externalDependencies], ['workspaces', ['a']])
    assert.throws(() => read({ workspace: 'hoistingLimits: all\n', major: 12 }), /^DeptreeError: pnpm-workspace\.yaml: hoistingLimits: expected one of none, workspaces, dependencies, found "all"$/u)
    assert.throws(() => read({ workspace: 'externalDependencies: a\n', major: 12 }), /^DeptreeError: pnpm-workspace\.yaml: externalDependencies: expected a list of strings, found "a"$/u)
  })

  it('reads packageImportMethod', () => {
    assert.equal(read({ npmrc: 'package-import-method=copy\n' }).packageImportMethod, 'copy')
    assert.equal(read({ workspace: 'packageImportMethod: clone-or-copy\n', major: 11 }).packageImportMethod, 'clone-or-copy')
    assert.throws(() => read({ workspace: 'packageImportMethod: symlink\n' }), /^DeptreeError: pnpm-workspace\.yaml: packageImportMethod: expected one of auto, hardlink, copy, clone, clone-or-copy, found "symlink"$/u)
  })

  // [] loads no pnpmfile, not even the default one; any other is refused. An
  // .npmrc's is passed over.
  it('reads pnpmfile', () => {
    for (const major of [10, 11, 12]) assert.deepEqual(read({ workspace: 'pnpmfile: []\n', major }), read({ major }))
    assert.deepEqual(read({ npmrc: 'pnpmfile=hooks.cjs\n' }), DEFAULTS)
    assert.throws(() => read({ workspace: 'pnpmfile: .pnpmfile.cjs\n' }), /^DeptreeError: pnpm-workspace\.yaml: pnpmfile: "\.pnpmfile\.cjs" is not supported: a pnpmfile's hooks are not run here$/u)
    assert.throws(() => read({ workspace: 'pnpmfile: .pnpmfile.mjs\n', major: 12 }), /pnpmfile: "\.pnpmfile\.mjs" is not supported/u, 'pnpm 12 takes a string too')
    assert.throws(() => read({ workspace: 'pnpmfile: [hooks.cjs]\n', major: 11 }), /pnpmfile: a list is not supported/u)
    assert.throws(() => read({ workspace: 'pnpmfile: [1]\n' }), /pnpmfile: expected a string or a list of strings, found a list/u)
  })

  it('passes over what leaves the tree as it is', () => {
    const npmrc = 'registry=https://registry.npmjs.org/\n@s:registry=https://registry.npmjs.org\n//registry.npmjs.org/:_authToken=abc\nstore-dir=/x\nauto-install-peers=true\nstrict-ssl=false\n'
    const workspace = 'allowBuilds:\n  esbuild: false\nignoreCompatibilityDb: true\nminimumReleaseAge: 1440\npeerDependencyRules:\n  ignoreMissing: [x]\nignoreWorkspaceRootCheck: true\n'
    const manifest = { name: 'x', scripts: { postinstall: 'x' }, pnpm: { nodeLinker: 'hoisted', updateConfig: {}, allowedDeprecatedVersions: {} } }
    assert.deepEqual(read({ npmrc, workspace, manifest }), DEFAULTS)
  })

  it('reads pnpm-workspace.yaml\'s packages, and only there', () => {
    assert.deepEqual(read({ workspace: 'packages: [a, "!b"]\n' }).packages, ['a', '!b'])
    assert.deepEqual(read({ npmrc: 'packages=a\n' }), DEFAULTS)
  })

  // pnpm reads only the kebab-case names it has types for: npm's own,
  // publishing's, and any other name or spelling are passed over.
  it('passes over in an .npmrc what pnpm does not read for an install', () => {
    const npmrc = 'fund=false\naudit=false\nlegacy-peer-deps=true\naccess=public\nprovenance=true\nignore-compatibility-db=true\nsome-new-setting=1\npublicHoistPattern=*\nNODE_LINKER=hoisted\nsave-exact=true\n'
    assert.deepEqual(read({ npmrc }), DEFAULTS)
  })

  // pnpm drops the whole .npmrc where a variable in it is unset: one in a
  // line passed over is taken where dropping the file would change nothing.
  it('takes a variable from the environment only where the rest of the file cannot turn on it', () => {
    const token = '//registry.npmjs.org/:_authToken=${TOKEN}\n'
    assert.deepEqual(read({ npmrc: `${token}_auth=\${AUTH}\nsave-exact=true\n` }), DEFAULTS)
    assert.deepEqual(read({ npmrc: `${token}auto-install-peers=true\n` }), DEFAULTS)
    assert.deepEqual(read({ npmrc: `${token}hoist=false\n`, workspace: 'hoist: false\n' }).hoistPattern, undefined)
    assert.throws(() => read({ npmrc: `${token}hoist=false\n` }), /^DeptreeError: \.npmrc: a line takes a value from the environment, which pnpm drops the whole file for where it is unset/u)
    assert.throws(() => read({ npmrc: 'registry=${REGISTRY}\n' }), /^DeptreeError: \.npmrc:1: registry: "\$\{REGISTRY\}" is taken from the environment/u)
  })

  // As @preventive/upstream takes it, where it fetches a private package.
  it('takes NPM_TOKEN to be set for the registry\'s token', () => {
    const npmrc = '//registry.npmjs.org/:_authToken=${NPM_TOKEN}\nauto-install-peers=false\nhoist=false\n'
    assert.deepEqual(read({ npmrc }), { ...DEFAULTS, autoInstallPeers: false, hoistPattern: undefined })
    const dropped = /^DeptreeError: \.npmrc: a line takes a value from the environment/u
    assert.throws(() => read({ npmrc: `${npmrc}_auth=\${AUTH}\n` }), dropped)
    assert.throws(() => read({ npmrc: npmrc.replace('NPM_TOKEN', 'NODE_AUTH_TOKEN') }), dropped)
    assert.throws(() => read({ npmrc: npmrc.replace('registry.npmjs.org', 'npm.example.com') }), dropped)
    assert.throws(() => read({ npmrc: npmrc.replace('${NPM_TOKEN}', '"${NPM_TOKEN}"') }), dropped)
  })

  // pnpm 11 reads settings from pnpm-workspace.yaml alone: an .npmrc for
  // its registries, and nothing of the package.json, `resolutions` none.
  it('reads settings as pnpm 11 does', () => {
    const manifest = { resolutions: { ms: '2.1.2' }, pnpm: { overrides: { ms: '2.1.3' }, nodeLinker: 'hoisted' } }
    const npmrc = 'hoist=false\nnode-linker=hoisted\n//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n'
    assert.deepEqual(read({ manifest, npmrc, major: 11 }), DEFAULTS)
    for (const line of ['registry=${REGISTRY}', '@acme:registry=${REGISTRY}']) {
      assert.throws(() => read({ npmrc: `${line}\n`, major: 11 }), /^DeptreeError: \.npmrc:1: .*registry: "\$\{REGISTRY\}" is taken from the environment, which is not read here$/u, line)
    }
    assert.deepEqual({ ...read({ workspace: 'overrides:\n  ms: 2.1.3\n', major: 11 }).overrides }, { ms: '2.1.3' })
    assert.throws(() => read({ npmrc: 'registry=https://npm.example.com/\n', major: 11 }), /packages are fetched from https:\/\/registry\.npmjs\.org\/ alone/u)
  })

  // Real installs of pnpm 11.29.0 and 12.25.1 fail on these, but 12 on a localAddress of 5.
  it('refuses a setting that leaves the tree as it is where pnpm 11 and 12 fail on its value', () => {
    for (const major of [11, 12]) {
      for (const [line, found] of [['minimumReleaseAge: -5', '-5'], ['minimumReleaseAge: "1440"', '"1440"'], ['strictSsl: maybe', '"maybe"'], ['noProxy: 5', '5'], ['localAddress: 5', '5']]) {
        assert.throws(() => read({ workspace: `${line}\n`, major }), new RegExp(`^DeptreeError: pnpm-workspace\\.yaml: ${line.split(':')[0]}: expected .*, found ${RegExp.escape(found)}$`, 'u'), line)
      }
      assert.deepEqual(read({ workspace: 'minimumReleaseAge: 0\nstrictSsl: false\nnoProxy: localhost\nlocalAddress: 127.0.0.1\n', major }), { ...DEFAULTS })
    }
    assert.deepEqual(read({ workspace: 'minimumReleaseAge: -5\nstrictSsl: maybe\n', major: 10 }), DEFAULTS, 'pnpm 10 passes over them')
  })

  // pnpm 11 passes over a kebab-case key of pnpm-workspace.yaml; of its own
  // settings, those that leave the tree as it is are passed over.
  it('reads pnpm 11\'s own settings', () => {
    const workspace = 'node-linker: hoisted\ntrustLockfile: false\nminimumReleaseAge: 1440\noptimisticRepeatInstall: true\nignorePatchFailures: true\nstoreDir: /s\nvirtualStoreType: project\nregistries:\n  default: https://registry.npmjs.org/\nsideEffectsCache: false\npackageConfigs:\n  root:\n    saveExact: true\n'
    assert.deepEqual(read({ workspace, major: 11 }), DEFAULTS)
    assert.deepEqual(read({ workspace: 'linkWorkspacePackages: deep\npmOnFail: ignore\nruntimeOnFail: warn\n', major: 11 }), { ...DEFAULTS, linkWorkspacePackages: 'deep', pmOnFail: 'ignore', runtimeOnFail: 'warn' })
    assert.throws(() => read({ workspace: 'node-linker: hoisted\n' }), /^DeptreeError: pnpm-workspace\.yaml: node-linker: unsupported setting$/u, 'pnpm 10 does not pass over it')
    const refused = [
      ['virtualStoreType: global\n', /"global" is not supported/u],
      ['virtualStoreOnly: true\n', /true is not supported/u],
      ['nodeExperimentalPackageMap: true\n', /package-map/u],
      ['registries:\n  default: https://npm.example.com/\n', /registries\.default: "https:\/\/npm\.example\.com\/" is not supported/u],
      ['namedRegistries:\n  work: https://registry.npmjs.org/\n', /namedRegistries: a mapping is not supported/u],
      ['sideEffectsCache:\n  remote:\n    url: https://cache.example.com/\n', /sideEffectsCache\.remote: a mapping is not supported/u],
      ['packageConfigs:\n  root:\n    modulesDir: m\n', /packageConfigs\["root"\]: "modulesDir" is not supported/u],
      ['packageConfigs:\n  - match: [root]\n    hoist: false\n', /packageConfigs\["0"\]: "hoist" is not supported/u],
      ['pmOnFail: sometimes\n', /pmOnFail: expected one of download, error, warn, ignore/u],
    ]
    for (const [text, pattern] of refused) assert.throws(() => read({ workspace: text, major: 11 }), pattern, text)
  })

  it('reads what pnpm 12 is to record in the lockfile', () => {
    const { recorded } = DEFAULTS
    const on = 'lockfile:\n  includeResolutionSettings: true\n'
    assert.deepEqual(read({ workspace: on }).recorded, { ...recorded, autoDedupe: false, dedupeInjectedDeps: true, dedupePeerDependents: true, linkWorkspacePackages: false })
    const set = 'autoDedupe: true\ndedupeInjectedDeps: false\ndedupePeerDependents: false\nlinkWorkspacePackages: deep\n'
    assert.deepEqual(read({ workspace: `${on}${set}`, major: 12 }).recorded, { ...recorded, autoDedupe: true, dedupeInjectedDeps: false, dedupePeerDependents: false, linkWorkspacePackages: 'deep' })
    assert.deepEqual(read({ workspace: set, major: 12 }).recorded, recorded)
    assert.deepEqual(read({ workspace: 'addMissingPeerTypes: true\nprojectScopedOptionalPeers: true\n' }).recorded, { addMissingPeerTypes: true, projectScopedOptionalPeers: true })
    // As pnpm 12.19.0 and 12.31.0 write the lockfile.
    assert.deepEqual(read({ workspace: 'projectScopedOptionalPeers: true\ndedupePeerDependents: false\n', major: 12 }).recorded, recorded)
    assert.deepEqual(read({ workspace: 'projectScopedOptionalPeers: true\ndedupePeerDependents: true\n', major: 12 }).recorded, { ...recorded, projectScopedOptionalPeers: true })
    for (const workspace of ['lockfile: true\n', 'lockfile:\n  includeResolutionSettings: false\n  integrityTarget: resource\n  format: v9\n']) assert.deepEqual(read({ workspace }), DEFAULTS)
    for (const [workspace, where] of [['lockfile: false\n', 'lockfile'], ['lockfile:\n  integrityTarget: tar\n', 'lockfile.integrityTarget'], ['lockfile:\n  format: v13\n', 'lockfile.format'], ['lockfile:\n  other: 1\n', 'lockfile.other']]) {
      assert.throws(() => read({ workspace }), new RegExp(`^DeptreeError: pnpm-workspace\\.yaml: ${RegExp.escape(where)}: .* is not supported`, 'u'))
    }
  })

  // Real installs of pnpm 10.34.10, 11.29.1 and 12.30.1 lay out one tree with these or without.
  it('passes over what leaves the tree as it is, whichever pnpm reads it', () => {
    const workspace = 'catalogPrune: true\nincludeWorkspaceRoot: true\ngitChecks: false\nprogress: false\ntag: next\nwarnUnusedOverrides: false\nstoreIndexFormat: files\npermissions:\n  a:\n    build: true\ntools:\n  a: 1.0.0\n'
    for (const major of [10, 11, 12]) {
      assert.deepEqual(read({ workspace, major }), DEFAULTS)
      for (const name of ['deployAllFiles', 'disallowWorkspaceCycles']) {
        assert.deepEqual(read({ workspace: `${name}: false\n`, major }), DEFAULTS)
        assert.throws(() => read({ workspace: `${name}: true\n`, major }), new RegExp(`${name}: true is not supported`, 'u'))
      }
    }
    for (const major of [10, 11]) assert.deepEqual(read({ workspace: 'cargo:\n  enabled: true\n', major }), DEFAULTS)
    assert.throws(() => read({ npmrc: 'deploy-all-files=true\n' }), /^DeptreeError: \.npmrc:1: deploy-all-files: true is not supported/u)
  })

  // From the root package.json, devEngines first.
  it('takes nodeVersion for pnpm 11 from the Node engines.runtime pins', () => {
    const runtime = (version, onFail = 'error') => ({ name: 'node', version, onFail })
    assert.equal(read({ manifest: { engines: { runtime: runtime('22.1.0') } }, major: 11 }).runtimeNodeVersion, '22.1.0')
    assert.equal(read({ manifest: { devEngines: { runtime: [{ name: 'deno' }, runtime('20.0.0', 'warn')] }, engines: { runtime: runtime('22.1.0') } }, major: 11 }).runtimeNodeVersion, '20.0.0')
    assert.equal(read({ manifest: { devEngines: { runtime: runtime('>=20') }, engines: { runtime: runtime('22.1.0') } }, major: 11 }).runtimeNodeVersion, undefined, 'a range decides, and pins nothing')
    const both = read({ manifest: { engines: { runtime: runtime('22.1.0') } }, workspace: 'nodeVersion: 24.0.0\n', major: 11 })
    assert.deepEqual([both.nodeVersion, both.runtimeNodeVersion], ['24.0.0', '22.1.0'], 'nodeVersion wins where it is read')
    assert.equal(read({ manifest: { engines: { runtime: runtime('22.1.0') } } }).runtimeNodeVersion, undefined, 'pnpm 10 takes none')
    assert.throws(() => read({ manifest: { engines: { runtime: runtime('22.1.0', 'download') } }, major: 11 }), /a Node runtime to download is not supported/u)
    assert.throws(() => read({ manifest: { engines: { runtime: runtime('22.1.0') } }, workspace: 'runtimeOnFail: download\n', major: 11 }), /a Node runtime to download is not supported/u)
  })

  // Scripts are never run, as with --ignore-scripts.
  it('passes over what would allow a script to run', () => {
    const workspace = 'allowBuilds:\n  esbuild: true\nonlyBuiltDependencies: [esbuild]\nneverBuiltDependencies: [x]\ndangerouslyAllowAllBuilds: true\n'
    assert.deepEqual(read({ workspace, npmrc: 'ignore-scripts=false\n' }), DEFAULTS)
  })

  describe('overrides', () => {
    const overrides = (input) => ({ ...read(input).overrides })

    it('are resolutions, and pnpm.overrides over them', () => {
      const manifest = { resolutions: { a: '1', b: '1' }, pnpm: { overrides: { b: '2', c: '2' } } }
      assert.deepEqual(overrides({ manifest }), { a: '1', b: '2', c: '2' })
    })

    // pnpm install spreads the package.json's settings over the config it
    // read pnpm-workspace.yaml into, so its overrides replace those whole.
    it('are the package.json\'s where it names any, and pnpm-workspace.yaml\'s only where it names none', () => {
      const manifest = { resolutions: { a: '1' }, pnpm: { overrides: { b: '2' } } }
      assert.deepEqual(overrides({ manifest, workspace: 'overrides:\n  c: "3"\n' }), { a: '1', b: '2' })
      assert.deepEqual(overrides({ manifest: { resolutions: {} }, workspace: 'overrides:\n  c: "3"\n' }), { c: '3' })
      assert.deepEqual(overrides({ workspace: 'overrides:\n  c: "3"\n' }), { c: '3' })
      assert.equal(read({ manifest: { resolutions: {} }, workspace: 'overrides: {}\n' }).overrides, undefined)
    })

    it('take $name from the root package.json, optional over regular over dev', () => {
      const manifest = { devDependencies: { a: '1', b: '1' }, dependencies: { b: '2', c: '2' }, optionalDependencies: { c: '3' }, pnpm: { overrides: { x: '$a', y: '$b', z: '$c' } } }
      assert.deepEqual(overrides({ manifest }), { x: '1', y: '2', z: '3' })
      assert.deepEqual(overrides({ manifest: { ...manifest, pnpm: {} }, workspace: 'overrides:\n  w: $b\n' }), { w: '2' })
      assert.throws(() => read({ manifest: { pnpm: { overrides: { x: '$nope' } } } }), /"\$nope" names no dependency of the root package\.json/u)
      assert.throws(() => read({ manifest: { resolutions: { x: 1 } } }), /expected a string for "x"/u)
    })

    it('are refused where the root package.json misspells them', () => {
      assert.throws(() => read({ manifest: { resolutions: ['a'] } }), /^DeptreeError: package\.json: resolutions: expected a mapping, found a list$/u)
      assert.throws(() => read({ manifest: { pnpm: 'x' } }), /^DeptreeError: package\.json: pnpm: expected a mapping/u)
    })
  })

  it('reads the root package.json\'s pnpm field, over pnpm-workspace.yaml', () => {
    const manifest = { pnpm: { supportedArchitectures: { os: ['current', 'darwin'] }, ignoredOptionalDependencies: ['x'] } }
    assert.deepEqual(read({ manifest }), { ...DEFAULTS, supportedArchitectures: { os: ['current', 'darwin'] }, ignoredOptionalDependencies: ['x'] })
    assert.deepEqual(read({ manifest, workspace: 'supportedArchitectures:\n  os: [linux]\n' }).supportedArchitectures.os, ['current', 'darwin'])
    assert.deepEqual(read({ workspace: 'supportedArchitectures:\n  os: [linux]\n' }).supportedArchitectures.os, ['linux'])
    // A hoist pattern alone is a list of it, as pnpm reads one.
    assert.deepEqual(read({ workspace: 'hoistPattern: color-*\npublicHoistPattern: eslint\n' }), { ...DEFAULTS, hoistPattern: ['color-*'], publicHoistPattern: ['eslint'] })
    assert.throws(() => read({ manifest: { pnpm: { configDependencies: {} } } }), /^DeptreeError: package\.json: pnpm\.configDependencies: unsupported setting$/u)
  })

  it('reads the catalogs, and refuses the default one twice', () => {
    const { catalogs } = read({ workspace: 'catalog:\n  a: ^1\ncatalogs:\n  next:\n    a: ^2\n' })
    assert.deepEqual(JSON.parse(JSON.stringify(catalogs)), { default: { a: '^1' }, next: { a: '^2' } })
    assert.throws(() => read({ workspace: 'catalog:\n  a: ^1\ncatalogs:\n  default:\n    a: ^2\n' }), /the default catalog is defined twice/u)
    assert.deepEqual(read({ npmrc: 'overrides=x\n' }), DEFAULTS)
  })

  const refused = [
    [{ workspace: 'nodeLinker: pnp\n', major: 11 }, /^pnpm-workspace\.yaml: nodeLinker: "pnp" is not supported: only the isolated and hoisted node_modules layouts are built$/u],
    [{ npmrc: 'node-linker=pnp\n' }, /^\.npmrc:1: node-linker: "pnp" is not supported: only the isolated and hoisted node_modules layouts are built$/u],
    [{ workspace: 'someNewSetting: 1\n' }, /^pnpm-workspace\.yaml: someNewSetting: unsupported setting$/u],
    [{ npmrc: 'registry=https://npm.example.com/\n' }, /packages are fetched from https:\/\/registry\.npmjs\.org\/ alone/u],
    [{ npmrc: '@s:registry=https://npm.example.com/\n' }, /^\.npmrc:1: @s:registry:/u],
    [{ npmrc: 'force=true\n' }, /^\.npmrc:1: force: true is not supported: optional packages the host cannot run are left out$/u],
    [{ npmrc: 'recursive-install=false\n' }, /every project is installed/u],
    [{ npmrc: 'lockfile-dir=..\n' }, /the lockfile is the one given/u],
    [{ npmrc: 'only=prod\n' }, /is for the production option to say/u],
    [{ npmrc: 'shamefully-flatten=true\n' }, /its old name is not read/u],
    [{ npmrc: 'use-node-version=20.0.0\n' }, /the Node a tree is built for/u],
    [{ npmrc: 'git-branch-lockfile=true\n' }, /the lockfile is the one given/u],
    [{ npmrc: 'filter=a\n' }, /every project is installed/u],
    [{ workspace: 'storeDir: ${HOME}/store\n' }, /is taken from the environment/u],
    [{ npmrc: 'hoist="false"\n' }, /is quoted, escaped or commented/u],
    [{ npmrc: 'hoist=false ; no\n' }, /is quoted, escaped or commented/u],
    [{ npmrc: 'hoist=false\nhoist=true\n' }, /^\.npmrc:2: hoist: set more than once$/u],
    [{ npmrc: 'hoist[]=false\n' }, /^\.npmrc:1: hoist: not a list$/u],
    [{ npmrc: 'hoist=maybe\n' }, /expected true or false/u],
    [{ workspace: 'virtualStoreDirMaxLength: 0\n' }, /expected a positive integer/u],
    [{ workspace: 'enableGlobalVirtualStore: true\n' }, /a global virtual store is not built/u],
    [{ workspace: 'supportedArchitectures:\n  arch: [x64]\n' }, /unsupported key "arch"/u],
    // A string alone where pnpm maps or sorts a list, which pnpm fails on.
    [{ workspace: 'supportedArchitectures:\n  os: darwin\n' }, /^pnpm-workspace\.yaml: supportedArchitectures\.os: expected a list of strings, found "darwin"$/u],
    [{ manifest: { pnpm: { supportedArchitectures: { cpu: 'arm64' } } } }, /^package\.json: pnpm\.supportedArchitectures\.cpu: expected a list of strings/u],
    [{ workspace: 'ignoredOptionalDependencies: x\n' }, /^pnpm-workspace\.yaml: ignoredOptionalDependencies: expected a list of strings, found "x"$/u],
    [{ workspace: 'nodeVersion: "20"\n' }, /"20" is not an exact version/u],
    [{ workspace: 'patchedDependencies:\n  a@1.0.0: /abs.patch\n' }, /an absolute patch path is not supported/u],
    [{ npmrc: 'production=true\n' }, /whether devDependencies are installed is for the production option/u],
  ]
  for (const [input, pattern] of refused) {
    it(`refuses ${JSON.stringify(input)}`, () => {
      assert.throws(() => read(input), (error) => error instanceof DeptreeError && pattern.test(error.message))
    })
  }
})
