import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { sep } from 'node:path'
import { describe, it } from 'node:test'

// `ai/` is the model layer — the registry, the provider adapters and the
// wire formats they are assembled from, the request transport, the
// conversation loop, and the response cache. It is meant to stand on its
// own: nothing in it may reach into another package of this repo by path,
// so the layer can be read, tested and published without the rest.
//
// Enforced here rather than left to review because a single `../` is all
// it takes to undo, and it reads as harmless in a diff.
const AI_DIR = new URL('../', import.meta.url)
const read = (name) => readFileSync(new URL(name, AI_DIR), 'utf8')
const shipped = JSON.parse(read('package.json')).files

// The front door plus the modules behind it. `tests/` is deliberately left
// out: these files are inside the layer either way, and a test may reach for
// node:test and whatever else it needs to drive one.
//
// Recursive, because src/ has subdirectories — a flat read silently stops
// checking any module that moves into one.
const files = [
  'index.js',
  'index.d.ts',
  ...readdirSync(new URL('src/', AI_DIR), { recursive: true })
    .filter((name) => name.endsWith('.js') || name.endsWith('.d.ts'))
    .map((name) => `src/${name.split(sep).join('/')}`),
]

// Every way a module specifier can be written: static import/export-from,
// dynamic import(), and CJS require() (none of which this repo uses, but a
// boundary check that only covers today's syntax is one refactor from
// being decorative).
const SPECIFIER_RE = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*(?<quote>['"`])(?<spec>[^'"`]+)\k<quote>/gu

describe('ai/ is self-contained', () => {
  it('has files to check, including the nested ones', () => {
    // A typo'd directory or an extension this stopped matching would make
    // every assertion below vacuously pass.
    assert.ok(files.length > 5, `expected the ai/ modules, found ${files.length}`)
    // And a subdirectory has to be reached, or the check silently shrinks to
    // whatever happens to sit at the top of src/.
    assert.ok(files.some((name) => name.split('/').length > 2), `expected a nested module, found ${files.join(', ')}`)
  })

  // Everything the package can reach at run time has to be IN the package.
  // src/ollama.js was absent from `files` for a whole PR: providers.js imports
  // it unconditionally, so an install would have failed on every provider, and
  // the boundary check below reads the filesystem rather than the manifest.
  it('ships every module it imports', () => {
    assert.deepEqual(files.filter((name) => !shipped.includes(name)), [], 'not in package.json files')
  })

  for (const name of files) {
    it(`${name} imports nothing outside ai/`, () => {
      const relative = [...read(name).matchAll(SPECIFIER_RE)]
        .map((m) => m.groups.spec)
        // A bare specifier is node: or an npm dependency — both fine, they
        // travel with the package rather than with this repo's layout.
        .filter((spec) => spec.startsWith('.'))
      // Anything relative has to land back inside ai/, wherever within it
      // the importing file happens to sit.
      const outside = relative.filter((spec) => !new URL(spec, new URL(name, AI_DIR)).href.startsWith(AI_DIR.href))
      assert.deepEqual(outside, [], 'ai/ may only import within itself, node: builtins and npm packages')
    })
  }
})

// What npm publishes, `files` and package.json, is printable ASCII and
// newlines alone: no tab, no carriage return, no other control, nothing
// past U+007E. No file then needs an encoding to be read, and none can hide
// a bidirectional override or a lookalike letter. A comment says it in
// ASCII; a string or regexp that needs a character writes it as a \u escape.
describe('ai/ ships printable ASCII alone', () => {
  for (const name of ['package.json', ...shipped]) {
    it(`${name} is printable ASCII`, () => {
      const text = read(name)
      const at = text.search(/[^\n\u0020-\u007E]/u)
      if (at === -1) return
      const line = text.slice(0, at).split('\n').length
      const column = at - text.lastIndexOf('\n', at - 1)
      const code = text.codePointAt(at).toString(16).toUpperCase().padStart(4, '0')
      assert.fail(`${name}:${line}:${column} has U+${code}: in a comment write it in ASCII, in code as \\u${code}`)
    })
  }
})
