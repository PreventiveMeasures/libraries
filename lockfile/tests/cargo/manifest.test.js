import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parseCargoManifest } from '../../cargo.js'
import { inTime, outcome, refusal, replaced } from '../helpers.js'
import { random } from '../random.js'

// A workspace root with a package of its own, and a member that inherits
// from it, with a dependency of every source and kind; then one edit at a
// time, each of which is refused with a message that says where and why.

const ROOT = `[package]
name = "app"
version = "0.1.0"
edition = "2021"

[workspace]
members = ["crates/*"]
exclude = ["crates/old"]

[workspace.package]
version = "0.2.0"
edition = "2024"
license = "MIT"

[workspace.dependencies]
serde = { version = "1", default-features = false, features = ["alloc"] }
log = "0.4"

[features]
default = ["std"]
std = ["serde/std", "memchr?/std"]
json = ["dep:serde_json"]

[dependencies]
serde = { workspace = true, features = ["derive"] }
serde_json = { version = "1", optional = true }
memchr = { version = "2", optional = true }
itoa04 = { package = "itoa", version = "0.4" }
regex = { git = "https://github.com/rust-lang/regex", tag = "1.0.0" }
lib = { path = "crates/lib", version = "0.2" }
private = { version = "1", registry = "corp" }

[target.'cfg(unix)'.dependencies]
libc = "0.2"

[build-dependencies]
cc = "1"

[dev-dependencies]
log = { workspace = true }

[lib]
proc-macro = true

[patch.crates-io]
serde = { git = "https://github.com/serde-rs/serde", branch = "master" }

[profile.release]
lto = true
`

const MEMBER = `[package]
name = "lib"
version.workspace = true
edition.workspace = true
license.workspace = true

[dependencies]
serde = { workspace = true, optional = true, default-features = true }
log = { workspace = true, features = ["std"] }
`

const edit = (from, to) => replaced(ROOT, [from, to])
// ROOT with more in [package]; with another value for cc, a build-dependency,
// or for json, a feature; and with a line in place of the dependency for unix.
const inPackage = (lines) => edit('edition = "2021"', `edition = "2021"\n${lines}`)
const withCc = (value) => edit('cc = "1"', `cc = ${value}`)
const withJson = (value) => edit('json = ["dep:serde_json"]', `json = ${value}`)
const forUnix = (line) => edit('libc = "0.2"', line)

const anotherSource = (name) => `"${name}" is given another source elsewhere, which cargo refuses`

describe('parseCargoManifest', () => {
  const root = parseCargoManifest(ROOT)

  it('reads a package: name, version, edition, proc-macro', () => {
    const { name, version, edition, resolver, procMacro, procMacroTarget } = root.package
    assert.deepEqual({ name, version, edition, resolver, procMacro, procMacroTarget }, { name: 'app', version: '0.1.0', edition: '2021', resolver: undefined, procMacro: true, procMacroTarget: true })
  })

  it('reads the feature map, an implicit feature for an optional dependency among it', () => {
    assert.deepEqual({ ...root.package.features }, { default: ['std'], std: ['serde/std', 'memchr?/std'], json: ['dep:serde_json'], memchr: ['dep:memchr'] })
  })

  it('reads each dependency, with its source, kind and platform', () => {
    const deps = Object.fromEntries(root.package.dependencies.map((dep) => [`${dep.kind} ${dep.name}`, dep]))
    assert.deepEqual(Object.keys(deps), [
      'normal serde', 'normal serde_json', 'normal memchr', 'normal itoa04', 'normal regex', 'normal lib', 'normal private', 'dev log', 'build cc', 'normal libc',
    ])
    assert.deepEqual(deps['normal serde'], {
      name: 'serde', kind: 'normal', target: undefined, package: 'serde', version: '1', optional: false, defaultFeatures: false,
      features: ['alloc', 'derive'], source: { type: 'registry', registry: undefined, index: undefined }, inherited: true,
    })
    assert.equal(deps['normal itoa04'].package, 'itoa')
    assert.deepEqual(deps['normal regex'].source, { type: 'git', url: 'https://github.com/rust-lang/regex', branch: undefined, tag: '1.0.0', rev: undefined })
    assert.deepEqual(deps['normal lib'].source, { type: 'path', path: 'crates/lib' })
    assert.deepEqual(deps['normal private'].source, { type: 'registry', registry: 'corp', index: undefined })
    assert.equal(deps['normal libc'].target, "cfg(unix)")
  })

  it('takes a dependency from git where it names a registry too', () => {
    assert.equal(parseCargoManifest(edit('tag = "1.0.0"', 'tag = "1.0.0", registry = "corp"')).package.dependencies[4].source.type, 'git')
  })

  it('reads [workspace] and [patch]', () => {
    assert.deepEqual(root.workspace.members, ['crates/*'])
    assert.equal(root.workspace.dependencies.log.version, '0.4')
    assert.equal(root.patch['crates-io'].serde.source.branch, 'master')
  })

  it('inherits fields and dependencies from the root', () => {
    const member = parseCargoManifest(MEMBER, root)
    assert.equal(member.package.version, '0.2.0')
    assert.equal(member.package.edition, '2024')
    const [serde, log] = member.package.dependencies
    assert.deepEqual([serde.optional, serde.defaultFeatures, serde.features], [true, true, ['alloc']])
    assert.deepEqual(log.features, ['std'])
    assert.deepEqual({ ...member.package.features }, { serde: ['dep:serde'] })
  })

  it('turns the default features of an inherited dependency off in the 2024 edition alone', () => {
    const inherits = (key, edition = 'edition.workspace = true') => parseCargoManifest(replaced(MEMBER, ['features = ["std"]', `${key} = false`], ['edition.workspace = true', edition]), root).package.dependencies[1].defaultFeatures
    assert.deepEqual([inherits('default-features'), inherits('default_features'), inherits('default-features', 'edition = "2021"')], [false, false, true])
  })

  it('reads a virtual manifest', () => {
    const virtual = parseCargoManifest('[workspace]\nmembers = ["a"]\nresolver = "2"\n')
    assert.deepEqual([virtual.package, virtual.workspace.resolver], [undefined, 2])
  })

  it('reads each [package] key of a type cargo takes', () => {
    const keys = 'build = "build.rs"\nlinks = "z"\nreadme = false\npublish = ["crates-io"]\nrust-version = "1.70"\nautolib = true\nmetadata = { any = [1] }'
    assert.equal(parseCargoManifest(inPackage(keys)).package.links, 'z')
    for (const version of ['1.56', '1.85.0', ' 1.70 ']) parseCargoManifest(inPackage(`rust-version = "${version}"`))
  })

  it('reads a package with no version as 0.0.0', () => {
    assert.equal(parseCargoManifest('[package]\nname = "a"\npublish = false\n').package.version, '0.0.0')
  })

  it('trims the version of [package], as cargo does', () => {
    assert.equal(parseCargoManifest(edit('version = "0.1.0"', 'version = " 0.1.0 "')).package.version, '0.1.0')
  })

  // Cargo looks for a README beside the root, which only a filesystem has.
  it('inherits a readme the root gives no path of', () => {
    assert.equal(parseCargoManifest(replaced(MEMBER, ['license.workspace = true', 'readme.workspace = true']), root).package.name, 'lib')
  })

  // lib at crates/lib, and again for unix: by other words, or by a path that
  // climbs out of the directory, which may lead back into it; by `\`, as on
  // Windows, or from a drive or a server's share there.
  it('takes a path that leads to the same place, or may, as the same source', () => {
    const takesBoth = (text) => assert.equal(parseCargoManifest(text).package.dependencies.filter((dep) => dep.name === 'lib').length, 2)
    const windows = ['crates\\\\lib', '.\\\\crates/x\\\\..\\\\lib\\\\', 'C:\\\\root\\\\crates\\\\lib', '\\\\\\\\server\\\\share\\\\crates\\\\lib']
    for (const path of ['./crates//lib/', 'crates/x/../lib', '../root/crates/lib', '/root/crates/lib', ...windows]) takesBoth(forUnix(`lib = { path = "${path}", version = "0.2" }`))
    // `..` stops at `/`: from /app, both are /lib.
    takesBoth(replaced(ROOT, ['path = "crates/lib"', 'path = "../lib"'], ['libc = "0.2"', 'lib = { path = "../../lib", version = "0.2" }']))
    // A drive's letter in either case.
    takesBoth(replaced(ROOT, ['path = "crates/lib"', 'path = "C:/root/lib"'], ['libc = "0.2"', 'lib = { path = "c:\\\\root\\\\lib", version = "0.2" }']))
  })

  // util at crates/util of the root, inherited by crates/m, and again for
  // unix from crates/m.
  it('reads an inherited path from the workspace root', () => {
    const utilRoot = parseCargoManifest('[workspace]\nmembers = ["crates/*"]\n\n[workspace.dependencies]\nutil = { path = "crates/util" }\n')
    const member = (path) => `[package]\nname = "m"\nversion = "0.1.0"\n\n[dependencies]\nutil = { workspace = true }\n\n[target.'cfg(unix)'.dependencies]\nutil = { path = "${path}" }\n`
    assert.equal(parseCargoManifest(member('../util'), utilRoot).package.dependencies.length, 2)
    assert.throws(() => parseCargoManifest(member('../other'), utilRoot), refusal(anotherSource('util'), 'target["cfg(unix)"].dependencies.util'))
  })

  // Cargo builds the library for the host by the flag where both are given,
  // and by the crate type alone only where the flag is not.
  it('reads a proc-macro by the flag before the crate type', () => {
    const lib = (text) => parseCargoManifest(`[package]\nname = "m"\nversion = "0.1.0"\n\n[lib]\n${text}\n`).package.procMacro
    assert.deepEqual(['proc-macro = false\ncrate-type = ["proc-macro"]', 'proc-macro = true\ncrate-type = ["lib"]', 'crate-type = ["proc-macro"]', 'crate-type = ["lib"]'].map(lib), [false, true, true, false])
  })

  it('names the library after the package, `-` read as `_`, or as [lib] does', () => {
    const lib = (text) => parseCargoManifest(`[package]\nname = "my-pkg"\nversion = "0.1.0"\n${text}`).package.lib
    assert.deepEqual([lib(''), lib('\n[lib]\nproc-macro = true\n')], [{ name: 'my_pkg', path: undefined }, { name: 'my_pkg', path: undefined }])
    assert.deepEqual(lib('\n[lib]\nname = "core"\npath = "src/core.rs"\n'), { name: 'core', path: 'src/core.rs' })
    assert.deepEqual(root.package.lib, { name: 'app', path: undefined })
  })

  // `build = true` is build.rs, as cargo reads it; with none given, whether
  // there is one only a filesystem says.
  it('reads the build script\'s path, if any is given', () => {
    const build = (text) => parseCargoManifest(inPackage(text)).package.build
    assert.deepEqual(['', 'build = true', 'build = false', 'build = "src/build.rs"', 'build = "scripts/"'].map(build), [undefined, 'build.rs', false, 'src/build.rs', 'scripts/'])
    // From a drive's directory, or a share's, on Windows.
    assert.deepEqual(["build = 'C:build.rs'", "build = 'scripts\\build.rs'", "build = '//server/share/build.rs'"].map(build), ['C:build.rs', 'scripts\\build.rs', '//server/share/build.rs'])
    // A verbatim share's file, and a server with no share, which Windows
    // reads as a root and a name.
    assert.deepEqual(["build = '\\\\?\\UNC\\server\\share\\build.rs'", "build = '\\\\server'"].map(build), ['\\\\?\\UNC\\server\\share\\build.rs', '\\\\server'])
  })

  it('throws a TypeError for a root that is not one', () => {
    assert.throws(() => parseCargoManifest(MEMBER, parseCargoManifest('[package]\nname = "a"\n')), TypeError)
  })

  const refused = [
    ['cargo-features', `cargo-features = ["edition2027"]\n${ROOT}`, 'cargo-features, which only a nightly cargo reads, is not supported', '["cargo-features"]'],
    ['[replace]', `${ROOT}\n[replace]\n"foo:0.1.0" = { path = "x" }\n`, '[replace] is not supported', 'replace'],
    ['a key cargo does not know', `${ROOT}\n[extra]\n`, 'unsupported key "extra"'],
    ['a package key cargo does not know', inPackage('author = "x"'), 'unsupported key "author"', 'package'],
    ['a nightly package key', inPackage('forced-target = "x"'), 'a per-package target, which only a nightly cargo reads, is not supported', 'package["forced-target"]'],
    ['an edition that is not one', edit('edition = "2021"', 'edition = "2027"'), '"2027" is not an edition: expected one of 2015, 2018, 2021, 2024', 'package.edition'],
    ['a resolver that is not one', edit('members = ["crates/*"]', 'members = ["crates/*"]\nresolver = "4"'), '"4" is not a resolver: expected "1", "2" or "3"', 'workspace.resolver'],
    ['a resolver in [package] and [workspace]', replaced(ROOT, ['members = ["crates/*"]', 'members = ["crates/*"]\nresolver = "2"'], ['edition = "2021"', 'edition = "2021"\nresolver = "2"']), '`resolver` is given in [workspace] too', 'package.resolver'],
    ['a root that names another root', inPackage('workspace = ".."'), 'a workspace root names no other root', 'package.workspace'],
    ['[project] beside [package]', `${ROOT}\n[project]\nname = "b"\n`, '[project] beside [package]', 'project'],
    ['an underscore key in the 2024 edition', replaced(ROOT, ['[build-dependencies]', '[build_dependencies]'], ['edition = "2021"', 'edition = "2024"']), 'not supported in the 2024 edition: use "build-dependencies"', 'build_dependencies'],
    ['an underscore key beside its dashed one', `${ROOT}\n[dev_dependencies]\nx = "1"\n`, 'given beside "dev-dependencies"', 'dev_dependencies'],
    ['a dependency with no source', withCc('{ features = ["x"] }'), 'names no version, path or git repository', '["build-dependencies"].cc'],
    ['git and path both', edit('tag = "1.0.0"', 'tag = "1.0.0", path = "x"'), 'ambiguous: only one of `git` or `path` is taken', 'dependencies.regex'],
    ['a registry by name and by index', withCc('{ version = "1", registry = "corp", registry-index = "https://corp.example/index" }'), 'ambiguous: only one of `registry` or `registry-index` is taken', '["build-dependencies"].cc'],
    ['a tag and a branch both', edit('tag = "1.0.0"', 'tag = "1.0.0", branch = "main"'), 'ambiguous: only one of `branch`, `tag` or `rev` is taken', 'dependencies.regex'],
    ['a branch without git', withCc('{ version = "1", branch = "main" }'), '`branch` is only for a git dependency', '["build-dependencies"].cc.branch'],
    ['a git URL with a fragment', edit('regex", tag', 'regex#abc", tag'), '"https://github.com/rust-lang/regex#abc" has a query or a fragment, which cargo drops or misreads', 'dependencies.regex.git'],
    ['a git URL git reads an option in', edit('https://github.com/rust-lang/regex"', 'ssh://-oProxyCommand=x/regex"'), '"ssh://-oProxyCommand=x/regex" has a "-" where git or ssh would read an option', 'dependencies.regex.git'],
    ['a version requirement cargo refuses', withCc('">=1 <2"'), '">=1 <2" is not a version requirement', '["build-dependencies"].cc'],
    ['a dependency key it does not know', withCc('{ version = "1", vesion = "2" }'), 'unsupported key "vesion"', '["build-dependencies"].cc'],
    ['an artifact dependency', withCc('{ version = "1", artifact = "bin" }'), 'an artifact dependency, which only a nightly cargo reads, is not supported', '["build-dependencies"].cc.artifact'],
    ['a git URL with no path, which cargo cannot resolve against', withCc('{ git = "mailto:x" }'), '"mailto:x" is a URL with no path, which cargo refuses', '["build-dependencies"].cc.git'],
    ['a path base', withCc('{ path = "cc", base = "b" }'), 'a path base, which only a nightly cargo reads, is not supported', '["build-dependencies"].cc.base'],
    ['a feature naming another package', withCc('{ version = "1", features = ["x/y"] }'), '"x/y": a dependency\'s feature cannot name another\'s', '["build-dependencies"].cc.features[0]'],
    ['a dependency feature with dep:', withCc('{ version = "1", features = ["dep:y"] }'), '"dep:y": a dependency\'s feature cannot be `dep:`', '["build-dependencies"].cc.features[0]'],
    ['an optional dev-dependency', edit('log = { workspace = true }', 'log = { workspace = true, optional = true }'), 'a dev-dependency cannot be optional', '["dev-dependencies"].log'],
    ['two sources for one name', forUnix('itoa04 = { package = "itoa", git = "https://example.com/itoa" }'), anotherSource('itoa04'), 'target["cfg(unix)"].dependencies.itoa04'],
    ['links with no build script', inPackage('links = "z"\nbuild = false'), 'links to "z" with no build script, which cargo refuses', 'package.links'],
    ['links with a build of another type', inPackage('links = "z"\nbuild = 1'), 'expected true, false or a path, found the integer 1', 'package.build'],
    ['several build scripts', inPackage('build = ["a.rs", "b.rs"]'), 'several build scripts, which only a nightly cargo reads, is not supported', 'package.build'],
    ['a library named with a "-"', edit('proc-macro = true', 'name = "a-b"'), '"a-b": a library\'s name cannot have a "-", which cargo refuses', 'lib.name'],
    ['a library named by blanks', edit('proc-macro = true', 'name = " \\t"'), 'a library\'s name cannot be empty, which cargo refuses', 'lib.name'],
    ['a library\'s name of another type', edit('proc-macro = true', 'name = 1'), 'expected a string, found the integer 1', 'lib.name'],
    ['a library\'s path of another type', edit('proc-macro = true', 'path = ["src/lib.rs"]'), 'expected a string, found an array', 'lib.path'],
    ['a package key of another type', inPackage('autolib = "yes"'), 'expected true or false, found the string "yes"', 'package.autolib'],
    ['publish of another type', inPackage('publish = "crates-io"'), 'expected true, false or registry names, found the string "crates-io"', 'package.publish'],
    ['a rust-version cargo refuses', inPackage('rust-version = "1.70.0-beta"'), '"1.70.0-beta" is not a Rust version', 'package["rust-version"]'],
    ['a rust-version the edition rules out', inPackage('rust-version = "1.50"'), 'rust-version "1.50" is incompatible with 1.56.0, which the 2021 edition requires', 'package["rust-version"]'],
    ['an inherited edition the rust-version rules out', replaced(MEMBER, ['license.workspace = true', 'license.workspace = true\nrust-version = "1.80"']), 'rust-version "1.80" is incompatible with 1.85.0, which the 2024 edition requires', 'package["rust-version"]', root],
    ['a [workspace.package] key of another type', edit('license = "MIT"', 'license = "MIT"\nreadme = 1'), 'expected true, false or a path, found the integer 1', 'workspace.package.readme'],
    ['badges of another type', edit('license = "MIT"', 'license = "MIT"\nbadges = { maintenance = { status = 1 } }'), 'expected a string, found the integer 1', 'workspace.package.badges.maintenance.status'],
    ['two paths for one name', forUnix('lib = { path = "crates/other", version = "0.2" }'), anotherSource('lib'), 'target["cfg(unix)"].dependencies.lib'],
    ['a path by `\\` that leads elsewhere', forUnix('lib = { path = "crates\\\\other", version = "0.2" }'), anotherSource('lib'), 'target["cfg(unix)"].dependencies.lib'],
    ['paths from two drives', replaced(ROOT, ['path = "crates/lib"', 'path = "C:/root/lib"'], ['libc = "0.2"', 'lib = { path = "D:/root/lib", version = "0.2" }']), anotherSource('lib'), 'target["cfg(unix)"].dependencies.lib'],
    ['a path from a server that leads elsewhere', forUnix('lib = { path = "//server/share/other", version = "0.2" }'), anotherSource('lib'), 'target["cfg(unix)"].dependencies.lib'],
    ['a path that climbs out and cannot come back to the other', forUnix('lib = { path = "../crates/other", version = "0.2" }'), anotherSource('lib'), 'target["cfg(unix)"].dependencies.lib'],
    ['a platform that is neither', edit("[target.'cfg(unix)'.dependencies]", "[target.'cfg(unix'.dependencies]"), '"cfg(unix" is neither a target\'s name nor a cfg(…) cargo reads', 'target["cfg(unix"]'],
    ['a cfg expression cargo refuses', edit("[target.'cfg(unix)'.dependencies]", "[target.'cfg(not(a, b))'.dependencies]"), '"cfg(not(a, b))" is neither a target\'s name nor a cfg(…) cargo reads', 'target["cfg(not(a, b))"]'],
    ['inheriting with no root given', MEMBER, 'inherits from a workspace, and no workspace root is given', 'package.edition'],
    ['inheriting what the root does not have', replaced(MEMBER, ['license.workspace = true', 'homepage.workspace = true']), 'workspace.package.homepage is not given', 'package.homepage', root],
    ['inheriting `readme = false`', '[package]\nname = "a"\nreadme.workspace = true\n\n[workspace.package]\nreadme = false\n', 'workspace.package.readme is false, which cargo refuses to inherit', 'package.readme'],
    ['inheriting `default_features` in the 2024 edition', MEMBER, '[workspace.dependencies] gives it `default_features`, not supported in the 2024 edition: use "default-features"', 'dependencies.serde', parseCargoManifest(edit('default-features', 'default_features'))],
    ['inheriting a dependency the root does not have', replaced(MEMBER, ['log = {', 'rand = {']), '"rand" is not in [workspace.dependencies]', 'dependencies.rand', root],
    ['an inherited dependency with a version', replaced(MEMBER, ['features = ["std"] }', 'version = "1" }']), 'unsupported key "version"', 'dependencies.log', root],
    ['`workspace = false`', replaced(MEMBER, ['log = { workspace = true, features = ["std"] }', 'log = { workspace = false }']), 'expected true, found the boolean false', 'dependencies.log.workspace', root],
    ['an optional workspace dependency', edit('log = "0.4"', 'log = { version = "0.4", optional = true }'), 'a workspace dependency cannot be optional', 'workspace.dependencies.log'],
    ['a feature naming nothing', withJson('["dep:serde_json", "yaml"]'), '"yaml" is neither a feature nor a dependency', 'features.json'],
    ['a feature naming a required dependency', withJson('["dep:serde_json", "regex"]'), '"regex" is a dependency, but not an optional one', 'features.json'],
    ['a feature naming a hidden optional dependency', withJson('["dep:serde_json", "serde_json"]'), '"serde_json" is an optional dependency with no feature of its name: use "dep:serde_json"', 'features.json'],
    ['dep: of a required dependency', withJson('["dep:serde_json", "dep:regex"]'), '"dep:regex" names "regex", which is not an optional dependency', 'features.json'],
    ['? on a required dependency', withJson('["dep:serde_json", "regex?/std"]'), '"regex?/std" names "regex", which is not an optional dependency', 'features.json'],
    ['dep: with /', withJson('["dep:serde_json/std"]'), '"dep:serde_json/std" has both "dep:" and "/"', 'features.json'],
    ['two slashes', withJson('["dep:serde_json", "serde/a/b"]'), '"serde/a/b" has more than one "/"', 'features.json'],
    ['a feature name cargo refuses', edit('json = ["dep:serde_json"]', 'json = ["dep:serde_json"]\n"a b" = []'), '"a b" is not a feature name', 'features["a b"]'],
    ['an optional dependency in no feature', edit('json = ["dep:serde_json"]', 'serde_json = []'), 'optional dependency "serde_json" is in no feature: add "dep:serde_json" to one', 'features'],
    ['a proc-macro crate type beside another', edit('proc-macro = true', 'crate-type = ["proc-macro", "rlib"]'), 'a proc-macro crate type is taken alone', 'lib["crate-type"]'],
    ['a [workspace.package] version with a space before it', edit('version = "0.2.0"', 'version = " 0.2.0"'), '" 0.2.0" is not a version', 'workspace.package.version'],
    ['publish = true without a version', '[package]\nname = "a"\npublish = true\n', '`publish` needs a `version`', 'package.publish'],
    ['a virtual manifest with dependencies', '[workspace]\n\n[dependencies]\na = "1"\n', 'a virtual manifest has no package for it', 'dependencies'],
    ['a manifest with neither package nor workspace', '[dependencies]\na = "1"\n', 'neither [package] nor [workspace]'],
    ['a root read as another\'s member', ROOT, 'a workspace root inherits from its own [workspace], not another', 'workspace', root],
  ]
  for (const [title, text, message, where, workspace] of refused) {
    it(`refuses ${title}`, () => assert.throws(() => parseCargoManifest(text, workspace), refusal(message, where)))
  }

  const noFile = {
    'that is no file': '.',
    'with an empty path': '',
    'that is a directory up': 'scripts/..',
    'that is a directory up on Windows': 'scripts\\..',
    'that is a drive\'s root': 'C:/',
    'that is a drive': 'c:',
    'that is a share': '\\\\server\\share\\',
    'that is a verbatim share': '\\\\?\\UNC\\server\\share\\',
    'that is `.` after a verbatim prefix': '\\\\?\\C:\\scripts\\.',
    'that is a device': '//./COM1',
  }
  for (const [title, path] of Object.entries(noFile)) {
    it(`refuses a build script ${title}`, () => {
      assert.throws(() => parseCargoManifest(inPackage(`build = '${path}'`)), refusal(`${JSON.stringify(path)} names no file, which cargo crashes on`, 'package.build'))
    })
  }
})

describe('one dependency name given for many targets', () => {
  const at = (index) => `target.t${index}.dependencies.q`
  const given = (values) => `[package]\nname = "p"\nversion = "0.1.0"\n${values.map((value, index) => `\n[target.t${index}.dependencies]\nq = ${value}\n`).join('')}`
  const path = (text) => `{ path = '${text}' }`
  const refuses = (values, message, index, root) => assert.throws(() => parseCargoManifest(given(values), root), refusal(message, at(index)))

  // `a` may be either of the others, from a directory `x` or `y`, by `/` or,
  // on Windows, by `\`; the two are not one.
  it('refuses a path that differs from any before it, and not from the first alone', () => {
    for (const paths of [['a', '../x/a', '../y/a'], ['../x/a', 'a', '../y/a'], ['../x/a', 'a', 'a', '..\\x\\a', '../y/a'], ['a', '..\\x\\a', '..\\y\\a']]) {
      assert.equal(parseCargoManifest(given(paths.slice(0, -1).map(path))).package.dependencies.length, paths.length - 1)
      refuses(paths.map(path), anotherSource('q'), paths.length - 1)
    }
    const root = parseCargoManifest("[workspace]\n\n[workspace.dependencies]\nq = { path = 'a' }\n")
    refuses([path('../x/a'), '{ workspace = true }', '{ workspace = true }', path('../y/b')], anotherSource('q'), 3, root)
  })

  it('refuses a path beside a source of another kind, whatever is between', () => {
    refuses([path('C:q'), path('C:r'), '"1"'], anotherSource('q'), 2)
    refuses(['"1"', '"2"', path('q')], anotherSource('q'), 2)
    refuses(['"1"', '{ version = "1", registry = "crates-io" }', '{ version = "1", registry = "corp" }'], anotherSource('q'), 2)
  })

  it('refuses the first that is wrong, by its source or otherwise', () => {
    const wrong = '"!" is not a version requirement'
    refuses(['"1"', path('q'), '"!"'], anotherSource('q'), 1)
    refuses(['"1"', '"!"', path('q')], wrong, 1)
  })

  it('takes or refuses a list of paths as it does each two of them', () => {
    const { next, pick } = random(1)
    const some = (count, make) => Array.from({ length: 1 + Math.floor(next() * count) }, make)
    const make = () => `${pick(['', '', '', '/', '\\', 'C:/', 'D:\\', 'C:', '//s/t/', '../', '../../'])}${some(3, () => pick(['..', '..', 'x', 'y', '.', 'x\\..', '..\\..'])).join(pick(['/', '\\']))}${pick(['', '/a', '\\a'])}`
    const refusals = new Map()
    const differs = (a, b) => {
      const text = given([path(a), path(b)])
      if (!refusals.has(text)) refusals.set(text, outcome(parseCargoManifest, text).refusal !== undefined)
      return refusals.get(text)
    }
    const counts = { taken: 0, refused: 0 }
    for (let round = 0; round < 4000; round++) {
      const pool = some(4, make)
      const paths = [...some(8, () => pick(pool)), pick(pool)]
      const index = paths.findIndex((b, end) => paths.slice(0, end).some((a) => differs(a, b)))
      const { refusal: message } = outcome(parseCargoManifest, given(paths.map(path)))
      assert.equal(message, index === -1 ? undefined : `${at(index)}: ${anotherSource('q')}`, JSON.stringify(paths))
      counts[index === -1 ? 'taken' : 'refused']++
    }
    assert.ok(counts.taken > 1000 && counts.refused > 1000, JSON.stringify(counts))
  })

  // `index` in names between which a `/` or a `\` is a bit of it: as many
  // paths, all one on Windows.
  const bits = (index) => Array.from({ length: 15 }, (_, bit) => `d${(index >> bit) & 1 ? '/' : '\\'}`).join('')
  const many = {
    'one version': () => '"1"',
    'one git repository': () => '{ git = "https://example.com/q" }',
    'one path': () => path('../q'),
    'paths from a drive\'s own directory': (index) => path(`C:q${index}`),
    'paths that are one on Windows alone': (index) => path(`${bits(index)}q`),
    'paths that are one but on Windows': (index) => path(`x\\..\\y${index}\\z/../a`),
    'paths of both': (index) => path(index % 2 === 0 ? `../x${index}\\..\\..\\y/a` : `x\\..\\..\\..\\y${index}\\z/../a`),
  }
  for (const [name, value] of Object.entries(many)) {
    it(`reads ${name}, in time linear in how many`, () => {
      const text = given(Array.from({ length: 20000 }, (_, index) => value(index)))
      assert.equal(inTime(2000, () => parseCargoManifest(text)).package.dependencies.length, 20000)
    })
  }

  it('reads an inherited path once, however long', () => {
    const root = parseCargoManifest(`[workspace]\n\n[workspace.dependencies]\nq = { path = "${'../x/'.repeat(20000)}" }\n`)
    const text = given(Array.from({ length: 5000 }, () => '{ workspace = true }'))
    assert.equal(inTime(2000, () => parseCargoManifest(text, root)).package.dependencies.length, 5000)
  })
})
