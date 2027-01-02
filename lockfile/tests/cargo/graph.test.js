import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { TomlError, linkCargo, parseCargoConfig, parseCargoLock, parseCargoManifest, resolveCargoFeatures } from '../../cargo.js'
import { refusal, replaced } from '../helpers.js'

// A workspace of two members that depend on two versions of b, one renamed,
// and b asking for c by a feature; then one change at a time to the
// lockfile, a manifest or a build, each of which is refused.

const SUM = 'a'.repeat(64)
const CRATES = 'registry+https://github.com/rust-lang/crates.io-index'
const B1 = `b 1.0.0 (${CRATES})`
const B2 = `b 2.0.0 (${CRATES})`
const C = `c 1.0.0 (${CRATES})`

const LOCK = `version = 4

[[package]]
name = "a"
version = "0.1.0"
dependencies = ["b 2.0.0"]

[[package]]
name = "app"
version = "0.1.0"
dependencies = ["a", "b 1.0.0", "b 2.0.0"]

[[package]]
name = "b"
version = "1.0.0"
source = "${CRATES}"
checksum = "${SUM}"

[[package]]
name = "b"
version = "2.0.0"
source = "${CRATES}"
checksum = "${SUM}"
dependencies = ["c"]

[[package]]
name = "c"
version = "1.0.0"
source = "${CRATES}"
checksum = "${SUM}"
`

const MANIFESTS = {
  'app 0.1.0': `[package]
name = "app"
version = "0.1.0"
edition = "2021"

[workspace]
members = ["a"]

[features]
extra = ["a/extra"]

[dependencies]
a = { path = "a" }
b1 = { package = "b", version = "1" }
b = { version = "2", features = ["fast"] }
`,
  'a 0.1.0': `[package]
name = "a"
version = "0.1.0"
edition = "2021"

[features]
extra = ["b?/fast"]

[dependencies]
b = { version = "2", optional = true }
`,
  [B1]: '[package]\nname = "b"\nversion = "1.0.0"\n',
  [B2]: `[package]
name = "b"
version = "2.0.0"

[features]
fast = ["dep:c"]
slow = ["dep:d"]

[dependencies]
c = { version = "1", optional = true }
d = { version = "1", optional = true }
`,
  [C]: '[package]\nname = "c"\nversion = "1.0.0"\n',
}

const HOST = { name: 'x86_64-unknown-linux-gnu', cfg: ['unix', 'target_os="linux"'] }
const MEMBERS = ['app 0.1.0', 'a 0.1.0']
const APP = MANIFESTS['app 0.1.0']

function link({ lock = LOCK, change = {} } = {}) {
  const texts = { ...MANIFESTS, ...change }
  const root = parseCargoManifest(texts['app 0.1.0'])
  const manifests = Object.fromEntries(Object.entries(texts).map(([key, text]) => [key, key === 'app 0.1.0' ? root : parseCargoManifest(text)]))
  return linkCargo(parseCargoLock(lock), manifests, { workspace: root, members: MEMBERS })
}

// A package's manifest, its entry in a lockfile and an unused patch's, each
// with `lines` after its version.
const manifest = (name, version, lines = '') => `[package]\nname = "${name}"\nversion = "${version}"\n${lines}`
const locked = (name, version, lines = '') => `\n[[package]]\nname = "${name}"\nversion = "${version}"\n${lines}`
const unused = (name, version, lines = '') => `\n[[patch.unused]]\nname = "${name}"\nversion = "${version}"\n${lines}`

// A workspace of app 0.1.0: `lines` is the rest of its manifest, `lockLines`
// the rest of its entry in the lockfile and the entries after it, `others`
// the manifests of other packages by key, and `options` more for linkCargo.
function linkApp(lines, lockLines, others = {}, options = {}) {
  const root = parseCargoManifest(manifest('app', '0.1.0', lines))
  const manifests = Object.fromEntries(Object.entries(others).map(([key, text]) => [key, parseCargoManifest(text)]))
  return linkCargo(parseCargoLock(`version = 4\n${locked('app', '0.1.0', lockLines)}`), { 'app 0.1.0': root, ...manifests }, { workspace: root, members: ['app 0.1.0'], ...options })
}

const UNREACHED = 'no member depends on it, directly or not: is the lockfile out of date?'

describe('linkCargo', () => {
  const graph = link()

  it('ties each declaration to its package, by version where the name has two', () => {
    const app = graph.packages['app 0.1.0']
    assert.deepEqual(app.dependencies.map((dep) => [dep.name, dep.resolved, dep.active]), [['a', 'a 0.1.0', true], ['b1', B1, true], ['b', B2, true]])
  })

  it('leaves an optional dependency nothing turns on inactive, and unresolved where the lockfile lacks it', () => {
    const b = graph.packages[B2].dependencies
    assert.deepEqual(b.map((dep) => [dep.name, dep.resolved, dep.active]), [['c', C, true], ['d', undefined, false]])
  })

  it('reads the resolver from the root\'s edition', () => {
    assert.deepEqual([graph.resolver, graph.root, graph.members], [2, 'app 0.1.0', MEMBERS])
  })

  const refused = [
    ['a declaration the lockfile does not resolve', { change: { 'a 0.1.0': `${MANIFESTS['a 0.1.0']}e = "1"\n` } }, 'the lockfile resolves no "e", which the members\' features turn on: is it out of date?', 'a 0.1.0'],
    ['an edge no declaration is', { lock: replaced(LOCK, ['dependencies = ["b 2.0.0"]', 'dependencies = ["b 2.0.0", "c"]']) }, `the lockfile's edge to "${C}" is no dependency the members' features turn on: is it out of date?`, 'a 0.1.0'],
    ['a declaration two packages could be', { change: { 'app 0.1.0': `${APP}bb = { package = "b", version = ">=1" }\n` } }, `"bb" could be any of "${B1}", "${B2}"`, 'app 0.1.0'],
    ['a feature the package does not have', { change: { 'app 0.1.0': replaced(APP, ['["fast"]', '["fast", "nope"]']) } }, `"nope" is asked of "${B2}", which has no such feature`, 'app 0.1.0'],
    // A path package beside the workspace, which cargo would have pruned.
    ['a path package no member depends on', { lock: `${LOCK}${locked('z', '0.1.0')}`, change: { 'z 0.1.0': manifest('z', '0.1.0') } }, UNREACHED, 'z 0.1.0'],
    [
      'what only such a package depends on',
      {
        lock: `${LOCK}${locked('y', '1.0.0', `source = "${CRATES}"\nchecksum = "${SUM}"\n`)}${locked('z', '0.1.0', 'dependencies = ["y"]\n')}`,
        change: { 'z 0.1.0': manifest('z', '0.1.0', '\n[dependencies]\ny = "1"\n'), [`y 1.0.0 (${CRATES})`]: manifest('y', '1.0.0') },
      },
      UNREACHED, `y 1.0.0 (${CRATES})`,
    ],
    ['two packages linking one native library', { change: { [B1]: `${MANIFESTS[B1]}links = "z"\n`, [B2]: replaced(MANIFESTS[B2], ['version = "2.0.0"\n', 'version = "2.0.0"\nlinks = "z"\n']) } }, `links the native library "z", as "${B1}" does, which cargo refuses`, B2],
    ['a manifest of another package', { change: { [C]: manifest('c', '1.0.1') } }, 'the manifest given is of "c 1.0.1"', C],
  ]
  for (const [title, input, message, where] of refused) {
    it(`refuses ${title}`, () => assert.throws(() => link(input), refusal(message, where)))
  }

  it('refuses two members of one name', () => {
    assert.throws(() => linkApp('', `dependencies = ["x 1.0.0", "x 2.0.0"]\n${locked('x', '1.0.0')}${locked('x', '2.0.0')}`, {}, { members: ['app 0.1.0', 'x 1.0.0', 'x 2.0.0'] }),
      refusal('"x 1.0.0" and "x 2.0.0" are two members of one name, which cargo refuses', 'members'))
  })

  it('refuses a member that is not a path package', () => {
    assert.throws(() => linkCargo(parseCargoLock(LOCK), {}, { workspace: parseCargoManifest(APP), members: [C] }), refusal(`"${C}" is not a path package in the lockfile`, 'members'))
  })

  it('throws a TypeError for no root, and for an option it does not know', () => {
    assert.throws(() => linkCargo(parseCargoLock(LOCK), {}, { members: MEMBERS }), TypeError)
    assert.throws(() => linkApp('', '', {}, { configs: [] }), { name: 'TypeError', message: 'unknown option "configs", of workspace, members, config' })
  })
})

// x 1.0.0 at a path, which app depends on, and what linkCargo ties that to.
const ON_X = `dependencies = ["x"]\n${locked('x', '1.0.0')}`
const X = { 'x 1.0.0': manifest('x', '1.0.0') }
const resolved = (graph) => graph.packages['app 0.1.0'].dependencies[0].resolved

const otherSource = refusal('the lockfile resolves "x" to none but "x 1.0.0", of another source or version: is it out of date, or [patch]ed by a config not given?', 'app 0.1.0')
const missing = (name) => refusal('the lockfile has no package of its own this patch offers, used or unused: is it out of date?', `patch["crates-io"].${name}`)
const stray = (id) => refusal(`the lockfile lists "${id}" unused where no [patch] does: is it out of date?`, 'patch.unused')

// A [patch] of x with a path, keyed by the source it patches, and a
// dependency on x from crates.io or another registry.
describe('linkCargo with a [patch]', () => {
  const patched = (dependency, key, patch = '{ path = "x" }') => linkApp(`\n[dependencies]\nx = ${dependency}\n\n[patch.${key}]\nx = ${patch}\n`, ON_X, X)

  it('ties a dependency to the patch of its source', () => {
    assert.equal(resolved(patched('"1"', 'crates-io')), 'x 1.0.0')
    assert.equal(resolved(patched('"1"', '"https://github.com/rust-lang/crates.io-index/"')), 'x 1.0.0')
    assert.equal(resolved(patched('{ version = "1", registry-index = "https://example.com/index" }', '"https://example.com/index"')), 'x 1.0.0')
    assert.equal(resolved(patched('{ version = "1", registry = "corp" }', 'corp')), 'x 1.0.0')
  })

  it('refuses a dependency on a source no patch is for', () => {
    assert.throws(() => patched('"1"', '"https://example.com/index"'), otherSource)
    assert.throws(() => patched('{ version = "1", registry-index = "https://example.com/index" }', 'crates-io'), otherSource)
    assert.throws(() => patched('{ version = "1", registry = "corp" }', 'other'), otherSource)
  })

  it('refuses a patch from the source it patches, whatever the git reference', () => {
    assert.throws(() => patched('"1"', 'crates-io', '"1"'), refusal('patches its source with itself, which cargo refuses', 'patch["crates-io"].x'))
    const git = '"https://example.com/x"'
    assert.throws(() => patched(`{ git = ${git} }`, git, '{ git = "https://example.com/x.git/", branch = "dev" }'), refusal('patches its source with itself, which cargo refuses', 'patch["https://example.com/x"].x'))
  })

  // x 1.0.0 at the patch's path, which cargo refuses where the patch's own
  // requirement does not take it.
  it('takes a patch only for the versions its requirement takes', () => {
    for (const version of ['1', '=1.0.0']) assert.equal(resolved(patched('"1"', 'crates-io', `{ path = "x", version = "${version}" }`)), 'x 1.0.0')
    for (const version of ['=1.0.1', '2']) assert.throws(() => patched('"1"', 'crates-io', `{ path = "x", version = "${version}" }`), otherSource)
  })
})

// A [patch] of x that nothing depends on, which the lockfile lists unused,
// and its requirement.
describe('linkCargo with an unused [patch]', () => {
  const alone = (graph) => assert.deepEqual(Object.keys(graph.packages), ['app 0.1.0'])
  const UNUSED_X = unused('x', '1.0.0')

  it('takes a patch the lockfile lists unused, of a version its requirement takes', () => {
    alone(linkApp('\n[patch.crates-io]\nx = { path = "x", version = "=1.0.0" }\n', UNUSED_X))
    assert.throws(() => linkApp('\n[patch.crates-io]\nx = { path = "x", version = "=2.0.0" }\n', UNUSED_X), missing('x'))
  })

  it('refuses a patch the lockfile has no package of, and an unused one no patch offers', () => {
    assert.throws(() => linkApp('\n[patch.crates-io]\nx = { path = "x" }\n', ''), missing('x'))
    assert.throws(() => linkApp('', UNUSED_X), stray('x 1.0.0'))
  })

  // The same patch in two tables, which cargo lists unused twice; and an
  // entry listed twice for one patch, or for a patch that is used.
  it('takes one unused entry for each patch that is not used, and leaves none', () => {
    const one = '\n[patch.crates-io]\nx = { path = "x" }\n'
    alone(linkApp(`${one}\n[patch."https://example.com/x"]\nx = { path = "x" }\n`, UNUSED_X.repeat(2)))
    assert.throws(() => linkApp(one, UNUSED_X.repeat(2)), stray('x 1.0.0'))
    assert.throws(() => linkApp(`\n[dependencies]\nx = "1"\n${one}`, `${ON_X}${UNUSED_X}`, X), stray('x 1.0.0'))
    // Taking 1.0.0 for the patch that takes any version would leave the
    // other none.
    alone(linkApp(`${one}\n[patch."https://example.com/x"]\nx = { path = "y", version = "=1.0.0" }\n`, `${UNUSED_X}${unused('x', '2.0.0')}`))
  })
})

// Patches of one name, each with a package of its own: two in one table,
// which cargo resolves to two packages, using the one and listing the other
// unused; a member beside an unused patch of its name and version, which
// cargo lists both ways; and what a lockfile out of date has instead.
describe('linkCargo with [patch]es of one name', () => {
  const ON_FOO = `dependencies = ["foo"]\n${locked('foo', '1.0.0')}`
  const FOO = { 'foo 1.0.0': manifest('foo', '1.0.0') }

  it('takes one package for each of two patches in one table, used or unused', () => {
    const two = '\n[dependencies]\nfoo = "1"\n\n[patch.crates-io]\nfoo = { path = "foo1" }\nfoo2 = { path = "foo2", package = "foo" }\n'
    assert.deepEqual(Object.keys(linkApp(two, `${ON_FOO}${unused('foo', '2.0.0')}`, FOO).packages), ['app 0.1.0', 'foo 1.0.0'])
    assert.throws(() => linkApp(two, ON_FOO, FOO), missing('foo2'))
  })

  it('takes an unused patch of the name and version of a path package', () => {
    const lines = '\n[dependencies]\nfoo = { path = "foo" }\n\n[patch.crates-io]\nfoo = { path = "vendor/foo" }\n'
    const graph = linkApp(lines, `${ON_FOO}${unused('foo', '1.0.0')}`, FOO, { members: ['app 0.1.0', 'foo 1.0.0'] })
    assert.deepEqual(Object.keys(graph.packages), ['app 0.1.0', 'foo 1.0.0'])
  })

  it('refuses a package of another source listed unused too', () => {
    const source = `source = "git+https://example.com/foo#${'0'.repeat(40)}"\n`
    const key = `foo 1.0.0 (git+https://example.com/foo#${'0'.repeat(40)})`
    const lines = '\n[dependencies]\nfoo = { git = "https://example.com/foo" }\n\n[patch."https://example.com/other"]\nfoo = { git = "https://example.com/foo" }\n'
    const others = { [key]: manifest('foo', '1.0.0') }
    assert.deepEqual(Object.keys(linkApp(lines, `${ON_FOO}${source}`, others).packages), ['app 0.1.0', key])
    assert.throws(() => linkApp(lines, `${ON_FOO}${source}${unused('foo', '1.0.0', source)}`, others), refusal(`the lockfile lists "${key}" unused, and among its packages: is it out of date?`, 'patch.unused'))
  })

  // One patch, whose package a dependency resolves to, cannot be another's.
  it('refuses a patch used and listed unused, or used for two packages', () => {
    const patch = '\n[patch.crates-io]\nfoo = { path = "foo" }\n'
    assert.throws(() => linkApp(`\n[dependencies]\nfoo = "1"\n${patch}`, `${ON_FOO}${unused('foo', '3.0.0')}`, FOO), stray('foo 3.0.0'))
    assert.throws(() => linkApp(
      `\n[dependencies]\nfoo = "1"\nfoo2 = { package = "foo", version = "2" }\n${patch}`,
      `dependencies = ["foo 1.0.0", "foo 2.0.0"]\n${locked('foo', '1.0.0')}${locked('foo', '2.0.0')}`,
      { ...FOO, 'foo 2.0.0': manifest('foo', '2.0.0') },
    ), refusal('a dependency resolves to it by a [patch], and no patch is left that offers it: is the lockfile out of date?', 'foo 2.0.0'))
  })
})

// crates.io patched by two tables: foo by `crates-io`, bar by an index URL.
describe('linkCargo with two [patch] tables for one source', () => {
  const tables = (url) => `\n[patch.crates-io]\nfoo = { path = "foo" }\n\n[patch."${url}"]\nbar = { path = "bar" }\n`

  it('reads the later of two at one URL, as cargo replaces the one with the other', () => {
    const lines = tables('https://github.com/rust-lang/crates.io-index')
    assert.deepEqual(Object.keys(linkApp(lines, unused('bar', '1.0.0')).packages), ['app 0.1.0'])
    assert.throws(() => linkApp(lines, `${unused('bar', '1.0.0')}${unused('foo', '1.0.0')}`), stray('foo 1.0.0'))
  })

  it('refuses two at one source by URLs that differ, of which cargo would take either', () => {
    const url = 'https://github.com/rust-lang/crates.io-index/'
    assert.throws(() => linkApp(tables(url), unused('bar', '1.0.0')), refusal('patches the source [patch.crates-io] does by another URL, and cargo would take either table', `patch["${url}"]`))
  })
})

// x 1.0.0 at a path, patched in for crates.io by the config, the root, or
// both; the root's other patch y, which the lockfile lists unused.
describe('linkCargo with a [patch] in the config', () => {
  const configured = (patch, config) => linkApp(`\n[dependencies]\nx = "1"\n\n[patch.crates-io]\ny = { path = "y" }\n${patch}`, `${ON_X}${unused('y', '1.0.0')}`, X,
    { config: config && parseCargoConfig([config]) })

  it('reads the config\'s patch, as cargo does, and keeps the root\'s of other names', () => {
    assert.equal(resolved(configured('', '[patch.crates-io]\nx = { path = "x" }\n')), 'x 1.0.0')
    assert.throws(() => configured(''), otherSource)
  })

  it('takes the config\'s entry before the root\'s of its name', () => {
    const strict = 'x = { path = "x", version = "=2.0.0" }\n'
    assert.throws(() => configured(strict), otherSource)
    assert.equal(resolved(configured(strict, '[patch.crates-io]\nx = { path = "x" }\n')), 'x 1.0.0')
    assert.equal(resolved(configured('', '[patch."https://github.com/rust-lang/crates.io-index"]\nx = { path = "x" }\n')), 'x 1.0.0')
  })

  it('refuses a config\'s table and the root\'s at one source by two URLs, of which cargo would take either', () => {
    assert.throws(() => configured('', '[patch."https://github.com/rust-lang/crates.io-index/"]\nx = { path = "x" }\n'),
      refusal('patches the source the config\'s [patch.https://github.com/rust-lang/crates.io-index/] does by another URL, and cargo would take either table', 'patch["crates-io"]'))
  })
})

describe('parseCargoConfig', () => {
  const patchOf = (...texts) => parseCargoConfig(texts).patch

  it('merges the configs as cargo does: tables key by key, the closer value first', () => {
    const merged = patchOf('[patch.crates-io]\nx = { path = "near" }\n', '[patch.crates-io]\nx = { path = "far", version = "1" }\ny = "2"\n')
    assert.deepEqual({ ...merged['crates-io'].x.source, version: merged['crates-io'].x.version }, { type: 'path', path: 'near', version: '1' })
    assert.equal(merged['crates-io'].y.version, '2')
  })

  it('looks into nothing but [patch]', () => {
    const config = `[alias]
b = "build"
xtask = ["run", "--package", "xtask", "--"]

[build]
target = "x86_64-unknown-linux-gnu"
rustflags = ["-C", "target-cpu=native"]

[target.'cfg(unix)']
rustflags = ["-C", "link-arg=-fuse-ld=lld"]

[registries.corp]
index = "sparse+https://corp.example.com/index/"

[env]
OPENSSL_DIR = { value = "vendor/openssl", relative = true }

[net]
git-fetch-with-cli = true

[source.crates-io]
replace-with = "vendored-sources"

[source.vendored-sources]
directory = "vendor"
`
    assert.deepEqual({ ...patchOf(config) }, {})
    assert.equal(patchOf(config, '[patch.crates-io]\nx = { path = "x" }\n')['crates-io'].x.source.path, 'x')
  })

  it('refuses a table under a value of another kind, and says which text is not TOML', () => {
    assert.throws(() => patchOf('[patch.crates-io]\nx = "1"\n', '[patch.crates-io]\nx = { path = "x" }\n'), refusal('the string "1" in one config and a table in one under it, which cargo does not merge', 'patch["crates-io"].x'))
    assert.throws(() => patchOf('', '[patch'), (error) => error instanceof TomlError && error.message.startsWith('texts[1]: '))
    assert.throws(() => parseCargoConfig('[patch]'), TypeError)
  })
})

describe('resolveCargoFeatures', () => {
  const buildOf = (graph, options) => resolveCargoFeatures(graph, { packages: ['app 0.1.0'], host: HOST, ...options })
  const graph = link()
  const build = (options) => buildOf(graph, options)
  // With this text for app's manifest.
  const linkWith = (app) => link({ change: { 'app 0.1.0': app } })
  const b1 = 'b1 = { package = "b", version = "1" }\n'
  const byTwoNames = (key, one, other) => refusal(`depends on "${key}" as both "${one}" and "${other}", which cargo refuses to build`, 'app 0.1.0')

  it('turns on what the build asks for, and what that asks for', () => {
    assert.deepEqual({ ...build() }, {
      'a 0.1.0': { normal: [], host: undefined },
      'app 0.1.0': { normal: [], host: undefined },
      [B1]: { normal: [], host: undefined },
      [B2]: { normal: ['fast'], host: undefined },
      [C]: { normal: [], host: undefined },
    })
  })

  it('leaves a weak feature waiting until something turns its dependency on', () => {
    assert.deepEqual(build({ features: ['extra'] })['a 0.1.0'].normal, ['extra'])
  })

  // A proc-macro integration test of app, which only a dev build compiles,
  // and for the host, the library and what it depends on with it.
  it('builds for the host what only a proc-macro test of it pulls there, where dev targets are built', () => {
    const tested = linkWith(`${APP}\n[[test]]\nname = "t"\nproc-macro = true\n`)
    const hosted = (dev) => {
      const result = buildOf(tested, { dev })
      return [result['app 0.1.0'].host, result[B2].host]
    }
    assert.deepEqual(hosted(false), [undefined, undefined])
    assert.deepEqual(hosted(true), [[], ['fast']])
  })

  it('takes an empty list of targets as none: the host', () => {
    const unix = linkWith(`${replaced(APP, [b1, ''])}\n[target.'cfg(unix)'.dependencies]\n${b1}`)
    const empty = buildOf(unix, { targets: [] })
    assert.deepEqual(empty, buildOf(unix))
    assert.deepEqual(empty[B1], { normal: [], host: undefined })
  })

  // b1 for unix, and b's fast for loom, which rustflags may set; on a host
  // known in part, or not at all.
  it('takes a table the platforms leave undecided as on or off, as asked', () => {
    const app = replaced(APP, [b1, ''], [', features = ["fast"] }', ' }'])
    const gated = linkWith(`${app}\n[target.'cfg(unix)'.dependencies]\n${b1}\n[target.'cfg(loom)'.dependencies]\nb = { version = "2", features = ["fast"] }\n`)
    const listed = (host, undecided) => {
      const result = buildOf(gated, { host, undecided })
      return [result[B1] !== undefined, result[B2].normal]
    }
    const unknown = { name: undefined, cfg: [], decides: [] }
    assert.deepEqual([listed(unknown, 'off'), listed(unknown, 'on')], [[false, []], [true, ['fast']]])
    const linux = { ...HOST, decides: ['unix', 'windows', 'target_os'] }
    assert.deepEqual([listed(linux, 'off'), listed(linux, 'on')], [[true, []], [true, ['fast']]])
    assert.deepEqual([listed(HOST, undefined), listed(HOST, 'on')], [[true, []], [true, []]])
  })

  it('throws a TypeError for platforms known in part with no `undecided`, or one that is not on or off', () => {
    const unknown = { name: undefined, cfg: [], decides: [] }
    assert.throws(() => build({ host: unknown }), TypeError)
    assert.throws(() => build({ targets: [{ ...HOST, name: undefined }] }), TypeError)
    assert.throws(() => build({ undecided: true }), TypeError)
    assert.throws(() => build({ host: undefined, targets: 'all', undecided: 'on' }), TypeError)
    assert.deepEqual(build({ host: undefined, targets: 'all' })['app 0.1.0'].normal, [])
  })

  it('resolves the root package under resolver 1 whether built or not, and lists only what is built', () => {
    const v1 = linkWith(replaced(APP, ['edition = "2021"', 'edition = "2015"']))
    assert.deepEqual({ ...buildOf(v1, { packages: ['a 0.1.0'], features: ['extra'] }) }, { 'a 0.1.0': { normal: ['extra'], host: undefined } })
  })

  it('refuses `dep:` after a member\'s name under resolver 1', () => {
    const v1 = link({ change: { 'app 0.1.0': replaced(APP, ['edition = "2021"', 'edition = "2015"']), 'a 0.1.0': replaced(MANIFESTS['a 0.1.0'], ['b?/fast', 'dep:b']) } })
    assert.throws(() => buildOf(v1, { packages: MEMBERS, features: ['a/dep:b'] }), refusal('"dep:b" is asked of "a 0.1.0", which has no such feature', 'features'))
  })

  it('refuses a package built that depends on one package by two names, where the build turns both on', () => {
    const twice = (spec) => linkWith(`${APP}bb = { package = "b", version = "2"${spec} }\n`)
    assert.throws(() => buildOf(twice('')), byTwoNames(B2, 'b', 'bb'))
    assert.deepEqual(buildOf(twice(', optional = true'))[B2].normal, ['fast'])
    assert.throws(() => buildOf(twice(', optional = true'), { features: ['bb'] }), byTwoNames(B2, 'b', 'bb'))
  })

  it('names a dependency not renamed by its library, as cargo names its crate', () => {
    const bee = (lib) => link({ change: { 'app 0.1.0': `${APP}bee = { package = "b", version = "2" }\n`, [B2]: `${MANIFESTS[B2]}${lib}` } })
    assert.deepEqual(buildOf(bee('\n[lib]\nname = "bee"\n'))[B2].normal, ['fast'])
    assert.throws(() => buildOf(bee('')), byTwoNames(B2, 'b', 'bee'))
  })

  // c twice, for no platform and as a Windows dev-dependency, or a
  // build-dependency: only a test built for Windows depends on it, which a
  // proc-macro's is not, or the build script.
  it('refuses two names where only a test or a build script depends on the package, and not where no test built for that platform does', () => {
    const lock = replaced(LOCK, ['dependencies = ["a", "b 1.0.0", "b 2.0.0"]', 'dependencies = ["a", "b 1.0.0", "b 2.0.0", "c"]'])
    const twice = (table, lib = '') => link({ lock, change: { 'app 0.1.0': `${APP}
[target.'cfg(any())'.dependencies]
cc = { package = "c", version = "1" }

[${table}]
cd = { package = "c", version = "1" }
${lib}` } })
    const windows = { targets: [{ name: 'x86_64-pc-windows-msvc', cfg: ['windows', 'target_os="windows"'] }] }
    const lib = twice("target.'cfg(windows)'.dev-dependencies")
    assert.deepEqual(buildOf(lib, windows)['app 0.1.0'].normal, [])
    assert.throws(() => buildOf(lib, { ...windows, dev: true }), byTwoNames(C, 'cd', 'cc'))
    const macro = twice("target.'cfg(windows)'.dev-dependencies", '\n[lib]\nproc-macro = true\n')
    assert.deepEqual(buildOf(macro, { ...windows, dev: true })['app 0.1.0'].host, [])
    assert.throws(() => buildOf(twice('build-dependencies')), byTwoNames(C, 'cd', 'cc'))
  })

  const refused = [
    ['a feature no package selected has', { features: ['nope'] }, 'no package selected has "nope"', 'features'],
    ['dep: on the command line', { features: ['dep:b'] }, '"dep:b": `dep:` is not taken on the command line', 'features'],
    ['two slashes', { features: ['b/x/y'] }, '"b/x/y" has more than one "/"', 'features'],
    ['a package that is not a member', { packages: [C] }, `"${C}" is not a member of the workspace`, 'packages'],
    ['a feature that turns on what the lockfile lacks', { features: ['b/slow'] }, 'the build turns on "d", which the lockfile does not resolve to one package, and cargo would anew', B2],
  ]
  for (const [title, options, message, where] of refused) {
    it(`refuses ${title}`, () => assert.throws(() => build(options), refusal(message, where)))
  }
})
