import assert from 'node:assert/strict'
import { cpuUsage } from 'node:process'
import { describe, it } from 'node:test'
import { LockfileError, YamlError, packageKeyOf, parsePnpmLockfile } from '../pnpm.js'
import { YamlError as YamlErrorOfYaml } from '../yaml.js'

// One small lockfile with a package of every kind — registry, with its
// tarball URL and without, a peer, a patch, a directory, git, a remote
// tarball — and a link, in the shape pnpm writes; then one edit at a time,
// each of which is refused with a message that says where and why.

const I = 'sha512-z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg/SpIdNs6c5H0NE8XYXysP+DGNKHfuwvY7kxvUdBeoGlODJ6+SfaPg=='
const C = '0123456789abcdef0123456789abcdef01234567'
// A patch hash as pnpm 10 and later write it: a sha256, in hex.
const P = '25beca4d543c6a7ba195f72529648450abd9451553893a0dfa5a5fda314bf342'
const P2 = `${P.slice(0, -1)}3`

const BASE = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true

patchedDependencies:
  b@1.0.0: ${P}

importers:

  .:
    dependencies:
      a:
        specifier: ^1.0.0
        version: 1.0.0(c@2.0.0)
      e:
        specifier: git+https://example.com/e.git
        version: git+https://example.com/e.git#${C}
      f:
        specifier: https://example.com/f.tgz
        version: https://example.com/f.tgz
      l:
        specifier: link:../l
        version: link:../l
    devDependencies:
      d:
        specifier: file:d
        version: file:d

packages:

  a@1.0.0:
    resolution: {integrity: ${I}}
    peerDependencies:
      c: ^2.0.0

  b@1.0.0:
    resolution: {integrity: ${I}}

  c@2.0.0:
    resolution: {integrity: ${I}, tarball: https://registry.npmjs.org/c/-/c-2.0.0.tgz}

  d@file:d:
    resolution: {directory: d, type: directory}

  e@git+https://example.com/e.git#${C}:
    resolution: {commit: ${C}, repo: https://example.com/e.git, type: git}
    version: 3.0.0

  f@https://example.com/f.tgz:
    resolution: {tarball: https://example.com/f.tgz}
    version: 4.0.0

snapshots:

  a@1.0.0(c@2.0.0):
    dependencies:
      b: 1.0.0(patch_hash=${P})
      c: 2.0.0

  b@1.0.0(patch_hash=${P}): {}

  c@2.0.0: {}

  d@file:d: {}

  e@git+https://example.com/e.git#${C}: {}

  f@https://example.com/f.tgz: {}
`

// An env document, as pnpm writes it before the lockfile: config
// dependencies and the package manager, then the `---` that ends it.
const ENV = `---\nlockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    configDependencies:\n      c:\n        specifier: 2.0.0\n        version: 2.0.0\n    packageManagerDependencies:\n      pnpm:\n        specifier: 12.6.0\n        version: 12.6.0\n\npackages:\n\n  c@2.0.0:\n    resolution: {integrity: ${I}}\n\n  pnpm@12.6.0:\n    resolution: {integrity: ${I}}\n\nsnapshots:\n\n  c@2.0.0: {}\n\n  pnpm@12.6.0: {}\n\n---\n`

// BASE with each `[from, to]` replaced, once; `from` has to be there.
function edit(...edits) {
  let text = BASE
  for (const [from, to] of edits) {
    assert.ok(text.includes(from), `BASE has no ${JSON.stringify(from)}`)
    text = text.replace(from, to)
  }
  return text
}

const refuses = (text, message, where) => assert.rejects(parsePnpmLockfile(text), (error) => {
  assert.ok(error instanceof LockfileError, error.stack)
  assert.equal(error.message, message)
  if (where !== undefined) assert.equal(error.where, where)
  return true
})

const plain = (value) => structuredClone(value)

// The project's lockfile, of a file that has one.
const parse = async (text) => (await parsePnpmLockfile(text)).lockfile

// A key or value as a message quotes it: past 200 characters, cut.
const shown = (text) => JSON.stringify(text.length > 200 ? `${text.slice(0, 200)}…` : text)

describe('the base lockfile', async () => {
  const lock = await parse(BASE)

  it('reads', async () => {
    assert.deepEqual(Object.keys(lock.packages), ['a@1.0.0(c@2.0.0)', `b@1.0.0(patch_hash=${P})`, 'c@2.0.0', 'd@file:d', `e@git+https://example.com/e.git#${C}`, 'f@https://example.com/f.tgz'])
    assert.deepEqual(plain(lock.importers['.'].dependencies), {
      a: 'a@1.0.0(c@2.0.0)',
      e: `e@git+https://example.com/e.git#${C}`,
      f: 'f@https://example.com/f.tgz',
      l: 'link:../l',
    })
    assert.deepEqual(plain(lock.patchedDependencies), { 'b@1.0.0': { hash: P, path: undefined } })
    assert.equal(lock.packages[`b@1.0.0(patch_hash=${P})`].patchHash, P)
    assert.equal(lock.packages['c@2.0.0'].resolution.tarball, 'https://registry.npmjs.org/c/-/c-2.0.0.tgz')
    assert.deepEqual(lock.packages['f@https://example.com/f.tgz'].resolution, { type: 'tarball', integrity: undefined, tarball: 'https://example.com/f.tgz', path: undefined, gitHosted: false })
    assert.equal((await parsePnpmLockfile(BASE)).env, undefined)
  })

  it('with CRLF line ends too', async () => {
    assert.deepEqual(plain(await parse(BASE.replaceAll('\n', '\r\n'))), plain(lock))
  })

  it('an empty workspace', async () => {
    const empty = await parse("lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n")
    assert.deepEqual(plain(empty.packages), {})
    assert.deepEqual(plain(empty.importers['.']), {
      specifiers: {},
      dependencies: {},
      devDependencies: {},
      optionalDependencies: {},
      dependenciesMeta: {},
      publishDirectory: undefined,
      linkDirectory: true,
    })
  })
})

describe('what else pnpm writes is read', () => {
  const read = (...edits) => parse(edit(...edits))

  it('every setting', async () => {
    const settings = '  autoInstallPeers: true\n  dedupePeers: true\n  excludeLinksFromLockfile: true\n  injectWorkspacePackages: true\n  peersSuffixMaxLength: 20\n'
    assert.deepEqual(plain((await read(['  autoInstallPeers: true\n', settings])).settings), {
      autoInstallPeers: true, dedupePeers: true, excludeLinksFromLockfile: true, injectWorkspacePackages: true, peersSuffixMaxLength: 20,
    })
  })

  it('the settings it resolved with, which pnpm 12.10 and later write where lockfile.includeResolutionSettings is set', async () => {
    for (const linkWorkspacePackages of [false, true, 'deep']) {
      const settings = `  autoDedupe: true\n  autoInstallPeers: true\n  dedupeInjectedDeps: true\n  dedupePeerDependents: false\n  excludeLinksFromLockfile: false\n  linkWorkspacePackages: ${linkWorkspacePackages}\n`
      assert.deepEqual(plain((await read(['  autoInstallPeers: true\n', settings])).settings), {
        autoDedupe: true, autoInstallPeers: true, dedupeInjectedDeps: true, dedupePeerDependents: false, excludeLinksFromLockfile: false, linkWorkspacePackages,
      })
    }
  })

  it('how it resolved peers, which pnpm 12.12 and 12.19 and later write where set', async () => {
    const settings = '  addMissingPeerTypes: true\n  autoInstallPeers: true\n  projectScopedOptionalPeers: true\n'
    assert.deepEqual(plain((await read(['  autoInstallPeers: true\n', settings])).settings), { addMissingPeerTypes: true, autoInstallPeers: true, projectScopedOptionalPeers: true })
  })

  it('a peer suffix limit of 0, which hashes every one', async () => {
    assert.equal((await read(['  autoInstallPeers: true\n', '  peersSuffixMaxLength: 0\n'])).settings.peersSuffixMaxLength, 0)
  })

  it('what rewrote the manifests, and the optional dependencies left out', async () => {
    const header = (checksums) => read(['settings:', `${checksums}\nignoredOptionalDependencies:\n  - fsevents\n  - '@esbuild/*'\n\nsettings:`])
    const bare = await header('packageExtensionsChecksum: 16a1ed6e7ce817a90048c6de502598af\n\npnpmfileChecksum: 4v4g43vz4g3vbbdiawo2fhluvq\n')
    assert.deepEqual([bare.packageExtensionsChecksum, bare.pnpmfileChecksum], ['16a1ed6e7ce817a90048c6de502598af', '4v4g43vz4g3vbbdiawo2fhluvq'])
    assert.deepEqual(bare.ignoredOptionalDependencies, ['fsevents', '@esbuild/*'])
    const sri = 'sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU='
    const integrity = await header(`packageExtensionsChecksum: ${sri}\n\npnpmfileChecksum: ${sri}\n`)
    assert.deepEqual([integrity.packageExtensionsChecksum, integrity.pnpmfileChecksum], [sri, sri])
    const none = await parse(BASE)
    assert.deepEqual([none.packageExtensionsChecksum, none.pnpmfileChecksum, none.ignoredOptionalDependencies], [undefined, undefined, []])
  })

  it('when each direct dependency was published, where pnpm resolved by time', async () => {
    const lock = await read(['settings:', "time:\n  a@1.0.0: '2022-06-14T19:46:38.369Z'\n  d@file:d: '2011-03-15T17:51:47Z'\n\nsettings:"])
    assert.deepEqual(plain(lock.time), { 'a@1.0.0': '2022-06-14T19:46:38.369Z', 'd@file:d': '2011-03-15T17:51:47Z' })
    assert.deepEqual(plain((await parse(BASE)).time), {})
    assert.deepEqual(plain((await read(['settings:', 'time: {}\n\nsettings:'])).time), {})
  })

  it('the Node executable a dependency\'s bins run with', async () => {
    const lock = await read(['    devDependencies:', '    dependenciesMeta:\n      d:\n        node: /usr/local/bin/node18\n        injected: false\n    devDependencies:'])
    assert.deepEqual(plain(lock.importers['.'].dependenciesMeta), { d: { injected: false, node: '/usr/local/bin/node18', optional: false, built: undefined, unplugged: undefined } })
  })

  // As pnpm 9 to 12 copy them, `built` in angular-cli's manifest, and `unplugged` as `yarn unplug` leaves it.
  it('a dependency optional, built or unplugged by its meta', async () => {
    const lock = await read(['    devDependencies:', '    dependenciesMeta:\n      d:\n        optional: true\n      e:\n        built: false\n      \'@s/f@1.0.0\':\n        unplugged: true\n    devDependencies:'])
    assert.deepEqual(plain(lock.importers['.'].dependenciesMeta), {
      d: { injected: false, node: undefined, optional: true, built: undefined, unplugged: undefined },
      e: { injected: false, node: undefined, optional: false, built: false, unplugged: undefined },
      '@s/f@1.0.0': { injected: false, node: undefined, optional: false, built: undefined, unplugged: true },
    })
  })

  it('the version of a registry package in a field too, where a snapshot of it has a source in its peers', async () => {
    const peers = [
      ['        version: 1.0.0(c@2.0.0)', '        version: 1.0.0(d@file:d)'],
      ['    peerDependencies:\n      c: ^2.0.0', "    version: 1.0.0\n    peerDependencies:\n      d: '*'"],
      ['      c: 2.0.0\n\n  b@1.0.0', '      c: 2.0.0\n      d: file:d\n\n  b@1.0.0'],
    ]
    assert.equal((await read(...peers, ['  a@1.0.0(c@2.0.0):\n', '  a@1.0.0(d@file:d):\n'])).packages['a@1.0.0(d@file:d)'].version, '1.0.0')
    // c resolved with d, as a key nesting it says.
    const nestedPeers = [
      ['  c@2.0.0: {}\n', '  c@2.0.0(d@file:d):\n    dependencies:\n      d: file:d\n'],
      ['      c: 2.0.0\n      d: file:d\n', '      c: 2.0.0(d@file:d)\n      d: file:d\n'],
      ['tarball: https://registry.npmjs.org/c/-/c-2.0.0.tgz}\n', "tarball: https://registry.npmjs.org/c/-/c-2.0.0.tgz}\n    peerDependencies:\n      d: '*'\n"],
    ]
    const nested = await read(...peers, ...nestedPeers, ['  a@1.0.0(c@2.0.0):\n', '  a@1.0.0(c@2.0.0(d@file:d)):\n'], ['        version: 1.0.0(d@file:d)', '        version: 1.0.0(c@2.0.0(d@file:d))'])
    assert.equal(nested.packages['a@1.0.0(c@2.0.0(d@file:d))'].version, '1.0.0')
  })

  it('a patch with its path, as pnpm 9 and 10 write it', async () => {
    const lock = await read([`  b@1.0.0: ${P}`, `  b@1.0.0:\n    hash: ${P}\n    path: patches/b@1.0.0.patch`])
    assert.deepEqual(plain(lock.patchedDependencies), { 'b@1.0.0': { hash: P, path: 'patches/b@1.0.0.patch' } })
  })

  it('each integrity algorithm', async () => {
    for (const integrity of ['sha1-2jmj7l5rSw0yVb/vlWAYkK/YBwk=', 'sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=', 'sha384-OLBgp1GsljhM2TJ+sbHjaiH9txEUvgdDTAzHv2P24donTt6/529l+9Ua0vFImLlb']) {
      assert.equal((await read([`  b@1.0.0:\n    resolution: {integrity: ${I}}`, `  b@1.0.0:\n    resolution: {integrity: ${integrity}}`])).packages[`b@1.0.0(patch_hash=${P})`].resolution.integrity, integrity)
    }
  })

  it('a git host\'s tarball of a subdirectory, as pnpm 11 marks it', async () => {
    const lock = await read(['    resolution: {tarball: https://example.com/f.tgz}', `    resolution: {integrity: ${I}, tarball: https://example.com/f.tgz, gitHosted: true, path: /packages/f}`])
    assert.deepEqual(lock.packages['f@https://example.com/f.tgz'].resolution, { type: 'tarball', integrity: I, tarball: 'https://example.com/f.tgz', path: '/packages/f', gitHosted: true })
  })

  it('a git subdirectory and a sha256 repository', async () => {
    const long = `${C}${C.slice(0, 24)}`
    const text = edit([`repo: https://example.com/e.git, type: git}`, `repo: https://example.com/e.git, type: git, path: /packages/e}`]).replaceAll(C, long)
    const lock = await parse(text)
    assert.deepEqual(lock.packages[`e@git+https://example.com/e.git#${long}`].resolution, { type: 'git', repo: 'https://example.com/e.git', commit: long, path: '/packages/e' })
  })

  it('what the manifest says', async () => {
    const lock = await read(['    peerDependencies:\n      c: ^2.0.0\n', `    peerDependencies:
      c: ^2.0.0
    peerDependenciesMeta:
      c:
        optional: true
    engines: {'0': node >=0.6.0, node: '>=18'}
    os: [linux, '!win32']
    cpu: [x64]
    libc: [musl]
    deprecated: gone
    hasBin: true
    bundledDependencies: [x, '@s/y']
    name: a
`])
    const pkg = lock.packages['a@1.0.0(c@2.0.0)']
    assert.deepEqual(plain(pkg.peerDependenciesMeta), { c: { optional: true } })
    assert.deepEqual(plain(pkg.engines), { 0: 'node >=0.6.0', node: '>=18' })
    assert.deepEqual([pkg.os, pkg.cpu, pkg.libc, pkg.deprecated, pkg.hasBin, pkg.bundledDependencies], [['linux', '!win32'], ['x64'], ['musl'], 'gone', true, ['x', '@s/y']])
    // As the manifests of a directory and of oxc-parser 0.8.0's bindings have them.
    const loose = (await read(['  b@1.0.0:\n', '  b@1.0.0:\n    os: linux\n    cpu: [x64, null]\n    libc: [null]\n'])).packages[`b@1.0.0(patch_hash=${P})`]
    assert.deepEqual([loose.os, loose.cpu, loose.libc], [['linux'], ['x64'], []])
    assert.equal((await read(['  b@1.0.0:\n', '  b@1.0.0:\n    bundledDependencies: true\n'])).packages[`b@1.0.0(patch_hash=${P})`].bundledDependencies, true)
  })

  it('what a snapshot says', async () => {
    const lock = await read(['      c: 2.0.0\n', '      c: 2.0.0\n    optionalDependencies:\n      d: file:d\n    optional: true\n    transitivePeerDependencies:\n      - x\n      - \'@s/y\'\n'])
    const pkg = lock.packages['a@1.0.0(c@2.0.0)']
    assert.deepEqual(plain(pkg.optionalDependencies), { d: 'd@file:d' })
    assert.equal(pkg.optional, true)
    assert.deepEqual(pkg.transitivePeerDependencies, ['x', '@s/y'])
  })

  it('how each package is depended on, as npm\'s flags say', async () => {
    const flags = async (text) => Object.entries((await parse(text)).packages).map(([key, pkg]) => [key, pkg.dev, pkg.optional, pkg.devOptional])
    const required = [false, false, false]
    const [a, b, c, d, e, f] = ['a@1.0.0(c@2.0.0)', `b@1.0.0(patch_hash=${P})`, 'c@2.0.0', 'd@file:d', `e@git+https://example.com/e.git#${C}`, 'f@https://example.com/f.tgz']
    assert.deepEqual(await flags(BASE), [[a, ...required], [b, ...required], [c, ...required], [d, true, false, true], [e, ...required], [f, ...required]])
    // d asked for by a as an optional dependency too, so that only an
    // install of neither kind leaves it out; f an optional dependency of the
    // project's.
    const f1 = '      f:\n        specifier: https://example.com/f.tgz\n        version: https://example.com/f.tgz\n'
    const text = edit(
      ['      c: 2.0.0\n', '      c: 2.0.0\n    optionalDependencies:\n      d: file:d\n'],
      [f1, ''],
      ['        version: file:d\n', `        version: file:d\n    optionalDependencies:\n${f1}`],
      ['  f@https://example.com/f.tgz: {}', '  f@https://example.com/f.tgz:\n    optional: true'],
    )
    assert.deepEqual(await flags(text), [[a, ...required], [b, ...required], [c, ...required], [d, false, false, true], [e, ...required], [f, false, true, true]])
  })

  it('peers a key names, each a dependency of the snapshot or a peer of theirs it resolves', async () => {
    // c, of the project's too, resolved for a dependency of a's, as pnpm
    // lists it among a's transitivePeerDependencies.
    const transitive = await read(['      c: 2.0.0\n\n  b@1.0.0', '\n    transitivePeerDependencies:\n      - c\n\n  b@1.0.0'], ['    devDependencies:\n', '      c:\n        specifier: 2.0.0\n        version: 2.0.0\n    devDependencies:\n'])
    assert.deepEqual(transitive.packages['a@1.0.0(c@2.0.0)'].transitivePeerDependencies, ['c'])
    const where = 'snapshots["a@1.0.0(c@2.0.0)"]'
    await refuses(edit(['      c: 2.0.0\n\n  b@1.0.0', '\n  b@1.0.0']), `${where}: the peer "c@2.0.0" is not one of its dependencies, nor a peer of theirs it resolves`)
    await refuses(edit(['      c: 2.0.0\n\n  b@1.0.0', '\n    transitivePeerDependencies:\n      - c\n\n  b@1.0.0'], ['1.0.0(c@2.0.0)', '1.0.0(c@9.0.0)'], ['  a@1.0.0(c@2.0.0):', '  a@1.0.0(c@9.0.0):']), 'snapshots["a@1.0.0(c@9.0.0)"]: the peer "c@9.0.0" is not one of its dependencies, nor a peer of theirs it resolves')
    await refuses(edit(['1.0.0(c@2.0.0)', '1.0.0(not a peer)'], ['  a@1.0.0(c@2.0.0):', "  'a@1.0.0(not a peer)':"]), 'snapshots["a@1.0.0(not a peer)"]: "not a peer" is not a peer, as pnpm writes one in a key')
    // A dependency before the peer whose package is missing: refused as
    // that, not a TypeError.
    await refuses(edit(['    dependencies:\n      b: 1.0.0(patch_hash', '    dependencies:\n      y: 1.0.0\n      b: 1.0.0(patch_hash'], ['  c@2.0.0: {}\n', '  c@2.0.0: {}\n\n  y@1.0.0: {}\n']), 'snapshots["y@1.0.0"]: "y@1.0.0" is not in packages')
  })

  // As pnpm 9, 10 and 12 write @sentry/nextjs beside next in a workspace,
  // where next has @babel/core as a peer in one project and none in the
  // other: dedupePeerDependents merges a snapshot of n into the one with b,
  // and leads a there, but writes a's key with the n it resolved, and w's,
  // which resolved it for a, as workflow's for @workflow/next.
  it('a peer merged into another snapshot of its package, which dedupePeerDependents leaves in a key', async () => {
    const into = 'n@1.0.0(b@1.0.0)(r@1.0.0(q@1.0.0)(s@1.0.0))'
    const doc = (peer, transitive = '\n    transitivePeerDependencies:\n      - n') => `lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      a:
        specifier: 1.0.0
        version: 1.0.0(${peer})
      b:
        specifier: 1.0.0
        version: 1.0.0
      n:
        specifier: 1.0.0
        version: ${into.slice(2)}
      w:
        specifier: 1.0.0
        version: 1.0.0(${peer})

packages:

  a@1.0.0:
    resolution: {integrity: ${I}}
    peerDependencies:
      n: 1.0.0

  b@1.0.0:
    resolution: {integrity: ${I}}

  n@1.0.0:
    resolution: {integrity: ${I}}
    peerDependencies:
      b: 1.0.0
    peerDependenciesMeta:
      b:
        optional: true

  q@1.0.0:
    resolution: {integrity: ${I}}

  r@1.0.0:
    resolution: {integrity: ${I}}
    peerDependencies:
      q: 1.0.0
      s: 1.0.0

  s@1.0.0:
    resolution: {integrity: ${I}}

  w@1.0.0:
    resolution: {integrity: ${I}}

snapshots:

  a@1.0.0(${peer}):
    dependencies:
      n: ${into.slice(2)}

  b@1.0.0: {}

  ${into}:
    dependencies:
      b: 1.0.0
      r: 1.0.0(q@1.0.0)(s@1.0.0)

  q@1.0.0: {}

  r@1.0.0(q@1.0.0)(s@1.0.0):
    dependencies:
      q: 1.0.0
      s: 1.0.0

  s@1.0.0: {}

  w@1.0.0(${peer}):
    dependencies:
      a: 1.0.0(${peer})${transitive}
`
    // Without b; and with an r without s, itself merged into the r with it.
    // And with an r, or an r's q, of another version, as pnpm 9.15.9 and
    // 10.34.10 write unplugin-vue-router's vue-router with another vue than
    // the one it leads to, for {"nuxt":"3.21.0","vue":"3.5.25"}.
    for (const peer of ['n@1.0.0(r@1.0.0(q@1.0.0)(s@1.0.0))', 'n@1.0.0(r@1.0.0(q@1.0.0))', 'n@1.0.0(r@2.0.0)', 'n@1.0.0(r@1.0.0(q@2.0.0))']) {
      assert.equal((await parse(doc(peer))).packages[`a@1.0.0(${peer})`].dependencies.n, into, peer)
    }
    // Where n has its r for a peer of another, not as a dependency, r's q is held to that of the r in n's key, r
    // named as a property of every object too.
    for (const name of ['r', 'constructor']) {
      const text = doc('n@1.0.0(r@1.0.0(q@2.0.0))').replace('      r: 1.0.0(q@1.0.0)(s@1.0.0)\n', '    transitivePeerDependencies:\n      - r\n')
      assert.equal(Object.keys((await parse(text.replaceAll(/\br(?=@|\n)/gu, name))).packages).length, 4, name)
    }
    // w resolves n for a alone, which it says it does, by its name.
    const resolved = 'n@1.0.0(r@1.0.0(q@1.0.0))'
    for (const transitive of ['', '\n    transitivePeerDependencies:\n      - x']) {
      await refuses(doc(resolved, transitive), `snapshots["w@1.0.0(${resolved})"]: the peer "${resolved}" is not one of its dependencies, nor a peer of theirs it resolves`)
    }
    // pnpm merges a snapshot into one of its package with a peer of every
    // name it has one of: not one of another version, nor one with a peer of
    // another name, nor one whose r has a peer the r n has does not, which no
    // r in the lockfile has both of.
    for (const peer of ['n@2.0.0(r@1.0.0(q@1.0.0)(s@1.0.0))', 'n@1.0.0(x@1.0.0)', 'n@1.0.0(r@1.0.0(z@1.0.0))']) {
      await refuses(doc(peer), `snapshots["a@1.0.0(${peer})"]: the peer "${peer}" is not one of its dependencies, nor a peer of theirs it resolves`)
    }
  })

  it('many peers merged into one snapshot of many dependencies, in time linear in the two', async () => {
    const each = (line) => Array.from({ length: 6000 }, (_, i) => line(i)).join('')
    const text = `lockfileVersion: '9.0'

importers:

  .: {}

packages:
${['a', 'n', 'r'].map((name) => `\n  ${name}@1.0.0:\n    resolution: {integrity: ${I}}\n`).join('')}
snapshots:
${each((i) => `\n  a@1.0.0(n@1.0.0(r@${i}.0.0)):\n    dependencies:\n      n: 1.0.0(r@1.0.0)\n`)}
  n@1.0.0(r@1.0.0):
    dependencies:
${each((i) => `      r${i}: r@1.0.0\n`)}      r: 1.0.0

  r@1.0.0: {}
`
    const start = cpuUsage()
    await parse(text)
    const { user, system } = cpuUsage(start)
    assert.ok(user + system < 5e6, `${(user + system) / 1e6} s`)
  })

  it('peers past peersSuffixMaxLength, as the one hash pnpm puts in their place', async () => {
    const hashed = 'a@1.0.0(3c43e3b4d70b446a2aae7f4f7fbeccdd)'
    const lock = await read(['1.0.0(c@2.0.0)', '1.0.0(3c43e3b4d70b446a2aae7f4f7fbeccdd)'], ['a@1.0.0(c@2.0.0):', `${hashed}:`])
    assert.equal(lock.importers['.'].dependencies.a, hashed)
    assert.equal(lock.packages[hashed].name, 'a')
    // pnpm 9's, an md5 in base32.
    const base32 = 'a@1.0.0(zrvjrhdgfsy5o3tngjlyoyyjce)'
    assert.equal((await read(['1.0.0(c@2.0.0)', '1.0.0(zrvjrhdgfsy5o3tngjlyoyyjce)'], ['a@1.0.0(c@2.0.0):', `${base32}:`])).packages[base32].name, 'a')
  })

  it('an importer\'s links, from its own directory, over and past the lockfile\'s', async () => {
    const lock = await read(['  .:\n', `  packages/p:
    dependencies:
      up:
        specifier: link:../..
        version: link:../..
      out:
        specifier: link:../../../x
        version: link:../../../x
      side:
        specifier: link:../q
        version: link:../q
      self:
        specifier: link:.
        version: link:.
    publishDirectory: dist
    linkDirectory: false

  .:
`])
    const importer = lock.importers['packages/p']
    assert.deepEqual(plain(importer.dependencies), { up: 'link:.', out: 'link:../x', side: 'link:packages/q', self: 'link:packages/p' })
    assert.deepEqual([importer.publishDirectory, importer.linkDirectory], ['dist', false])
  })

  // As pnpm 9 to 12 write one with allowUnusedPatches (allowNonAppliedPatches), and in the current lockfile of an
  // install that left the package out; a frozen install takes it with neither setting on.
  it('a patch of no package', async () => {
    const source = edit([`  b@1.0.0: ${P}`, `  b@1.0.0: ${P}\n  x@9.9.9: ${P2}`])
    for (const current of [false, true]) {
      const { lockfile } = await parsePnpmLockfile(source, { current })
      assert.deepEqual(plain(lockfile.patchedDependencies), { 'b@1.0.0': { hash: P, path: undefined }, 'x@9.9.9': { hash: P2, path: undefined } })
    }
  })

  // pnpm 12.0.0, 12.6.0 and 12.12.0 lock {"vite-plus":"1.12.0","vitest":"5.1.2","msw":"2.15.0"} with two snapshots
  // nothing leads to, and install neither.
  it('no snapshot an importer does not lead to', async () => {
    const all = Object.keys((await read()).packages)
    const without = async (...edits) => Object.keys((await read(...edits)).packages)
    const b = `b@1.0.0(patch_hash=${P})`
    assert.deepEqual(await without([`      b: 1.0.0(patch_hash=${P})\n`, '']), all.filter((key) => key !== b))
    // Nor what only such a one leads to, each in a cycle too.
    const a = ['      a:\n        specifier: ^1.0.0\n        version: 1.0.0(c@2.0.0)\n', '']
    const left = await without(a)
    assert.ok(all.includes(b) && !left.includes('a@1.0.0(c@2.0.0)') && !left.includes(b), String(left))
    assert.deepEqual(await without(a, [`  ${b}: {}`, `  ${b}:\n    dependencies:\n      a: 1.0.0(c@2.0.0)`]), left)
    // It is held to what pnpm writes still.
    await refuses(edit([`      b: 1.0.0(patch_hash=${P})\n`, ''], [`  ${b}: {}`, `  ${b}:\n    dependencies:\n      z: 1.0.0`]), `snapshots["${b}"].dependencies.z: "1.0.0" leads to "z@1.0.0", which is not in snapshots`)
  })

  // As pnpm 9 to 12 copy publishConfig.directory.
  it('an importer\'s publishDirectory, in any form', async () => {
    for (const directory of ['./dist', 'dist/', './/a/./b', '.', './', '../dist']) {
      const lock = await read(['    devDependencies:', `    publishDirectory: ${directory}\n    devDependencies:`])
      assert.equal(lock.importers['.'].publishDirectory, directory)
    }
  })

  // pnpm writes a path by path.relative, empty from a directory to itself.
  it('a directory\'s own, as the empty path pnpm writes for it', async () => {
    const own = (directory) => [
      ['        specifier: file:d\n        version: file:d', "        specifier: file:.\n        version: 'file:'"],
      ['  d@file:d:\n    resolution: {directory: d, type: directory}', `  'd@file:':\n    resolution: {directory: '${directory}', type: directory}`],
      ['  d@file:d: {}', "  'd@file:': {}"],
    ]
    const lock = await read(...own(''), ['        specifier: link:../l\n        version: link:../l', "        specifier: link:.\n        version: 'link:'"], ['  .:\n', "  packages/p:\n    dependencies:\n      self:\n        specifier: link:.\n        version: 'link:'\n\n  .:\n"])
    assert.deepEqual(lock.packages['d@file:'].resolution, { type: 'directory', directory: '.' })
    assert.equal(lock.importers['.'].devDependencies.d, 'd@file:')
    assert.equal(lock.importers['.'].dependencies.l, 'link:.')
    assert.equal(lock.importers['packages/p'].dependencies.self, 'link:packages/p')
    await refuses(edit(...own('.')), 'packages["d@file:"].resolution: "file:" is not where the resolution says the package comes from')
  })

  it('names a prototype has are names like any other', async () => {
    const lock = await read(['      e:\n', `      constructor:\n        specifier: 1.0.0\n        version: b@1.0.0(patch_hash=${P})\n      e:\n`])
    assert.equal(lock.importers['.'].dependencies.constructor, `b@1.0.0(patch_hash=${P})`)
    assert.equal(lock.importers['.'].specifiers.constructor, '1.0.0')
  })

  const checkEnv = (env) => {
    assert.deepEqual(plain(env.importers['.']), {
      specifiers: { c: '2.0.0', pnpm: '12.6.0' },
      configDependencies: { c: 'c@2.0.0' },
      packageManagerDependencies: { pnpm: 'pnpm@12.6.0' },
    })
    assert.deepEqual(Object.keys(env.packages), ['c@2.0.0', 'pnpm@12.6.0'])
  }

  it('an env document before the lockfile', async () => {
    for (const text of [`${ENV}${BASE}`, `${ENV}${BASE}`.replaceAll('\n', '\r\n'), `${ENV}\n\n${BASE}`]) {
      const { lockfile, env } = await parsePnpmLockfile(text)
      checkEnv(env)
      assert.deepEqual(plain(lockfile), plain(await parse(BASE)))
    }
  })

  it('an env document alone, which is no lockfile for the project', async () => {
    for (const text of [ENV, ENV.replaceAll('\n', '\r\n'), `${ENV}\n  \n`]) {
      const { lockfile, env } = await parsePnpmLockfile(text)
      checkEnv(env)
      assert.equal(lockfile, undefined)
    }
    // What the YAML refuses is not passed over as blank after it.
    for (const tail of ['\t\n', '\uFEFF', '\u00A0\n', '\u2028']) await assert.rejects(parsePnpmLockfile(`${ENV}${tail}`), (error) => error instanceof YamlError || error instanceof LockfileError, JSON.stringify(tail))
  })
})

describe('the document is refused', () => {
  it('when it is not text, or not the YAML pnpm writes', async () => {
    await assert.rejects(parsePnpmLockfile(Buffer.from(BASE)), TypeError)
    await assert.rejects(parsePnpmLockfile(`${BASE}\tx: 1\n`), YamlError)
    assert.equal(YamlError, YamlErrorOfYaml, 'pnpm.js and yaml.js hand out one YamlError')
  })

  it('when it is not a mapping', async () => {
    await refuses('- a\n', 'expected a mapping, found a sequence', undefined)
  })

  it('in any other version', async () => {
    await refuses(edit(["lockfileVersion: '9.0'", "lockfileVersion: '6.0'"]), 'lockfileVersion: unsupported version: expected "9.0", found the string "6.0"', 'lockfileVersion')
    await refuses(edit(["lockfileVersion: '9.0'", 'lockfileVersion: 5.4']), 'lockfileVersion: unsupported version: expected "9.0", found the number 5.4')
    await refuses(edit(["lockfileVersion: '9.0'", 'lockfileVersion: 9']), 'lockfileVersion: unsupported version: expected "9.0", found the number 9')
    await refuses(edit(["lockfileVersion: '9.0'\n", '']), 'lockfileVersion: unsupported version: expected "9.0", found nothing')
  })

  it('with a field this reader does not know', async () => {
    for (const field of ['onlyBuiltDependencies', 'neverBuiltDependencies', 'untrackedPnpmfileReadPackageHook', 'resolutionMode']) {
      await refuses(edit(['settings:', `${field}: x\n\nsettings:`]), `unsupported field "${field}"`, undefined)
    }
    await refuses(edit(['  autoInstallPeers: true', '  resolutionMode: highest']), 'settings: unsupported field "resolutionMode"', 'settings')
  })

  it('without importers', async () => {
    await refuses(`lockfileVersion: '9.0'\n`, 'importers: expected a mapping, found nothing')
  })

  it('with a null where pnpm leaves a field out', async () => {
    const doc = (header, importer = ' {}') => `lockfileVersion: '9.0'\n\n${header}importers:\n\n  .:${importer}\n`
    for (const field of ['settings', 'catalogs', 'overrides', 'patchedDependencies', 'time', 'packages', 'snapshots']) {
      await refuses(doc(`${field}: null\n\n`), `${field}: expected a mapping, found null`, field)
    }
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'dependenciesMeta']) {
      await refuses(doc('', `\n    ${field}: null`), `importers["."].${field}: expected a mapping, found null`, `importers["."].${field}`)
    }
    for (const field of ['dependencies', 'optionalDependencies']) {
      await refuses(edit(['  c@2.0.0: {}\n', `  c@2.0.0:\n    ${field}: null\n`]), `snapshots["c@2.0.0"].${field}: expected a mapping, found null`)
    }
    for (const kind of ['configDependencies', 'packageManagerDependencies']) {
      await refuses(`---\nlockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    ${kind}: null\n\n---\n`, `env.importers["."].${kind}: expected a mapping, found null`)
    }
  })

  it('as more than one document, but for the env document first', async () => {
    await refuses(`${BASE}---\n${BASE}`, 'expected one document, found 2')
    // A `---` with nothing after it is an empty document to YAML.
    await assert.rejects(parsePnpmLockfile(`${BASE}---\n`), { name: 'YamlError', message: /^empty document/u })
  })

  it('with an env document that does not end where pnpm ends it', async () => {
    const unended = 'expected the env document the first "---" starts to end at a line of "---"'
    await refuses(`---\n${BASE}`, unended)
    await refuses('---\n---\n', unended)
    await refuses(ENV.slice(0, -1), unended)
    // pnpm ends it at a line of `---` alone, and only there.
    await refuses(`---\n${BASE}---  \n${BASE}`, unended)
    await refuses(`---\n${BASE}---  \n${BASE}---\n${BASE}`, 'expected the env document and the lockfile between lines of "---" alone, found 3 documents')
    await refuses(`---\n${BASE}---  \n${BASE}---\n`, 'expected the env document between lines of "---" alone, found 2 documents')
    await refuses(`---\n${BASE}---\n${BASE}---\n${BASE}`, 'expected the env document and the lockfile between lines of "---" alone, found 3 documents')
  })
})

describe('the header is held to what pnpm writes', () => {
  it('settings', async () => {
    await refuses(edit(['autoInstallPeers: true', "autoInstallPeers: 'true'"]), 'settings.autoInstallPeers: expected true or false, found the string "true"')
    await refuses(edit(['autoInstallPeers: true', 'peersSuffixMaxLength: -1']), 'settings.peersSuffixMaxLength: expected a non-negative integer, found the number -1')
    await refuses(edit(['autoInstallPeers: true', 'peersSuffixMaxLength: 1.5']), 'settings.peersSuffixMaxLength: expected a non-negative integer, found the number 1.5')
    await refuses(edit(['autoInstallPeers: true', "autoDedupe: 'true'"]), 'settings.autoDedupe: expected true or false, found the string "true"')
    await refuses(edit(['autoInstallPeers: true', 'linkWorkspacePackages: shallow']), 'settings.linkWorkspacePackages: expected true, false or "deep", found the string "shallow"')
    await refuses(edit(['settings:\n  autoInstallPeers: true', 'settings: []']), 'settings: expected a mapping, found a sequence')
  })

  it('patches', async () => {
    await refuses(edit([`  b@1.0.0: ${P}`, '  b@1.0.0: ABC']), 'patchedDependencies["b@1.0.0"]: "ABC" is not a patch hash')
    for (const hash of ['abc123', P.toUpperCase(), P.slice(0, -2), 'zrvjrhdgfsy5o3tngjlyoyyjcf', 'ZRVJRHDGFSY5O3TNGJLYOYYJCE']) {
      await refuses(edit([`  b@1.0.0: ${P}`, `  b@1.0.0: ${hash}`]), `patchedDependencies["b@1.0.0"]: "${hash}" is not a patch hash`)
    }
    await refuses(edit([`  b@1.0.0: ${P}`, `  b@1.0.0:\n    hash: ${P}`]), 'patchedDependencies["b@1.0.0"].path: expected a string, found nothing')
    await refuses(edit([`  b@1.0.0: ${P}`, `  b@1.0.0:\n    hash: ${P}\n    path: /abs.patch`]), 'patchedDependencies["b@1.0.0"].path: "/abs.patch" is not a relative path in normal form')
    await refuses(edit([`  b@1.0.0: ${P}`, `  b@1.0.0:\n    hash: ${P}\n    path: p\n    extra: 1`]), 'patchedDependencies["b@1.0.0"]: unsupported field "extra"')
    await refuses(edit([`  b@1.0.0: ${P}`, `  b@1.0.0: ${P2}`]), `snapshots["b@1.0.0(patch_hash=${P})"]: expected the patch hash "${P2}", of patchedDependencies["b@1.0.0"], found "${P}"`)
    // As pnpm finds a package's patch: by its name and version, else its
    // name; a package with none patched refused.
    assert.equal((await parse(edit([`  b@1.0.0: ${P}`, `  b: ${P}`]))).packages[`b@1.0.0(patch_hash=${P})`].patchHash, P)
    await refuses(edit([`b: 1.0.0(patch_hash=${P})`, 'b: 1.0.0'], [`  b@1.0.0(patch_hash=${P}): {}`, '  b@1.0.0: {}']), `snapshots["b@1.0.0"]: expected the patch hash "${P}", of patchedDependencies["b@1.0.0"], found none`)
    await refuses(edit([`  b@1.0.0: ${P}`, `  x@9.9.9: ${P}`]), `snapshots["b@1.0.0(patch_hash=${P})"]: expected the patch hash none, as patchedDependencies patches no such package, found "${P}"`)
    await refuses(edit([`  b@1.0.0: ${P}`, `  b@^1.0.0: ${P}`]), 'patchedDependencies["b@^1.0.0"]: "b@^1.0.0" is not a name and a version, or a name alone, which is not supported')
  })

  it('checksums and ignored optional dependencies', async () => {
    const header = (line) => edit(['settings:', `${line}\n\nsettings:`])
    await refuses(await header('pnpmfileChecksum: ABC'), 'pnpmfileChecksum: "ABC" is not a checksum')
    for (const checksum of ['16a1ed6e7ce817a90048c6de502598a', '16A1ED6E7CE817A90048C6DE502598AF', '4v4g43vz4g3vbbdiawo2fhluvr', '4v4g43vz4g3vbbdiawo2fhluvq======']) {
      await refuses(await header(`pnpmfileChecksum: ${checksum}`), `pnpmfileChecksum: "${checksum}" is not a checksum`)
    }
    await refuses(await header('pnpmfileChecksum: sha512-abc'), 'pnpmfileChecksum: "sha512-abc" is not a checksum')
    await refuses(await header('pnpmfileChecksum: sha256-abc'), 'pnpmfileChecksum: "sha256-abc" is not a sha1, sha256, sha384 or sha512 integrity')
    await refuses(await header('packageExtensionsChecksum: 12'), 'packageExtensionsChecksum: expected a string, found the number 12')
    await refuses(await header('ignoredOptionalDependencies: fsevents'), 'ignoredOptionalDependencies: expected a sequence, found the string "fsevents"')
    await refuses(await header("ignoredOptionalDependencies: ['']"), 'ignoredOptionalDependencies[0]: expected a non-empty string')
    await refuses(await header('ignoredOptionalDependencies: null'), 'ignoredOptionalDependencies: expected a sequence, found null')
  })

  it('time', async () => {
    const time = (line) => edit(['settings:', `time:\n  ${line}\n\nsettings:`])
    await refuses(time("a@1.0.0(c@2.0.0): '2022-06-14T19:46:38.369Z'"), 'time["a@1.0.0(c@2.0.0)"]: "a@1.0.0(c@2.0.0)" is not in packages')
    await refuses(time("z@1.0.0: '2022-06-14T19:46:38.369Z'"), 'time["z@1.0.0"]: "z@1.0.0" is not in packages')
    for (const stamp of ['2022-06-14', '2022-06-14T19:46:38', '2022-06-14T19:46:38+01:00', '2022-02-30T00:00:00Z', '2022-06-14T24:00:00Z', '2022-13-01T00:00:00Z', ' 2022-06-14T19:46:38Z']) {
      await refuses(time(`a@1.0.0: '${stamp}'`), `time["a@1.0.0"]: ${JSON.stringify(stamp)} is not a UTC timestamp`)
    }
    await refuses(time('a@1.0.0: 1655235998'), 'time["a@1.0.0"]: expected a string, found the number 1655235998')
  })

  it('catalogs and overrides', async () => {
    await refuses(edit(['settings:', 'catalogs:\n  default:\n    a:\n      specifier: ^1.0.0\n\nsettings:']), 'catalogs.default.a.version: expected a string, found nothing')
    await refuses(edit(['settings:', 'catalogs:\n  default:\n    A B:\n      specifier: ^1.0.0\n      version: 1.0.0\n\nsettings:']), 'catalogs.default["A B"]: "A B" is not a package name')
    await refuses(edit(['settings:', 'overrides:\n  a: 1\n\nsettings:']), 'overrides.a: expected a string, found the number 1')
  })
})

describe('a package is held to what pnpm writes', () => {
  it('with no field it does not know', async () => {
    await refuses(edit(['    version: 4.0.0', '    version: 4.0.0\n    id: x']), 'packages["f@https://example.com/f.tgz"]: unsupported field "id"')
    await refuses(edit(['  b@1.0.0:\n', '  b@1.0.0:\n    patched: true\n']), 'packages["b@1.0.0"]: unsupported field "patched"')
    await refuses(edit(['  c@2.0.0: {}', '  c@2.0.0:\n    dev: false']), 'snapshots["c@2.0.0"]: unsupported field "dev"')
  })

  it('with a resolution it knows', async () => {
    await refuses(edit([`  b@1.0.0:\n    resolution: {integrity: ${I}}`, `  b@1.0.0:\n    resolution: {integrity: ${I}, revision: 2}`]), 'packages["b@1.0.0"].resolution: unsupported field "revision"')
    await refuses(edit(['{directory: d, type: directory}', '{type: binary, url: https://x/y.zip}']), 'packages["d@file:d"].resolution.type: unsupported resolution type, the string "binary"')
    await refuses(edit(['{directory: d, type: directory}', '{type: variations}']), 'packages["d@file:d"].resolution.type: unsupported resolution type, the string "variations"')
    await refuses(edit(['{directory: d, type: directory}', "{type: 'custom:cdn'}"]), 'packages["d@file:d"].resolution.type: unsupported resolution type, the string "custom:cdn"')
    await refuses(edit(['{directory: d, type: directory}', '{directory: d, type: directory, path: x}']), 'packages["d@file:d"].resolution: unsupported field "path"')
    await refuses(edit(['    resolution: {tarball: https://example.com/f.tgz}', '    resolution: {}']), 'packages["f@https://example.com/f.tgz"].resolution: expected an integrity or a tarball')
    await refuses(edit(['    resolution: {tarball: https://example.com/f.tgz}', '    resolution: {tarball: https://example.com/f.tgz, gitHosted: false}']), 'packages["f@https://example.com/f.tgz"].resolution.gitHosted: expected true, found the boolean false')
  })

  it('with an integrity of one known hash, at its length', async () => {
    const where = 'packages["b@1.0.0"].resolution.integrity'
    for (const integrity of ['sha512-abc', 'md5-1B2M2Y8AsgTpgAmY7PhCfg==', `${I} ${I}`, `${I.slice(0, -1)}`, `sha1-${I.slice(7)}`]) {
      await refuses(edit([`  b@1.0.0:\n    resolution: {integrity: ${I}}`, `  b@1.0.0:\n    resolution: {integrity: '${integrity}'}`]), `${where}: ${shown(integrity)} is not a sha1, sha256, sha384 or sha512 integrity`)
    }
  })

  it('with a full commit, a repository and a tarball URL', async () => {
    await refuses(edit([`{commit: ${C},`, '{commit: 0123abc,']), `packages["e@git+https://example.com/e.git#${C}"].resolution.commit: "0123abc" is not a full commit hash`)
    await refuses(edit([`{commit: ${C},`, `{commit: ${C.toUpperCase()},`]), `packages["e@git+https://example.com/e.git#${C}"].resolution.commit: "${C.toUpperCase()}" is not a full commit hash`)
    await refuses(edit(['repo: https://example.com/e.git,', "repo: 'https://example.com/e.git --upload-pack=x',"]), `packages["e@git+https://example.com/e.git#${C}"].resolution.repo: "https://example.com/e.git --upload-pack=x" is not a repository URL`)
    for (const tarball of ['/c/-/c-2.0.0.tgz', 'c-2.0.0.tgz', 'ftp://example.com/c.tgz', 'https://', 'file:/abs/c.tgz', 'file:../x/./c.tgz']) {
      await refuses(edit(['tarball: https://registry.npmjs.org/c/-/c-2.0.0.tgz', `tarball: '${tarball}'`]), `packages["c@2.0.0"].resolution.tarball: ${tarball.startsWith('file:') ? `"${tarball.slice(5)}" is not a relative path in normal form` : `"${tarball}" is not an http(s) URL or a file: path`}`)
    }
  })

  it('with a URL fetched as written, which the URL parser would not drop a tab or a space of', async () => {
    for (const tarball of ['https://registry.npmjs.org/c/-/c-2.0.0.tgz\t', 'https://registry.npm\tjs.org/c/-/c-2.0.0.tgz', 'https://registry.npmjs.org/c/-/c-2.0.0.tgz ', 'https://registry.npmjs.org/c/-/c-2.0\n.0.tgz']) {
      await refuses(edit(['tarball: https://registry.npmjs.org/c/-/c-2.0.0.tgz', `tarball: ${JSON.stringify(tarball)}`]), `packages["c@2.0.0"].resolution.tarball: ${JSON.stringify(tarball)} is not an http(s) URL or a file: path`)
    }
  })

  it('with the registry\'s tarball of the name and version, by any name of it', async () => {
    for (const tarball of ['https://registry.npmjs.org/b/-/b-1.0.0.tgz', 'https://registry.npmjs.org/b/-/c-02.0.0.tgz', 'https://registry.npmjs.org/c/-/c-2.00.10.tgz', 'https://registry.npmjs.org/c/-/c-2.0.0-01.tgz', 'https://registry.npmjs.org/c/-/c-2.0.0-.tgz', 'https://registry.npmjs.org/c/-/b@2.0.0.tgz', 'https://registry.npmjs.org/c/-/c@2.0.1.tgz', 'https://registry.npmjs.org/c/-/c-1.0.0.tgz', 'https://registry.npmjs.com/b/-/b-2.0.0.tgz', 'https://registry.npmjs.org./b/-/b-2.0.0.tgz', 'https://registry.yarnpkg.com/@s/c/-/c-2.0.0.tgz']) {
      await refuses(edit(['tarball: https://registry.npmjs.org/c/-/c-2.0.0.tgz', `tarball: ${tarball}`]), `packages["c@2.0.0"].resolution.tarball: "${tarball}" is not the registry's tarball of c@2.0.0`)
    }
    // With zeros npm drops from the version, as esprima-fb-3001.0001.0000-dev-harmony-fb.tgz has, or an `@`, as pnpm 9
    // to 12 lock watch@0.3.0.
    for (const tarball of ['https://registry.npmjs.com/c/-/c-2.0.0.tgz', 'https://registry.npmjs.org/c/-/c-02.00.0000.tgz', 'https://registry.npmjs.org/c/-/c@2.0.0.tgz', 'https://registry.npmjs.org./c/-/c-2.0.0.tgz', 'https://npm.example.com/b/-/b-1.0.0.tgz']) {
      assert.equal((await parse(edit(['tarball: https://registry.npmjs.org/c/-/c-2.0.0.tgz', `tarball: ${tarball}`]))).packages['c@2.0.0'].resolution.tarball, tarball)
    }
    // Nor with the `-` ahead of a prerelease, as pnpm 9 to 12 lock express@3.0.0-rc5.
    const old = BASE.replaceAll('2.0.0', '2.0.0-rc5').replace('c-2.0.0-rc5.tgz', 'c-2.0.0rc5.tgz')
    assert.equal((await parse(old)).packages['c@2.0.0-rc5'].resolution.tarball, 'https://registry.npmjs.org/c/-/c-2.0.0rc5.tgz')
    await refuses(old.replace('c-2.0.0rc5.tgz', 'c-2.0.0rc6.tgz'), 'packages["c@2.0.0-rc5"].resolution.tarball: "https://registry.npmjs.org/c/-/c-2.0.0rc6.tgz" is not the registry\'s tarball of c@2.0.0-rc5')
    // The registry has atropa-toolbox@2013.8.11-518 as atropa-toolbox-2013.08.11-0518.tgz; a build is as written.
    for (const [version, file] of [['2.0.0-518', '2.0.0-0518'], ['2.0.0-a.1', '2.00.0a.01'], ['2.0.0-0a', '2.0.0-0a'], ['2.0.0+01', '2.0.0+01'], ['2.0.0-1+01', '2.0.0-01+01']]) {
      const text = BASE.replaceAll('2.0.0', version).replace(`c-${version}.tgz`, `c-${file}.tgz`)
      assert.equal((await parse(text)).packages[`c@${version}`].resolution.tarball, `https://registry.npmjs.org/c/-/c-${file}.tgz`)
    }
  })

  it('with a repository git reads as a place alone', async () => {
    const where = `packages["e@git+https://example.com/e.git#${C}"].resolution.repo`
    // git decodes a URL before it reads its host, `%2d` as `-`.
    for (const repo of ['-oProxyCommand=x', 'ssh://-oProxyCommand=x/e.git', 'ssh://git@-oProxyCommand=x/e.git', 'git@-oProxyCommand=x:e.git', 'ssh://%2doProxyCommand=x/e.git', 'ssh://git@%2DoProxyCommand=x/e.git', 'git+ssh://%2Doo/e.git']) {
      await refuses(edit(['repo: https://example.com/e.git,', `repo: '${repo}',`]), `${where}: "${repo}" has a "-" where git or ssh would read an option`)
    }
    for (const repo of ['ext::sh%20-c%20x', 'fd::17', 'x+y.z::e']) {
      await refuses(edit(['repo: https://example.com/e.git,', `repo: '${repo}',`]), `${where}: "${repo}" names a remote helper of git's, which is not supported`)
    }
    for (const repo of ['git@github.com:u/e.git', 'ssh://git@[::1]/e.git', 'https://example.com/a-b/-e.git', 'file:///srv/e.git', 'https://example.com/a%2db/%2de.git']) {
      assert.equal((await parse(edit(['repo: https://example.com/e.git,', `repo: '${repo}',`]))).packages[`e@git+https://example.com/e.git#${C}`].resolution.repo, repo)
    }
  })

  it('with a subdirectory that stays within the package', async () => {
    const where = `packages["e@git+https://example.com/e.git#${C}"].resolution.path`
    for (const path of ['/../e', '../e', '/packages/../../e', '/packages/./e', '//e', '/e/', '/', 'e\\f']) {
      const inner = JSON.stringify(path.replace(/^\//u, ''))
      const detail = path === '/' ? 'expected a non-empty string' : path.includes('../e') && !path.includes('packages') ? `${inner} climbs out of the directory it is in` : `${inner} is not a relative path in normal form`
      await refuses(edit(['repo: https://example.com/e.git, type: git}', `repo: https://example.com/e.git, type: git, path: '${path}'}`]), `${where}: ${detail}`)
    }
    for (const path of ['/packages/e', 'packages/e']) {
      assert.equal((await parse(edit(['repo: https://example.com/e.git, type: git}', `repo: https://example.com/e.git, type: git, path: ${path}}`]))).packages[`e@git+https://example.com/e.git#${C}`].resolution.path, path)
    }
  })

  it('with a directory in normal form', async () => {
    const where = 'packages["d@file:d"].resolution.directory'
    for (const directory of ['/d', './d', 'd/', 'd//e', 'd/../e', 'd\\e', 'C:/d']) {
      await refuses(edit(['{directory: d, type: directory}', `{directory: '${directory}', type: directory}`]), directory.startsWith('C:') ? `${where}: "C:/d" starts with a drive letter` : `${where}: ${JSON.stringify(directory)} is not a relative path in normal form`)
    }
  })

  it('with a key of the form name@version', async () => {
    for (const [key, message] of [
      ['A B@1.0.0', '"A B" is not a package name'],
      ['.a@1.0.0', '".a" is not a package name'],
      ['_a@1.0.0', '"_a" is not a package name'],
      ['a(b@1.0.0', '"a(b" is not a package name'],
      ['@s@1.0.0', '"@s" is not a package name'],
      [`${'n'.repeat(215)}@1.0.0`, `${shown('n'.repeat(215))} is not a package name`],
      ['b', '"b" is not a key of the form name@version'],
      ['b@', '"b@" is not a key of the form name@version'],
    ]) {
      await refuses(edit(['  b@1.0.0:\n', `  '${key}':\n`]), `packages${key === 'b' ? '.b' : `[${shown(key)}]`}: ${message}`)
    }
    await refuses(edit(['  b@1.0.0:\n', '  b@1.0.0(x@1.0.0):\n']), 'packages["b@1.0.0(x@1.0.0)"]: "b@1.0.0(x@1.0.0)" carries a peer or patch suffix, which only a snapshot key does')
    await refuses(edit(['    peerDependencies:\n      c: ^2.0.0', '    name: z']), 'packages["a@1.0.0"].name: expected the name in the key, "a"')
  })

  it('with a version where pnpm writes one', async () => {
    await refuses(edit(['    peerDependencies:\n      c: ^2.0.0', '    version: 1.0.0']), 'packages["a@1.0.0"].version: a registry package has its version in its key, except where a snapshot of it has a source in its peers')
    await refuses(edit(['    peerDependencies:\n      c: ^2.0.0', '    version: 1.0.1'], ['  a@1.0.0(c@2.0.0):\n', '  a@1.0.0(c@2.0.0)(d@file:d):\n']), 'packages["a@1.0.0"].version: expected the version in the key, "1.0.0"')
    await refuses(edit(['    version: 3.0.0\n', '']), `packages["e@git+https://example.com/e.git#${C}"]: expected a version, for a package not from the registry`)
    for (const version of ['v3.0.0', '3.0', '03.0.0', '3.0.0-', ' 3.0.0', `3.0.${2 ** 53}`, `3.0.0-${'x'.repeat(251)}`]) {
      await refuses(edit(['    version: 3.0.0', `    version: '${version}'`]), `packages["e@git+https://example.com/e.git#${C}"].version: ${shown(version)} is not a version`)
    }
    await refuses(edit(['    resolution: {directory: d, type: directory}', '    resolution: {directory: d, type: directory}\n    version: 1.0.0']), 'packages["d@file:d"].version: a directory has no version in the lockfile')
  })

  it('with a key that agrees with its resolution', async () => {
    await refuses(edit([`  b@1.0.0:\n    resolution: {integrity: ${I}}`, `  b@1.0.0:\n    resolution: {commit: ${C}, repo: r, type: git}`]), 'packages["b@1.0.0"].resolution: expected a registry tarball with an integrity, for the version "1.0.0"')
    await refuses(edit([`  b@1.0.0:\n    resolution: {integrity: ${I}}`, '  b@1.0.0:\n    resolution: {tarball: https://example.com/b.tgz}']), 'packages["b@1.0.0"].resolution: expected a registry tarball with an integrity, for the version "1.0.0"')
    await refuses(edit([`  b@1.0.0:\n    resolution: {integrity: ${I}}`, `  b@1.0.0:\n    resolution: {integrity: ${I}, tarball: 'file:b.tgz'}`]), 'packages["b@1.0.0"].resolution: expected a registry tarball with an integrity, for the version "1.0.0"')
    await refuses(edit([`  b@1.0.0:\n    resolution: {integrity: ${I}}`, `  b@1.0.0:\n    resolution: {integrity: ${I}, path: /x}`]), 'packages["b@1.0.0"].resolution: expected a registry tarball with an integrity, for the version "1.0.0"')
    await refuses(edit([`  b@1.0.0:\n    resolution: {integrity: ${I}}`, `  b@1.0.0:\n    resolution: {integrity: ${I}, tarball: https://example.com/b.tgz, gitHosted: true}`]), 'packages["b@1.0.0"].resolution: expected a registry tarball with an integrity, for the version "1.0.0"')
    await refuses(edit(['{directory: d, type: directory}', '{directory: e, type: directory}']), 'packages["d@file:d"].resolution: "file:d" is not where the resolution says the package comes from')
    await refuses(edit(['{directory: d, type: directory}', "{directory: '', type: directory}"]), 'packages["d@file:d"].resolution: "file:d" is not where the resolution says the package comes from')
    await refuses(edit(['{directory: d, type: directory}', `{integrity: ${I}, tarball: 'file:e.tgz'}\n    version: 1.0.0`]), 'packages["d@file:d"].resolution: "file:d" is not where the resolution says the package comes from')
    await refuses(edit(['    resolution: {tarball: https://example.com/f.tgz}', `    resolution: {integrity: ${I}}`]), 'packages["f@https://example.com/f.tgz"].resolution: "https://example.com/f.tgz" is not where the resolution says the package comes from')
    await refuses(edit(['    resolution: {tarball: https://example.com/f.tgz}', "    resolution: {tarball: 'file:f.tgz'}"]), 'packages["f@https://example.com/f.tgz"].resolution: "https://example.com/f.tgz" is not where the resolution says the package comes from')
  })

  // pnpm 12.24 and later, as `file:c/t(2)` reads as peers; pnpm 11 keys `file:d/left(` as it is.
  it('with a directory whose path ends in a parenthesis, keyed with a `/` after it', async () => {
    const at = (path, ref) => edit(
      ['        specifier: file:d\n        version: file:d', `        specifier: 'file:${path}'\n        version: 'file:${ref}'`],
      ['  d@file:d:\n    resolution: {directory: d, type: directory}', `  'd@file:${ref}':\n    resolution: {directory: '${path}', type: directory}`],
      ['  d@file:d: {}', `  'd@file:${ref}': {}`],
    )
    for (const [path, ref] of [['c/t(2)', 'c/t(2)/'], ['d/left(', 'd/left(/'], ['d/left(', 'd/left('], ['a(1)b/d', 'a(1)b/d']]) {
      const lock = await parse(at(path, ref))
      assert.equal(lock.importers['.'].devDependencies.d, `d@file:${ref}`, ref)
      assert.equal(lock.packages[`d@file:${ref}`].resolution.directory, path, ref)
    }
    const elsewhere = (ref) => `packages[${shown(`d@file:${ref}`)}].resolution: ${shown(`file:${ref}`)} is not where the resolution says the package comes from`
    await refuses(at('d', 'd/'), elsewhere('d/'))
    await refuses(at('a(1)b/d', 'a(1)b/d/'), elsewhere('a(1)b/d/'))
    await refuses(at('c/t(2)', 'c/t(2)//'), elsewhere('c/t(2)//'))
    await refuses(at('c/t(2)/', 'c/t(2)/'), 'packages["d@file:c/t(2)/"].resolution.directory: "c/t(2)/" is not a relative path in normal form')
    await refuses(at('c/t(2)', 'c/t(2)'), 'packages["d@file:c/t(2)"]: "d@file:c/t(2)" carries a peer or patch suffix, which only a snapshot key does')
  })

  it('from no named registry or runtime', async () => {
    const at = (key) => edit(['f@https://example.com/f.tgz:\n    resolution', `'${key}':\n    resolution`], ['version: https://example.com/f.tgz', `version: '${key}'`], ['  f@https://example.com/f.tgz: {}', `  '${key}': {}`])
    await refuses(at('f@myreg:1.0.0'), 'packages["f@myreg:1.0.0"]: "myreg:1.0.0" is from a runtime or a named registry, which is not supported')
    await refuses(at('f@runtime:22.0.0'), 'packages["f@runtime:22.0.0"]: "runtime:22.0.0" is from a runtime or a named registry, which is not supported')
    await refuses(at('f@v4.0.0'), 'packages["f@v4.0.0"]: "v4.0.0" is neither a version nor a source')
  })

  it('with what the manifest says in the shape pnpm writes it', async () => {
    const add = (lines) => edit(['  b@1.0.0:\n', `  b@1.0.0:\n${lines}`])
    await refuses(add('    hasBin: false\n'), 'packages["b@1.0.0"].hasBin: expected true, found the boolean false')
    await refuses(add('    os: {linux: true}\n'), 'packages["b@1.0.0"].os: expected a sequence, found a mapping')
    await refuses(add("    libc: ''\n"), 'packages["b@1.0.0"].libc[0]: expected a non-empty string')
    await refuses(add("    cpu: ['']\n"), 'packages["b@1.0.0"].cpu[0]: expected a non-empty string')
    await refuses(add('    engines: {node: 18}\n'), 'packages["b@1.0.0"].engines.node: expected a string, found the number 18')
    await refuses(add('    deprecated: false\n'), 'packages["b@1.0.0"].deprecated: expected a string, found the boolean false')
    await refuses(add('    bundledDependencies: false\n'), 'packages["b@1.0.0"].bundledDependencies: expected a sequence, found the boolean false')
    await refuses(add('    bundledDependencies: [x, ../y]\n'), 'packages["b@1.0.0"].bundledDependencies[1]: "../y" is not a package name')
    await refuses(add('    peerDependencies: {../x: 1.0.0}\n'), 'packages["b@1.0.0"].peerDependencies["../x"]: "../x" is not a package name')
    for (const field of ['engines', 'peerDependencies', 'peerDependenciesMeta']) await refuses(add(`    ${field}: null\n`), `packages["b@1.0.0"].${field}: expected a mapping, found null`)
    await refuses(add('    peerDependenciesMeta:\n      c: {optional: false}\n'), 'packages["b@1.0.0"].peerDependenciesMeta.c.optional: expected true, found the boolean false')
    await refuses(add('    peerDependenciesMeta:\n      c: {optional: true, extra: true}\n'), 'packages["b@1.0.0"].peerDependenciesMeta.c: unsupported field "extra"')
  })
})

describe('snapshots and the graph are held together', () => {
  it('a snapshot has its package, and a package its snapshot', async () => {
    await refuses(edit(['  c@2.0.0: {}\n', '  c@2.0.0: {}\n\n  z@1.0.0: {}\n']), 'snapshots["z@1.0.0"]: "z@1.0.0" is not in packages')
    await refuses(edit(['  a@1.0.0(c@2.0.0):\n', '  a@2.0.0(c@2.0.0):\n'], ['version: 1.0.0(c@2.0.0)', 'version: 2.0.0(c@2.0.0)']), 'snapshots["a@2.0.0(c@2.0.0)"]: "a@2.0.0" is not in packages')
    await refuses(edit(['  c@2.0.0: {}\n', '']), 'snapshots["a@1.0.0(c@2.0.0)"].dependencies.c: "2.0.0" leads to "c@2.0.0", which is not in snapshots')
    await refuses(edit(['  c@2.0.0:\n    resolution', '  z@1.0.0:\n    resolution: {integrity: x}\n\n  c@2.0.0:\n    resolution']), 'packages["z@1.0.0"].resolution.integrity: "x" is not a sha1, sha256, sha384 or sha512 integrity')
    await refuses(edit(['  c@2.0.0:\n    resolution', `  z@1.0.0:\n    resolution: {integrity: ${I}}\n\n  c@2.0.0:\n    resolution`]), 'packages["z@1.0.0"]: no snapshot is of this package')
  })

  it('a snapshot key ends in its patch hash and peers, or nothing', async () => {
    for (const [key, message] of [
      ['c@2.0.0()', '"c@2.0.0()" does not end in peers in parentheses'],
      [`c@2.0.0(x)(patch_hash=${P})`, `"c@2.0.0(x)(patch_hash=${P})" does not end in peers in parentheses`],
      ['c@2.0.0(patch_hash=ABC)', '"(patch_hash=ABC)" is not a patch hash'],
      ['c@2.0.0(patch_hash=a(b))', '"(patch_hash=a" is not a patch hash'],
    ]) {
      await refuses(edit(['  c@2.0.0: {}\n', `  c@2.0.0: {}\n\n  '${key}': {}\n`]), `snapshots[${JSON.stringify(key)}]: ${message}`)
    }
  })

  it('a dependency leads to a snapshot, under one kind', async () => {
    await refuses(edit([`      b: 1.0.0(patch_hash=${P})`, '      b: 1.0.0']), 'snapshots["a@1.0.0(c@2.0.0)"].dependencies.b: "1.0.0" leads to "b@1.0.0", which is not in snapshots')
    await refuses(edit(['      c: 2.0.0\n', '      c: 2.0.0\n    optionalDependencies:\n      c: 2.0.0\n']), 'snapshots["a@1.0.0(c@2.0.0)"].optionalDependencies.c: listed under dependencies too')
    await refuses(edit(['      c: 2.0.0\n', '      ../c: 2.0.0\n']), 'snapshots["a@1.0.0(c@2.0.0)"].dependencies["../c"]: "../c" is not a package name')
    await refuses(edit(['      c: 2.0.0\n', '      c: link:/c\n      x: 2.0.0\n']), 'snapshots["a@1.0.0(c@2.0.0)"].dependencies.c: "/c" is not a relative path in normal form')
    // pnpm's link into the package's own directory, for its `file:./c`.
    await refuses(edit(['      c: 2.0.0\n', '      c: link:<root>/c\n      x: 2.0.0\n']), 'snapshots["a@1.0.0(c@2.0.0)"].dependencies.c: "link:<root>/c" leads into the package that asks for it, which is not supported')
    // An importer's is a directory named `<root>`, as pnpm writes `link:./<root>/l`.
    const literal = await parse(edit(['        specifier: link:../l\n        version: link:../l\n', '        specifier: link:./<root>/l\n        version: link:<root>/l\n']))
    assert.equal(literal.importers['.'].dependencies.l, 'link:<root>/l')
  })
})

describe('an importer is held to what pnpm writes', () => {
  it('its directory', async () => {
    for (const id of ['./x', '/x', 'x/', 'x\\y']) {
      await refuses(edit(['  .:\n', `  '${id}': {}\n\n  .:\n`]), `importers[${JSON.stringify(id)}]: ${JSON.stringify(id)} is not a relative path in normal form`)
    }
  })

  it('its fields', async () => {
    await refuses(edit(['    devDependencies:', '    specifiers: {}\n    devDependencies:']), 'importers["."]: unsupported field "specifiers"')
    await refuses(edit(['    devDependencies:', '    dependenciesMeta:\n      d:\n        patch: x.patch\n    devDependencies:']), 'importers["."].dependenciesMeta.d: unsupported field "patch"')
    await refuses(edit(['    devDependencies:', '    dependenciesMeta:\n      d:\n        node: 18\n    devDependencies:']), 'importers["."].dependenciesMeta.d.node: expected a string, found the number 18')
    await refuses(edit(['    devDependencies:', '    dependenciesMeta:\n      d:\n        injected: yes\n    devDependencies:']), 'importers["."].dependenciesMeta.d.injected: expected true or false, found the string "yes"')
    await refuses(edit(['    devDependencies:', '    dependenciesMeta:\n      d:\n        built: yes\n    devDependencies:']), 'importers["."].dependenciesMeta.d.built: expected true or false, found the string "yes"')
    await refuses(edit(['    devDependencies:', '    linkDirectory: true\n    devDependencies:']), 'importers["."].linkDirectory: expected false, the only value pnpm writes')
    for (const directory of ['../../x/../y', '/x', '/', '//.', 'a\\b']) {
      await refuses(edit(['    devDependencies:', `    publishDirectory: ${directory}\n    devDependencies:`]), `importers["."].publishDirectory: ${JSON.stringify(directory)} is not a relative path in normal form`)
    }
  })

  it('its dependencies, each once, with a specifier and a target', async () => {
    await refuses(edit(['        specifier: file:d\n', '']), 'importers["."].devDependencies.d.specifier: expected a string, found nothing')
    await refuses(edit(['        specifier: file:d\n', '        specifier: file:d\n        extra: 1\n']), 'importers["."].devDependencies.d: unsupported field "extra"')
    await refuses(edit(['      d:\n        specifier: file:d\n        version: file:d', '      d: file:d']), 'importers["."].devDependencies.d: expected a mapping, found the string "file:d"')
    await refuses(edit(['      d:\n        specifier: file:d', '      a:\n        specifier: file:d']), 'importers["."].devDependencies.a: listed under dependencies too')
    await refuses(edit(['        version: file:d', '        version: file:e']), 'importers["."].devDependencies.d.version: "file:e" leads to "d@file:e", which is not in snapshots')
    await refuses(edit(['        version: link:../l', '        version: link:../l/']), 'importers["."].dependencies.l.version: "../l/" is not a relative path in normal form')
  })
})

describe('the env document is held to what pnpm writes', () => {
  const env = (importers, extra = '') => `---\nlockfileVersion: '9.0'\n${extra}\nimporters:\n${importers}\n---\n${BASE}`
  const pm = '    configDependencies: {}\n'

  it('one importer, `.`, with its two kinds', async () => {
    await refuses(env(`  .:\n${pm}  x:\n${pm}`), 'env.importers.x: the env document has no importer but "."')
    await refuses(env('  .:\n    dependencies: {}\n'), 'env.importers["."]: unsupported field "dependencies"')
    await refuses(env('  {}\n'), 'env.importers: expected the "." importer')
  })

  it('no header of its own', async () => {
    await refuses(env(`  .:\n${pm}`, 'settings: {}\n'), 'env: unsupported field "settings"')
    await refuses(`---\nlockfileVersion: '6.0'\nimporters: {}\n---\n${BASE}`, 'env.lockfileVersion: unsupported version: expected "9.0", found the string "6.0"')
  })
})

// pnpm's current lockfile, node_modules/.pnpm/lock.yaml, as pnpm 12.15 to
// 12.23 write it of `pnpm install --prod` where t, a devDependency, is an
// optional peer of a, b and n: t's and n's snapshots dropped, and each
// edge to them, but not the peers in the keys, nor w's, which resolves t
// for a, as of @types/react beside @radix-ui/react-* and cmdk.
const CURRENT = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true

importers:

  .:
    dependencies:
      a:
        specifier: ^1.0.0
        version: 1.0.0(t@1.0.0)
      b:
        specifier: ^1.0.0
        version: 1.0.0(n@1.0.0(t@1.0.0))(t@1.0.0)
      w:
        specifier: ^1.0.0
        version: 1.0.0(t@1.0.0)

packages:

  a@1.0.0:
    resolution: {integrity: ${I}}
    peerDependencies:
      t: ^1.0.0
    peerDependenciesMeta:
      t:
        optional: true

  b@1.0.0:
    resolution: {integrity: ${I}}
    peerDependencies:
      n: ^1.0.0
      t: ^1.0.0
    peerDependenciesMeta:
      n:
        optional: true
      t:
        optional: true

  w@1.0.0:
    resolution: {integrity: ${I}}

snapshots:

  a@1.0.0(t@1.0.0): {}

  b@1.0.0(n@1.0.0(t@1.0.0))(t@1.0.0): {}

  w@1.0.0(t@1.0.0):
    dependencies:
      a: 1.0.0(t@1.0.0)
    transitivePeerDependencies:
      - t
`

describe("pnpm's current lockfile, with `current`", () => {
  const editCurrent = (...edits) => {
    let text = CURRENT
    for (const [from, to] of edits) {
      assert.ok(text.includes(from), `CURRENT has no ${JSON.stringify(from)}`)
      text = text.replace(from, to)
    }
    return text
  }
  const refusesCurrent = (text, message) => assert.rejects(parsePnpmLockfile(text, { current: true }), (error) => {
    assert.ok(error instanceof LockfileError, error.stack)
    assert.equal(error.message, message)
    return true
  })
  const unexplained = (key, peer) => `snapshots[${JSON.stringify(key)}]: the peer ${JSON.stringify(peer)} is not one of its dependencies, nor a peer of theirs it resolves`

  it('reads an optional peer an install left out, which its key and the keys of what resolves it still name', async () => {
    const lock = (await parsePnpmLockfile(CURRENT, { current: true })).lockfile
    assert.deepEqual(Object.keys(lock.packages), ['a@1.0.0(t@1.0.0)', 'b@1.0.0(n@1.0.0(t@1.0.0))(t@1.0.0)', 'w@1.0.0(t@1.0.0)'])
    assert.deepEqual(plain(lock.packages['a@1.0.0(t@1.0.0)'].optionalDependencies), {})
    assert.deepEqual(plain(lock.packages['w@1.0.0(t@1.0.0)'].dependencies), { a: 'a@1.0.0(t@1.0.0)' })
    // The env document before it is read as it is anywhere.
    assert.deepEqual(Object.keys((await parsePnpmLockfile(ENV + CURRENT, { current: true })).lockfile.packages), Object.keys(lock.packages))
    // A pnpm-lock.yaml is read as before.
    assert.deepEqual(plain(await parsePnpmLockfile(BASE, { current: true })), plain(await parsePnpmLockfile(BASE)))
  })

  it('is refused without it, as a pnpm-lock.yaml has every edge', async () => {
    await refuses(CURRENT, unexplained('a@1.0.0(t@1.0.0)', 't@1.0.0'))
    await assert.rejects(parsePnpmLockfile(CURRENT, { current: false }), LockfileError)
  })

  it('refuses a peer the package does not have as optional, nor says it resolves', async () => {
    await refusesCurrent(editCurrent(['    peerDependenciesMeta:\n      t:\n        optional: true\n\n  b@1.0.0', '\n  b@1.0.0']), unexplained('a@1.0.0(t@1.0.0)', 't@1.0.0'))
    await refusesCurrent(editCurrent(['    peerDependencies:\n      t: ^1.0.0\n    peerDependenciesMeta:\n      t:\n        optional: true\n\n  b@1.0.0', '    peerDependenciesMeta:\n      t:\n        optional: true\n\n  b@1.0.0']), unexplained('a@1.0.0(t@1.0.0)', 't@1.0.0'))
    await refusesCurrent(editCurrent(['      n:\n        optional: true\n', '']), unexplained('b@1.0.0(n@1.0.0(t@1.0.0))(t@1.0.0)', 'n@1.0.0(t@1.0.0)'))
    await refusesCurrent(editCurrent(['    transitivePeerDependencies:\n      - t\n', '']), unexplained('w@1.0.0(t@1.0.0)', 't@1.0.0'))
  })

  it('refuses a peer of an edge of its name, or that names what the lockfile holds', async () => {
    // An edge to another t: the key names one it does not lead to.
    const other = ['\n  w@1.0.0:', `\n  t@2.0.0:\n    resolution: {integrity: ${I}}\n\n  w@1.0.0:`]
    await refusesCurrent(editCurrent(other, ['  a@1.0.0(t@1.0.0): {}', '  a@1.0.0(t@1.0.0):\n    optionalDependencies:\n      t: 2.0.0\n\n  t@2.0.0: {}']), unexplained('a@1.0.0(t@1.0.0)', 't@1.0.0'))
    // t installed, as w's dependency: no install left it out.
    const installed = ['\n  w@1.0.0:', `\n  t@1.0.0:\n    resolution: {integrity: ${I}}\n\n  w@1.0.0:`]
    await refusesCurrent(editCurrent(installed, ['      a: 1.0.0(t@1.0.0)\n', '      a: 1.0.0(t@1.0.0)\n      t: 1.0.0\n'], ['  w@1.0.0(t@1.0.0):', '  t@1.0.0: {}\n\n  w@1.0.0(t@1.0.0):']), unexplained('a@1.0.0(t@1.0.0)', 't@1.0.0'))
  })

  // As pnpm 9 to 12 write it of `pnpm install --no-optional`, chokidar@3.6.0's fsevents dropped but in its
  // snapshot, and there t, an optional dependency of the project's, a's peer.
  it('leaves out what an install without optional dependencies dropped', async () => {
    const text = editCurrent(['  a@1.0.0(t@1.0.0): {}', '  a@1.0.0(t@1.0.0):\n    optionalDependencies:\n      b: 1.0.0(n@1.0.0(t@1.0.0))(t@1.0.0)\n      f: 2.3.3\n      l: link:l\n      my-g: g@1.0.0\n      t: 1.0.0'])
    const { lockfile } = await parsePnpmLockfile(text, { current: true })
    assert.deepEqual(plain(lockfile.packages['a@1.0.0(t@1.0.0)'].optionalDependencies), { b: 'b@1.0.0(n@1.0.0(t@1.0.0))(t@1.0.0)', l: 'link:l' })
    await refuses(text, 'snapshots["a@1.0.0(t@1.0.0)"].optionalDependencies.f: "2.3.3" leads to "f@2.3.3", which is not in snapshots')
    await refusesCurrent(text.replace('    optionalDependencies:', '    dependencies:'), 'snapshots["a@1.0.0(t@1.0.0)"].dependencies.f: "2.3.3" leads to "f@2.3.3", which is not in snapshots')
  })

  it('is an option of a boolean, among no others', async () => {
    await assert.rejects(parsePnpmLockfile(CURRENT, { current: 1 }), { name: 'TypeError', message: 'current: expected a boolean' })
    await assert.rejects(parsePnpmLockfile(CURRENT, { prod: true }), { name: 'TypeError', message: 'unknown option "prod", of current' })
    await assert.rejects(parsePnpmLockfile(CURRENT, null), { name: 'TypeError', message: 'expected an options object' })
  })
})

describe('messages quote what they show', () => {
  it('controls and bidirectional marks are escaped, and length cut', async () => {
    await refuses(edit(['  b@1.0.0:\n', '  "b\\e[2J\\u202E@1.0.0":\n']), 'packages["b\\u001b[2J\\u202e@1.0.0"]: "b\\u001b[2J\\u202e" is not a package name')
  })
})

describe('packageKeyOf, from the front door', () => {
  it('drops the patch hash and the peers of a key in packages', async () => {
    const lock = await parse(BASE)
    assert.deepEqual(Object.keys(lock.packages).map(packageKeyOf), ['a@1.0.0', 'b@1.0.0', 'c@2.0.0', 'd@file:d', `e@git+https://example.com/e.git#${C}`, 'f@https://example.com/f.tgz'])
    assert.equal(packageKeyOf('ws@file:packages/ws(patch_hash=abc)(react@18.2.0)'), 'ws@file:packages/ws')
    assert.equal(packageKeyOf('a@1.0.0(3c43e3b4d70b446a2aae7f4f7fbeccdd)'), 'a@1.0.0')
  })

  it('leaves a key without a suffix as it is, and refuses anything but a string', () => {
    assert.equal(packageKeyOf('a@1.0.0'), 'a@1.0.0')
    assert.equal(packageKeyOf(''), '')
    assert.throws(() => packageKeyOf(undefined), { name: 'TypeError', message: 'expected a string' })
    assert.throws(() => packageKeyOf(['a@1.0.0']), TypeError)
  })
})
