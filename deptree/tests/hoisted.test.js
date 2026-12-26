import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { afterEach, describe, it } from 'node:test'
import { buildPnpmTree } from '../pnpm.js'
import { hoistedBuilds, hoistedTree, packageIdOf } from '../src/pnpm/hoisted.js'
import { hoistedLayout12 } from '../src/pnpm/hoisted12.js'
import { aliasedNames, providerEdges } from '../src/pnpm/providers.js'
import { HOST, stubRegistry, tarball } from './registry.js'

// The trees pnpm 10's and 11's hoisted linker installs, from tarballs made
// here. What each test holds them to is what real installs of pnpm 10 and 11
// made of trees of the same shape.

const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })

const PATCH = `diff --git a/index.js b/index.js
index 0000000..1111111 100644
--- a/index.js
+++ b/index.js
@@ -1 +1 @@
-module.exports = 1
+module.exports = 2
`
const H = createHash('sha256').update(PATCH).digest('hex')
const CRLF_BIN = { data: '#!/usr/bin/env node\r\nconsole.log(1)\r\n', mode: 0o644 }

const TARBALLS = await Promise.all([
  tarball('ms', '2.0.0', { 'index.js': 'module.exports = 1\n' }),
  tarball('ms', '2.1.3', { 'index.js': 'module.exports = 1\n' }),
  tarball('debug', '2.6.9', { 'index.js': 'module.exports = 1\n' }, { manifest: { dependencies: { ms: '2.0.0' } } }),
  tarball('debug', '4.3.4', {}, { manifest: { dependencies: { ms: '2.1.3' } } }),
  tarball('tool', '1.0.0', { 'cli.js': CRLF_BIN }, { manifest: { bin: { x: 'cli.js' } } }),
  tarball('zzz', '1.0.0', { 'z.js': { data: '#!/usr/bin/env node\n', mode: 0o755 } }, { manifest: { bin: { x: 'z.js' } } }),
  tarball('builder', '1.0.0', {}, { manifest: { scripts: { postinstall: 'node -e 0' }, dependencies: { tool: '1.0.0' } } }),
  tarball('mac', '1.0.0', {}, { manifest: { os: ['darwin'] } }),
  tarball('mac', '2.0.0'),
  tarball('needs-mac', '1.0.0', {}, { manifest: { dependencies: { mac: '2.0.0' } } }),
  tarball('needs-zzz', '1.0.0', {}, { manifest: { dependencies: { zzz: '1.0.0' } } }),
  tarball('lone', '1.0.0', { 'bin/k.js': '#!k\n' }, { manifest: { bin: '', directories: { bin: 'bin' }, scripts: { postinstall: 'node -e 0' } } }),
  tarball('is-number', '6.0.0'),
  tarball('is-number', '7.0.0'),
  tarball('is-odd', '3.0.1', {}, { manifest: { dependencies: { 'is-number': '^6.0.0' } } }),
  tarball('bin-darwin-x64', '1.0.0'),
  tarball('needs-bin', '1.0.0', {}, { manifest: { dependencies: { 'bin-darwin-x64': '1.0.0' } } }),
  tarball('needs-old-mac', '1.0.0', {}, { manifest: { dependencies: { mac: '1.0.0' } } }),
  tarball('uses-ms', '1.0.0', {}, { manifest: { peerDependencies: { ms: '^2.1.0' } } }),
  tarball('wraps', '1.0.0', {}, { manifest: { dependencies: { 'uses-ms': '1.0.0' } } }),
  tarball('has-ms', '1.0.0', {}, { manifest: { dependencies: { ms: '2.1.3' }, peerDependencies: { ms: '^2.1.0' } } }),
  tarball('bundles', '1.0.0', { 'node_modules/tool/package.json': '{"name":"tool","version":"1.0.0","bin":{"x":"cli.js"}}', 'node_modules/tool/cli.js': CRLF_BIN }, { manifest: { dependencies: { ms: '2.0.0', tool: '1.0.0' }, bundledDependencies: ['tool'] } }),
  tarball('reads-ms', '1.0.0', {}, { manifest: { peerDependencies: { ms: '*', 'ms-next': 'npm:ms@*' } } }),
  tarball('holds', '1.0.0', {}, { manifest: { dependencies: { 'reads-ms': '1.0.0' } } }),
  tarball('odd', '1.0.0', { 'node_modules/tool/package.json': '{"name":"a tool","version":"x","bin":{"x":"cli.js"}}', 'node_modules/tool/cli.js': CRLF_BIN, 'node_modules/bare/cli.js': CRLF_BIN }),
  tarball('needs-tool', '1.0.0', {}, { manifest: { dependencies: { tool: '1.0.0' } } }),
])
const byKey = new Map(TARBALLS.map((t) => [`${t.name}@${t.version}`, t]))

const NPMRC = 'node-linker=hoisted\npackage-import-method=copy\n'
const WORKSPACE = 'packages:\n  - packages/*\n'

// The version a key is referred to by under `alias`, as pnpm writes it.
const ref = (alias, key) => (key.startsWith('link:') || key.slice(0, key.indexOf('@', 1)) !== alias ? key : key.slice(alias.length + 1))
const relative = (from, to) => {
  const a = from === '.' ? [] : from.split('/')
  const b = to.split('/')
  let i = 0
  while (i < a.length && a[i] === b[i]) i++
  return [...a.slice(i).map(() => '..'), ...b.slice(i)].join('/')
}

// A workspace: `projects` by directory, each by kind its dependencies by
// alias, a snapshot key or `workspace:` and a directory; `snapshots` by key
// their own, `optional` where only optional dependencies reach them, and their
// `transitive` peers; a key with a patch hash is patched by `patch`,
// configured as pnpm `major` reads it.
function workspace({ projects, snapshots, patched, patch = PATCH, major = 10, autoInstallPeers = true }) {
  const lines = ["lockfileVersion: '9.0'", '', 'settings:', `  autoInstallPeers: ${autoInstallPeers}`, '  excludeLinksFromLockfile: false', '']
  const hash = createHash('sha256').update(patch).digest('hex')
  if (patched && major >= 11) lines.push('patchedDependencies:', `  ${patched}: ${hash}`, '')
  else if (patched) lines.push('patchedDependencies:', `  ${patched}:`, `    hash: ${hash}`, '    path: patches/p.patch', '')
  lines.push('importers:', '')
  const manifests = {}
  for (const [id, kinds] of Object.entries(projects)) {
    lines.push(`  ${id}:${Object.keys(kinds).length === 0 ? ' {}' : ''}`)
    const manifest = { name: id === '.' ? 'root' : id.split('/').at(-1), version: '1.0.0' }
    for (const [kind, deps] of Object.entries(kinds)) {
      lines.push(`    ${kind}:`)
      manifest[kind] = {}
      for (const [alias, target] of Object.entries(deps)) {
        const linked = target.startsWith('workspace:')
        const base = target.replace(/\(.*$/u, '')
        const specifier = linked ? 'workspace:*' : base.startsWith(`${alias}@`) ? base.slice(alias.length + 1) : `npm:${base}`
        lines.push(`      ${alias}:`, `        specifier: ${specifier}`, `        version: ${linked ? `link:${relative(id, target.slice(10))}` : ref(alias, target)}`)
        manifest[kind][alias] = specifier
      }
    }
    if (id === '.' && patched && major < 11) manifest.pnpm = { patchedDependencies: { [patched]: 'patches/p.patch' } }
    manifests[id] = JSON.stringify(manifest)
    lines.push('')
  }
  lines.push(Object.keys(snapshots).length === 0 ? 'packages: {}' : 'packages:', '')
  const bases = new Set(Object.keys(snapshots).map((key) => key.replace(/\(.*$/u, '')))
  for (const base of bases) {
    const t = byKey.get(base)
    lines.push(`  ${base}:`, `    resolution: {integrity: ${t.integrity}}`)
    if (t.bin) lines.push('    hasBin: true')
    if (t.bundled) lines.push('    bundledDependencies:', ...t.bundled.map((name) => `      - ${name}`))
    if (t.os) lines.push(`    os: [${t.os.join(', ')}]`)
    if (t.peers) lines.push('    peerDependencies:', ...Object.entries(t.peers).map(([name, range]) => `      ${name}: '${range}'`))
    lines.push('')
  }
  lines.push(Object.keys(snapshots).length === 0 ? 'snapshots: {}' : 'snapshots:', '')
  for (const [key, { dependencies = {}, optional = false, transitive = [] }] of Object.entries(snapshots)) {
    const body = Object.entries(dependencies).map(([alias, target]) => `      ${alias}: ${ref(alias, target)}`)
    if (body.length === 0 && !optional && transitive.length === 0) {
      lines.push(`  ${key}: {}`, '')
      continue
    }
    lines.push(`  ${key}:`)
    if (body.length > 0) lines.push('    dependencies:', ...body)
    if (optional) lines.push('    optional: true')
    if (transitive.length > 0) lines.push('    transitivePeerDependencies:', ...transitive.map((name) => `      - ${name}`))
    lines.push('')
  }
  return { lockfile: lines.join('\n'), manifests, patches: patched ? { 'patches/p.patch': patch } : {} }
}

// What the tarballs say of their bins, platforms and peers, for the lockfile,
// and what each version's document says of its size.
for (const [i, t] of TARBALLS.entries()) {
  if (['tool', 'zzz'].includes(t.name)) t.bin = true
  if (t.name === 'reads-ms') t.peers = { ms: '*', 'ms-next': 'npm:ms@*' }
  if (t.name === 'bundles') t.bundled = ['tool']
  if (t.name === 'mac' && t.version === '1.0.0') t.os = ['darwin']
  if (['uses-ms', 'has-ms'].includes(t.name)) t.peers = { ms: '^2.1.0' }
  t.dist = { unpackedSize: 1000 * (i + 1) }
}

const build = async ({ host = HOST, npmrc = NPMRC, sizeEstimateOnly, lazy, ...spec }) => {
  const calls = stubRegistry(TARBALLS)
  const { lockfile, manifests, patches } = workspace(spec)
  const { vfs, installed, stats, unpack } = await buildPnpmTree({ lockfile, manifests, patches, npmrc, workspace: Object.keys(spec.projects).length > 1 ? WORKSPACE : undefined, host, sizeEstimateOnly, lazy })
  return { vfs, installed, stats, unpack, calls, version: (path) => JSON.parse(vfs.readText(`/${path}/package.json`)).version }
}

// pnpm 11 reads its settings, the patches with them, from pnpm-workspace.yaml.
const HOST_11 = { ...HOST, pnpm: '11.28.4' }
const build11 = async ({ host = HOST_11, packages = WORKSPACE, settings = '', sizeEstimateOnly, lazy, ...spec }) => {
  const calls = stubRegistry(TARBALLS)
  const { lockfile, manifests, patches } = workspace({ ...spec, major: 11 })
  const patching = spec.patched ? `patchedDependencies:\n  ${spec.patched}: patches/p.patch\n` : ''
  const workspaceYaml = `${packages}nodeLinker: hoisted\npackageImportMethod: copy\n${patching}${settings}`
  const { vfs, installed, stats, unpack } = await buildPnpmTree({ lockfile, manifests, patches, workspace: workspaceYaml, host, sizeEstimateOnly, lazy })
  return { vfs, installed, stats, unpack, calls, version: (path) => JSON.parse(vfs.readText(`/${path}/package.json`)).version }
}

const DEBUG = { 'debug@2.6.9': { dependencies: { ms: 'ms@2.0.0' } }, 'ms@2.0.0': {}, 'ms@2.1.3': {} }

describe('buildPnpmTree with the hoisted linker', () => {
  it('copies each package as near the root as it goes, and one the root has another of under what needs it, and no more', async () => {
    const { vfs, version, installed } = await build({ projects: { '.': { dependencies: { debug: 'debug@2.6.9', ms: 'ms@2.1.3' } } }, snapshots: DEBUG })
    assert.deepEqual(vfs.readdir('/node_modules'), ['debug', 'ms'])
    assert.equal(version('node_modules/ms'), '2.1.3')
    assert.equal(version('node_modules/debug/node_modules/ms'), '2.0.0')
    assert.equal(vfs.isSymlink('/node_modules/debug'), false)
    assert.deepEqual(installed.map(({ path, key }) => `${path} ${key}`), ['node_modules/debug debug@2.6.9', 'node_modules/debug/node_modules/ms ms@2.0.0', 'node_modules/ms ms@2.1.3'])
  })

  // debug@2.6.9 and 4.3.4 each have one dependent: the first the root's
  // dependencies and then each project's come to goes to the root.
  it('puts in a project\'s node_modules what the root has another of, and links its `workspace:` dependencies', async () => {
    const { vfs, version } = await build({
      projects: {
        '.': { dependencies: { ms: 'ms@2.1.3', a: 'workspace:packages/a' } },
        'packages/a': { dependencies: { ms: 'ms@2.0.0', debug: 'debug@2.6.9', b: 'workspace:packages/b' } },
        'packages/b': { dependencies: { debug: 'debug@4.3.4' } },
      },
      snapshots: { ...DEBUG, 'debug@4.3.4': { dependencies: { ms: 'ms@2.1.3' } } },
    })
    assert.deepEqual(vfs.readdir('/node_modules'), ['a', 'debug', 'ms'])
    assert.equal(vfs.readlink('/node_modules/a'), '../packages/a')
    assert.equal(version('node_modules/debug'), '2.6.9')
    assert.equal(version('node_modules/debug/node_modules/ms'), '2.0.0')
    assert.deepEqual(vfs.readdir('/packages/a/node_modules'), ['b', 'ms'])
    assert.equal(vfs.readlink('/packages/a/node_modules/b'), '../../b')
    assert.equal(version('packages/a/node_modules/ms'), '2.0.0')
    assert.deepEqual(vfs.readdir('/packages/b/node_modules'), ['debug'])
    assert.equal(version('packages/b/node_modules/debug'), '4.3.4')
  })

  it('leaves out an optional package the host cannot run, which takes its name all the same', async () => {
    const { vfs, version } = await build({
      projects: { '.': { dependencies: { 'needs-mac': 'needs-mac@1.0.0' }, optionalDependencies: { mac: 'mac@1.0.0' } } },
      snapshots: { 'mac@1.0.0': { optional: true }, 'mac@2.0.0': {}, 'needs-mac@1.0.0': { dependencies: { mac: 'mac@2.0.0' } } },
    })
    assert.deepEqual(vfs.readdir('/node_modules'), ['needs-mac'])
    assert.equal(version('node_modules/needs-mac/node_modules/mac'), '2.0.0')
  })

  it('links a command of one name to the greater package\'s, and fixes none of the other\'s', async () => {
    const { vfs } = await build({
      projects: { '.': { dependencies: { tool: 'tool@1.0.0', zzz: 'zzz@1.0.0' } }, 'packages/a': { dependencies: { tool: 'tool@1.0.0' } } },
      snapshots: { 'tool@1.0.0': {}, 'zzz@1.0.0': {} },
    })
    assert.equal(vfs.stat('/node_modules/tool/cli.js').mode, 0o644)
    assert.equal(vfs.readText('/node_modules/tool/cli.js'), CRLF_BIN.data)
  })

  // zzz is no dependency of the root's own: once the root's links are in,
  // its node_modules is linked again, tool's command first.
  it('links a project\'s own dependency\'s command over another\'s of its name', async () => {
    const { vfs } = await build({
      projects: { '.': { dependencies: { tool: 'tool@1.0.0', 'needs-zzz': 'needs-zzz@1.0.0' } } },
      snapshots: { 'tool@1.0.0': {}, 'zzz@1.0.0': {}, 'needs-zzz@1.0.0': { dependencies: { zzz: 'zzz@1.0.0' } } },
    })
    assert.deepEqual(vfs.readdir('/node_modules'), ['needs-zzz', 'tool', 'zzz'])
    assert.equal(vfs.stat('/node_modules/tool/cli.js').mode, 0o755)
    assert.equal(vfs.readText('/node_modules/tool/cli.js'), '#!/usr/bin/env node\nconsole.log(1)\r\n')
  })

  // bundles has a node_modules of its own in its tarball, where pnpm puts ms
  // 2.0.0 too where the root has another.
  it('fixes the commands of what a package bundles', async () => {
    for (const ms of ['2.0.0', '2.1.3']) {
      const spec = { projects: { '.': { dependencies: { bundles: 'bundles@1.0.0', ms: `ms@${ms}` } } }, snapshots: { 'bundles@1.0.0': { dependencies: { ms: 'ms@2.0.0' } }, 'ms@2.0.0': {}, [`ms@${ms}`]: {} } }
      for (const builder of [build, build11]) {
        const { vfs } = await builder(spec)
        assert.deepEqual(vfs.readdir('/node_modules/bundles/node_modules'), ms === '2.0.0' ? ['tool'] : ['ms', 'tool'])
        assert.equal(vfs.stat('/node_modules/bundles/node_modules/tool/cli.js').mode, 0o755)
        assert.equal(vfs.readText('/node_modules/bundles/node_modules/tool/cli.js'), '#!/usr/bin/env node\nconsole.log(1)\r\n')
        const lazy = await builder({ ...spec, lazy: true })
        await lazy.unpack(['node_modules/bundles'])
        assert.equal(lazy.vfs.stat('/node_modules/bundles/node_modules/tool/cli.js').mode, 0o755)
      }
    }
  })

  // Not normalized, a name or version pnpm fails on elsewhere is none here, nor is a package with no package.json.
  it('fixes the commands of what a package came with, whatever its package.json', async () => {
    const spec = { projects: { '.': { dependencies: { odd: 'odd@1.0.0' } } }, snapshots: { 'odd@1.0.0': {} } }
    for (const builder of [build, build11]) {
      const { vfs } = await builder(spec)
      assert.equal(vfs.stat('/node_modules/odd/node_modules/tool/cli.js').mode, 0o755)
      assert.equal(vfs.stat('/node_modules/odd/node_modules/bare/cli.js').mode, 0o644)
    }
  })

  // A node_modules is linked first with what pnpm copied there alone; a project linked into it comes in on
  // the root's second linking, when tool's command has already been fixed, though zz is the greater.
  it('fixes a copied package\'s command whatever a project linked beside it has of that name', async () => {
    for (const bin of [{ y: 'y.js' }, { x: 'x.js' }]) {
      stubRegistry(TARBALLS)
      const { lockfile, manifests } = workspace({
        projects: { '.': { dependencies: { 'needs-tool': 'needs-tool@1.0.0', zz: 'workspace:packages/zz' } }, 'packages/zz': {} },
        snapshots: { 'needs-tool@1.0.0': { dependencies: { tool: 'tool@1.0.0' } }, 'tool@1.0.0': {} },
      })
      const zz = JSON.stringify({ ...JSON.parse(manifests['packages/zz']), bin })
      const { vfs } = await buildPnpmTree({ lockfile, manifests: { ...manifests, 'packages/zz': zz }, npmrc: NPMRC, workspace: WORKSPACE, host: HOST })
      assert.deepEqual(vfs.readdir('/node_modules'), ['needs-tool', 'tool', 'zz'])
      assert.equal(vfs.stat('/node_modules/tool/cli.js').mode, 0o755)
      assert.equal(vfs.readText('/node_modules/tool/cli.js'), '#!/usr/bin/env node\nconsole.log(1)\r\n')
    }
  })

  // pnpm 11 links `node` with no fix of its file, and with one where it links it into a .bin again, as each project's.
  it('refuses a `node` whose file is not executable for pnpm 11, and fixes it for pnpm 10', async () => {
    const node = await tarball('n', '1.0.0', { 'n.js': '#!/usr/bin/env node\n' }, { manifest: { bin: { node: 'n.js' } } })
    const built = (host, settings) => {
      stubRegistry([node])
      const lockfile = `lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\nimporters:\n\n  .:\n    dependencies:\n      n:\n        specifier: 1.0.0\n        version: 1.0.0\n\npackages:\n\n  n@1.0.0:\n    resolution: {integrity: ${node.integrity}}\n    hasBin: true\n\nsnapshots:\n\n  n@1.0.0: {}\n`
      return buildPnpmTree({ lockfile, manifests: { '.': '{"name":"root","dependencies":{"n":"1.0.0"}}' }, host, ...settings })
    }
    assert.equal((await built(HOST, { npmrc: NPMRC })).vfs.stat('/node_modules/n/n.js').mode, 0o755)
    await assert.rejects(built(HOST_11, { workspace: 'nodeLinker: hoisted\npackageImportMethod: copy\n' }), /^DeptreeError: "n@1\.0\.0": whether pnpm makes "n\.js" executable turns on whether pnpm 11 links it into one \.bin twice$/u)
  })

  it('requires an import method that copies', async () => {
    for (const method of ['auto', 'hardlink']) {
      await assert.rejects(build({ npmrc: `node-linker=hoisted\npackage-import-method=${method}\n`, projects: { '.': { dependencies: { ms: 'ms@2.1.3' } } }, snapshots: { 'ms@2.1.3': {} } }), new RegExp(`^DeptreeError: packageImportMethod: "${method}" is not supported with the hoisted layout`, 'u'))
    }
    for (const method of ['copy', 'clone', 'clone-or-copy']) {
      const { vfs } = await build({ npmrc: `node-linker=hoisted\npackage-import-method=${method}\n`, projects: { '.': { dependencies: { ms: 'ms@2.1.3' } } }, snapshots: { 'ms@2.1.3': {} } })
      assert.equal(vfs.isDirectory('/node_modules/ms'), true, method)
    }
  })

  it('makes no node_modules where nothing is installed', async () => {
    const { vfs } = await build({ projects: { '.': {} }, snapshots: {} })
    assert.deepEqual(vfs.readdir('/'), [])
  })
})

const LEAVES = {
  projects: { '.': { dependencies: { ms: 'ms@2.1.3' } }, 'packages/a': { dependencies: { ms: `ms@2.0.0(patch_hash=${H})` } }, 'packages/b': { dependencies: { ms: `ms@2.0.0(patch_hash=${H})` } } },
  snapshots: { 'ms@2.1.3': {}, [`ms@2.0.0(patch_hash=${H})`]: {} },
  patched: 'ms@2.0.0',
}
const NESTED = {
  projects: {
    '.': { dependencies: { debug: 'debug@4.3.4', ms: 'ms@2.1.3' } },
    'packages/a': { dependencies: { debug: `debug@2.6.9(patch_hash=${H})`, ms: 'ms@2.1.3' } },
    'packages/b': { dependencies: { debug: `debug@2.6.9(patch_hash=${H})`, ms: 'ms@2.1.3' } },
  },
  snapshots: { [`debug@2.6.9(patch_hash=${H})`]: { dependencies: { ms: 'ms@2.0.0' } }, 'debug@4.3.4': { dependencies: { ms: 'ms@2.1.3' } }, 'ms@2.0.0': {}, 'ms@2.1.3': {} },
  patched: 'debug@2.6.9',
}

// Each path the tree has, a link with its target, but what is in a copy's own
// files: its node_modules alone.
const layoutOf = ({ vfs, installed }) => [...vfs.walk('/')]
  .filter(({ path }) => !installed.some((copy) => path.startsWith(`/${copy.path}/`) && !path.startsWith(`/${copy.path}/node_modules/`) && path !== `/${copy.path}/node_modules`))
  .map(({ path, type }) => (type === 'symlink' ? `${path} -> ${vfs.readlink(path)}` : `${path} ${type}`))
const sizeOf = (key) => byKey.get(key.replace(/\(.*$/u, '')).dist.unpackedSize

describe('buildPnpmTree with the hoisted linker and sizeEstimateOnly', () => {
  const SPREAD = {
    projects: {
      '.': { dependencies: { ms: 'ms@2.1.3', a: 'workspace:packages/a' } },
      'packages/a': { dependencies: { ms: 'ms@2.0.0', debug: 'debug@2.6.9', b: 'workspace:packages/b' } },
      'packages/b': { dependencies: { debug: 'debug@4.3.4' } },
    },
    snapshots: { ...DEBUG, 'debug@4.3.4': { dependencies: { ms: 'ms@2.1.3' } } },
  }

  it('makes the directories and links of the tree, each copy sized by its document, and fetches no tarball', async () => {
    const full = await build(SPREAD)
    const laidOut = await build({ ...SPREAD, sizeEstimateOnly: true })
    assert.ok(laidOut.calls.every((url) => !url.endsWith('.tgz')), laidOut.calls.join(', '))
    assert.equal(laidOut.calls.length, 4)
    assert.deepEqual(layoutOf(laidOut), layoutOf(full))
    assert.ok(layoutOf(laidOut).includes('/node_modules/debug/node_modules/ms directory'))
    assert.deepEqual(laidOut.installed, full.installed.map((copy) => ({ ...copy, size: sizeOf(copy.key) })))
    assert.deepEqual(laidOut.stats, { ...full.stats, files: 0, bytes: full.installed.reduce((sum, { key }) => sum + sizeOf(key), 0) })
  })

  // pnpm's build pass changes files alone, but from 10.21 to before 11.25,
  // where it drops the node_modules of each copy but the one it builds.
  it('lays out a patched package before 10.21 and from 11.25, and one of copies with no node_modules', async () => {
    const { installed } = await build({ ...LEAVES, host: { ...HOST, pnpm: '10.20.0' }, sizeEstimateOnly: true })
    assert.deepEqual(installed.map(({ path }) => path), ['node_modules/ms', 'packages/a/node_modules/ms', 'packages/b/node_modules/ms'])
    await build({ ...LEAVES, sizeEstimateOnly: true })
    const full = await build11({ ...NESTED, host: { ...HOST, pnpm: '11.25.0' } })
    const laidOut = await build11({ ...NESTED, host: { ...HOST, pnpm: '11.25.0' }, sizeEstimateOnly: true })
    assert.deepEqual(layoutOf(laidOut), layoutOf(full))
  })

  it('refuses from 10.21 to before 11.25 a package of copies one of which has a node_modules, which pnpm may drop, before fetching anything', async () => {
    const refused = (pnpm) => new RegExp(`^DeptreeError: "debug@2\\.6\\.9\\(patch_hash=[\\da-f]+\\)": pnpm ${pnpm.replaceAll('.', '\\.')} builds one of its copies where any patch is configured, if it is patched or has an install script, and makes the others hardlinks of it, dropping their node_modules: "packages\\/a\\/node_modules\\/debug\\/node_modules" may be dropped, which with sizeEstimateOnly is not known, and is not supported$`, 'u')
    const { lockfile, manifests, patches } = workspace(NESTED)
    const calls = stubRegistry(TARBALLS)
    for (const pnpm of ['10.21.0', '10.33.4']) {
      await assert.rejects(buildPnpmTree({ lockfile, manifests, patches, npmrc: NPMRC, workspace: WORKSPACE, host: { ...HOST, pnpm }, sizeEstimateOnly: true }), refused(pnpm))
    }
    assert.deepEqual(calls, [])
    await assert.rejects(build11({ ...NESTED, host: { ...HOST, pnpm: '11.24.0' }, sizeEstimateOnly: true }), refused('11.24.0'))
  })
})

// Each copy unpacked as it is asked for: as the full tree has it, which of a
// copy's bins pnpm links, and what its build pass does, read of every package
// where one unpacked has a bin that would be fixed.
describe('buildPnpmTree with the hoisted linker and lazy', () => {
  // Each path the tree has, with its mode, a file's bytes and a link's target.
  const contents = (vfs) => [...vfs.walk('/')].map(({ path, type }) => {
    if (type === 'symlink') return `${path} -> ${vfs.readlink(path)}`
    return `${path} ${type} ${vfs.lstat(path).mode.toString(8)}${type === 'file' ? ` ${createHash('sha256').update(vfs.readFile(path)).digest('hex')}` : ''}`
  }).toSorted()
  const BINS = {
    projects: { '.': { dependencies: { tool: 'tool@1.0.0', zzz: 'zzz@1.0.0' } }, 'packages/a': { dependencies: { tool: 'tool@1.0.0' } } },
    snapshots: { 'tool@1.0.0': {}, 'zzz@1.0.0': {} },
  }
  const OWN = {
    projects: { '.': { dependencies: { tool: 'tool@1.0.0', 'needs-zzz': 'needs-zzz@1.0.0' } } },
    snapshots: { 'tool@1.0.0': {}, 'zzz@1.0.0': {}, 'needs-zzz@1.0.0': { dependencies: { zzz: 'zzz@1.0.0' } } },
  }
  const BUILDER = {
    projects: { '.': { dependencies: { builder: 'builder@1.0.0', tool: 'tool@1.0.0', zzz: 'zzz@1.0.0', ms: `ms@2.0.0(patch_hash=${H})` } } },
    snapshots: { 'builder@1.0.0': { dependencies: { tool: 'tool@1.0.0' } }, 'tool@1.0.0': {}, 'zzz@1.0.0': {}, [`ms@2.0.0(patch_hash=${H})`]: {} },
    patched: 'ms@2.0.0',
  }

  it('unpacks every copy as the full tree has it, fetching nothing before', async () => {
    const SPREAD = {
      projects: {
        '.': { dependencies: { ms: 'ms@2.1.3', a: 'workspace:packages/a' } },
        'packages/a': { dependencies: { ms: 'ms@2.0.0', debug: 'debug@2.6.9', b: 'workspace:packages/b' } },
        'packages/b': { dependencies: { debug: 'debug@4.3.4' } },
      },
      snapshots: { ...DEBUG, 'debug@4.3.4': { dependencies: { ms: 'ms@2.1.3' } } },
    }
    for (const spec of [SPREAD, LEAVES, BINS, OWN, BUILDER]) {
      const full = await build(spec)
      const lazy = await build({ ...spec, lazy: true })
      assert.deepEqual(lazy.calls, [])
      assert.deepEqual(await lazy.unpack(lazy.installed.map(({ path }) => path).toReversed()), full.installed.toReversed())
      assert.deepEqual(contents(lazy.vfs), contents(full.vfs))
      assert.deepEqual(lazy.stats, full.stats)
    }
    for (const spec of [{ ...NESTED, host: { ...HOST, pnpm: '11.25.0' } }, { ...BINS }, { ...BUILDER }]) {
      const full = await build11(spec)
      const lazy = await build11({ ...spec, lazy: true })
      assert.deepEqual(await lazy.unpack(lazy.installed.map(({ path }) => path)), full.installed)
      assert.deepEqual(contents(lazy.vfs), contents(full.vfs))
    }
  })

  // tool's cli.js is fixed or not as builder's build links it: unpacked alone,
  // it is read with every package, as the full tree reads them.
  it('unpacks a copy whose bin pnpm\'s build pass fixes as the full tree has it', async () => {
    const full = await build(BUILDER)
    const lazy = await build({ ...BUILDER, lazy: true })
    await lazy.unpack(['node_modules/tool'])
    assert.equal(lazy.vfs.stat('/node_modules/tool/cli.js').mode, 0o755)
    assert.equal(lazy.vfs.readText('/node_modules/tool/cli.js'), full.vfs.readText('/node_modules/tool/cli.js'))
    assert.equal(lazy.calls.filter((url) => url.endsWith('.tgz')).length, 4)
  })

  // As BUILDER, with debug and its ms, which have no bins and link none, and
  // lone, which pnpm builds, and whose bins the lockfile says it has none
  // of: a `bin` of empty text beside a directories.bin, which pnpm links all
  // the same. tool is unpacked with the packages with bins, the one patched
  // and builder, which pnpm builds and which links tool's; lone is read as
  // having none, and has the fixes read again once unpacked, with its own.
  it('fetches only the packages whose bins are read, and those whose build links them, to unpack one whose bin is fixed', async () => {
    const spec = {
      projects: { '.': { dependencies: { ...BUILDER.projects['.'].dependencies, debug: 'debug@4.3.4', lone: 'lone@1.0.0' } } },
      snapshots: { ...BUILDER.snapshots, 'debug@4.3.4': { dependencies: { ms: 'ms@2.1.3' } }, 'ms@2.1.3': {}, 'lone@1.0.0': {} },
      patched: BUILDER.patched,
    }
    const tgzs = (calls) => calls.filter((url) => url.endsWith('.tgz')).map((url) => url.slice(url.lastIndexOf('/') + 1)).toSorted()
    for (const builder of [build, build11]) {
      const full = await builder(spec)
      assert.equal(full.vfs.stat('/node_modules/lone/bin/k.js').mode, 0o755)
      const lazy = await builder({ ...spec, lazy: true })
      await lazy.unpack(['node_modules/tool'])
      assert.deepEqual(tgzs(lazy.calls), ['builder-1.0.0.tgz', 'ms-2.0.0.tgz', 'tool-1.0.0.tgz', 'zzz-1.0.0.tgz'])
      assert.equal(lazy.vfs.readText('/node_modules/tool/cli.js'), full.vfs.readText('/node_modules/tool/cli.js'))
      assert.equal(lazy.vfs.stat('/node_modules/tool/cli.js').mode, 0o755)
      await lazy.unpack(['node_modules/lone'])
      assert.equal(lazy.vfs.stat('/node_modules/lone/bin/k.js').mode, 0o755)
      await lazy.unpack(lazy.installed.map(({ path }) => path))
      assert.deepEqual(contents(lazy.vfs), contents(full.vfs))
      assert.deepEqual(lazy.stats, full.stats)
    }
  })

  // From 10.21 to before 11.25, pnpm drops the node_modules of a copy of a
  // package of more than one where it builds the package: debug@2.6.9 is
  // fetched with the tree, which is refused as the full tree is where pnpm
  // builds it, patched, and laid out where it does not.
  it('fetches with the tree from 10.21 to before 11.25 a package of copies one of which has a node_modules, and refuses it where pnpm builds it', async () => {
    const UNBUILT = {
      projects: {
        '.': { dependencies: { debug: 'debug@4.3.4', ms: `ms@2.1.3(patch_hash=${H})` } },
        'packages/a': { dependencies: { debug: 'debug@2.6.9', ms: `ms@2.1.3(patch_hash=${H})` } },
        'packages/b': { dependencies: { debug: 'debug@2.6.9', ms: `ms@2.1.3(patch_hash=${H})` } },
      },
      snapshots: { 'debug@2.6.9': { dependencies: { ms: 'ms@2.0.0' } }, 'debug@4.3.4': { dependencies: { ms: `ms@2.1.3(patch_hash=${H})` } }, 'ms@2.0.0': {}, [`ms@2.1.3(patch_hash=${H})`]: {} },
      patched: 'ms@2.1.3',
    }
    const HOST_1124 = { ...HOST, pnpm: '11.24.0' }
    for (const [builder, host] of [[build, HOST], [build11, HOST_1124]]) {
      const refused = await builder({ ...NESTED, host }).then(() => assert.fail('the full tree is refused'), (error) => error)
      assert.match(refused.message, /builds one of its copies where any patch is configured, and makes the others hardlinks of it, dropping their node_modules: "packages\/a\/node_modules\/debug\/node_modules" may be dropped, which is not supported$/u)
      await assert.rejects(builder({ ...NESTED, host, lazy: true }), { name: 'DeptreeError', message: refused.message })
      const full = await builder({ ...UNBUILT, host })
      assert.ok(full.vfs.isDirectory('/packages/a/node_modules/debug/node_modules/ms'), host.pnpm)
      const lazy = await builder({ ...UNBUILT, host, lazy: true })
      assert.deepEqual(lazy.calls.filter((url) => url.endsWith('.tgz')).map((url) => url.slice(url.lastIndexOf('/') + 1)), ['debug-2.6.9.tgz'], host.pnpm)
      assert.equal(lazy.stats.tarballs, 1, host.pnpm)
      await lazy.unpack(lazy.installed.map(({ path }) => path))
      assert.deepEqual(contents(lazy.vfs), contents(full.vfs), host.pnpm)
      assert.deepEqual(lazy.stats, full.stats, host.pnpm)
    }
  })
})

describe('buildPnpmTree with the hoisted linker and a patch', () => {
  it('patches every copy, as pnpm 10 from 10.21 links them all to the one it patches', async () => {
    const { vfs, stats } = await build(LEAVES)
    assert.equal(vfs.readText('/packages/a/node_modules/ms/index.js'), 'module.exports = 2\n')
    assert.equal(vfs.readText('/packages/b/node_modules/ms/index.js'), 'module.exports = 2\n')
    assert.equal(vfs.readText('/node_modules/ms/index.js'), 'module.exports = 1\n')
    assert.equal(stats.patched, 2)
  })

  it('refuses a patched package in two places before 10.21, which patches one alone', async () => {
    await assert.rejects(build({ ...LEAVES, host: { ...HOST, pnpm: '10.20.0' } }), /^DeptreeError: "ms@2\.0\.0\(patch_hash=[\da-f]+\)": pnpm 10 before 10\.21 patches one of its copies alone, and leaves the others as they were, which is not supported$/u)
  })

  // pnpm 10.21 to 11.24 put a copy of hardlinks in place of each other copy,
  // made with no node_modules: packages/b's debug would resolve its ms to
  // 2.1.3. Which copy it builds is not followed: either may lose its own.
  it('refuses a package it builds in two places where pnpm drops a copy\'s node_modules', async () => {
    await assert.rejects(build(NESTED), /^DeptreeError: "debug@2\.6\.9\(patch_hash=[\da-f]+\)": pnpm 10\.33\.4 builds one of its copies where any patch is configured, and makes the others hardlinks of it, dropping their node_modules: "packages\/a\/node_modules\/debug\/node_modules" may be dropped, which is not supported$/u)
  })

  it('builds a package with an install script where any patch is configured, which links its dependencies\' bins', async () => {
    const spec = {
      projects: { '.': { dependencies: { builder: 'builder@1.0.0', tool: 'tool@1.0.0', zzz: 'zzz@1.0.0', ms: `ms@2.0.0(patch_hash=${H})` } } },
      snapshots: { 'builder@1.0.0': { dependencies: { tool: 'tool@1.0.0' } }, 'tool@1.0.0': {}, 'zzz@1.0.0': {}, [`ms@2.0.0(patch_hash=${H})`]: {} },
    }
    const built = await build({ ...spec, patched: 'ms@2.0.0' })
    assert.equal(built.vfs.stat('/node_modules/tool/cli.js').mode, 0o755)
    const unpatched = { projects: { '.': { dependencies: { ...spec.projects['.'].dependencies, ms: 'ms@2.0.0' } } }, snapshots: { ...spec.snapshots, 'ms@2.0.0': {} } }
    delete unpatched.snapshots[`ms@2.0.0(patch_hash=${H})`]
    const plain = await build(unpatched)
    assert.equal(plain.vfs.stat('/node_modules/tool/cli.js').mode, 0o644)
  })
})

// Deletes ms@2.0.0's index.js.
const DELETE = `diff --git a/index.js b/index.js
deleted file mode 100644
index 0000000..0000000
--- a/index.js
+++ /dev/null
@@ -1 +0,0 @@
-module.exports = 1
`
const HD = createHash('sha256').update(DELETE).digest('hex')

// Renames ms@2.0.0's index.js.
const RENAME = `diff --git a/index.js b/main.js
similarity index 100%
rename from index.js
rename to main.js
`
const HR = createHash('sha256').update(RENAME).digest('hex')

// Makes ms@2.0.0's index.js executable.
const CHMOD = `diff --git a/index.js b/index.js
old mode 100644
new mode 100755
`
const HM = createHash('sha256').update(CHMOD).digest('hex')

describe('buildPnpmTree with pnpm 11\'s hoisted linker', () => {
  // packages/ms and packages/Debug are named as packages in the root's
  // node_modules, and b as a dependency of the root.
  it('links each named project into the root\'s node_modules where nothing of its name is, from 11.28', async () => {
    const projects = {
      '.': { dependencies: { debug: 'debug@2.6.9', b: 'workspace:packages/b' } },
      'packages/a': { dependencies: { ms: 'ms@2.1.3' } },
      'packages/b': {},
      'packages/ms': {},
      'packages/Debug': {},
    }
    const { vfs, version } = await build11({ projects, snapshots: DEBUG })
    assert.deepEqual(vfs.readdir('/node_modules'), ['a', 'b', 'debug', 'ms'])
    assert.equal(vfs.readlink('/node_modules/a'), '../packages/a')
    assert.equal(vfs.readlink('/node_modules/b'), '../packages/b')
    assert.equal(version('node_modules/ms'), '2.0.0')
    assert.equal(version('packages/a/node_modules/ms'), '2.1.3')
    const unhoisted = await build11({ projects, snapshots: DEBUG, settings: 'hoistWorkspacePackages: false\n' })
    assert.deepEqual(unhoisted.vfs.readdir('/node_modules'), ['b', 'debug', 'ms'])
    const publicOnly = await build11({ projects, snapshots: DEBUG, settings: 'hoist: false\npublicHoistPattern:\n  - b*\n' })
    assert.deepEqual(publicOnly.vfs.readdir('/node_modules'), ['b', 'debug', 'ms'])
    const before = await build11({ projects, snapshots: DEBUG, host: { ...HOST, pnpm: '11.27.1' } })
    assert.deepEqual(before.vfs.readdir('/node_modules'), ['b', 'debug', 'ms'])
  })

  it('lays out a workspace as pnpm 10 does', async () => {
    const { vfs, version } = await build11({
      projects: {
        '.': { dependencies: { ms: 'ms@2.1.3', a: 'workspace:packages/a' } },
        'packages/a': { dependencies: { ms: 'ms@2.0.0', debug: 'debug@2.6.9', b: 'workspace:packages/b' } },
        'packages/b': { dependencies: { debug: 'debug@4.3.4' } },
      },
      snapshots: { ...DEBUG, 'debug@4.3.4': { dependencies: { ms: 'ms@2.1.3' } } },
    })
    assert.deepEqual(vfs.readdir('/node_modules'), ['a', 'b', 'debug', 'ms'])
    assert.equal(version('node_modules/debug/node_modules/ms'), '2.0.0')
    assert.deepEqual(vfs.readdir('/packages/a/node_modules'), ['b', 'ms'])
    assert.equal(version('packages/b/node_modules/debug'), '4.3.4')
  })

  // inner's ms 2.1.3 is the root's too, but outer's ms 2.0.0 is nearer to it;
  // the debug outer and inner share is hoisted out of inner to neither.
  it('keeps a project nested in another from what that one shadows, from 11.29', async () => {
    const projects = { '.': { dependencies: { ms: 'ms@2.1.3', debug: 'debug@4.3.4' } }, 'packages/outer': { dependencies: { ms: 'ms@2.0.0', debug: 'debug@2.6.9' } }, 'packages/outer/inner': { dependencies: { ms: 'ms@2.1.3', debug: 'debug@2.6.9' } } }
    const spec = { projects, snapshots: { ...DEBUG, 'debug@4.3.4': { dependencies: { ms: 'ms@2.1.3' } } }, packages: `${WORKSPACE}  - packages/*/inner\n` }
    const { vfs, version } = await build11({ ...spec, host: { ...HOST, pnpm: '11.29.0' } })
    assert.deepEqual(vfs.readdir('/node_modules'), ['debug', 'inner', 'ms', 'outer'])
    assert.deepEqual(['ms', 'debug'].map((path) => version(`packages/outer/node_modules/${path}`)), ['2.0.0', '2.6.9'])
    assert.deepEqual(['ms', 'debug', 'debug/node_modules/ms'].map((path) => version(`packages/outer/inner/node_modules/${path}`)), ['2.1.3', '2.6.9', '2.0.0'])
    const before = await build11(spec)
    assert.deepEqual(before.vfs.readdir('/packages/outer/inner/node_modules'), ['debug'])
  })

  // has-ms depends on the ms it takes as a peer too, and its key binds none.
  it('hoists a dependency its package declares as a peer too, from 11.29, with autoInstallPeers false', async () => {
    const spec = { projects: { '.': { dependencies: { 'has-ms': 'has-ms@1.0.0' } } }, snapshots: { 'has-ms@1.0.0': { dependencies: { ms: 'ms@2.1.3' } }, 'ms@2.1.3': {} }, autoInstallPeers: false, settings: 'autoInstallPeers: false\n' }
    const { version } = await build11({ ...spec, host: { ...HOST, pnpm: '11.29.0' } })
    assert.equal(version('node_modules/ms'), '2.1.3')
    assert.deepEqual((await build11(spec)).vfs.readdir('/node_modules'), ['has-ms'])
  })

  // From 11.25 pnpm links the built copy's files into each other copy in
  // place, and keeps its node_modules; before, as pnpm 10 from 10.21, it
  // drops them.
  it('patches every copy of a package it builds, each with its own node_modules, from 11.25', async () => {
    await assert.rejects(build11({ ...NESTED, host: { ...HOST, pnpm: '11.24.0' } }), /^DeptreeError: "debug@2\.6\.9\(patch_hash=[\da-f]+\)": pnpm 11\.24\.0 builds one of its copies where any patch is configured, and makes the others hardlinks of it, dropping their node_modules: "packages\/a\/node_modules\/debug\/node_modules" may be dropped, which is not supported$/u)
    const { vfs, version, stats } = await build11({ ...NESTED, host: { ...HOST, pnpm: '11.25.0' } })
    for (const project of ['packages/a', 'packages/b']) {
      assert.equal(vfs.readText(`/${project}/node_modules/debug/index.js`), 'module.exports = 2\n')
      assert.equal(version(`${project}/node_modules/debug/node_modules/ms`), '2.0.0')
    }
    assert.equal(stats.patched, 2)
  })

  it('refuses a patch that deletes a file of a package in two places, which pnpm keeps in the copy it does not build', async () => {
    const leaves = {
      projects: { '.': { dependencies: { ms: 'ms@2.1.3' } }, 'packages/a': { dependencies: { ms: `ms@2.0.0(patch_hash=${HD})` } }, 'packages/b': { dependencies: { ms: `ms@2.0.0(patch_hash=${HD})` } } },
      snapshots: { 'ms@2.1.3': {}, [`ms@2.0.0(patch_hash=${HD})`]: {} },
      patched: 'ms@2.0.0',
      patch: DELETE,
    }
    await assert.rejects(build11(leaves), /^DeptreeError: "ms@2\.0\.0\(patch_hash=[\da-f]+\)": pnpm 11\.28\.4 patches one of its copies, and links its files into the others, which keep "index\.js" the patch deletes, which is not supported$/u)
    // Unpacked lazily, a copy is refused alike, though it has no bins.
    const lazy = await build11({ ...leaves, lazy: true })
    assert.deepEqual(await lazy.unpack(['node_modules/ms']), lazy.installed.filter(({ path }) => path === 'node_modules/ms'))
    await assert.rejects(lazy.unpack(['packages/b/node_modules/ms']), /^DeptreeError: "ms@2\.0\.0\(patch_hash=[\da-f]+\)": pnpm 11\.28\.4 patches one of its copies, and links its files into the others, which keep "index\.js" the patch deletes, which is not supported$/u)
    assert.deepEqual(lazy.vfs.readdir('/packages/b/node_modules/ms'), [])
    const one = { ...leaves, projects: { '.': { dependencies: { ms: `ms@2.0.0(patch_hash=${HD})` } } }, snapshots: { [`ms@2.0.0(patch_hash=${HD})`]: {} } }
    const { vfs } = await build11(one)
    assert.deepEqual(vfs.readdir('/node_modules/ms'), ['package.json'])
  })

  // The copy it does not build keeps the old name, and may keep the old mode.
  const linked = [
    ['renames a file', RENAME, HR, 'which keep "index\\.js" the patch renames', (vfs) => assert.deepEqual(vfs.readdir('/node_modules/ms'), ['main.js', 'package.json'])],
    ['changes a mode', CHMOD, HM, 'which may keep the mode of "index\\.js" the patch changes', (vfs) => assert.equal(vfs.stat('/node_modules/ms/index.js').mode, 0o755)],
  ]
  for (const [what, patch, hash, refusal, check] of linked) {
    it(`refuses a patch that ${what} of a package in two places, and applies it to one in one`, async () => {
      const twice = {
        projects: { '.': { dependencies: { ms: 'ms@2.1.3' } }, 'packages/a': { dependencies: { ms: `ms@2.0.0(patch_hash=${hash})` } }, 'packages/b': { dependencies: { ms: `ms@2.0.0(patch_hash=${hash})` } } },
        snapshots: { 'ms@2.1.3': {}, [`ms@2.0.0(patch_hash=${hash})`]: {} },
        patched: 'ms@2.0.0',
        patch,
      }
      await assert.rejects(build11(twice), new RegExp(`^DeptreeError: "ms@2\\.0\\.0\\(patch_hash=[\\da-f]+\\)": pnpm 11\\.28\\.4 patches one of its copies, and links its files into the others, ${refusal}, which is not supported$`, 'u'))
      const once = { ...twice, projects: { '.': { dependencies: { ms: `ms@2.0.0(patch_hash=${hash})` } } }, snapshots: { [`ms@2.0.0(patch_hash=${hash})`]: {} } }
      check((await build11(once)).vfs)
    })
  }
})

// pnpm 12 reads its settings, the patches with them, from pnpm-workspace.yaml.
// What each test holds a tree to is what real installs of pnpm 12.26.0 made of
// trees of the same shape, of packages from npm's registry.
const HOST_12 = { ...HOST, pnpm: '12.26.0' }
const build12 = async ({ host = HOST_12, settings = '', importMethod = 'copy', packages = WORKSPACE, ...spec }) => {
  stubRegistry(TARBALLS)
  const { lockfile, manifests, patches } = workspace({ ...spec, major: 12 })
  const patching = spec.patched ? `patchedDependencies:\n  ${spec.patched}: patches/p.patch\n` : ''
  const { vfs, installed, stats } = await buildPnpmTree({ lockfile, manifests, patches, workspace: `${packages}nodeLinker: hoisted\npackageImportMethod: ${importMethod}\n${patching}${settings}`, host })
  return { vfs, installed, stats, version: (path) => JSON.parse(vfs.readText(`/${path}/package.json`)).version }
}

const IS_ODD = { 'is-odd@3.0.1': { dependencies: { 'is-number': 'is-number@6.0.0' } }, 'is-number@6.0.0': {} }

describe('buildPnpmTree with pnpm 12\'s hoisted linker', () => {
  // The root's dependency zdebug comes before its devDependency adebug, which
  // sorts first, and zdebug's ms takes the root's node_modules; of one kind,
  // adebug comes first, though the lockfile has zdebug first, unlike pnpm 11.
  it('hoists a project\'s dependencies, then its devDependencies, each kind in the order of its aliases', async () => {
    const snapshots = { ...DEBUG, 'debug@4.3.4': { dependencies: { ms: 'ms@2.1.3' } } }
    const { version } = await build12({ projects: { '.': { dependencies: { zdebug: 'debug@4.3.4' }, devDependencies: { adebug: 'debug@2.6.9' } } }, snapshots })
    assert.equal(version('node_modules/ms'), '2.1.3')
    assert.equal(version('node_modules/adebug/node_modules/ms'), '2.0.0')
    const projects = { '.': { dependencies: { zdebug: 'debug@4.3.4', adebug: 'debug@2.6.9' } } }
    assert.equal((await build12({ projects, snapshots })).version('node_modules/ms'), '2.0.0')
    assert.equal((await build11({ projects, snapshots })).version('node_modules/ms'), '2.1.3')
  })

  // wraps takes ms as a peer through uses-ms, from the provider its key
  // records, which it depends on there: with that edge, ms 2.1.3 has more
  // dependents than adebug's 2.0.0, and the root's slot. pnpm 11 has no edge.
  it('has a package depend on the provider its key records of each peer it takes through its dependencies', async () => {
    const projects = { '.': { dependencies: { adebug: 'debug@2.6.9', wraps: 'wraps@1.0.0(ms@2.1.3)' } } }
    const snapshots = { ...DEBUG, 'wraps@1.0.0(ms@2.1.3)': { dependencies: { 'uses-ms': 'uses-ms@1.0.0(ms@2.1.3)' }, transitive: ['ms'] }, 'uses-ms@1.0.0(ms@2.1.3)': { dependencies: { ms: 'ms@2.1.3' } } }
    const { vfs, version } = await build12({ projects, snapshots })
    assert.deepEqual(vfs.readdir('/node_modules'), ['adebug', 'ms', 'uses-ms', 'wraps'])
    assert.deepEqual(['node_modules/ms', 'node_modules/adebug/node_modules/ms'].map(version), ['2.1.3', '2.0.0'])
    const eleven = await build11({ projects, snapshots })
    assert.deepEqual(['node_modules/ms', 'node_modules/uses-ms/node_modules/ms'].map(eleven.version), ['2.0.0', '2.1.3'])
  })

  // holds takes ms and ms-next as peers through reads-ms, and its key records
  // the provider of each as ms: until 12.30 the last is linked for ms, though
  // reads-ms has the other, and lands in holds's own node_modules.
  it('has a package depend on the one of two providers of a name that its dependencies bind, from 12.30', async () => {
    const both = '(ms@2.0.0)(ms@2.1.3)'
    const projects = { '.': { dependencies: { ms: 'ms@2.0.0', 'ms-next': 'ms@2.1.3', holds: `holds@1.0.0${both}` } } }
    const snapshots = { 'ms@2.0.0': {}, 'ms@2.1.3': {}, [`holds@1.0.0${both}`]: { dependencies: { 'reads-ms': `reads-ms@1.0.0${both}` }, transitive: ['ms', 'ms-next'] }, [`reads-ms@1.0.0${both}`]: { dependencies: { ms: 'ms@2.0.0', 'ms-next': 'ms@2.1.3' } } }
    for (const [pnpm, nested] of [['12.29.0', true], ['12.30.0', false], ['12.31.0', false]]) {
      const { vfs, version } = await build12({ projects, snapshots, host: { ...HOST, pnpm } })
      assert.deepEqual(['ms', 'ms-next'].map((path) => version(`node_modules/${path}`)), ['2.0.0', '2.1.3'])
      assert.equal(vfs.isDirectory('/node_modules/holds/node_modules'), nested, pnpm)
    }
  })

  // inner, in outer's directory, is outer's in the tree: its ms 2.1.3 is not
  // the root's, as outer's ms 2.0.0 would shadow it, and its debug 2.6.9 not
  // outer's, as pnpm 12 hoists out of it to the root alone.
  it('keeps a project nested in another from what that one shadows, and hoists out of it to the root alone', async () => {
    const projects = { '.': { dependencies: { ms: 'ms@2.1.3', debug: 'debug@4.3.4' } }, 'packages/outer': { dependencies: { ms: 'ms@2.0.0' } }, 'packages/outer/inner': { dependencies: { ms: 'ms@2.1.3', debug: 'debug@2.6.9' } } }
    const { vfs, version } = await build12({ projects, snapshots: { ...DEBUG, 'debug@4.3.4': { dependencies: { ms: 'ms@2.1.3' } } }, packages: `${WORKSPACE}  - packages/*/inner\n` })
    assert.deepEqual(vfs.readdir('/node_modules'), ['debug', 'inner', 'ms', 'outer'])
    assert.deepEqual(vfs.readdir('/packages/outer/node_modules'), ['ms'])
    assert.deepEqual(vfs.readdir('/packages/outer/inner/node_modules'), ['debug', 'ms'])
    const inner = ['ms', 'debug', 'debug/node_modules/ms'].map((path) => version(`packages/outer/inner/node_modules/${path}`))
    assert.deepEqual([version('packages/outer/node_modules/ms'), ...inner], ['2.0.0', '2.1.3', '2.6.9', '2.0.0'])
  })

  it('keeps each project\'s copy where the root has another, and links its workspace dependencies and the named projects', async () => {
    const projects = {
      '.': { dependencies: { ms: 'ms@2.1.3', debug: 'debug@4.3.4' } },
      'packages/foo': { dependencies: { ms: 'ms@2.0.0', bar: 'workspace:packages/bar' } },
      'packages/bar': { dependencies: { debug: 'debug@2.6.9', 'is-odd': 'is-odd@3.0.1' } },
      'packages/baz': { dependencies: { 'is-number': 'is-number@6.0.0', debug: 'debug@2.6.9' } },
    }
    const { vfs, version } = await build12({ projects, snapshots: { ...DEBUG, ...IS_ODD, 'debug@4.3.4': { dependencies: { ms: 'ms@2.1.3' } } } })
    assert.deepEqual(vfs.readdir('/node_modules'), ['bar', 'baz', 'debug', 'foo', 'is-number', 'is-odd', 'ms'])
    assert.deepEqual(['node_modules/debug', 'node_modules/ms', 'node_modules/is-number'].map(version), ['4.3.4', '2.1.3', '6.0.0'])
    assert.equal(vfs.readlink('/node_modules/bar'), '../packages/bar')
    for (const project of ['bar', 'baz']) {
      assert.deepEqual(vfs.readdir(`/packages/${project}/node_modules`), ['debug', 'ms'])
      assert.deepEqual([`packages/${project}/node_modules/debug`, `packages/${project}/node_modules/ms`].map(version), ['2.6.9', '2.0.0'])
    }
    assert.deepEqual(vfs.readdir('/packages/foo/node_modules'), ['bar', 'ms'])
    assert.equal(vfs.readlink('/packages/foo/node_modules/bar'), '../../bar')
  })

  // The root has is-number 7.0.0 as baz and by its name, and is-odd 6.0.0
  // under it: a links its 7.0.0 to the first copy the walk came to, baz,
  // though it would find the other going up.
  it('links into a project what it depends on where the walk put it in no node_modules it resolves from', async () => {
    const projects = { '.': { dependencies: { baz: 'is-number@7.0.0' } }, 'packages/a': { dependencies: { 'is-number': 'is-number@7.0.0', 'is-odd': 'is-odd@3.0.1' } } }
    const { vfs, version } = await build12({ projects, snapshots: { ...IS_ODD, 'is-number@7.0.0': {} } })
    assert.deepEqual(vfs.readdir('/node_modules'), ['a', 'baz', 'is-number', 'is-odd'])
    assert.deepEqual(['node_modules/baz', 'node_modules/is-number', 'node_modules/is-odd/node_modules/is-number'].map(version), ['7.0.0', '7.0.0', '6.0.0'])
    assert.equal(vfs.readlink('/packages/a/node_modules/is-number'), '../../../node_modules/baz')
  })

  it('moves a copy where a project\'s `link:` goes aside, to .ignored_ and its name', async () => {
    const projects = { '.': { dependencies: { 'is-number': 'workspace:packages/is-number', 'is-odd': 'is-odd@3.0.1' } }, 'packages/is-number': {} }
    const { vfs, version, installed } = await build12({ projects, snapshots: IS_ODD })
    assert.deepEqual(vfs.readdir('/node_modules'), ['.ignored_is-number', 'is-number', 'is-odd'])
    assert.equal(vfs.readlink('/node_modules/is-number'), '../packages/is-number')
    assert.equal(version('node_modules/.ignored_is-number'), '6.0.0')
    assert.deepEqual(installed.map(({ path }) => path).sort(), ['node_modules/.ignored_is-number', 'node_modules/is-odd'])
  })

  // pnpm 11 installs mac 1.0.0, which needs-old-mac requires, and which the
  // host cannot run; pnpm 12's walk leaves it out, as only optional
  // dependencies reach it.
  it('leaves out an optional package the host cannot run, though an installed one requires it', async () => {
    const projects = { '.': { optionalDependencies: { 'needs-old-mac': 'needs-old-mac@1.0.0' } } }
    const snapshots = { 'needs-old-mac@1.0.0': { dependencies: { mac: 'mac@1.0.0' }, optional: true }, 'mac@1.0.0': { optional: true } }
    const twelve = await build12({ projects, snapshots })
    assert.deepEqual(twelve.vfs.readdir('/node_modules'), ['needs-old-mac'])
    assert.deepEqual([twelve.stats.skipped, twelve.stats.incompatible], [1, 0])
    const eleven = await build11({ projects, snapshots })
    assert.deepEqual(eleven.vfs.readdir('/node_modules'), ['mac', 'needs-old-mac'])
    assert.deepEqual([eleven.stats.skipped, eleven.stats.incompatible], [0, 1])
  })

  // As pnpm 12.23.0, 12.26.0 and 12.31.0 install.
  it('leaves out an optional package its name says is for another host, though an installed one requires it', async () => {
    const projects = { '.': { optionalDependencies: { 'needs-bin': 'needs-bin@1.0.0' } } }
    const snapshots = { 'needs-bin@1.0.0': { dependencies: { 'bin-darwin-x64': 'bin-darwin-x64@1.0.0' }, optional: true }, 'bin-darwin-x64@1.0.0': { optional: true } }
    assert.deepEqual((await build12({ projects, snapshots })).vfs.readdir('/node_modules'), ['needs-bin'])
  })

  it('patches every copy in place, and makes its bins executable with no CRLF made LF', async () => {
    const patched = `debug@2.6.9(patch_hash=${H})`
    const projects = { '.': { dependencies: { debug: 'debug@4.3.4', tool: 'tool@1.0.0' } }, 'packages/a': { dependencies: { debug: patched } }, 'packages/b': { dependencies: { debug: patched } } }
    const snapshots = { [patched]: { dependencies: { ms: 'ms@2.0.0' } }, 'debug@4.3.4': { dependencies: { ms: 'ms@2.1.3' } }, 'ms@2.0.0': {}, 'ms@2.1.3': {}, 'tool@1.0.0': {} }
    const { vfs } = await build12({ projects, snapshots, patched: 'debug@2.6.9' })
    for (const project of ['a', 'b']) assert.equal(vfs.readText(`/packages/${project}/node_modules/debug/index.js`), 'module.exports = 2\n')
    assert.equal(vfs.stat('/node_modules/tool/cli.js').mode, 0o755)
    assert.equal(vfs.readText('/node_modules/tool/cli.js'), CRLF_BIN.data)
  })

  // pnpm 12 splits a key's version from its peers at its first `(`, and
  // fails on one it cannot split so, as on an empty version.
  it('refuses a key pnpm 12 cannot read', () => {
    const empty = { dependencies: {}, devDependencies: {}, optionalDependencies: {} }
    for (const key of ['ms@', 'ms@1.0.0(a', 'ms@runtime:file:x']) {
      assert.throws(() => hoistedLayout12({ importers: { '.': empty }, packages: { [key]: { ...empty, name: 'ms' } } }, { skipped: new Set(), leftOut: () => false }), /^DeptreeError: (?:packages|snapshots)\[".*"\]: pnpm 12 fails to read this key/u, key)
    }
  })

  it('refuses a pnpm 12 before 12.23.0, and settings that hoist otherwise', async () => {
    const projects = { '.': { dependencies: { ms: 'ms@2.1.3' } } }
    const snapshots = { 'ms@2.1.3': {} }
    await assert.rejects(build12({ projects, snapshots, host: { ...HOST, pnpm: '12.22.0' } }), /^DeptreeError: nodeLinker: pnpm 12\.22\.0's hoisted layout is not supported: pnpm 12's is built for from 12\.23\.0 on, as pnpm replaced its hoister in 12\.23\.0$/u)
    await assert.rejects(build12({ projects, snapshots, settings: 'hoistingLimits: workspaces\n' }), /^DeptreeError: hoistingLimits: "workspaces" is not supported with pnpm 12's hoisted layout/u)
    await assert.rejects(build12({ projects, snapshots, settings: 'externalDependencies:\n  - ms\n' }), /^DeptreeError: externalDependencies: not supported with pnpm 12's hoisted layout/u)
    await assert.rejects(build12({ projects, snapshots, importMethod: 'hardlink' }), /^DeptreeError: packageImportMethod: "hardlink" is not supported with the hoisted layout/u)
  })
})

describe('hoistedTree', () => {
  const pkg = (name, version, dependencies = {}) => ({ name, version, resolution: { type: 'tarball' }, dependencies, optionalDependencies: {}, peerDependencies: {}, transitivePeerDependencies: [] })
  const lockfileOf = (rootDeps, packages) => ({ importers: { '.': { dependencies: rootDeps, devDependencies: {}, optionalDependencies: {} } }, packages })

  // A chain pnpm recurses down once per package, on a stack here.
  it('hoists a chain of 20,000 packages flat', () => {
    const packages = {}
    for (let i = 0; i < 20_000; i++) packages[`a${i}@1.0.0`] = pkg(`a${i}`, '1.0.0', i + 1 < 20_000 ? { [`a${i + 1}`]: `a${i + 1}@1.0.0` } : {})
    assert.equal(hoistedTree(lockfileOf({ a0: 'a0@1.0.0' }, packages), true).dependencies.size, 20_000)
  })

  const names = (deps) => [...deps].map((dep) => `${dep.name} ${[...dep.references][0]}`).sort()

  // Two directories of one name, each under what needs it.
  it('takes the snapshots of a package from directories for one, and from pnpm 11.24 each for its own', () => {
    const dir = (directory) => ({ ...pkg('tool', undefined), resolution: { type: 'directory', directory } })
    const lockfile = lockfileOf({ a: 'a@1.0.0', b: 'b@1.0.0' }, {
      'a@1.0.0': pkg('a', '1.0.0', { tool: 'tool@file:vendor/one' }),
      'b@1.0.0': pkg('b', '1.0.0', { tool: 'tool@file:vendor/two' }),
      'tool@file:vendor/one': dir('vendor/one'),
      'tool@file:vendor/two': dir('vendor/two'),
    })
    const tree10 = hoistedTree(lockfile, true)
    assert.deepEqual(names(tree10.dependencies), ['a a@1.0.0', 'b b@1.0.0', 'tool tool@file:vendor/one'])
    assert.equal([...tree10.dependencies].find((dep) => dep.name === 'b').dependencies.size, 0)
    const tree = hoistedTree(lockfile, true, undefined, { directories: true })
    assert.deepEqual(names(tree.dependencies), ['a a@1.0.0', 'b b@1.0.0', 'tool tool@file:vendor/one'])
    assert.deepEqual(names([...tree.dependencies].find((dep) => dep.name === 'b').dependencies), ['tool tool@file:vendor/two'])
  })

  // real-hoist's self_dependency_does_not_loop: pnpm 12 gives a package that
  // depends on itself no copy of itself.
  it('gives a package that depends on itself no copy of itself, from pnpm 12', () => {
    const tree = hoistedTree(lockfileOf({ a: 'a@1.0.0' }, { 'a@1.0.0': pkg('a', '1.0.0', { a: 'a@1.0.0' }) }), true, undefined, { pnpm12: true })
    assert.deepEqual(names(tree.dependencies), ['a a@1.0.0'])
    assert.equal([...tree.dependencies][0].dependencies.size, 0)
  })

  // A snapshot that depends on itself, by its name or another alias, which
  // pnpm's resolver never writes: real installs of it with pnpm 10.0.0,
  // 10.34.9, 11.0.0 and 11.29.0 failed with their stack overflowed, and
  // succeeded where they skipped the package.
  it('refuses with pnpm 10 and 11 a package that depends on its own snapshot, which they fail on, but one they skip', async () => {
    for (const [alias, dir] of [['ms', 'node_modules/ms'], ['other', 'node_modules/ms/node_modules/other']]) {
      const spec = { projects: { '.': { dependencies: { ms: 'ms@2.0.0' } } }, snapshots: { 'ms@2.0.0': { dependencies: { [alias]: 'ms@2.0.0' } } } }
      const refused = new RegExp(`^DeptreeError: snapshots\\["ms@2\\.0\\.0"\\]: depends on itself at "${dir}" as hoisted, where pnpm 10 and 11 copy it into its own node_modules over and over until their stack overflows, which is not supported$`, 'u')
      await assert.rejects(build(spec), refused)
      await assert.rejects(build11(spec), refused)
    }
    const skipping = { projects: { '.': { dependencies: { ms: 'ms@2.0.0' }, optionalDependencies: { mac: 'mac@1.0.0' } } }, snapshots: { 'ms@2.0.0': {}, 'mac@1.0.0': { dependencies: { mac: 'mac@1.0.0' }, optional: true } } }
    for (const { vfs } of [await build(skipping), await build11(skipping)]) assert.deepEqual(vfs.readdir('/node_modules'), ['ms'])
  })

  // Two projects link ms, a third depends on ms 2.1.3: the links, the more,
  // take the root's ms where pnpm hoists them.
  it('hoists a project\'s links, but from pnpm 11.28.1 none into the project that asks for it', () => {
    const importer = (dependencies) => ({ dependencies, devDependencies: {}, optionalDependencies: {} })
    const lockfileOf2 = (link) => ({
      importers: { '.': importer({}), 'packages/a': importer({ ms: `link:packages/a/${link}` }), 'packages/d': importer({ ms: `link:packages/d/${link}` }), 'packages/b': importer({ ms: 'ms@2.1.3' }) },
      packages: { 'ms@2.1.3': pkg('ms', '2.1.3') },
    })
    const top = (lockfile, pnpm) => names([...hoistedTree(lockfile, true, undefined, pnpm).dependencies].filter((dep) => dep.name === 'ms'))
    assert.deepEqual(top(lockfileOf2('<root>/ms'), {}), ['ms link:<root>/ms'])
    assert.deepEqual(top(lockfileOf2('<root>/ms'), { rootLinks: true }), ['ms ms@2.1.3'])
    assert.deepEqual(top(lockfileOf2('vendor/ms'), { rootLinks: true }), ['ms link:vendor/ms'])
  })

  it('refuses a graph that takes more steps, or makes more packages, than allowed', () => {
    const packages = {}
    const rootDeps = { b0: 'b0@1.0.0' }
    for (let i = 0; i < 200; i++) {
      packages[`b${i}@1.0.0`] = pkg(`b${i}`, '1.0.0', i + 1 < 200 ? { [`b${i + 1}`]: `b${i + 1}@1.0.0` } : {})
      packages[`b${i}@2.0.0`] = pkg(`b${i}`, '2.0.0')
      if (i > 0) rootDeps[`b${i}`] = `b${i}@2.0.0`
    }
    const lockfile = lockfileOf(rootDeps, packages)
    assert.throws(() => hoistedTree(lockfile, true, { maxSteps: 1000 }), /^DeptreeError: lockfile: hoisting it takes more than 1000 steps, which is not supported$/u)
    assert.throws(() => hoistedTree(lockfile, true, { maxNodes: 300 }), /^DeptreeError: lockfile: hoisting it makes a tree of more than 300 packages, which is not supported$/u)
    assert.equal(hoistedTree(lockfile, true).dependencies.size, 200)
  })
})

describe('providerEdges', () => {
  const pkg = (dependencies = {}, peers = [], transitivePeerDependencies = []) => ({ dependencies, optionalDependencies: {}, peerDependencies: Object.fromEntries(peers.map((name) => [name, '*'])), transitivePeerDependencies })
  const edgesOf = (packages, key, { choosing = true, aliases = true } = {}) => providerEdges(packages, key, packages[key], new Set(Object.keys(packages[key].dependencies)), { choosing, aliased: aliases ? aliasedNames(packages) : undefined })

  // The cases of real-hoist's tests/peer_layout.rs in pnpm 12.31.0.
  it('takes for a peer the provider its nearest dependencies bind it to, by its name or another', () => {
    const plugin = 'plugin@1.0.0(ts6@6.0.0)(ts@7.0.0)'
    const renamed = { 'ts6@6.0.0': pkg(), 'ts@7.0.0': pkg(), 'parser@1.0.0(ts6@6.0.0)(ts@7.0.0)': pkg({ ts: 'ts6@6.0.0', 'ts-native': 'ts@7.0.0' }, ['ts', 'ts-native']), [plugin]: pkg({ parser: 'parser@1.0.0(ts6@6.0.0)(ts@7.0.0)' }, [], ['ts', 'ts-native']) }
    assert.deepEqual(edgesOf(renamed, plugin), [['ts', 'ts6@6.0.0']])
    assert.deepEqual(edgesOf(renamed, plugin, { aliases: false }), [['ts', 'ts@7.0.0']])
    const m = 'm@1.0.0(f@1.0.0(r@1.0.0))(f@1.0.0(r@2.0.0))'
    const variants = {
      'c@1.0.0(f@1.0.0(r@2.0.0))': pkg({ f: 'f@1.0.0(r@2.0.0)' }, ['f']),
      'd@1.0.0(f@1.0.0(r@1.0.0))': pkg({ 'f-alias': 'f@1.0.0(r@1.0.0)' }, ['f-alias']),
      'f@1.0.0(r@1.0.0)': pkg({}, ['r']),
      'f@1.0.0(r@2.0.0)': pkg({}, ['r']),
      [m]: pkg({ c: 'c@1.0.0(f@1.0.0(r@2.0.0))', d: 'd@1.0.0(f@1.0.0(r@1.0.0))' }, [], ['f', 'f-alias']),
    }
    assert.deepEqual(edgesOf(variants, m), [['f', 'f@1.0.0(r@2.0.0)']])
  })

  // d depends on f 2.0.0 itself, and its key records it for f-alias alone.
  it('takes a provider that may be another peer\'s only where no dependency binds one', () => {
    const m = 'm@1.0.0(f@2.0.0)(f@3.0.0)'
    const packages = {
      'c@1.0.0(f@3.0.0)': pkg({ f: 'f@3.0.0' }, ['f']),
      'd@1.0.0(f@2.0.0)': pkg({ f: 'f@2.0.0', 'f-alias': 'f@2.0.0' }, ['f', 'f-alias']),
      'f@2.0.0': pkg(),
      'f@3.0.0': pkg(),
      'w@1.0.0(f@3.0.0)': pkg({ c: 'c@1.0.0(f@3.0.0)' }, [], ['f']),
      [m]: pkg({ d: 'd@1.0.0(f@2.0.0)', w: 'w@1.0.0(f@3.0.0)' }, [], ['f', 'f-alias']),
    }
    assert.deepEqual(edgesOf(packages, m), [['f', 'f@3.0.0']])
    const alone = 'm@1.0.0(f@3.0.0)(f@4.0.0)(f@4.0.0)'
    const ambiguous = {
      'c@1.0.0(f@4.0.0)(f@4.0.0)': pkg({ f: 'f@4.0.0', 'f-alias': 'f@4.0.0', 'f-other': 'f@4.0.0' }, ['f', 'f-alias', 'f-other']),
      'e@1.0.0(f@3.0.0)': pkg({ 'f-x': 'f@3.0.0' }, ['f-x']),
      'f@3.0.0': pkg(),
      'f@4.0.0': pkg(),
      [alone]: pkg({ c: 'c@1.0.0(f@4.0.0)(f@4.0.0)', e: 'e@1.0.0(f@3.0.0)' }, [], ['f', 'f-alias', 'f-x']),
    }
    assert.deepEqual(edgesOf(ambiguous, alone), [['f', 'f@4.0.0']])
  })
})

describe('hoistedBuilds', () => {
  // q, at the root, depends on p's variant with ms 2.1.3, which pnpm took
  // for its variant with ms 2.0.0, copied only under q.
  const p = { resolution: { type: 'tarball' }, dependencies: {}, optionalDependencies: {}, patchHash: 'h' }
  const q = { resolution: { type: 'tarball' }, dependencies: { p: 'p@1.0.0(ms@2.1.3)' }, optionalDependencies: {} }
  const byDir = new Map([
    ['node_modules/q', { dir: 'node_modules/q', key: 'q@1.0.0', modules: 'node_modules', pkg: q, files: new Map() }],
    ['node_modules/q/node_modules/p', { dir: 'node_modules/q/node_modules/p', key: 'p@1.0.0(ms@2.0.0)', modules: 'node_modules/q/node_modules', pkg: p, files: new Map() }],
  ])
  const packages = { 'q@1.0.0': q, 'p@1.0.0(ms@2.0.0)': p, 'p@1.0.0(ms@2.1.3)': p }
  const patched = (node) => node.pkg.patchHash !== undefined

  it('finds a dependency by its snapshot, and from pnpm 11.23 by its package', () => {
    assert.throws(() => hoistedBuilds(byDir, new Set(['node_modules']), patched, { hardlinks: true, pnpm: '11.22.0' }), /^DeptreeError: "p@1\.0\.0\(ms@2\.0\.0\)": pnpm 11\.22\.0 reaches none of its copies through the dependencies it builds by, and leaves it unpatched, which is not supported$/u)
    const idOf = (key) => packageIdOf(key, packages[key])
    const [built] = hoistedBuilds(byDir, new Set(['node_modules']), patched, { hardlinks: true, idOf, pnpm: '11.23.0' })
    assert.deepEqual(built.candidates, ['node_modules/q/node_modules/p'])
  })
})
