import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { sep } from 'node:path'
import { describe, it } from 'node:test'

// `report/` is text in, data out — and data in, text out. It runs in the
// triage viewer as much as under node, so it imports only its own modules:
// no dependency, and no node: builtin. It came here from triage, whose own
// suite guarded the same boundary there; a single `../` or `node:` import
// is all it takes to undo, and either reads as harmless in a diff.
const PKG_DIR = new URL('../', import.meta.url)

const manifest = JSON.parse(readFileSync(new URL('package.json', PKG_DIR), 'utf8'))
// The usage examples in a .d.ts import the package by its own name, at one of its entry points.
const isOwnEntry = (name, spec) => name.endsWith('.d.ts') && (spec === manifest.name ? Object.hasOwn(manifest.exports, '.') : spec.startsWith(`${manifest.name}/`) && Object.hasOwn(manifest.exports, `./${spec.slice(manifest.name.length + 1)}`))

// The front door plus the modules behind it. `tests/` is deliberately left
// out: those files are never shipped, and a test may reach for node:test
// and whatever else it needs to drive one.
//
// Recursive, so a module that moves into a subdirectory goes on being
// checked rather than silently stopping.
const modules = [
  'index.js',
  'index.d.ts',
  ...readdirSync(new URL('src/', PKG_DIR), { recursive: true })
    .map((name) => `src/${name.split(sep).join('/')}`)
    .filter((name) => name.endsWith('.js') || name.endsWith('.d.ts')),
]

// A template literal is read only after `import(` or `require(`, because
// prose quotes a module name in backticks. Line comments are dropped before
// reading: index.js shows a caller's import line as an example.
const SPECIFIER_RE = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*(?<quote>['"])(?<spec>[^'"\n]+)\k<quote>/gu
const TEMPLATE_RE = /(?:\bimport|\brequire)\s*\(\s*`(?<spec>[^`$\n]+)`/gu

const specifiersOf = (source) => {
  const code = source.replaceAll(/^\s*\/\/.*$/gmu, '')
  return [SPECIFIER_RE, TEMPLATE_RE].flatMap((re) => [...code.matchAll(re)].map((m) => m.groups.spec))
}

describe('report/ ships every module it has', () => {
  // Both ways: npm ignores an entry naming nothing, so a rename would leave
  // the module unpublished with the list still looking full. And npm, unlike
  // pnpm, packs a LICENSE-MIT only when `files` names it.
  it('names its modules and its licenses in package.json files, and nothing else', () => {
    assert.deepEqual(manifest.files.toSorted(), [...modules, 'LICENSE-APACHE', 'LICENSE-MIT'].toSorted())
  })

  // One way in: index.js names the whole surface, so everything behind it
  // may move or be renamed without breaking a caller.
  it('exports index.js and nothing deeper', () => {
    assert.deepEqual(Object.keys(manifest.exports).toSorted(), ['.', './package.json'])
    assert.deepEqual(manifest.exports['.'], { types: './index.d.ts', default: './index.js' })
  })
})

describe('report/ is self-contained and needs no node:', () => {
  it('has files to check', () => {
    // A typo'd directory or an extension this stopped matching would make
    // every assertion below vacuously pass.
    assert.ok(modules.length > 20, `expected the report/ modules, found ${modules.length}`)
  })

  it('declares no dependencies', () => {
    assert.equal(manifest.dependencies, undefined)
    assert.equal(manifest.peerDependencies, undefined)
  })

  for (const name of modules) {
    it(`${name} imports nothing outside report/`, () => {
      const file = new URL(name, PKG_DIR)
      for (const spec of specifiersOf(readFileSync(file, 'utf8'))) {
        if (isOwnEntry(name, spec)) continue
        assert.ok(spec.startsWith('.'), `${name} imports ${spec}: report/ imports only its own modules`)
        assert.ok(new URL(spec, file).href.startsWith(PKG_DIR.href), `${name} imports ${spec}, which is outside report/`)
      }
    })
  }
})

// What npm publishes, `files` and package.json, is printable ASCII and
// newlines alone: no tab, no carriage return, no other control, nothing
// past U+007E. No file then needs an encoding to be read, and none can hide
// a bidirectional override or a lookalike letter. A comment says it in
// ASCII; a string or regexp that needs a character writes it as a \u escape.
describe('report/ ships printable ASCII alone', () => {
  for (const name of ['package.json', ...manifest.files]) {
    it(`${name} is printable ASCII`, () => {
      const text = readFileSync(new URL(name, PKG_DIR), 'utf8')
      const at = text.search(/[^\n\u0020-\u007E]/u)
      if (at === -1) return
      const line = text.slice(0, at).split('\n').length
      const column = at - text.lastIndexOf('\n', at - 1)
      const code = text.codePointAt(at).toString(16).toUpperCase().padStart(4, '0')
      assert.fail(`${name}:${line}:${column} has U+${code}: in a comment write it in ASCII, in code as \\u${code}`)
    })
  }
})
