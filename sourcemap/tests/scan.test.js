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

  it('names that are strings or keywords, and `type` where it is a name', () => {
    for (const [text, ...found] of [
      ["export { type as 'b' } from 'a'", 'export-from a'],
      ["import { type as as } from 'a'", 'import a'],
      ["import { type 'x' as A, type as, type as as b, } from 'types-only'"],
      ["import type from 'a'; import type from from 'type-only'", 'import a'],
      ["export { default as import } from 'a'; export { export, b } from 'b'", 'export-from a', 'export-from b'],
      ["import { import as a } from 'a'; export { import as b } from 'b'; import c, { export as d } from 'c'", 'import a', 'export-from b', 'import c'],
      ["export { a }\nimport b from 'b'", 'import b'],
    ]) assert.deepEqual(scanned(text), found, text)
  })

  it('what is spread, which is no property', () => {
    assert.deepEqual(scanned("x = { ...require('a'), b: [...require('b')] }; f(...import('c')); x = [...{} / require('d')]; x.require('a-method')"), ['require a', 'require b', 'dynamic-import c', 'require d'])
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

  it('dividing after a string that spells a brace, a parenthesis, or a word a regular expression follows', () => {
    for (const string of ["'}'", '"}"', '`}`', "')'", "'('", "'return'"]) assert.deepEqual(scanned(`x = ${string} / require('a') / 2`), ['require a'], string)
    assert.deepEqual(scanned("x = 'for'\nawait (a) / require('after-for') / 2"), ['require after-for'])
    assert.deepEqual(scanned("<b>'break' and/or {require('after-break')}</b>"), ['require after-break'])
  })

  it('dividing after a property, whatever keyword it is named, or a number\'s dot', () => {
    for (const left of ['x.of', 'x?.return', 'x.break', 'x\n.case', 'this.#in', 'x.if(a)', 'x.for(a)', 'this.#while(a)', '1.']) assert.deepEqual(scanned(`y = ${left} / require('a') / 2`), ['require a'], left)
  })

  it('a string for no punctuator or keyword it spells', () => {
    for (const string of ["'.'", "'#'", "'function'", '`.`']) assert.deepEqual(scanned(`x = ${string}\nrequire('a')`), ['require a'], string)
    for (const [text, ...found] of [
      ["import 'type'\nT = require('a')", 'import type', 'require a'],
      ["x = 'import'\ntype\nT = require('a')", 'require a'],
      ["require(')'); import '('", 'require )', 'import ('],
      ["import { ';' as a } from 'a'; import { 'import' as b } from 'b'; export { 'export' as c } from 'c'", 'import a', 'import b', 'export-from c'],
      ["export { type A as '}', b } from 'a'; export { 'type' as 'b' } from 'b'", 'export-from a', 'export-from b'],
      ["export { type A as ',', type B } from 'types-only'"],
      ["export { a }\nx = 'from'\n'no-module'"],
      ["x = '='\n{ a }\n/require('in-a-regex')/.test(x)"],
      ["x</require('in-a-regex')/.test(s)"],
      ["const e = <a.b-c></a.b-c\n>; const f = <></>; require('b')", 'require b'],
    ]) assert.deepEqual(scanned(text), found, text)
  })

  it('past a quote in JSX text, which ends with its line', () => {
    assert.deepEqual(scanned("const e = <Text>Don't</Text>\nconst m = require('after-jsx')"), ['require after-jsx'])
  })

  it('with a line ended by any of JavaScript\'s line terminators', () => {
    for (const end of ['\r', '\u2028', '\u2029', '\r\n']) {
      assert.deepEqual(scanned(`// a comment${end}require('a')${end}<Text>Don't</Text>${end}require('b')`), ['require a', 'require b'], JSON.stringify(end))
    }
  })

  it('past a space that is not ASCII, a JSX closing tag, and one that ends in props spread', () => {
    assert.deepEqual(scanned("await\u00A0import('a')\nconst e = <A></A>; require('b')\nconst f = <A { /* all */ ...props} />; require('c')"), ['dynamic-import a', 'require b', 'require c'])
  })

  it('`export A from`, which React Native\'s Babel presets compile', () => {
    assert.deepEqual(scanned("export A from 'a'\nexport B, { c } from 'b'\nexport const from = 'c', d = 'd'"), ['export-from a', 'export-from b'])
  })

  it('no method named require or import', () => {
    assert.deepEqual(scanned("class A { require(id) {}\n async import(a, b = {}) {} }\ninterface I { require(id?: string): any }\nclass B extends require(c) {}\nrequire(d)\n{ e() }"), ['require null', 'require null'])
  })

  it('no import() that is a type, but in plain JavaScript, which has none', () => {
    const text = "let a: typeof import('a'); import('b').B; import('c').then(d); await import('e').f"
    const read = (...of) => scanSpecifiers(...of).map(({ specifier }) => specifier)
    assert.deepEqual(read(text), ['c', 'e'])
    assert.deepEqual(read(text, undefined, 'jsx'), ['a', 'b', 'c', 'e'])
    assert.deepEqual(read(`// @flow strict\n${text}`, undefined, 'jsx'), ['c', 'e'])
  })

  it('`typeof import()` in TypeScript by where it is, a type or an expression', () => {
    const requests = (text) => scanSpecifiers(text, undefined, 'ts').length
    for (const text of ['const a = typeof @', "x(b, typeof @ === 'object')", 'if (typeof @) c()', 'x(typeof @)', 'd.x((typeof @))', 'return typeof @', 'a && typeof @', 'a || typeof @',
      '!typeof @', '`${typeof @}`', 'a !== typeof @', 'f(); typeof @', 'const a: string = (typeof @)']) assert.equal(requests(text.replace('@', "import('a')")), 1, text)
    for (const text of ['let a: typeof @', 'type A = typeof @', 'type A<B> = typeof @', 'x<typeof @>()', 'x<A, typeof @>()', 'a as typeof @', 'a as (typeof @)', 'type A = (typeof @)["b"]', 'type A = B | typeof @',
      'type A = keyof typeof @', 'type A = () => typeof @', 'function f<T = typeof @>() {}', 'type A = B extends typeof @ ? 1 : 2']) assert.equal(requests(text.replace('@', "import('a')")), 0, text)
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
