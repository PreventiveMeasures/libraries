import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { DeptreeError, buildPnpmTree } from '../pnpm.js'
import { buildNpmTree } from '../npm.js'
import { buildYarn1Tree } from '../yarn1.js'
import { HOST, sha256, stubRegistry, tarball, url } from './registry.js'

// `production`: trees of the shapes real installs made with pnpm 9.15.9,
// 10.33.4, 11.28.6, 11.28.9, 12.14.0, 12.15.0 and 12.16.1 `install --prod`,
// npm 10.9.9 and 11.12.1 `ci --omit=dev`, and yarn 1.22.22 `install
// --production`, each from a lockfile that pnpm, npm or yarn wrote for them,
// from the tarballs made here.

const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })

// Each link and where it leads, and each directory a package.json or
// nothing is in, as the real installs were listed.
function layout(vfs) {
  const out = []
  for (const { path, type } of vfs.walk('/')) {
    if (type === 'symlink') out.push(`${path.slice(1)} -> ${vfs.readlink(path)}`)
    else if (type === 'directory' && vfs.isFile(`${path}/package.json`)) out.push(`${path.slice(1)}/`)
    else if (type === 'directory' && path !== '/' && vfs.readdir(path).length === 0) out.push(`${path.slice(1)}/ (empty)`)
  }
  return out.sort()
}

const PNPM_TARBALLS = await Promise.all([
  tarball('debug', '4.3.7', {}, { manifest: { dependencies: { ms: '^2.1.3' }, peerDependenciesMeta: { 'supports-color': { optional: true } } } }),
  tarball('debug', '4.4.3', {}, { manifest: { dependencies: { ms: '^2.1.3' }, peerDependenciesMeta: { 'supports-color': { optional: true } } } }),
  tarball('has-flag', '4.0.0'),
  tarball('is-number', '6.0.0'),
  tarball('is-number', '7.0.0'),
  tarball('is-odd', '3.0.1', {}, { manifest: { dependencies: { 'is-number': '^6.0.0' } } }),
  tarball('ms', '2.1.3'),
  tarball('supports-color', '8.1.1', {}, { manifest: { dependencies: { 'has-flag': '^4.0.0' } } }),
  tarball('supports-color', '10.2.2'),
  tarball('ajv', '8.17.1'),
  tarball('ajv-formats', '3.0.1', {}, { manifest: { dependencies: { ajv: '^8.0.0' }, peerDependencies: { ajv: '^8.0.0' }, peerDependenciesMeta: { ajv: { optional: true } } } }),
  tarball('constructor', '8.1.1'),
])

describe('buildPnpmTree with production', () => {
  const I = Object.fromEntries(PNPM_TARBALLS.map((t) => [`${t.name}@${t.version}`, t.integrity]))
  const packages = (keys, extra = {}) => keys.map((key) => `  ${key}:\n    resolution: {integrity: ${I[key]}}\n${extra[key] ?? ''}`).join('\n')
  const head = "lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\nimporters:\n\n"

  // debug's optional peer supports-color is the root's devDependency, as is
  // a version of is-number that is-odd needs another of.
  const DEBUG_ROOT = '    dependencies:\n      debug:\n        specifier: 4.3.7\n        version: 4.3.7(supports-color@8.1.1)\n      is-odd:\n        specifier: 3.0.1\n        version: 3.0.1\n    devDependencies:\n      is-number:\n        specifier: 7.0.0\n        version: 7.0.0\n      supports-color:\n        specifier: 8.1.1\n        version: 8.1.1\n'
  const DEBUG_PEER = "    peerDependencies:\n      supports-color: '*'\n    peerDependenciesMeta:\n      supports-color:\n        optional: true\n"
  const DEBUG_PACKAGES = `packages:\n\n${packages(['debug@4.3.7', 'has-flag@4.0.0', 'is-number@6.0.0', 'is-number@7.0.0', 'is-odd@3.0.1', 'ms@2.1.3', 'supports-color@8.1.1'], { 'debug@4.3.7': DEBUG_PEER })}`
  const DEBUG_SNAPSHOTS = 'snapshots:\n\n  debug@4.3.7(supports-color@8.1.1):\n    dependencies:\n      ms: 2.1.3\n    optionalDependencies:\n      supports-color: 8.1.1\n\n  has-flag@4.0.0: {}\n\n  is-number@6.0.0: {}\n\n  is-number@7.0.0: {}\n\n  is-odd@3.0.1:\n    dependencies:\n      is-number: 6.0.0\n\n  ms@2.1.3: {}\n\n  supports-color@8.1.1:\n    dependencies:\n      has-flag: 4.0.0\n'
  const DEBUG = `${head}  .:\n${DEBUG_ROOT}\n${DEBUG_PACKAGES}\n${DEBUG_SNAPSHOTS}`
  const ROOT = JSON.stringify({ name: 'root', version: '1.0.0', dependencies: { debug: '4.3.7', 'is-odd': '3.0.1' }, devDependencies: { 'is-number': '7.0.0', 'supports-color': '8.1.1' } })

  const build = (pnpm, options = {}) => {
    stubRegistry(PNPM_TARBALLS)
    return buildPnpmTree({ lockfile: DEBUG, manifests: { '.': ROOT }, host: { ...HOST, pnpm }, production: true, ...options })
  }

  // What pnpm 10.33.4 and 9.15.9 installed: supports-color with what it
  // needs, as debug reaches it.
  const STORE = [
    'node_modules/.pnpm/debug@4.3.7_supports-color@8.1.1/node_modules/debug/',
    'node_modules/.pnpm/debug@4.3.7_supports-color@8.1.1/node_modules/ms -> ../../ms@2.1.3/node_modules/ms',
    'node_modules/.pnpm/debug@4.3.7_supports-color@8.1.1/node_modules/supports-color -> ../../supports-color@8.1.1/node_modules/supports-color',
    'node_modules/.pnpm/has-flag@4.0.0/node_modules/has-flag/',
    'node_modules/.pnpm/is-number@6.0.0/node_modules/is-number/',
    'node_modules/.pnpm/is-odd@3.0.1/node_modules/is-number -> ../../is-number@6.0.0/node_modules/is-number',
    'node_modules/.pnpm/is-odd@3.0.1/node_modules/is-odd/',
    'node_modules/.pnpm/ms@2.1.3/node_modules/ms/',
    'node_modules/.pnpm/supports-color@8.1.1/node_modules/has-flag -> ../../has-flag@4.0.0/node_modules/has-flag',
    'node_modules/.pnpm/supports-color@8.1.1/node_modules/supports-color/',
    'node_modules/debug -> .pnpm/debug@4.3.7_supports-color@8.1.1/node_modules/debug',
    'node_modules/is-odd -> .pnpm/is-odd@3.0.1/node_modules/is-odd',
  ]
  const hoisted = (...aliases) => aliases.map((alias) => `node_modules/.pnpm/node_modules/${alias} -> ../${{ 'has-flag': 'has-flag@4.0.0', 'is-number': 'is-number@6.0.0', ms: 'ms@2.1.3', 'supports-color': 'supports-color@8.1.1' }[alias]}/node_modules/${alias}`)

  it('leaves out each project\'s devDependencies, and what only they reach', async () => {
    const { vfs, installed, stats } = await build('10.33.4')
    assert.deepEqual(layout(vfs), [...STORE, ...hoisted('has-flag', 'is-number', 'ms', 'supports-color')].sort())
    assert.deepEqual(installed.map(({ key, dev }) => [key, dev]), [['debug@4.3.7(supports-color@8.1.1)', false], ['has-flag@4.0.0', false], ['is-number@6.0.0', false], ['is-odd@3.0.1', false], ['ms@2.1.3', false], ['supports-color@8.1.1', false]])
    assert.deepEqual([stats.snapshots, stats.installed, stats.skipped, stats.tarballs], [7, 6, 0, 6])
    const full = await build('10.33.4', { production: false })
    assert.ok(full.vfs.isDirectory('/node_modules/.pnpm/is-number@7.0.0/node_modules/is-number'))
    assert.equal(full.vfs.readlink('/node_modules/is-number'), '.pnpm/is-number@7.0.0/node_modules/is-number')
  })

  // From pnpm 11.28 and 12.7.0, supports-color is only there for an
  // optional peer of debug, which the root lists among its devDependencies.
  for (const pnpm of ['11.28.9', '12.7.0', '12.8.1', '12.16.1']) {
    it(`leaves out, for pnpm ${pnpm}, a devDependency only there to satisfy an optional peer`, async () => {
      const { vfs, installed } = await build(pnpm)
      assert.deepEqual(layout(vfs), [
        'node_modules/.pnpm/debug@4.3.7_supports-color@8.1.1/node_modules/debug/',
        'node_modules/.pnpm/debug@4.3.7_supports-color@8.1.1/node_modules/ms -> ../../ms@2.1.3/node_modules/ms',
        'node_modules/.pnpm/is-number@6.0.0/node_modules/is-number/',
        'node_modules/.pnpm/is-odd@3.0.1/node_modules/is-number -> ../../is-number@6.0.0/node_modules/is-number',
        'node_modules/.pnpm/is-odd@3.0.1/node_modules/is-odd/',
        'node_modules/.pnpm/ms@2.1.3/node_modules/ms/',
        ...hoisted('is-number', 'ms'),
        'node_modules/debug -> .pnpm/debug@4.3.7_supports-color@8.1.1/node_modules/debug',
        'node_modules/is-odd -> .pnpm/is-odd@3.0.1/node_modules/is-odd',
      ].sort())
      assert.deepEqual(installed.map(({ key }) => key), ['debug@4.3.7(supports-color@8.1.1)', 'is-number@6.0.0', 'is-odd@3.0.1', 'ms@2.1.3'])
    })
  }

  // pnpm 12 before 12.7.0 walks debug's edge to supports-color, and installs
  // it as pnpm 10 does: pnpm's bug, refused where it installs otherwise.
  // Where the root lists supports-color among its dependencies, walking the
  // edge installs the same, and that is taken.
  it('refuses, for pnpm 12 before 12.7.0, a lockfile that walking such an edge installs otherwise', async () => {
    const refused = /^DeptreeError: snapshots\["debug@4\.3\.7\(supports-color@8\.1\.1\)"\]: pnpm 12 before 12\.7\.0 walks its edge to its optional peer "supports-color", which pnpm 12\.7\.0 on does not, and installs otherwise with devDependencies left out, which is not supported$/u
    for (const pnpm of ['12.0.0', '12.6.0']) {
      await assert.rejects(build(pnpm), refused, pnpm)
      assert.ok((await build(pnpm, { production: false })).vfs.isDirectory('/node_modules/.pnpm/supports-color@8.1.1/node_modules/supports-color'), pnpm)
    }
    const listed = `${head}  .:\n    dependencies:\n      debug:\n        specifier: 4.3.7\n        version: 4.3.7(supports-color@8.1.1)\n      is-odd:\n        specifier: 3.0.1\n        version: 3.0.1\n      supports-color:\n        specifier: 8.1.1\n        version: 8.1.1\n    devDependencies:\n      is-number:\n        specifier: 7.0.0\n        version: 7.0.0\n\n${DEBUG_PACKAGES}\n${DEBUG_SNAPSHOTS}`
    const manifests = { '.': JSON.stringify({ name: 'root', version: '1.0.0', dependencies: { debug: '4.3.7', 'is-odd': '3.0.1', 'supports-color': '8.1.1' }, devDependencies: { 'is-number': '7.0.0' } }) }
    const fixed = layout((await build('12.8.1', { lockfile: listed, manifests })).vfs)
    assert.ok(fixed.includes('node_modules/supports-color -> .pnpm/supports-color@8.1.1/node_modules/supports-color'))
    for (const pnpm of ['12.0.0', '12.6.0']) assert.deepEqual(layout((await build(pnpm, { lockfile: listed, manifests })).vfs), fixed, pnpm)
  })

  // ajv-formats asks for ajv as its own dependency and as an optional peer,
  // which it resolved as its own: the root has it only by another alias.
  const AJV = `${head}  .:\n    dependencies:\n      ajv-formats:\n        specifier: 3.0.1\n        version: 3.0.1\n    devDependencies:\n      my-ajv:\n        specifier: npm:ajv@8.17.1\n        version: ajv@8.17.1\n\npackages:\n\n${packages(['ajv-formats@3.0.1', 'ajv@8.17.1'], { 'ajv-formats@3.0.1': '    peerDependencies:\n      ajv: ^8.0.0\n    peerDependenciesMeta:\n      ajv:\n        optional: true\n' })}\nsnapshots:\n\n  ajv-formats@3.0.1:\n    dependencies:\n      ajv: 8.17.1\n\n  ajv@8.17.1: {}\n`
  const AJV_ROOT = JSON.stringify({ name: 'root', version: '1.0.0', dependencies: { 'ajv-formats': '3.0.1' }, devDependencies: { 'my-ajv': 'npm:ajv@8.17.1' } })
  const buildAjv = (pnpm) => {
    stubRegistry(PNPM_TARBALLS)
    return buildPnpmTree({ lockfile: AJV, manifests: { '.': AJV_ROOT }, host: { ...HOST, pnpm }, production: true })
  }
  const KEPT = ['node_modules/.pnpm/ajv-formats@3.0.1/node_modules/ajv -> ../../ajv@8.17.1/node_modules/ajv', 'node_modules/.pnpm/ajv-formats@3.0.1/node_modules/ajv-formats/', 'node_modules/.pnpm/ajv@8.17.1/node_modules/ajv/', 'node_modules/.pnpm/node_modules/ajv -> ../ajv@8.17.1/node_modules/ajv', 'node_modules/ajv-formats -> .pnpm/ajv-formats@3.0.1/node_modules/ajv-formats']
  const DROPPED = ['node_modules/.pnpm/ajv-formats@3.0.1/node_modules/ajv-formats/', 'node_modules/ajv-formats -> .pnpm/ajv-formats@3.0.1/node_modules/ajv-formats']
  for (const [pnpm, expected] of [['10.33.4', KEPT], ['11.27.1', KEPT], ['11.28.6', DROPPED], ['11.28.7', KEPT], ['12.6.0', KEPT], ['12.14.0', DROPPED], ['12.15.0', KEPT]]) {
    it(`takes, for pnpm ${pnpm}, a dependency by an optional peer's name for one to it ${expected === KEPT ? 'only where the key binds it' : 'whatever the key binds'}`, async () => {
      const { vfs } = await buildAjv(pnpm)
      assert.deepEqual(layout(vfs), expected)
    })
  }

  // As pnpm 11.29.1, 12.15.0 and 12.31.0 installed: with dedupePeers a key has a patched peer's version alone.
  it('leaves out, for pnpm 12, a patched devDependency only there to satisfy an optional peer, with dedupePeers too', async () => {
    const patch = 'diff --git a/ADDED.md b/ADDED.md\nnew file mode 100644\n--- /dev/null\n+++ b/ADDED.md\n@@ -0,0 +1 @@\n+added\n'
    const patched = `8.17.1(patch_hash=${sha256(patch)})`
    const lockfileOf = (dedupePeers) => {
      const suffix = `(ajv@${dedupePeers ? '8.17.1' : patched})`
      return AJV.replace('  excludeLinks', `${dedupePeers ? '  dedupePeers: true\n' : ''}  excludeLinks`)
        .replace('\nimporters:\n', `\npatchedDependencies:\n  ajv@8.17.1: ${sha256(patch)}\n\nimporters:\n`)
        .replace('        version: 3.0.1\n', `        version: 3.0.1${suffix}\n`)
        .replace('      my-ajv:\n        specifier: npm:ajv@8.17.1\n        version: ajv@8.17.1\n', `      ajv:\n        specifier: 8.17.1\n        version: ${patched}\n`)
        .replace('  ajv-formats@3.0.1:\n    dependencies:\n      ajv: 8.17.1\n\n  ajv@8.17.1: {}\n', `  ajv-formats@3.0.1${suffix}:\n    optionalDependencies:\n      ajv: ${patched}\n\n  ajv@${patched}: {}\n`)
    }
    const manifests = { '.': JSON.stringify({ name: 'root', version: '1.0.0', dependencies: { 'ajv-formats': '3.0.1' }, devDependencies: { ajv: '8.17.1' } }) }
    for (const [pnpm, dedupePeers, installs] of [['11.29.1', false, false], ['11.29.1', true, true], ['12.15.0', false, false], ['12.15.0', true, false], ['12.31.0', true, false]]) {
      stubRegistry(PNPM_TARBALLS)
      const options = { lockfile: lockfileOf(dedupePeers), manifests, workspace: `dedupePeers: ${dedupePeers}\npatchedDependencies:\n  ajv@8.17.1: ajv.patch\n`, patches: { 'ajv.patch': patch }, host: { ...HOST, pnpm } }
      const { installed } = await buildPnpmTree({ ...options, production: true })
      assert.deepEqual(installed.map(({ name }) => name), installs ? ['ajv-formats', 'ajv'] : ['ajv-formats'], `${pnpm} ${dedupePeers}`)
      const full = await buildPnpmTree(options)
      assert.deepEqual(full.installed.map(({ name, dev }) => [name, dev]), [['ajv-formats', false], ['ajv', !installs]], `${pnpm} ${dedupePeers}`)
    }
  })

  // pnpm 12.15.0 and 12.31.0 install the first ajv, 12.14.0 and 11.29.1 neither: its edge is ajv-formats' own.
  it('refuses, for pnpm 12.15 on, an edge left out that a hashed key has as its own, not as its optional peer', async () => {
    const hash = '(2083576c5af8054927640b4788059806)'
    const own = AJV.replace('        version: 3.0.1\n', `        version: 3.0.1${hash}\n`).replace('\n  ajv-formats@3.0.1:\n    dependencies', `\n  ajv-formats@3.0.1${hash}:\n    dependencies`)
    const bound = own.replace('my-ajv:\n        specifier: npm:ajv@8.17.1\n        version: ajv@8.17.1', 'ajv:\n        specifier: 8.17.1\n        version: 8.17.1').replace(`${hash}:\n    dependencies`, `${hash}:\n    optionalDependencies`)
    const run = (pnpm, lockfile, options) => {
      stubRegistry(PNPM_TARBALLS)
      const manifest = lockfile === own ? AJV_ROOT : AJV_ROOT.replace('"my-ajv":"npm:ajv@8.17.1"', '"ajv":"8.17.1"')
      return buildPnpmTree({ lockfile, manifests: { '.': manifest }, host: { ...HOST, pnpm }, production: true, ...options })
    }
    const names = async (...args) => (await run(...args)).installed.map(({ name }) => name)
    const refused = /^DeptreeError: "ajv-formats@3\.0\.1\([\da-f]{32}\)": not supported: "ajv" is a dependency of its own and an optional peer, which pnpm 12 installs with devDependencies left out by what the hash in its key stands for$/u
    for (const pnpm of ['11.29.1', '12.14.0']) assert.deepEqual(await names(pnpm, own), ['ajv-formats'], pnpm)
    for (const pnpm of ['12.15.0', '12.31.0']) {
      await assert.rejects(run(pnpm, own), refused, pnpm)
      const { unpack, installed } = await run(pnpm, own, { lazy: true })
      await assert.rejects(unpack([installed[0].path]), refused, pnpm)
      assert.deepEqual(await names(pnpm, own, { production: false }), ['ajv-formats', 'ajv'], pnpm)
      assert.deepEqual(await names(pnpm, bound), ['ajv-formats'], pnpm)
    }
  })

  // As pnpm 10.34.10, 11.29.1, 12.4.1, 12.4.2 and 12.31.0 left .pnpm, but for the lock.yaml most keep in it.
  it('makes no .pnpm where pnpm leaves none, as it installs nothing', async () => {
    const lockfile = (importer, rest) => `lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\nimporters:\n\n  .:${importer}\n${rest}`
    const none = { lockfile: lockfile(' {}', ''), manifests: { '.': '{"name":"root","version":"1.0.0"}' } }
    const dev = {
      lockfile: lockfile('\n    devDependencies:\n      ms:\n        specifier: 2.1.3\n        version: 2.1.3', `\npackages:\n\n  ms@2.1.3:\n    resolution: {integrity: ${I['ms@2.1.3']}}\n\nsnapshots:\n\n  ms@2.1.3: {}\n`),
      manifests: { '.': '{"name":"root","version":"1.0.0","devDependencies":{"ms":"2.1.3"}}' },
    }
    const made = ['node_modules/.pnpm/ (empty)']
    for (const [pnpm, forDev] of [['10.34.10', made], ['11.29.1', made], ['12.4.1', made], ['12.4.2', []], ['12.31.0', []]]) {
      stubRegistry(PNPM_TARBALLS)
      const host = { ...HOST, pnpm }
      for (const production of [false, true]) assert.deepEqual(layout((await buildPnpmTree({ ...none, host, production })).vfs), [], pnpm)
      assert.deepEqual(layout((await buildPnpmTree({ ...dev, host, production: true })).vfs), forDev, pnpm)
      const skipped = { lockfile: dev.lockfile.replace('devDep', 'optionalDep').replace(/(integrity: .*\}\n)/u, '$1    os: [darwin]\n').replace('ms@2.1.3: {}', 'ms@2.1.3:\n    optional: true'), manifests: { '.': dev.manifests['.'].replace('devDep', 'optionalDep') } }
      assert.deepEqual(layout((await buildPnpmTree({ ...skipped, host, production: true })).vfs), made, pnpm)
    }
  })

  // As each pnpm here installed: mac, which the host cannot run, requires tool and mac-tool, neither optional in
  // the lockfile, as devDependencies are them too, and packages/b takes mac-tool where the host can run it.
  it('leaves out what only an optional package the host cannot run reaches, as each pnpm does', async () => {
    const manifest = (name, fields) => JSON.stringify({ name, version: '1.0.0', ...fields })
    const mac = { os: ['darwin'] }
    const tarballs = await Promise.all([
      tarball('mac', '1.0.0', {}, { manifest: { ...mac, dependencies: { 'mac-tool': '1.0.0', tool: '1.0.0' } } }),
      tarball('mac-tool', '1.0.0', {}, { manifest: { ...mac, dependencies: { leaf: '1.0.0' } } }),
      tarball('tool', '1.0.0', {}, { manifest: { dependencies: { lib: '1.0.0' } } }),
      tarball('leaf', '1.0.0'),
      tarball('lib', '1.0.0'),
    ])
    const listed = (kind, name) => `    ${kind}:\n      ${name}:\n        specifier: 1.0.0\n        version: 1.0.0\n`
    const keys = tarballs.map(({ name, integrity }) => `  ${name}@1.0.0:\n    resolution: {integrity: ${integrity}}\n${name.startsWith('mac') ? '    os: [darwin]\n' : ''}`)
    const lockfile = `${head}  .:\n${listed('devDependencies', 'tool')}${listed('optionalDependencies', 'mac')}\n  packages/a:\n${listed('devDependencies', 'mac-tool')}\n  packages/b:\n${listed('optionalDependencies', 'mac-tool')}\npackages:\n\n${keys.join('\n')}\nsnapshots:\n\n  mac@1.0.0:\n    dependencies:\n      mac-tool: 1.0.0\n      tool: 1.0.0\n    optional: true\n\n  mac-tool@1.0.0:\n    dependencies:\n      leaf: 1.0.0\n\n  tool@1.0.0:\n    dependencies:\n      lib: 1.0.0\n\n  leaf@1.0.0: {}\n\n  lib@1.0.0: {}\n`
    const manifests = {
      '.': manifest('root', { devDependencies: { tool: '1.0.0' }, optionalDependencies: { mac: '1.0.0' } }),
      'packages/a': manifest('a', { devDependencies: { 'mac-tool': '1.0.0' } }),
      'packages/b': manifest('b', { optionalDependencies: { 'mac-tool': '1.0.0' } }),
    }
    const run = (pnpm, settings = '') => {
      stubRegistry(tarballs)
      return buildPnpmTree({ lockfile, manifests, workspace: `packages:\n  - packages/*\n${settings}`, host: { ...HOST, pnpm }, production: true })
    }
    const all = ['leaf', 'lib', 'mac-tool', 'tool']
    const installs = { '10.34.10': all, '11.0.0': all, '11.17.0': all, '11.18.0': ['leaf', 'lib', 'tool'], '11.29.1': ['leaf', 'lib', 'tool'], '12.0.0': ['leaf', 'mac-tool'], '12.4.1': ['leaf', 'mac-tool'], '12.4.2': [], '12.31.0': [] }
    for (const [pnpm, expected] of Object.entries(installs)) assert.deepEqual((await run(pnpm)).installed.map(({ name }) => name).sort(), expected, pnpm)
    // pnpm 12 before 12.4.2 holds the devDependencies left out to it too.
    await assert.rejects(run('12.4.1', 'engineStrict: true\n'), /^DeptreeError: "mac-tool@1\.0\.0": the host does not take its os, cpu or libc, which engineStrict refuses$/u)
    assert.deepEqual((await run('12.4.2', 'engineStrict: true\n')).installed, [])
  })

  it('lays out with sizeEstimateOnly and lazy what it builds', async () => {
    const { vfs } = await build('11.28.9')
    const dirs = (tree) => layout(tree).map((line) => line.replace(/\/ \(empty\)$/u, '/'))
    for (const options of [{ sizeEstimateOnly: true }, { lazy: true }]) {
      const laid = await build('11.28.9', options)
      assert.deepEqual(dirs(laid.vfs), layout(vfs))
      if (options.lazy) {
        await laid.unpack(laid.installed.map(({ path }) => path))
        assert.deepEqual(layout(laid.vfs), layout(vfs))
      }
    }
  })

  // pnpm 10.33.4 and 11.28.9 with nodeLinker: hoisted: packages/a's
  // devDependencies, a link to packages/b among them, are not installed.
  it('leaves them out of the hoisted layout', async () => {
    const workspace = 'nodeLinker: hoisted\npackageImportMethod: copy\npackages:\n  - packages/*\n'
    const lockfile = `${head}  .:\n${DEBUG_ROOT}\n  packages/a:\n    dependencies:\n      debug:\n        specifier: 4.3.7\n        version: 4.3.7(supports-color@8.1.1)\n    devDependencies:\n      b:\n        specifier: workspace:*\n        version: link:../b\n      is-number:\n        specifier: 7.0.0\n        version: 7.0.0\n\n  packages/b:\n    dependencies:\n      is-odd:\n        specifier: 3.0.1\n        version: 3.0.1\n\n${DEBUG_PACKAGES}\n${DEBUG_SNAPSHOTS}`
    const manifests = { '.': ROOT, 'packages/a': JSON.stringify({ name: 'a', version: '1.0.0', dependencies: { debug: '4.3.7' }, devDependencies: { b: 'workspace:*', 'is-number': '7.0.0' } }), 'packages/b': JSON.stringify({ name: 'b', version: '1.0.0', dependencies: { 'is-odd': '3.0.1' } }) }
    const top = (...names) => names.map((name) => `node_modules/${name}/`)
    for (const [pnpm, expected] of [['10.33.4', top('debug', 'has-flag', 'is-number', 'is-odd', 'ms', 'supports-color')], ['11.28.9', ['node_modules/a -> ../packages/a', 'node_modules/b -> ../packages/b', ...top('debug', 'is-number', 'is-odd', 'ms')]]]) {
      stubRegistry(PNPM_TARBALLS)
      const { vfs } = await buildPnpmTree({ lockfile, manifests, workspace, host: { ...HOST, pnpm }, production: true })
      assert.deepEqual(layout(vfs), expected)
      assert.equal(JSON.parse(vfs.readText('/node_modules/is-number/package.json')).version, '6.0.0')
    }
  })

  // debug's optional peer has a name a plain object inherits: the lists --prod
  // leaves are read by alias, as the lockfile reader's are, with none.
  it('reads a dependency by a name of Object.prototype as any other in pnpm 12\'s hoisted layout', async () => {
    const lockfile = `${head}  .:\n    dependencies:\n      debug:\n        specifier: 4.3.7\n        version: 4.3.7(constructor@8.1.1)\n    devDependencies:\n      constructor:\n        specifier: 8.1.1\n        version: 8.1.1\n\npackages:\n\n${packages(['constructor@8.1.1', 'debug@4.3.7', 'ms@2.1.3'], { 'debug@4.3.7': DEBUG_PEER.replaceAll('supports-color', 'constructor') })}\nsnapshots:\n\n  constructor@8.1.1: {}\n\n  debug@4.3.7(constructor@8.1.1):\n    dependencies:\n      ms: 2.1.3\n    optionalDependencies:\n      constructor: 8.1.1\n\n  ms@2.1.3: {}\n`
    const manifests = { '.': JSON.stringify({ name: 'root', version: '1.0.0', dependencies: { debug: '4.3.7' }, devDependencies: { constructor: '8.1.1' } }) }
    stubRegistry(PNPM_TARBALLS)
    const { vfs } = await buildPnpmTree({ lockfile, manifests, workspace: 'nodeLinker: hoisted\npackageImportMethod: copy\n', host: { ...HOST, pnpm: '12.26.0' }, production: true })
    assert.deepEqual(layout(vfs), ['node_modules/debug/', 'node_modules/ms/'])
  })

  // As pnpm 11.27.1, 11.28.13 and 11.29.0 hoisted, and 11.27.1, 11.28.13 and 12.23.0 isolated, installed.
  it('says as `dev` of the whole tree what --prod leaves out, which may hoist the rest otherwise', async () => {
    const snapshot = (key, deps) => `  ${key}:${deps.length === 0 ? ' {}' : ''}\n${deps.join('')}`
    const debugOf = (color) => snapshot(`debug@4.4.3(supports-color@${color})`, ['    dependencies:\n      ms: 2.1.3\n', `    optionalDependencies:\n      supports-color: ${color}\n`])
    const lockfile = `${head}  .:\n    dependencies:\n      debug:\n        specifier: 4.4.3\n        version: 4.4.3(supports-color@8.1.1)\n    devDependencies:\n      supports-color:\n        specifier: 8.1.1\n        version: 8.1.1\n\n  packages/b:\n    dependencies:\n      debug:\n        specifier: 4.4.3\n        version: 4.4.3(supports-color@10.2.2)\n      supports-color:\n        specifier: 10.2.2\n        version: 10.2.2\n\npackages:\n\n${packages(['debug@4.4.3', 'has-flag@4.0.0', 'ms@2.1.3', 'supports-color@10.2.2', 'supports-color@8.1.1'], { 'debug@4.4.3': DEBUG_PEER })}\nsnapshots:\n\n${[debugOf('10.2.2'), debugOf('8.1.1'), snapshot('has-flag@4.0.0', []), snapshot('ms@2.1.3', []), snapshot('supports-color@10.2.2', []), snapshot('supports-color@8.1.1', ['    dependencies:\n      has-flag: 4.0.0\n'])].join('\n')}`
    const manifests = { '.': JSON.stringify({ name: 'root', version: '1.0.0', private: true, dependencies: { debug: '4.4.3' }, devDependencies: { 'supports-color': '8.1.1' } }), 'packages/b': JSON.stringify({ name: 'b', version: '1.0.0', dependencies: { debug: '4.4.3', 'supports-color': '10.2.2' } }) }
    const tree = (pnpm, linker, production) => {
      stubRegistry(PNPM_TARBALLS)
      return buildPnpmTree({ lockfile, manifests, workspace: `nodeLinker: ${linker}\npackageImportMethod: copy\npackages:\n  - packages/*\n`, host: { ...HOST, pnpm }, production })
    }
    const top = (...names) => names.map((name) => `node_modules/${name}/`)
    const color = (vfs, dir) => JSON.parse(vfs.readText(`/${dir}/supports-color/package.json`)).version
    const b = ['node_modules/b -> ../packages/b']
    const cases = [
      ['11.27.1', [], [], top('debug', 'debug/node_modules/supports-color', 'has-flag', 'ms', 'supports-color')],
      ['11.28.13', b, ['node_modules/supports-color', 'node_modules/has-flag'], [...b, ...top('debug', 'ms', 'supports-color')]],
      ['11.29.0', b, ['node_modules/supports-color', 'node_modules/has-flag'], [...b, ...top('debug', 'ms', 'supports-color')]],
    ]
    for (const [pnpm, linked, dev, prod] of cases) {
      const full = await tree(pnpm, 'hoisted', false)
      assert.deepEqual(layout(full.vfs), [...linked, ...top('debug', 'has-flag', 'ms', 'supports-color'), 'packages/b/node_modules/supports-color/'], pnpm)
      assert.deepEqual([color(full.vfs, 'node_modules'), color(full.vfs, 'packages/b/node_modules')], ['8.1.1', '10.2.2'], pnpm)
      assert.deepEqual(full.installed.filter((node) => node.dev).map(({ path }) => path), dev, pnpm)
      const { vfs, installed } = await tree(pnpm, 'hoisted', true)
      assert.deepEqual(layout(vfs), prod, pnpm)
      assert.equal(color(vfs, 'node_modules'), '10.2.2', pnpm)
      assert.ok(installed.every((node) => !node.dev), pnpm)
    }
    for (const pnpm of ['11.27.1', '11.28.13', '12.23.0']) {
      const full = await tree(pnpm, 'isolated', false)
      const { installed } = await tree(pnpm, 'isolated', true)
      const dev = full.installed.filter((node) => node.dev).map(({ key }) => key)
      assert.deepEqual(dev, pnpm === '11.27.1' ? [] : ['has-flag@4.0.0', 'supports-color@8.1.1'], pnpm)
      assert.deepEqual(installed.map(({ key }) => key), full.installed.map(({ key }) => key).filter((key) => !dev.includes(key)), pnpm)
    }
  })

  it('is a boolean', async () => {
    await assert.rejects(build('10.33.4', { production: 'yes' }), { name: 'TypeError', message: 'production must be a boolean, or left out' })
  })

  it('refuses a production setting all the same', async () => {
    await assert.rejects(build('10.33.4', { npmrc: 'production=true\n' }), (error) => error instanceof DeptreeError && /for the production option to say/u.test(error.message))
  })
})

const NPM_TARBALLS = await Promise.all([
  tarball('is-odd', '3.0.1', {}, { manifest: { dependencies: { 'is-number': '^6.0.0' } } }),
  tarball('is-number', '6.0.0'),
  tarball('is-number', '7.0.0'),
  tarball('@sindresorhus/is', '4.6.0'),
  tarball('a-tool', '1.0.0', { 'cli.js': 'a' }, { manifest: { bin: { tool: 'cli.js' } } }),
  tarball('x-tool', '1.0.0', { 'cli.js': 'x' }, { manifest: { bin: { tool: 'cli.js' } } }),
  tarball('mac', '1.0.0', {}, { manifest: { os: ['darwin'] } }),
])

describe('buildNpmTree with production', () => {
  const T = Object.fromEntries(NPM_TARBALLS.map((t) => [`${t.name}@${t.version}`, t]))
  const entry = (id, rest = {}) => ({ version: T[id].version, resolved: url(T[id].name, T[id].version), integrity: T[id].integrity, ...rest })
  const root = { name: 'root', version: '1.0.0', dependencies: { 'is-odd': '3.0.1', 'x-tool': '1.0.0' }, devDependencies: { '@sindresorhus/is': '4.6.0', 'a-tool': '1.0.0', 'is-number': '7.0.0' } }
  const lock = (extra = {}, devDependencies = root.devDependencies) => `${JSON.stringify({
    name: 'root',
    version: '1.0.0',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': { name: 'root', version: '1.0.0', dependencies: root.dependencies, devDependencies },
      'node_modules/@sindresorhus/is': entry('@sindresorhus/is@4.6.0', { dev: true }),
      'node_modules/a-tool': entry('a-tool@1.0.0', { dev: true, bin: { tool: 'cli.js' } }),
      'node_modules/is-number': entry('is-number@7.0.0', { dev: true }),
      'node_modules/is-odd': entry('is-odd@3.0.1', { dependencies: { 'is-number': '^6.0.0' } }),
      'node_modules/is-odd/node_modules/is-number': entry('is-number@6.0.0'),
      'node_modules/x-tool': entry('x-tool@1.0.0', { bin: { tool: 'cli.js' } }),
      ...extra,
    },
  }, null, 2)}\n`
  const build = (npm, options = {}) => {
    stubRegistry(NPM_TARBALLS)
    return buildNpmTree({ lockfile: lock(), manifests: { '.': JSON.stringify(root) }, host: { npm, node: '24.15.0', os: 'linux', cpu: 'x64', libc: 'glibc' }, production: true, ...options })
  }
  const TREE = ['node_modules/is-odd/', 'node_modules/is-odd/node_modules/is-number/', 'node_modules/x-tool/']

  // npm 10.9.9 made @sindresorhus/is's directory before it took it out.
  it('leaves out what dev dependencies alone reach, npm 10 the directories they were in', async () => {
    const npm10 = await build('10.9.9')
    assert.deepEqual(layout(npm10.vfs), ['node_modules/@sindresorhus/ (empty)', ...TREE])
    const npm11 = await build('11.12.1')
    assert.deepEqual(layout(npm11.vfs), TREE)
    assert.deepEqual([npm11.stats.packages, npm11.stats.installed, npm11.stats.skipped], [6, 3, 0])
    assert.ok(npm11.installed.every(({ dev }) => !dev))
  })

  // a-tool claims the name first where it is installed, by its path.
  it('links the bins of what it installs alone', async () => {
    const { vfs } = await build('11.12.1')
    assert.equal(vfs.stat('/node_modules/x-tool/cli.js').mode & 0o777, 0o755)
    const full = await build('11.12.1', { production: false })
    assert.equal(full.vfs.stat('/node_modules/x-tool/cli.js').mode & 0o777, 0o644)
    assert.equal(full.vfs.stat('/node_modules/a-tool/cli.js').mode & 0o777, 0o755)
  })

  it('holds to the host what npm 10 does, and npm 11 does not, of what it leaves out', async () => {
    const options = { lockfile: lock({ 'node_modules/mac': entry('mac@1.0.0', { dev: true, os: ['darwin'] }) }, { ...root.devDependencies, mac: '1.0.0' }), manifests: { '.': JSON.stringify({ ...root, devDependencies: { ...root.devDependencies, mac: '1.0.0' } }) } }
    await assert.rejects(build('10.9.9', options), (error) => error instanceof DeptreeError && /is not the host's, and it is not optional, which npm fails on/u.test(error.message))
    assert.deepEqual(layout((await build('11.12.1', options)).vfs), TREE)
  })

  // As each npm's ci --omit=dev installed the lockfile its npm install wrote.
  it('installs the dev packages nested in a workspace whose package.json has no name', async () => {
    const project = { name: 'root', version: '1.0.0', dependencies: { 'is-number': '7.0.0' }, workspaces: ['packages/*'] }
    const at = (npm, workspace) => {
      const packages = {
        '': project,
        'node_modules/is-number': entry('is-number@7.0.0'),
        'node_modules/w': { resolved: 'packages/w', link: true },
        'packages/w': { version: '1.0.0', devDependencies: workspace.devDependencies },
        'packages/w/node_modules/is-number': entry('is-number@6.0.0', { dev: true }),
      }
      const lockfile = `${JSON.stringify({ name: 'root', version: '1.0.0', lockfileVersion: 3, requires: true, packages }, null, 2)}\n`
      return build(npm, { lockfile, manifests: { '.': JSON.stringify(project), 'packages/w': JSON.stringify(workspace) } })
    }
    const nameless = { version: '1.0.0', devDependencies: { 'is-number': '6.0.0' } }
    for (const npm of ['10.9.9', '11.12.1']) {
      const paths = async (workspace) => (await at(npm, workspace)).installed.map(({ path }) => path)
      assert.deepEqual(await paths(nameless), ['node_modules/is-number', 'packages/w/node_modules/is-number'], npm)
      assert.deepEqual(await paths({ name: 'w', ...nameless }), ['node_modules/is-number'], npm)
    }
  })
})

const YARN_TARBALLS = await Promise.all([
  tarball('is-odd', '3.0.1', {}, { manifest: { dependencies: { 'is-number': '^6.0.0' } } }),
  tarball('is-number', '6.0.0'),
  tarball('is-number', '7.0.0'),
])

describe('buildYarn1Tree with production', () => {
  const T = Object.fromEntries(YARN_TARBALLS.map((t) => [`${t.name}@${t.version}`, t]))
  const entry = (keys, id, dependencies = '') => `${keys}:\n  version "${T[id].version}"\n  resolved "${url(T[id].name, T[id].version)}"\n  integrity ${T[id].integrity}\n${dependencies}`
  const lockfile = (...entries) => `# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.\n# yarn lockfile v1\n\n\n${entries.join('\n')}`
  const IS_ODD = entry('is-odd@3.0.1', 'is-odd@3.0.1', '  dependencies:\n    is-number "^6.0.0"\n')
  const build = (manifests, lock) => {
    stubRegistry(YARN_TARBALLS)
    return buildYarn1Tree({ lockfile: lock, manifests, host: { yarn: '1.22.22', node: '24.15.0', os: 'linux', cpu: 'x64' }, production: true })
  }
  const root = (devDependencies) => JSON.stringify({ name: 'root', version: '1.0.0', dependencies: { 'is-odd': '3.0.1' }, devDependencies })

  // yarn hoists the root's is-number@7.0.0 all the same, where is-odd's
  // is-number@6.0.0 cannot then be.
  it('hoists the root\'s devDependencies, and installs them only where something else needs them', async () => {
    const { vfs, installed, stats } = await build({ '.': root({ 'is-number': '7.0.0' }) }, lockfile(entry('is-number@7.0.0', 'is-number@7.0.0'), entry('is-number@^6.0.0', 'is-number@6.0.0'), IS_ODD))
    assert.deepEqual(layout(vfs), ['node_modules/is-odd/', 'node_modules/is-odd/node_modules/is-number/'])
    assert.deepEqual(installed.map(({ path, dev }) => [path, dev]), [['node_modules/is-odd', false], ['node_modules/is-odd/node_modules/is-number', false]])
    assert.deepEqual([stats.packages, stats.installed], [3, 2])
    const shared = await build({ '.': root({ 'is-number': '6.0.0' }) }, lockfile(entry('is-number@6.0.0, is-number@^6.0.0', 'is-number@6.0.0'), IS_ODD))
    assert.deepEqual(layout(shared.vfs), ['node_modules/is-number/', 'node_modules/is-odd/'])
  })

  it('asks for no workspace\'s devDependencies', async () => {
    const manifests = {
      '.': JSON.stringify({ name: 'root', version: '1.0.0', private: true, workspaces: ['packages/*'] }),
      'packages/a': JSON.stringify({ name: 'a', version: '1.0.0', dependencies: { 'is-odd': '3.0.1' }, devDependencies: { b: '1.0.0', 'is-number': '7.0.0' } }),
      'packages/b': JSON.stringify({ name: 'b', version: '1.0.0' }),
    }
    const { vfs } = await build(manifests, lockfile(entry('is-number@7.0.0', 'is-number@7.0.0'), entry('is-number@^6.0.0', 'is-number@6.0.0'), IS_ODD))
    assert.deepEqual(layout(vfs), ['node_modules/a -> ../packages/a', 'node_modules/b -> ../packages/b', 'node_modules/is-number/', 'node_modules/is-odd/'])
    assert.equal(JSON.parse(vfs.readText('/node_modules/is-number/package.json')).version, '6.0.0')
  })

  // As a component library has react, with a workspace for its website.
  it('installs a devDependency of a root with workspaces that is a peer of it too', async () => {
    const lock = lockfile(entry('is-number@7.0.0', 'is-number@7.0.0'))
    const manifest = { name: 'root', version: '1.0.0', devDependencies: { 'is-number': '7.0.0' }, peerDependencies: { 'is-number': '>=6' } }
    const w = { 'packages/w': JSON.stringify({ name: 'w', version: '1.0.0' }) }
    const { vfs } = await build({ '.': JSON.stringify({ ...manifest, private: true, workspaces: ['packages/*'] }), ...w }, lock)
    assert.deepEqual(layout(vfs), ['node_modules/is-number/', 'node_modules/w -> ../packages/w'])
    assert.deepEqual(layout((await build({ '.': JSON.stringify(manifest) }, lock)).vfs), ['node_modules/ (empty)'], 'yarn makes no aggregator without workspaces')
  })
})
