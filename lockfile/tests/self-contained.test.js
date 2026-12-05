import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { sep } from 'node:path'
import { describe, it } from 'node:test'

// `lockfile/` is a package of its own, and the point of it is that it can
// be dropped into anything: nothing in it may reach outside itself but for
// the one dependency package.json declares, @exodus/bytes, and nothing in
// it may assume a filesystem, a terminal, a locale or a host of any kind.
// A reader of untrusted files, its YAML and TOML parsers among them, has
// one more reason than most to keep its dependencies few — and no node:
// builtins, which it does not need.
//
// Enforced here rather than left to review because a single `../`, or one
// more dependency, is all it takes to undo, and it reads as harmless in a
// diff.
const PKG_DIR = new URL('../', import.meta.url)
const SRC_DIR = new URL('src/', PKG_DIR)

const sourced = (name) => name.endsWith('.js') || name.endsWith('.d.ts')

// The front doors plus the modules behind them. `tests/` and `scripts/` are
// left out: neither ships, and each may reach for whatever drives it.
const files = [
  new URL('bundler.js', PKG_DIR),
  new URL('bundler.d.ts', PKG_DIR),
  new URL('cargo.js', PKG_DIR),
  new URL('cargo.d.ts', PKG_DIR),
  new URL('cocoapods.js', PKG_DIR),
  new URL('cocoapods.d.ts', PKG_DIR),
  new URL('composer.js', PKG_DIR),
  new URL('composer.d.ts', PKG_DIR),
  new URL('composer-semver.js', PKG_DIR),
  new URL('composer-semver.d.ts', PKG_DIR),
  new URL('foundry.js', PKG_DIR),
  new URL('foundry.d.ts', PKG_DIR),
  new URL('npm.js', PKG_DIR),
  new URL('npm.d.ts', PKG_DIR),
  new URL('pnpm.js', PKG_DIR),
  new URL('pnpm.d.ts', PKG_DIR),
  new URL('poetry.js', PKG_DIR),
  new URL('poetry.d.ts', PKG_DIR),
  new URL('pep440.js', PKG_DIR),
  new URL('pep440.d.ts', PKG_DIR),
  new URL('pylock.js', PKG_DIR),
  new URL('pylock.d.ts', PKG_DIR),
  new URL('rust-semver.js', PKG_DIR),
  new URL('rust-semver.d.ts', PKG_DIR),
  new URL('soldeer.js', PKG_DIR),
  new URL('soldeer.d.ts', PKG_DIR),
  new URL('swiftpm.js', PKG_DIR),
  new URL('swiftpm.d.ts', PKG_DIR),
  new URL('toml.js', PKG_DIR),
  new URL('toml.d.ts', PKG_DIR),
  new URL('uv.js', PKG_DIR),
  new URL('uv.d.ts', PKG_DIR),
  new URL('yaml.js', PKG_DIR),
  new URL('yaml.d.ts', PKG_DIR),
  new URL('yarn1.js', PKG_DIR),
  new URL('yarn1.d.ts', PKG_DIR),
  new URL('yarn4.js', PKG_DIR),
  new URL('yarn4.d.ts', PKG_DIR),
  ...readdirSync(SRC_DIR, { recursive: true })
    .map((name) => name.split(sep).join('/'))
    .filter(sourced)
    .map((name) => new URL(name, SRC_DIR)),
]

const manifest = JSON.parse(readFileSync(new URL('package.json', PKG_DIR), 'utf8'))

// The license texts ship beside the modules. They are named in `files`
// because npm, unlike pnpm, packs a LICENSE-MIT only when `files` says so.
const LICENSES = new Set(['LICENSE-APACHE', 'LICENSE-MIT'])

// Every way a module specifier can be written: static import/export-from,
// dynamic import(), and CJS require(), only where called, as a field named
// `require` in quotes is not a module. A template literal is read only after
// `import(` or `require(`, because prose quotes a module name in backticks.
const SPECIFIER_RE = /(?:\bfrom|\bimport|\brequire(?=\s*\())\s*\(?\s*(?<quote>['"])(?<spec>[^'"\n]+)\k<quote>/gu
const TEMPLATE_RE = /(?:\bimport|\brequire)\s*\(\s*`(?<spec>[^`$\n]+)`/gu

const specifiersOf = (source) => [SPECIFIER_RE, TEMPLATE_RE].flatMap((re) => [...source.matchAll(re)].map((m) => m.groups.spec))

describe('lockfile/ ships every module it has', () => {
  const shipped = new Set(manifest.files)

  it('lists a plausible set of files', () => {
    assert.ok(shipped.size >= 10, `expected a files allowlist, found ${shipped.size}`)
  })

  for (const file of files) {
    const name = file.href.slice(PKG_DIR.href.length)
    it(`files includes ${name}`, () => {
      assert.ok(shipped.has(name), `${name} is in the package but not in package.json files`)
    })
  }

  for (const name of LICENSES) {
    it(`files includes ${name}`, () => {
      assert.ok(shipped.has(name), `${name} is not in package.json files, so npm would publish without it`)
      assert.ok(existsSync(new URL(name, PKG_DIR)), `${name} is in package.json files but not in the package`)
    })
  }

  for (const name of shipped.difference(LICENSES)) {
    it(`${name} is a module it has`, () => {
      assert.ok(files.some((file) => file.href === new URL(name, PKG_DIR).href), `${name} is in package.json files but not in the package`)
    })
  }

  for (const [subpath, target] of Object.entries(manifest.exports)) {
    it(`the ${subpath} entry point is shipped`, () => {
      for (const path of Object.values(target)) {
        assert.ok(shipped.has(path.replace('./', '')), `${subpath} resolves to ${path}, which is not in package.json files`)
      }
    })
  }
})

describe('lockfile/ imports nothing from outside but @exodus/bytes', () => {
  it('has files to check', () => {
    assert.ok(files.length >= 10, `expected the lockfile/ modules, found ${files.length}`)
  })

  it('declares @exodus/bytes alone', () => {
    assert.deepEqual(Object.keys(manifest.dependencies ?? {}), ['@exodus/bytes'])
    assert.equal(manifest.peerDependencies, undefined)
  })

  // The usage examples in the .d.ts files import the package by its own name.
  const declared = new Set([manifest.name, ...Object.keys(manifest.dependencies ?? {})])
  const packageOf = (spec) => spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/')

  for (const file of files) {
    const name = file.href.slice(PKG_DIR.href.length)
    it(`${name} imports only within lockfile/ and what it declares`, () => {
      for (const spec of specifiersOf(readFileSync(file, 'utf8'))) {
        if (spec.startsWith('.')) assert.ok(new URL(spec, file).href.startsWith(PKG_DIR.href), `${name} imports ${spec}, which is outside lockfile/`)
        else assert.ok(declared.has(packageOf(spec)), `${name} imports ${spec}, which package.json does not declare`)
      }
    })
  }
})

// What npm publishes, `files` and package.json, is printable ASCII and
// newlines alone: no tab, no carriage return, no other control, nothing
// past U+007E. No file then needs an encoding to be read, and none can hide
// a bidirectional override or a lookalike letter. A comment says it in
// ASCII; a string or regexp that needs a character writes it as a \u escape.
describe('lockfile/ ships printable ASCII alone', () => {
  const dir = new URL('../', import.meta.url)
  const published = JSON.parse(readFileSync(new URL('package.json', dir), 'utf8')).files

  for (const name of ['package.json', ...published]) {
    it(`${name} is printable ASCII`, () => {
      const text = readFileSync(new URL(name, dir), 'utf8')
      const at = text.search(/[^\n\u0020-\u007E]/u)
      if (at === -1) return
      const line = text.slice(0, at).split('\n').length
      const column = at - text.lastIndexOf('\n', at - 1)
      const code = text.codePointAt(at).toString(16).toUpperCase().padStart(4, '0')
      assert.fail(`${name}:${line}:${column} has U+${code}: in a comment write it in ASCII, in code as \\u${code}`)
    })
  }
})
