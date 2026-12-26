import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { scanSpecifiers } from '../src/scan.js'

// The module requests a source makes, read with no parser: what Metro reads
// from a map alone, where React Native's own sources are Flow, which oxc
// does not parse.

const scanned = (text) => scanSpecifiers(text).map(({ kind, specifier }) => `${kind} ${specifier}`)

describe('a source\'s module requests, read with no parser', () => {
  it('every shape that requests a module', () => {
    assert.deepEqual(scanned([
      "import a from 'a'",
      "import * as b from 'b'",
      "import c, { d } from 'c'",
      "import 'side'",
      "export * from 'e'",
      "export * as f from 'f'",
      "export { g, h as i } from 'g'",
      "const j = require('j')",
      "import('k').then(() => require(\"l\"))",
    ].join('\n')), ['import a', 'import b', 'import c', 'import side', 'export-from e', 'export-from f', 'export-from g', 'require j', 'dynamic-import k', 'require l'])
  })

  it('Flow\'s and TypeScript\'s, but not those that request types alone', () => {
    assert.deepEqual(scanned([
      "import type { A } from 'type-only'",
      "import typeof B from 'typeof-only'",
      "import { type C, typeof D } from 'types-only'",
      "import { type E, f } from 'mixed'",
      "import type, { g } from 'default-named-type'",
      "export type { H } from 'type-export'",
      "import { type } from 'value-named-type'",
      "import { type as t } from 'value-renamed'",
      "export { type, typeof } from 'values-reexported'",
      "import { type as as a } from 'type-named-as'",
      "function f(x: ?string, y: {| a: 'quoted' |}): Array<'b'> { return require('flow') }",
    ].join('\n')), ['import mixed', 'import default-named-type', 'import value-named-type', 'import value-renamed', 'export-from values-reexported', 'require flow'])
  })

  it('nothing in a comment, string, template, or regular expression', () => {
    assert.deepEqual(scanned([
      "// require('line-comment')",
      "/* import x from 'block-comment' */",
      "const s = \"require('in-a-string')\"",
      "const t = `import('in-a-template') ${require('in-its-expression')} ${{ a: `${require('nested')}` }.a}`",
      "const r = /require\\('in-a-regex'\\)|['\"]/u, q = a / require('after-a-division') / 2",
      "x.require('a-method'); import.meta.url; this.#require('a-private-method')",
    ].join('\n')), ['require in-its-expression', 'require nested', 'require after-a-division'])
  })

  it('a string continued past an escaped line\'s end, `\\r\\n` too', () => {
    for (const end of ['\n', '\r', '\r\n', '\u2028']) {
      assert.deepEqual(scanned(`const s = "a\\${end}require('in-a-string')"; require('real')`), ['require real'], JSON.stringify(end))
    }
  })

  it('dividing after a postfix update, an object, or a word on the line after break, whose `/` starts no regular expression', () => {
    assert.deepEqual(scanned("const a = value++ / require('one') / 2\nconst b = value-- / require('two') / 2\nconst c = {} / require('three') / 2\nfunction f() { return { x } / require('four') }\nfor (;;) { break\nx / require('five') }\n`${{} / require('six')}`"), ['require one', 'require two', 'require three', 'require four', 'require five', 'require six'])
  })

  it('past a quote in JSX text, which ends with its line', () => {
    assert.deepEqual(scanned("const e = <Text>Don't</Text>\nconst m = require('after-jsx')"), ['require after-jsx'])
  })

  it('with a line ended by any of JavaScript\'s line terminators', () => {
    for (const end of ['\r', '\u2028', '\u2029', '\r\n']) {
      assert.deepEqual(scanned(`// a comment${end}require('a')${end}<Text>Don't</Text>${end}require('b')`), ['require a', 'require b'], JSON.stringify(end))
    }
  })

  it('a spread require, and one after a string that spells a punctuator or a keyword', () => {
    assert.deepEqual(scanned("const a = { ...require('a'), b: [...require('b')] }\nconst dot = '.'\nexport * from 'c'\nconst hash = '#'\nrequire('d')\nconst word = 'function'\nrequire('e')\nconst brace = '}'\n/ require('f') / 2"), ['require a', 'require b', 'export-from c', 'require d', 'require e', 'require f'])
  })

  it('past a JSX closing tag\'s `/`, and `/>` after a spread attribute, which start no regular expression', () => {
    assert.deepEqual(scanned("const a = <View><Text>Hi</Text><Image source={require('a')} /></View>\nconst b = c ? <View {...props} /> : <Image source={require('b')} />\nconst d = <View { /* all */ ...props} />; require('d')"), ['require a', 'require b', 'require d'])
  })

  it('`export A from`, which React Native\'s Babel presets compile', () => {
    assert.deepEqual(scanned("export A from 'a'\nexport B, { c } from 'b'\nexport D, * as e from 'd'\nexport default from 'f'\nexport const from = 'g', h = 'i'"), ['export-from a', 'export-from b', 'export-from d', 'export-from f'])
  })

  it('across white space that is not ASCII', () => {
    assert.deepEqual(scanned("import\u00A0a from 'a'; const f = async () => { await\u00A0import('b'); return\uFEFFrequire('c') }; let d = e\u2028require('f')"), ['import a', 'dynamic-import b', 'require c', 'require f'])
  })

  it('TypeScript\'s types of a module as none, but what is read off an import()', () => {
    assert.deepEqual(scanned("let a: typeof import('a') | undefined, b = {} as import('b').B<string>\nimport('c').then(d); const e = (await import('e')).default, f = await import('f').g"), ['dynamic-import c', 'dynamic-import e', 'dynamic-import f'])
  })

  it('a method named require or import as none, but a call a class extends or one with a block on the next line', () => {
    assert.deepEqual(scanned("class A { require(id) { return this[id] }\n  static async import(a, b = {}) {} }\ninterface I { require(id: string): any; import(id?: string): void }\nclass B extends require('b') {}\nclass C extends require(c) {}\nrequire(d)\n{ e() }"), ['require b', 'require null', 'require null'])
  })

  it('a computed specifier as null, as the parser reads one, and one cut off too', () => {
    assert.deepEqual(scanned("require(name); require('a' + b); import(`t${x}`); require(`./t`, 1); require('cut"), [
      'require null', 'require null', 'dynamic-import null', 'require ./t', 'require null',
    ])
  })

  it('a specifier with escapes by the value they spell, as the parser cooks it', () => {
    assert.deepEqual(scanned("require('\\x61'); import './b\\u002ejs'; require('.\\\\c'); require(`./\\u{64}`); require('e\\\nf'); require('\\'g'); require('./\\141.js'); require('\\1010')"), [
      'require a', 'import ./b.js', 'require .\\c', 'require ./d', 'require ef', "require 'g", 'require ./a.js', 'require A0',
    ])
  })

  it('no request where no module is named: a call with nothing, a declaration, a regex after a statement\'s head', () => {
    assert.deepEqual(scanned("require(); function require(name) {}\nif (ready) /require('phantom')/.test(text)\nwhile (x) /import('ghost')/u.exec(y)\nfor await (const x of xs) /require('phantom')/.test(x)\nfor (;;) { if (a) break\n/require('after-break')/.test(x); continue\n/require('after-continue')/.test(x) }\ndebugger\n/require('after-debugger')/.test(x)\nouter: for (;;) { break outer\n/require('after-a-label')/.test(x) }\nexport default /require('a-default')/\n`${/require('in-a-substitution')/.test(x)}`\nif (ready) {} /require('after-a-block')/.test(text)\nconst g = () => {}\n/require('after-an-arrow')/.test(text)\nimport type T = require('a-type')\nfunction* h() { return\n{}\n/require('after-return')/.test(text); yield\n{}\n/import('after-yield')/u }"), [])
  })
})
