import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { cpuUsage } from 'node:process'
import { describe, it } from 'node:test'
import * as csstree from 'css-tree'
import { minifySync } from 'oxc-minify'
import { format, layoutBlankLines } from '../pretty.js'
import { sameCode } from '../src/pretty.js'

// Milliseconds of CPU spent since `start`: what the work cost, which a
// machine busy with other tests stretches on the clock and not here.
const cpuMs = (start) => { const { user, system } = cpuUsage(start); return (user + system) / 1000 }

const sameCss = (text, formatted) => sameCode(text, formatted, 'css', csstree)
// A name's escape as a file writes it.
const esc = (hex) => `\\u${hex}`

describe('sameCode', () => {
  it('takes what formatting may respell: whitespace, quotes, parentheses, semicolons, numbers', () => {
    assert.equal(sameCode(
      "var a='x',b='it\\'s';f(x=>x);a=1,b=2;x={'a':1};var n=.5,m=1E+3,k=1.50;!(a||b)||(c||d);new Foo",
      'var a = "x",\n  b = "it\'s";\nf((x) => x);\n((a = 1), (b = 2));\nx = { "a": 1 };\nvar n = 0.5,\n  m = 1e3,\n  k = 1.5;\n!(a || b) || c || d;\nnew Foo();\n'), true)
    assert.equal(sameCode('a=/x/img.test(s)', 'a = /x/gim.test(s);\n'), true, 'flags in order')
    assert.equal(sameCode('x=!0,y=!1;f(!(0),-!1)', '((x = true), (y = false));\nf(true, -false);\n'), true, '`!0` and `!1` as the literals they read as')
    assert.equal(sameCode('a=/x/yu\nb=/y/ig', 'a = /x/uy;\nb = /y/gi;\n'), true, 'and ending a statement, the next one\'s name after')
    assert.equal(sameCode('x=a/ig;b', 'x = a / ig;\nb;\n'), true, 'a name divided by, as written')
    assert.equal(sameCode(';!function(){}()', '!(function () {})();\n'), true, 'an empty statement dropped, an expression wrapped')
    assert.equal(sameCode('a&&(b&&c)', 'a && b && c;\n'), true, 'a chain of one operator regrouped')
    assert.equal(sameCode('const x:number=(a as any)+1', 'const x: number = (a as any) + 1;\n', 'ts'), true)
    assert.equal(sameCode('import{a,b,}from"m";f(a,b,);x={a,b,};y=[a,b,]', 'import { a, b } from "m";\nf(a, b);\nx = { a, b };\ny = [a, b];\n'), true, 'trailing commas dropped')
    assert.equal(sameCode('y=[1,// one\n2,// two\n]', 'y = [\n  1, // one\n  2 // two\n];\n'), true, 'and before a comment')
    assert.equal(sameCode('f(a,/* b,*/ // c,\n/**/)', 'f(\n  a /* b,*/ // c,\n  /**/\n);\n'), true, 'and before many, commas in them')
    for (const end of ['\r', '\r\n', '\u2028', '\u2029']) assert.equal(sameCode(`f(a,// c${end})`, 'f(\n  a // c\n);\n'), true, `a line comment ended by ${JSON.stringify(end)}`)
    assert.equal(sameCode('type P=A|B|C;let x:(A|B)[];f<A|B>();g(x as {a:1}|null)', 'type P =\n  | A\n  | B\n  | C;\nlet x: (\n  | A\n  | B\n)[];\nf<\n  | A\n  | B\n>();\ng(\n  x as\n    | { a: 1 }\n    | null\n);\n', 'ts'), true,
      'a union broken over lines, each part led by `|`')
    assert.equal(sameCode('type I=A&B;type M={[K in A|B]:1}', 'type I =\n  & A\n  & B;\ntype M = {\n  [K in\n    | A\n    | B]: 1;\n};\n', 'ts'), true, 'an intersection led by `&`, a mapped type\'s keys by `|`')
    assert.equal(sameCode("type A=|'x';type B=&C[];type D=|(|E|F)", "type A = 'x';\ntype B = C[];\ntype D = E | F;\n", 'ts'), true, 'or of one part, which it is')
    assert.equal(sameCode('x=[1e0,0E-0,1_0e0,1.5e0]', 'x = [1, 0, 1_0e0, 1.5];\n'), true, 'a zero exponent, which only JSON reads')
    for (const extension of ['js', 'jsx', 'ts']) assert.equal(sameCode('if(a)return\nmodule.exports=1', 'if (a) return;\nmodule.exports = 1;\n', extension), true, 'a `return` at the top level, as CommonJS may have')
    assert.equal(sameCode('#!/usr/bin/env node \t\nf()', '#!/usr/bin/env node\nf();\n'), true, 'blanks ending a hashbang')
    assert.equal(sameCode('a()// x  \nb()/* y */', 'a(); // x\nb(); /* y */\n'), true, 'blanks ending a comment')
    assert.equal(sameCode('a()//\n  //  \r\n// x\nb()//', 'a();\n// x\nb();\n'), true, 'an empty `//` dropped')
    assert.equal(sameCode('a()//\nb()', 'a(); //\nb();\n'), true, 'or kept')
    assert.equal(sameCode('!0;!//\n0', 'true;\n!0;\n'), true, 'and within `!0`, read as `true` whole')
    assert.equal(sameCode('o={x://\nx}', 'o = { x };\n'), true, 'and as blanks, between a key and its name')
    assert.equal(sameCode("import a, { //\n} from 'x'", "import a from 'x';\n"), true, 'and in an import\'s empty braces')
    const members = `type T = { ${Array.from({ length: 130_000 }, (_, i) => `a${i}: 1,`).join(' ')} };\n`, statements = `${Array.from({ length: 130_000 }, (_, i) => `let a${i} = 0;`).join('\n')}\n`
    assert.equal(sameCode(statements, statements, 'ts'), true, 'more statements than a call takes arguments')
    assert.equal(sameCode(members, members, 'ts'), true, 'and more members')
    assert.equal(sameCode('type T={a:string,b?:number};interface I{c:1,d():void}', 'type T = { a: string; b?: number };\ninterface I {\n  c: 1;\n  d(): void;\n}\n', 'ts'), true,
      'a type\'s members separated by `;` for `,`')
  })

  it('refuses anything else, as two checks apart from the formatter find', () => {
    for (const [output, what] of [['a = b + c;', 'an operator'], ['a = b;', 'a name'], ['a = c - b;', 'the order'], ['a = b - c; d;', 'an addition'],
      ['a = b - 2;', 'a name for a number'], ['a = "b" - c;', 'a name for a string']]) {
      assert.equal(sameCode('a=b-c', output), false, what)
    }
    assert.equal(sameCode('a=/x/im', 'a = /x/gim;\n'), false, 'a flag')
    for (const [text, formatted, what] of [['x=!0', 'x = false;\n', '`!0` as `false`'], ['x=!1', 'x = true;\n', '`!1` as `true`'], ['x=!2', 'x = false;\n', 'another number'],
      ['x=!0n', 'x = true;\n', 'a BigInt'], ['x="!0"', 'x = "true";\n', 'a string'], ['x=!!0', 'x = true;\n', 'one `!` more'],
      ['function f(){return!0}', 'function f() {\n  returntrue;\n}\n', 'run on into the word before']]) assert.equal(sameCode(text, formatted), false, what)
    assert.equal(sameCode('const a=!0', 'const a = true;\n', 'ts'), false, 'nor in a typed script, as TypeScript types `true` otherwise')
    assert.equal(sameCode('x=`a`;f(`b`,`c"d`,`e\\``,{[`k`]:1})', 'x = "a";\nf("b", \'c"d\', "e`", { ["k"]: 1 });\n'), true, 'a template without substitutions as its string')
    assert.equal(sameCode('x="a\\\\\\"b";y=\'\\\\\\\'\'', 'x = \'a\\\\"b\';\ny = "\\\\\'";\n'), true, 'a quote\'s escape after an escaped backslash, quoted otherwise')
    assert.equal(sameCode('x="a\\\\\\"b"', 'x = \'a\\"b\';\n'), false, 'but not the escaped backslash before it')
    for (const [text, formatted, what] of [['x=`a`', 'x = "b";\n', 'another string'], ['x=`a${b}`', 'x = "a${b}";\n', 'a template with a substitution'],
      ['x=tag`a`', 'x = tag("a");\n', 'a tagged template'], ['function f(){`use strict`;return this}', 'function f() {\n  "use strict";\n  return this;\n}\n', 'a statement, which may be a directive'],
      ['x=`a\nb`', 'x = "a\\nb";\n', 'one over more than one line'], ['const a=`x`', 'const a = "x";\n', 'one in a typed script']]) {
      assert.equal(sameCode(text, formatted, text.startsWith('const') ? 'ts' : 'js'), false, what)
    }
    assert.equal(sameCode('x=a/ig;b', 'x = a / gi;\nb;\n'), false, 'a name\'s letters sorted as flags would be')
    assert.equal(sameCode(`var ${esc('0061')}=1`, 'var a = 1;\n'), false, 'a name\'s escape read')
    assert.equal(sameCode('x=a&&/* c */\nb', 'x = a /* c */ && b;\n'), false, 'a comment moved before the operator it followed')
    assert.equal(sameCode('a=1.5', 'a = 1.25;\n'), false, 'a number')
    assert.equal(sameCode('a()/* keep me */', 'a();\n'), false, 'a comment')
    assert.equal(sameCode('a()/**/', 'a();\n'), false, 'an empty block comment')
    assert.equal(sameCode('#!/bin/a b\nf()', '#!/bin/a  b\nf();\n'), false, 'a hashbang')
    assert.equal(sameCode('#!/bin/a\nf()', 'f();\n'), false, 'one dropped')
    assert.equal(sameCode('return', 'return;\n', 'mjs'), false, 'a `return` no module may have')
    assert.equal(sameCode('a()//', 'a(); //x\n'), false, 'an empty `//` filled')
    // What reads alike once parentheses and semicolons are set aside, but means otherwise.
    assert.equal(sameCode('x = (a + b) * c\n', 'x = a + b * c\n'), false, 'parentheses that group')
    assert.equal(sameCode('a\n(b)\n', 'a;\n(b);\n'), false, 'a call split in two')
    assert.equal(sameCode('let x = 1\n[y] = z\n', 'let x = 1;\n[y] = z;\n'), false, 'a member read made a statement')
    assert.equal(sameCode('(a?.b).c\n', 'a?.b.c\n'), false, 'an optional chain extended')
    assert.equal(sameCode('a&&(b||c)', 'a && b || c;\n'), false, 'chains of two operators regrouped')
    assert.equal(sameCode('const x:number=a', 'const x: string = a;\n', 'ts'), false)
    // A comma or a `|` set aside, the syntax tree still has what they mean.
    assert.equal(sameCode('x=[a,,]', 'x = [a];\n'), false, 'a hole dropped beside a trailing comma')
    assert.equal(sameCode('type P=A|B', 'type P = A & B;\n', 'ts'), false, 'a union made an intersection')
    assert.equal(sameCode('type P=|A|B', 'type P = | A & B;\n', 'ts'), false, 'and after a leading `|`')
    assert.equal(sameCode('type P=|(A|B)[]', 'type P = A | B[];\n', 'ts'), false, 'a part\'s parentheses dropped')
    assert.equal(sameCode('let x={a:1,b:2}', 'let x = { a: 1; b: 2 };\n', 'ts'), false, 'an object\'s `,` made `;`, which no longer parses')
    assert.equal(sameCode('f(a,b)', 'f(a; b);\n', 'ts'), false, 'and an argument list\'s')
    assert.equal(sameCode('f(', 'f(\n'), false, 'text that does not parse')
  })

  it('takes an `if`\'s one statement bare or braced alike, where no `else` follows', () => {
    assert.equal(sameCode('if(a){b()}', 'if (a) b();\n'), true)
    assert.equal(sameCode('if(a)b()', 'if (a) {\n  b();\n}\n'), true)
    assert.equal(sameCode('if(a){;b();;}', 'if (a) b();\n'), true, 'empty statements beside it')
    for (const [text, formatted, what] of [['if(a){b()}', 'if (a) c();\n', 'another statement'], ['if(a){b();c()}', 'if (a) b();\nc();\n', 'a second taken out of it'],
      ['if(a){;c();b()}', 'if (a) c();\n', 'a second past an empty one'],
      ['if(a){if(b)c()}else d()', 'if (a) if (b) c();\nelse d();\n', 'an `else` joined to the `if` within'], ['if(a){b()}else c()', 'if (a) b();\nelse c();\n', 'one with `else`, which format() keeps']]) {
      assert.equal(sameCode(text, formatted), false, what)
    }
  })

  it('compares strings and comments as written, but for quotes and a comment\'s indentation', () => {
    assert.equal(sameCode('/**\n     * a  b\n     */\nf()//x(y)', '/**\n * a  b\n */\nf(); //x(y)\n'), true)
    // A line of blanks alone within one, its breaks CRLF or LF.
    for (const [text, extension] of [['f()', 'js'], ['a{}', 'css'], ['[]', 'json']]) {
      assert.equal(sameCode(`/*\r\n  a\r\n  \r\n  b\r\n*/\r\n${text}`, `/*\n  a\n\n  b\n*/\n${text}\n`, extension, csstree), true, extension)
      assert.equal(sameCode(`/*\r\n  a\r\n  \r\n  b\r\n*/\r\n${text}`, `/*\n  a\n  b\n*/\n${text}\n`, extension, csstree), false, 'a line dropped')
    }
    for (const [text, formatted, what] of [['a()/* a b */', 'a(); /* ab */\n', 'a space in a comment'], ['a()/* A  B */', 'a(); /* A B */\n', 'spaces within one of its lines'],
      ['a()// x(y)', 'a(); // xy\n', 'parentheses in one'], ["a()// 'x'", 'a(); // "x"\n', 'quotes in one']]) assert.equal(sameCode(text, formatted), false, what)
    assert.equal(sameCss('a{/* columns: A  B */x:y}', 'a {\n  /* columns: A B */\n  x: y;\n}\n'), false)
    assert.equal(sameCode('{"x":"a b","y":1.50,"z":[1.00,1E+03,1.5e0]}', '{ "x": "a b", "y": 1.5, "z": [1.0, 1e3, 1.5] }\n', 'json'), true)
    for (const [text, formatted] of [['{"x":"a b"}', '{ "x": "ab" }\n'], ['{"x":"1.50"}', '{ "x": "1.5" }\n'], ['{"x":1}', '{ "x": 1 } // c\n'],
      ['{"x":0.100000000000000004}', '{ "x": 0.1 }\n'], ['{"x":1.0}', '{ "x": 1 }\n'], ['{"x":1e0}', '{ "x": 1 }\n'],
      // Numbers JSON does not have, which a copy would show as valid.
      ['{"x":.5}', '{ "x": 0.5 }\n'], ['{"x":1.}', '{ "x": 1 }\n'], ['{"x":1.e5}', '{ "x": 1e5 }\n'], ['{"x":- 1}', '{ "x": -1 }\n'], ['[-\n  1]', '[-1]\n'],
      // A double quote in a string quoted otherwise, and a line carried on by a backslash, keep the strings after it strings.
      [`['a"b', "c  d"]`, `['a"b', "c d"]\n`], ['["x\\\r\n  1.50 y"]', '["x\\\r\n1.5y"]\n'],
      // Blanks JSON does not have, a no-break space and a byte order mark, which a copy would drop.
      [`{"x":${String.fromCodePoint(0xA0)}1}`, '{ "x": 1 }\n'], [`${String.fromCodePoint(0xFEFF)}{"x":1}`, '{ "x": 1 }\n']]) assert.equal(sameCode(text, formatted, 'json'), false, text)
  })

  it('compares CSS as css-tree reads it, but for the case CSS ignores, a number\'s needless zeros and an attribute\'s quotes', () => {
    const text = 'A:HOVER,.Foo:NOT(.Bar)[class*=x]{COLOR:RED;--Brand:#abc;background:#ABC;margin:.5EM!IMPORTANT}@MEDIA screen{a{b:c}}'
    const formatted = 'A:hover,\n.Foo:not(.Bar)[class*="x"] {\n  color: RED;\n  --Brand: #abc;\n  background: #abc;\n  margin: 0.5em !important;\n}\n'
      + '@media screen {\n  a {\n    b: c;\n  }\n}\n'
    assert.equal(sameCss(text, formatted), true, "oxfmt's own output")
    assert.equal(sameCode(text, formatted, 'css'), false, 'not without css-tree')
    assert.equal(sameCode(text, formatted), false, 'nor as a script')
    for (const [before, after] of [
      ["@media(min-width:1px){a>b,.c .d{src:url(x)format('woff');margin:0 .5EM}}", '@media (min-width: 1px) {\n  a > b,\n  .c .d {\n    src: url(x) format("woff");\n    margin: 0 0.5em;\n  }\n}\n'],
      ['a+b,a:NTH-CHILD(2N+1){x:calc(1px + 2px)}', 'a + b,\na:nth-child(2n + 1) {\n  x: calc(1px + 2px);\n}\n'],
      ['a{b:c}/* x */d{e:f}', 'a {\n  b: c;\n} /* x */\nd {\n  e: f;\n}\n'], ['a{b:url( x )}', 'a {\n  b: url(x);\n}\n'],
      ['a{background:linear-gradient(#ABC,#DEF)}', 'a {\n  background: linear-gradient(#abc, #def);\n}\n'],
      ['/**\n     * a  b\n     */\na{b:c}', '/**\n * a  b\n */\na {\n  b: c;\n}\n'],
      ["a{width:var(--w,var(--s,8PX));font-family:VAR(--f,'A b' , c);margin:var(--m,)}", 'a {\n  width: var(--w, var(--s, 8px));\n  font-family: VAR(--f, "A b", c);\n  margin: var(--m,);\n}\n'],
      ['a{margin:var(--a,- 1px) var(--b,var(--c,+ 1px ))}', 'a {\n  margin: var(--a, - 1px) var(--b, var(--c, + 1px));\n}\n'],
      ['a{border-color:var(--c,#DDD);box-shadow:0 0 var(--b) #FFF}', 'a {\n  border-color: var(--c, #ddd);\n  box-shadow: 0 0 var(--b) #fff;\n}\n'],
      ['a{;b:c;;/* x */ ;d:e;;}@font-face{;}', 'a {\n  b: c; /* x */\n  d: e;\n}\n@font-face {\n}\n'],
    ]) assert.equal(sameCss(before, after), true, before)
  })

  it('takes numbers as written, but for zeros that change neither value nor type, in a custom property\'s too', () => {
    assert.equal(sameCss('a{b:.1;c:-.5px;d:+.50%;e:1.50;f:.10em;g:2.500e3;h:1.00}', 'a {\n  b: 0.1;\n  c: -0.5px;\n  d: +0.5%;\n  e: 1.5;\n  f: 0.1em;\n  g: 2.5e3;\n  h: 1.0;\n}\n'), true)
    assert.equal(sameCss(':root{--x:.30px .50;--y:"a  .5"}', ':root {\n  --x: 0.3px 0.5;\n  --y: "a  .5";\n}\n'), true)
    for (const [before, after, what] of [['a{b:0.100000000000000004}', 'a {\n  b: 0.1;\n}\n', 'a digit dropped'], ['a{b:1.05}', 'a {\n  b: 1.5;\n}\n', 'a zero within'],
      ['a{b:10}', 'a {\n  b: 1;\n}\n', 'an integer\'s zero'], ['a{z-index:1.0}', 'a {\n  z-index: 1;\n}\n', 'the point that makes it no integer, as oxfmt drops it'],
      [':root{--x:1.0}', ':root {\n  --x: 1;\n}\n', 'and in a custom property'], ['a{b:1E3}', 'a {\n  b: 1e3;\n}\n', 'an exponent\'s case'], ['a{b:.1}', 'a {\n  b: 0.2;\n}\n', 'another number'],
      [':root{--y:"a .5"}', ':root {\n  --y: "a 0.5";\n}\n', 'a string in a custom property'], [':root{--x:a  b}', ':root {\n  --x: a b;\n}\n', 'its spaces'],
      [`:root{--x:a${String.fromCodePoint(0xA0)}}`, ':root {\n  --x: a;\n}\n', 'a no-break space ending it, which CSS takes for part of a word']]) assert.equal(sameCss(before, after), false, what)
  })

  it('refuses any other change, Prettier\'s own among them', () => {
    for (const [before, after, what] of [['.a .b{}', '.a.b {\n}\n', 'a descendant made a compound'], ['* .a{}', '*.a {\n}\n', 'and after `*`'],
      ['.a/**/.b{x:y}', '.a /**/ .b {\n  x: y;\n}\n', 'a compound made a descendant beside a comment'],
      ['a{content:"a b"}', 'a {\n  content: "ab";\n}\n', 'a string\'s spaces'], ['a{content:"A"}', 'a {\n  content: "a";\n}\n', 'its case'],
      ['a{b:c;d:e}', 'a {\n  b: cd: e;\n}\n', 'two declarations made one'], ['a{b:c;;d}', 'a {\n  b: c;\n}\n', 'what is no declaration dropped'],
      ['a{b:c};d{e:f}', 'a {\n  b: c;\n}\nd {\n  e: f;\n}\n', 'a `;` past a rule, part of the next one\'s selector'], [':root{--Brand:red}', ':root {\n  --brand: red;\n}\n', 'a custom property\'s case'],
      ['.Foo{a:b}', '.foo {\n  a: b;\n}\n', 'a class\'s'], ['.col-2XL{a:b}', '.col-2xl {\n  a: b;\n}\n', 'one that looks like a unit'], ['#Face{a:b}', '#face {\n  a: b;\n}\n', 'an id\'s'], ['a{animation:Spin}', 'a {\n  animation: spin;\n}\n', 'a value\'s'],
      ['a{b:url(A.png)}', 'a {\n  b: url(a.png);\n}\n', 'a URL\'s'], ['clipPath{a:b}', 'clippath {\n  a: b;\n}\n', 'an element\'s'], ['@MEDIA SCREEN{a{b:c}}', '@media screen {\n  a {\n    b: c;\n  }\n}\n', 'a media type\'s'],
      ['#ABC[x=";"]{a:b}', '#abc[x=";"] {\n  a: b;\n}\n', 'an id\'s, a string read past'], ['@media /* KEEP */ screen{a{x:y}}', '@media /* keep */ screen {\n  a {\n    x: y;\n  }\n}\n', 'a comment\'s in a query'],
      ['@supports (--Foo:1){a{x:y}}', '@supports (--foo: 1) {\n  a {\n    x: y;\n  }\n}\n', 'a custom property\'s in one'], ['a{filter:url(#ABC)}', 'a {\n  filter: url(#abc);\n}\n', 'a URL\'s fragment'],
      [`a{${String.fromCodePoint(0x212A)}:b}`, 'a {\n  k: b;\n}\n', 'a capital outside ASCII'], ['a{b:c!ie}', 'a {\n  b: c !important;\n}\n', 'a hack made `!important`'],
      ['a{x:calc(1px + 2px)}', 'a {\n  x: calc(1px +2px);\n}\n', 'the spaces calc() needs'], [':root{--x:# fff}', ':root {\n  --x: #fff;\n}\n', 'two tokens made one'], ['a{--x:5 %}', 'a {\n  --x: 5%;\n}\n', 'and with `%`'],
      ['[a*=x]{}', '[a^="x"] {\n}\n', 'an attribute\'s matcher'], ['[a=x i]{}', '[a="x" s] {\n}\n', 'its flag'], ['[a=\\41]{}', '[a="\\\\41"] {\n}\n', 'an escape quoted'],
      ['a{background:-moz-element(#ABC)}', 'a {\n  background: -moz-element(#abc);\n}\n', 'an element\'s id, as Prettier lowers it'],
      ['a{background:-moz-element(#ABC) var(--b)}', 'a {\n  background: -moz-element(#abc) var(--b);\n}\n', 'and beside a `var()`'], ['a{color:var(--c,#Foo)}', 'a {\n  color: var(--c, #foo);\n}\n', 'a hash that is no color'],
      ['a{width:var(--w,1px +2px)}', 'a {\n  width: var(--w, 1px + 2px);\n}\n', 'two values made a sum in a fallback'], ['a{b:var(--c,D)}', 'a {\n  b: var(--c, d);\n}\n', 'its case'], ['a{b:var(--C)}', 'a {\n  b: var(--c);\n}\n', 'the custom property\'s'],
      ['a{b:var(--c,)}', 'a {\n  b: var(--c);\n}\n', 'an empty fallback dropped'], ['a{--x:var(--w,var(--s,8px))}', 'a {\n  --x: var(--w, var(--s, 8px));\n}\n', 'a `var()` in a custom property'],
      [':root{--token:#ABC}', ':root {\n  --token: #abc;\n}\n', 'a custom property\'s value, as Prettier lowers it'],
      ['a{--x:{foo}}', 'a {\n  --x: {\n    foo;\n  };\n}\n', 'a `;` added in a custom property\'s block, as Prettier adds it'],
      ['a{b:"x\n}', 'a {\n  b: "x\n}\n', 'text css-tree finds an error in']]) assert.equal(sameCss(before, after), false, what)
  })

  it('reads text in time linear in its length', { timeout: 20_000 }, () => {
    const start = cpuUsage()
    for (const text of ['a:b'.repeat(12_500) + '{c:d}', `a{${'b:c;'.repeat(12_500)}}`, '/*'.repeat(25_000), `a${' '.repeat(300_000)}b{}`, `[a=${' '.repeat(300_000)}b]{}`,
      `/*${' '.repeat(300_000)}*/`, `a{${'color:#ABC;'.repeat(5000)}}`, `a{${'b:#ABC;'.repeat(5000)}}`, `a{background:${'url(x) #ABC 1px, '.repeat(2500)}red}`, `a{--x:${'.5 '.repeat(25_000)}}`,
      `a{--x:a${' '.repeat(40_000)}b}`, `a{b:1.${'0'.repeat(40_000)}1}`]) {
      sameCss(text, text)
    }
    for (const text of ['/*'.repeat(100_000), `['"${'\\"'.repeat(100_000)}']`, '"'.repeat(100_000), `[1.${'0'.repeat(40_000)}1]`]) sameCode(text, text, 'json')
    for (const text of [`a()//${' '.repeat(40_000)}x`, `f(a)\n${'//,\n'.repeat(20_000)}`, `f("${',//'.repeat(20_000)}")`, `f("${',/*'.repeat(20_000)}")`]) assert.ok(sameCode(text, text, 'js'))
    // A comma, comments after it, and no bracket: each comment read one way, not split every way, which
    // for these takes seconds, doubling with each comment more.
    for (const text of [`f(a,${'/* x */ '.repeat(29)}b)`, `f(a,${'// x // y\n'.repeat(17)}b)`]) assert.ok(sameCode(text, text, 'js'))
    assert.ok(cpuMs(start) < 5000)
  })

  it('takes an import\'s empty braces after its default dropped, only where the copy has that import without them', () => {
    const text = 'import a, {} from "x"\nimport b, { } from "y"\na(b)\n'
    for (const [copy, what] of [['import a from "x";\nimport b from "y";\na(b);\n', 'both dropped'],
      ['import a, {} from "x";\nimport b from "y";\na(b);\n', 'one kept, one dropped'], ['import a, {} from "x";\nimport b, {} from "y";\na(b);\n', 'both kept']]) {
      assert.equal(sameCode(text, copy), true, what)
    }
    assert.equal(sameCode('import a, {\n} from "x" with { type: "json" }\n', 'import a from "x" with { type: "json" };\n'), true, 'over lines, with attributes')
    assert.equal(sameCode('import a, {} from "x"\nexport const b: number = a\n', 'import a from "x";\nexport const b: number = a;\n', 'ts'), true, 'in TypeScript')
    for (const [before, after, what] of [['import a from "x"\na()\n', 'import a, {} from "x";\na();\n', 'braces the file hasn\'t, added'],
      [text, 'import b from "y";\na(b);\n', 'an import missed'], [text, 'import a from "z";\nimport b from "y";\na(b);\n', 'another module'],
      [text, 'import c from "x";\nimport b from "y";\na(b);\n', 'another default'], ['import a, { /* c */ } from "x"\n', 'import a from "x";\n', 'a comment between them'],
      // TypeScript drops `import {} from "x"` and keeps `import "x"`.
      ['import {} from "x"\n', 'import "x";\n', 'braces alone']]) assert.equal(sameCode(before, after), false, what)
  })

  it('takes a property written out in full whose value is its key\'s name as its shorthand, either way, but for `__proto__`', () => {
    for (const [before, after, what] of [['o={x:x,y}', 'o = { x, y };\n', 'in an object'], ['o={x,y}', 'o = { x: x, y: y };\n', 'written out'],
      ['const{x:x,y:y=1}=o', 'const { x, y = 1 } = o;\n', 'in a pattern, a default its own'], ['o={x:\nx}', 'o = { x };\n', 'over lines']]) {
      assert.equal(sameCode(before, after), true, what)
    }
    for (const [before, after, what] of [['o={__proto__:__proto__}', 'o = { __proto__ };\n', '`__proto__`, which sets the prototype written out'],
      ['o={"__proto__":__proto__}', 'o = { __proto__ };\n', 'and quoted'], ['o={x:y}', 'o = { y };\n', 'another name'], ['o={x:x.y}', 'o = { x };\n', 'no name'],
      ['o={x(){}}', 'o = { x };\n', 'a method']]) assert.equal(sameCode(before, after), false, what)
  })

  it('takes an arrow whose block holds a `return` alone as its concise body, either way', () => {
    for (const [before, after, what] of [['f(x=>{return{a:1}})', 'f((x) => ({ a: 1 }));\n', 'an object, in parentheses'], ['f(x=>({a:1}))', 'f((x) => {\n  return { a: 1 };\n});\n', 'written out'],
      ['f(x=>{;return x;;})', 'f((x) => x);\n', 'empty statements beside it'], ['f(x=>{return(a,b)})', 'f((x) => (a, b));\n', 'a sequence']]) assert.equal(sameCode(before, after), true, what)
    assert.equal(sameCode('f(async(x:T):U=>{return await g(x)})', 'f(async (x: T): U => await g(x));\n', 'ts'), true, 'async and typed')
    for (const [before, after, what] of [['f(x=>{return a})', 'f((x) => b);\n', 'another value'], ['f(x=>{return})', 'f((x) => undefined);\n', 'none, as `undefined` may be bound'],
      ['f(x=>{g();return a})', 'f((x) => a);\n', 'a statement before it'], ['f(x=>{"use strict";return a})', 'f((x) => a);\n', 'a directive'],
      ['f(x=>{return(a,b)})', 'f((x) => a, b);\n', 'a sequence\'s parentheses dropped'], ['f(x=>{return{a:1}})', 'f((x) => { a: 1 });\n', 'an object\'s, a block with a label'],
      ['f(x=>{return a// c\n})', 'f((x) => a);\n', 'a comment in its block'], ['f(function(){return a})', 'f(() => a);\n', 'a function']]) assert.equal(sameCode(before, after), false, what)
  })

  it('takes the text between JSX tags as JSX reads it, blanks holding a line break as one space, or as none beside a tag', () => {
    for (const [before, after, what] of [['x=<a>\n    <b/>\n    c\td\n    e\n</a>', 'x = (\n  <a>\n    <b />\n    c\td e\n  </a>\n);\n', 'lines indented otherwise, and joined'],
      ['x=<><b/><c/></>', 'x = (\n  <>\n    <b />\n    <c />\n  </>\n);\n', 'in a fragment'], ['x=<a>b\r\n\r\n  {c}\r\n</a>', 'x = (\n  <a>\n    b\n    {c}\n  </a>\n);\n', 'line breaks as CRLF'],
      ['x=<a> <b/> c {d}</a>', "x = (\n  <a>\n    {' '}\n    <b />\n    {' '}\n    c{' '}\n    {d}\n  </a>\n);\n", 'a space beside one written out'], ['x=<a>b{" "}c</a>', 'x = <a>b c</a>;\n', 'and one no longer so']]) {
      assert.equal(sameCode(before, after, 'jsx'), true, what)
    }
    for (const [before, after, what] of [['x=<a><b/> c</a>', 'x = (\n  <a>\n    <b />\n    c\n  </a>\n);\n', 'a space lost at a line break'], ['x=<a><b/>c</a>', 'x = (\n  <a>\n    <b /> c\n  </a>\n);\n', 'one added'],
      ['x=<a>b  c</a>', 'x = <a>b c</a>;\n', 'two made one, on a line'], ['x=<a>{"  "}b</a>', 'x = <a> b</a>;\n', 'and written out'], ['x=<a>b\n c</a>', 'x = <a>bc</a>;\n', 'two words made one'], ['x=<a>b&nbsp;c</a>', 'x = <a>b c</a>;\n', 'an entity'],
      ['x=<a b={" "}/>', 'x = <a b={""} />;\n', 'a space given an attribute'],
      // Babel keeps it where TypeScript takes it for one of the line's blanks.
      [`x=<a>b${String.fromCodePoint(0xA0)}\n c</a>`, `x = (\n  <a>\n    b${String.fromCodePoint(0xA0)}\n    c\n  </a>\n);\n`, 'a no-break space at a line\'s end, read otherwise by compilers']]) assert.equal(sameCode(before, after, 'jsx'), false, what)
  })

  it('takes no other kind of file', () => {
    assert.equal(sameCode('a', 'a', 'md'), false)
    assert.equal(sameCode('a: 1', 'a: 1', 'yaml'), false)
    assert.equal(sameCode('a{}', 'a{}', 'css'), false, 'nor CSS without css-tree')
  })
})

describe('format', () => {
  it('formats a minified file, leaving template literals as they are', async () => {
    const { code } = await format('const a=css`a{color:red}`;function f(x){return x+1}', 'js')
    assert.ok(code.split('\n').length > 3)
    assert.match(code, /css`a\{color:red\}`/u)
  })

  it('answers why where it does not', async () => {
    assert.deepEqual(await format('function (', 'js'), { error: 'unformattable' })
    assert.deepEqual(await format('a', 'md'), { error: 'unsupported' })
    assert.deepEqual(await format('a{--x:{foo}}', 'css'), { error: 'pretty-mismatch' })
    assert.deepEqual(await format('[- 1]', 'json'), { error: 'pretty-mismatch' }, 'a number JSON does not have, which oxfmt writes as one it does')
  })

  it('takes a file as Node runs it: a hashbang line ending in blanks, a CommonJS `return` at the top level', async () => {
    assert.deepEqual(await format('#!/usr/bin/env node \nif(process.env.CI)return\nmodule.exports=1e0', 'js'), { code: '#!/usr/bin/env node\nif (process.env.CI) return;\nmodule.exports = 1;\n' })
  })

  it('answers rather than throws where its own check gives out', async () => {
    assert.ok('code' in await format(`x = ${Array.from({ length: 10_000 }, () => 'a').join(' || ')}`, 'js'))
    assert.ok(await format(`["${'x'.repeat(12_000_000)}"]`, 'json'), 'a string longer than a pattern has a stack for')
  })

  it('answers rather than ends the process where a file nests past what oxfmt and the parser have a stack for', async () => {
    const nest = (n, open, middle, close = '') => `${open.repeat(n)}${middle}${close.repeat(n)}`
    for (const [text, extension] of [[nest(2000, '(', '1', ')'), 'js'], [nest(2000, '(', '1', ')'), 'ts'], [nest(20_000, 'f(()=>{', '', '})'), 'js'], [nest(5000, '[', '', ']'), 'json'], [nest(400, 'a{', '', '}'), 'css'],
      [nest(200, '@media a{', '', '}'), 'css'], [`a{b:${nest(800, 'c(', '1', ')')}}`, 'css'], [`a{b:url(${nest(5000, 'c(', '1', ')')})}`, 'css'], [`a{b:url(${'['.repeat(5000)})}`, 'css'],
      // With no bracket, and with one a string holds closing each.
      [nest(3000, 'a=>', 'b'), 'js'], [nest(7000, '!', 'a'), 'js'], [nest(7000, 'if(a)', 'b()'), 'js'], [`a${'.b'.repeat(7000)}`, 'js'], [nest(1500, '(")"+', 'a', ')'), 'js'],
      [nest(20_000, '(")"+', 'a', ')'), 'js'], [nest(20_000, '(/[)"]/,', 'a', ')'), 'js'], [nest(20_000, '`)${', 'a', '}`'), 'js']]) {
      assert.deepEqual(await format(text, extension), { error: 'unformattable' }, text.slice(0, 20))
    }
    assert.deepEqual(await layoutBlankLines(`${nest(20_000, '(', '1', ')')}\n\na()\n`, 'js'), [])
    for (const [text, extension] of [[nest(100, '(', '1', ')'), 'js'], [nest(100, 'f(()=>{', '', '})'), 'js'], [nest(300, 'a=>', 'b'), 'js'], [nest(100, '[', '', ']'), 'json'], [nest(30, '@media a{', '', '}'), 'css'],
      // Nor does a chain, or an `else if`, take as much.
      [`x = new Map()${'.set(a, b)'.repeat(2000)}`, 'js'], [nest(1500, 'if (a) b()\nelse ', 'c()'), 'js'],
      // What strings, comments, regexes and a template's text hold nests nothing, as a shader's `#ifdef` branches that each open a block.
      [`f(${"'(',".repeat(1000)}"${'['.repeat(1000)}") // ${'{'.repeat(1000)}`, 'js'], [`x = [${'/[(]/, /\\(`/, a / b, '.repeat(500)}]`, 'js'],
      [`x = \`don't ${'{'.repeat(1000)}\${\`\${y}(\`}${'{'.repeat(1000)}\``, 'js'],
      [`["${'['.repeat(1000)}"]`, 'json'], [`a{b:"${'('.repeat(100)}"}/*${'{'.repeat(100)}*/`, 'css']]) assert.ok('code' in await format(text, extension), text.slice(0, 20))
  })

  it('ends the line a block comment over more than one ends, indented as its first', async () => {
    const license = '/**\n * @license\n * Copyright 2017 Google LLC\n * SPDX-License-Identifier: BSD-3-Clause\n */'
    assert.deepEqual(await format(`import{a as s}from"x";${license}class e extends s{}`, 'mjs'),
      { code: `import { a as s } from 'x';\n${license}\nclass e extends s {}\n` })
    assert.deepEqual(await format('function f(){/**\n * a\n */return 1}', 'js'), { code: 'function f() {\n  /**\n   * a\n   */\n  return 1;\n}\n' })
    assert.deepEqual(await format('/**\n * a\n *//**\n * b\n */c()', 'js'), { code: '/**\n * a\n */\n/**\n * b\n */\nc();\n' }, 'one after another')
    assert.deepEqual(await format('/* a */f()', 'js'), { code: '/* a */ f();\n' }, 'one on one line keeps it')
    // One holding a line break ends a line to the parser already: `return` returns nothing here, before and after.
    assert.deepEqual(await format('function f(){return/**\n*/1}', 'js'), { code: 'function f() {\n  return;\n  /**\n   */\n  1;\n}\n' })
  })

  it('takes trailing commas it drops and the `|` it leads a union\'s lines with', async () => {
    const union = Array.from({ length: 6 }, (_, i) => `Part${i}WithALongName`).join(' | ')
    const { code } = await format(`import{directive,Directive,PartType,}from"./directive.js";export type Part=${union};`, 'ts')
    assert.match(code, /^import \{ directive, Directive, PartType \} from '\.\/directive\.js';\nexport type Part =\n {2}\| Part0WithALongName\n/u)
    assert.match((await format(`export function isPart(x: unknown): x is ${union} { return true }`, 'ts')).code, /x is\n {2}\| Part0WithALongName\n/u, 'and after a type predicate\'s `is`')
    assert.match((await format(`export type M = { [P in ${union}]: 1 };`, 'ts')).code, /P in\n\s+\| Part0WithALongName\n/u, 'and a mapped type\'s `in`')
    assert.deepEqual(await format("type A =\n  | 'x'", 'ts'), { code: "type A = 'x';\n" }, 'and drops where it leads one type')
  })

  it('writes a template without substitutions as its string, its escapes as written', async () => {
    assert.deepEqual(await format('function f(){var e=k(`div`);return`oncopy`in e?!0:(e.setAttribute(`oncopy`,`return;`),typeof e.oncopy==`function`)}', 'js'),
      { code: 'function f() {\n  var e = k(\'div\');\n  return \'oncopy\' in e\n    ? true\n    : (e.setAttribute(\'oncopy\', \'return;\'), typeof e.oncopy == \'function\');\n}\n' })
    assert.deepEqual(await format('x=`a"b`;y=`it\\\'s`;z=`a\\`b`;w=`\\${x}`;v=`\\u00e9\\n`', 'js'),
      { code: 'x = \'a"b\';\ny = "it\'s";\nz = \'a`b\';\nw = \'${x}\';\nv = \'\\u00e9\\n\';\n' }, 'quoted as oxfmt quotes a string: in single quotes, but where double ones escape less')
    assert.deepEqual(await format('x=tag`a`;y=`a${b}`;z=`a\nb`;function g(){`use strict`}', 'js'),
      { code: 'x = tag`a`;\ny = `a${b}`;\nz = `a\nb`;\nfunction g() {\n  `use strict`;\n}\n' }, 'a tagged one, one with a substitution, one over two lines and a statement kept')
    assert.deepEqual(await format('const a=`x`', 'ts'), { code: 'const a = `x`;\n' }, 'and one in a typed script')
    assert.deepEqual(await format('x=`a"b\\\\"\'`;y="c\\\\\\"d"', 'js'), { code: 'x = \'a"b\\\\"\\\'\';\ny = \'c\\\\"d\';\n' }, 'a quote after an escaped backslash, as a string has one too')
  })

  it('writes `!0` and `!1` as `true` and `false`, as they read', async () => {
    assert.deepEqual(await format('x=!0,y=!1;f(!0,typeof!1,-!0,!!0);r=()=>a?!0:!1', 'js'),
      { code: '((x = true), (y = false));\nf(true, typeof false, -true, !true);\nr = () => (a ? true : false);\n' })
    assert.deepEqual(await format('const a=!0 as const;let b=!1', 'ts'), { code: 'const a = !0 as const;\nlet b = !1;\n' }, 'but where TypeScript types them otherwise')
    assert.deepEqual(await format('function f(a){switch(a){case!1:return!0}return void!0}', 'js'),
      { code: 'function f(a) {\n  switch (a) {\n    case false:\n      return true;\n  }\n  return void true;\n}\n' }, 'set apart from a word it follows')
    assert.deepEqual(await format('x="!0";y=`!1`;z=/!0/;w=[!0n,!00,!0.5,!2];v=!/* c */0', 'js'),
      { code: 'x = \'!0\';\ny = \'!1\';\nz = /!0/;\nw = [!0n, !00, !0.5, !2];\nv = !(/* c */ 0);\n' }, 'anything else kept, a comment within one too')
  })

  it('writes a name as the file does, escapes and all', async () => {
    const [a, b, c] = [esc('0061'), esc('0062'), esc('0063')]
    assert.deepEqual(await format(`var ${a}=1;a.${b};x={${a}:1,${c}};class A{#${a};static ${esc('0275')}x=1;m(){this.#${a}}}`, 'js'),
      { code: `var ${a} = 1;\na.${b};\nx = { ${a}: 1, ${c} };\nclass A {\n  #${a};\n  static ${esc('0275')}x = 1;\n  m() {\n    this.#${a};\n  }\n}\n` })
    assert.deepEqual(await format(`var ${esc('{61}')}b=a${esc('200c')}b`, 'js'), { code: `var ${esc('{61}')}b = a${esc('200c')}b;\n` }, 'a joiner, unseen once read')
    assert.deepEqual(await format(`function f(${a}:string,b?:${esc('0074')}){}`, 'ts'), { code: `function f(${a}: string, b?: ${esc('0074')}) {}\n` }, 'and a typed one')
  })

  it('keeps a comment after the operator, `,`, `?` or `:` it follows', async () => {
    for (const [text, code] of [['x=a&&/* c */\n(b||c)', 'x = a && /* c */ (b || c);\n'], ['x=a+/* c */\nb', 'x = a + /* c */ b;\n'],
      ['x=a?/* c */\nb:c', 'x = a ? /* c */ b : c;\n'], ['x=a?b:/* c */\nc', 'x = a ? b : /* c */ c;\n'], ['f(a,/* c */\nb)', 'f(a, /* c */ b);\n'],
      ['x=a in/* c */\nb', 'x = a in /* c */ b;\n'], ['x=a&&/* c */ /* d */\nb', 'x = a && /* c */ /* d */ b;\n'],
      // One over more than one line still ends its line.
      ['x=a&&/** c\n */\nb', 'x =\n  a && /** c\n   */\n  b;\n']]) assert.deepEqual(await format(text, 'js'), { code }, text)
    // A name's escape repaired alike, a sign after a comment is no operator it moved past.
    for (const sign of ['+', '-']) {
      assert.deepEqual(await format(`var ${esc('0061')}=1;x=y${sign}/* c */${sign}z`, 'js'), { code: `var ${esc('0061')} = 1;\nx = y ${sign} /* c */ ${sign}z;\n` }, sign)
    }
  })

  it('lays an object out by its width alone, not kept over lines where the file breaks one after its `{`', async () => {
    for (const [text, code] of [['f.y("/a/b", {\n  a: true,\n  b: g(parameters)\n})', 'f.y(\'/a/b\', { a: true, b: g(parameters) });\n'],
      ['const o = { a: {\n  b: 1 } }', 'const o = { a: { b: 1 } };\n']]) assert.deepEqual(await format(text, 'js'), { code }, text)
    assert.deepEqual(await format('type T = {\n  a: string; b: number }', 'ts'), { code: 'type T = { a: string; b: number };\n' }, 'an object type')
    const wide = 'x({ alpha: alphaAlphaAlphaAlpha, beta: betaBetaBetaBeta, gamma: gammaGammaGammaGamma, delta: deltaDeltaDelta })'
    const { code } = await format(wide, 'js')
    assert.ok(code.split('\n').length > 3)
    assert.deepEqual(await format(wide.replace('{ ', '{\n'), 'js'), { code }, 'one too wide for a line wraps alike')
  })

  it('lays out JSX\'s children, a space at a line break written `{\' \'}`', async () => {
    assert.deepEqual(await format('const a = (\n    <div>\n        <b />\n        text\n        more\n    </div>\n)\n', 'tsx'), { code: 'const a = (\n  <div>\n    <b />\n    text more\n  </div>\n);\n' })
    assert.deepEqual(await format('x=<ul>{y}<li>one</li> <li>two</li> </ul>', 'jsx'), { code: 'x = (\n  <ul>\n    {y}\n    <li>one</li> <li>two</li>{\' \'}\n  </ul>\n);\n' })
  })

  it('drops an import\'s empty braces after its default, as TypeScript leaves `import a, { type B } from "x"`', async () => {
    for (const [text, extension] of [['import a, {} from "x"', 'js'], ['import a, { } from "x"', 'mjs'], ['import a, {} from "x"', 'ts']]) {
      assert.deepEqual(await format(text, extension), { code: 'import a from \'x\';\n' }, text)
    }
    assert.deepEqual(await format('import {} from "x"', 'js'), { code: 'import {} from \'x\';\n' }, 'braces alone kept')
  })

  it('writes a property written out in full whose value is its key\'s name as its shorthand', async () => {
    for (const [text, code] of [['const o={x:x,y}', 'const o = { x, y };\n'], ['const{x:x,y:y=1}=o', 'const { x, y = 1 } = o;\n'],
      ['f({x:x,y:!0,z:`a`})', 'f({ x, y: true, z: \'a\' });\n'], ['f({x:x});g({a:a})', 'f({ x });\ng({ a });\n']]) assert.deepEqual(await format(text, 'js'), { code }, text)
    assert.deepEqual(await format('const o: T = { x: x }', 'ts'), { code: 'const o: T = { x };\n' }, 'in TypeScript')
    for (const [text, code, what] of [['o={__proto__:__proto__}', 'o = { __proto__: __proto__ };\n', '`__proto__` as it is'],
      ['o={x:/* c */x}', 'o = { x: /* c */ x };\n', 'a comment between them'], ['o={"x":x}', 'o = { \'x\': x };\n', 'a quoted key, as quotes are written'],
      ['o={x:\\u0078}', 'o = { x: \\u0078 };\n', 'the name written otherwise']]) assert.deepEqual(await format(text, 'js'), { code }, what)
  })

  it('writes an arrow whose block holds a `return` alone as its concise body', async () => {
    for (const [text, code] of [['f(x=>{return{a:1}})', 'f(x => ({ a: 1 }));\n'], ['f(x=>({a:1}))', 'f(x => ({ a: 1 }));\n'], ['f(x=>{;return x;;})', 'f(x => x);\n'],
      ['f(x=>{return(a,b)})', 'f(x => (a, b));\n'], ['f(a=>{return b=>{return!0}})', 'f(a => b => true);\n'], ['f(x=>{return{x:x}})', 'f(x => ({ x }));\n']]) {
      assert.deepEqual(await format(text, 'js'), { code }, text)
    }
    assert.deepEqual(await format('f(async(x:T):Promise<U>=>{return await g(x)})', 'ts'), { code: 'f(async (x: T): Promise<U> => await g(x));\n' }, 'async and typed')
    assert.deepEqual(await format('const g=x=>{return someLongFunctionName(x).then(result=>result.value).catch(()=>null)}', 'js'),
      { code: 'const g = x =>\n  someLongFunctionName(x)\n    .then(result => result.value)\n    .catch(() => null);\n' }, 'broken over lines as a concise body is')
    for (const [text, code, what] of [['f(x=>{return})', 'f(x => {\n  return;\n});\n', 'none returned'], ['f(x=>{"use strict";return x})', 'f(x => {\n  \'use strict\';\n  return x;\n});\n', 'a directive'],
      ['f(x=>{// c\nreturn x})', 'f(x => {\n  // c\n  return x;\n});\n', 'a comment before it'], ['f(x=>{return x/* c */})', 'f(x => {\n  return x; /* c */\n});\n', 'and after'],
      ['f(function(){return x})', 'f(function () {\n  return x;\n});\n', 'a function']]) assert.deepEqual(await format(text, 'js'), { code }, what)
  })

  it('holds an `if`\'s one statement bare where the `if` fits on a line, else braced, however the file writes it', async () => {
    for (const text of ['function f(x){if(x===0)return;g()}', 'function f(x){if(x===0){return}g()}', 'function f(x){if(x===0){\n  return;\n}\ng()}']) {
      assert.deepEqual(await format(text, 'js'), { code: 'function f(x) {\n  if (x === 0) return;\n  g();\n}\n' }, text)
    }
    const call = 'someVeryLongFunctionName(argumentNumberOne, argumentNumberTwo, argumentNumberThree)'
    for (const text of [`function f(x){if(x===0)return ${call}}`, `function f(x){if(x===0){return ${call}}}`]) {
      assert.deepEqual(await format(text, 'js'), { code: `function f(x) {\n  if (x === 0) {\n    return ${call};\n  }\n}\n` }, text)
    }
    assert.deepEqual(await format('for(;;){if(a){break}if(b){continue}if(c){throw e}if(d){e()}}', 'js'),
      { code: 'for (;;) {\n  if (a) break;\n  if (b) continue;\n  if (c) throw e;\n  if (d) e();\n}\n' }, 'whichever statement it holds')
    assert.deepEqual(await format('function f(x:number){if(x){return x as T}}', 'ts'), { code: 'function f(x: number) {\n  if (x) return x as T;\n}\n' }, 'in TypeScript')
    for (const text of ['if (a) {\n  ;(b as any).c = d\n}\n', 'if(a){(b as any).c=d;;}']) assert.deepEqual(await format(text, 'ts'), { code: 'if (a) (b as any).c = d;\n' }, 'an empty one beside it')
    assert.deepEqual(await format('if(a){x=1}(g)()', 'js'), { code: 'if (a) x = 1;\ng();\n' }, 'its statement ended where the next would run on')
    for (const [text, code, what] of [['if(a){b()}else{c()}', 'if (a) {\n  b();\n} else {\n  c();\n}\n', 'one with `else` as written'],
      ['if(a){if(b)c()}', 'if (a) {\n  if (b) c();\n}\n', 'an `if` it holds, which an `else` could join'], ['if(a){let x=1}', 'if (a) {\n  let x = 1;\n}\n', 'a declaration'],
      ['if(a){// c\nb()}', 'if (a) {\n  // c\n  b();\n}\n', 'a comment beside its statement in braces'], ['if(a)// c\nb()', 'if (a)\n  // c\n  b();\n', 'or after its test']]) {
      assert.deepEqual(await format(text, 'js'), { code }, what)
    }
  })

  it('drops an empty `//`, and its line where it is alone there, as it would keep a list or object broken over lines', async () => {
    for (const [text, code] of [['const a = [\n  //\n  1, 2\n]', 'const a = [1, 2];\n'], ['const o = {\n  a: 1, //\n  b: 2,\n}', 'const o = { a: 1, b: 2 };\n'],
      ['f(a, //\n  b)', 'f(a, b);\n'], ['a()\r\n  //  \r\nb()\n//', 'a();\nb();\n'], ['// Foo\n//\n// Bar\nx()', '// Foo\n// Bar\nx();\n'],
      ['function f() {\n  return //\n  1\n}', 'function f() {\n  return;\n  1;\n}\n'], ['o = { x: x, //\n}', 'o = { x };\n'], ['!0;!//\n0', 'true;\n!0;\n']]) {
      assert.deepEqual(await format(text, 'js'), { code }, text)
    }
    // Read as the blanks it leaves wherever format() reads blanks alone.
    for (const [text, code] of [['o={x://\nx}', 'o = { x };\n'], ['o={x //\n:\n  //\n  x}', 'o = { x };\n'], ["import a, { //\n} from 'x'", "import a from 'x';\n"],
      ["import a, {\n  //\n} from 'x'", "import a from 'x';\n"], ['f(x=>{//\nreturn x})', 'f(x => x);\n'], ['if(a){//\nb()}', 'if (a) b();\n'],
      ['o={x:///\nx}', 'o = {\n  x: ///\n    x,\n};\n']]) {
      assert.deepEqual(await format(text, 'js'), { code }, text)
    }
    assert.deepEqual(await format('/// <reference types="x" />\n//\nlet a = <b>{//\n}</b>', 'tsx'), { code: '/// <reference types="x" />\nlet a = <b>{}</b>;\n' }, 'in TSX, a directive kept')
    assert.deepEqual(await format('f(/**/a, /* */ b)', 'js'), { code: 'f(/**/ a, /* */ b);\n' }, 'an empty block comment kept')
  })

  it('ends a list broken over lines in a comma, so one an item is added to changes in that line alone', async () => {
    const list = ['alphaAlphaAlphaAlpha: 1', 'betaBetaBetaBeta: 2', 'gammaGammaGammaGammaGamma: 3', 'deltaDeltaDeltaDelta: 4']
    const object = (items) => `const o = { ${items.join(', ')} }`
    const [{ code: before }, { code: after }] = await Promise.all([format(object(list), 'js'), format(object([...list, 'epsilonEpsilonEpsilon: 5']), 'js')])
    assert.equal(before, `const o = {\n${list.map((item) => `  ${item},\n`).join('')}};\n`)
    assert.equal(after, before.replace('};\n', '  epsilonEpsilonEpsilon: 5,\n};\n'), 'the item added alone')
    const call = await format('f(alphaAlphaAlphaAlpha, betaBetaBetaBeta, gammaGammaGammaGammaGamma, deltaDeltaDeltaDelta, epsilonEpsilon)', 'js')
    assert.match(call.code, /\n {2}epsilonEpsilon,\n\);\n$/u, 'and a call\'s arguments')
    assert.deepEqual(await format('const a = [1, 2]', 'js'), { code: 'const a = [1, 2];\n' }, 'none on one line')
  })

  it('writes a script\'s strings in single quotes, but where double ones escape less', async () => {
    assert.deepEqual(await format('a="x";b="it\'s";c=\'y\'', 'js'), { code: 'a = \'x\';\nb = "it\'s";\nc = \'y\';\n' })
    assert.deepEqual(await format('{"a": "b"}', 'json'), { code: '{ "a": "b" }\n' }, 'JSON\'s as JSON has them')
    assert.deepEqual(await format(':root{--font:"Arial"}a{content:"y"}', 'css'), { code: ':root {\n  --font: "Arial";\n}\na {\n  content: "y";\n}\n' },
      'a style sheet\'s as written, as a custom property\'s value is compared so')
  })

  it('formats CSS where css-tree is there to check it', async () => {
    assert.deepEqual(await format('a{color:#ABC;margin:.5EM}', 'css'), { code: 'a {\n  color: #abc;\n  margin: 0.5em;\n}\n' })
    assert.deepEqual(await format('a{color:red;;margin:0;;}', 'css'), { code: 'a {\n  color: red;\n  margin: 0;\n}\n' }, 'a `;` with no declaration dropped')
  })

  it('takes published code minified as it is formatted', async () => {
    for (const file of ['src/names/analyze.js', 'src/renames.js', 'src/layout.js']) {
      const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
      const { code, errors } = minifySync('file.mjs', source, { compress: false, mangle: { toplevel: true }, codegen: { removeWhitespace: true } })
      assert.deepEqual(errors, [])
      const formatted = await format(code, 'mjs')
      assert.ok('code' in formatted, file)
      assert.ok(formatted.code.split('\n').length > 50, file)
    }
  })
})

describe('layoutBlankLines', () => {
  it('numbers a copy\'s blank lines that are its layout alone, from zero', async () => {
    const { code } = await format('function h(){f.y("/a/b",{a:true})\n\nreturn 1}\n\nh()', 'js')
    assert.equal(code, 'function h() {\n  f.y(\'/a/b\', { a: true });\n\n  return 1;\n}\n\nh();\n')
    assert.deepEqual(await layoutBlankLines(code, 'js'), [2, 5])
    assert.deepEqual(await layoutBlankLines('a();\nb();\n', 'js'), [], 'none')
    assert.deepEqual(await layoutBlankLines('a();\n  \t\nb();\n', 'js'), [1], 'blanks alone on it')
  })

  it('leaves out those a template, a string, JSX text or a comment reads', async () => {
    assert.deepEqual(await layoutBlankLines('const s = `a\n\nb`;\n\nconst t = 1;\n/*\n\n*/\nx();\n', 'js'), [3], 'a template\'s and a comment\'s')
    assert.deepEqual(await layoutBlankLines('const s = `a\n\n${b}`;\n\nx();\n', 'js'), [3], 'past a substitution')
    assert.deepEqual(await layoutBlankLines('const e = <p title="x\n\ny">\n  a\n\n  <b />\n</p>;\n\nexport default e;\n', 'jsx'), [7], 'a JSX string\'s and its text\'s')
    assert.deepEqual(await layoutBlankLines('type T = `a\n\nb`;\n\nexport type U = 1;\n', 'ts'), [3], 'a template literal type\'s')
    assert.deepEqual(await layoutBlankLines('type T = `a\n\n${B}\n\n`;\n\nexport type U = 1;\n', 'ts'), [5], 'and past what it substitutes')
    const { code } = await format('x=`a\n\n${(function(){a()\n\nb()})()}`', 'js')
    assert.deepEqual([code, await layoutBlankLines(code, 'js')], ['x = `a\n\n${(function () {\n  a();\n\n  b();\n})()}`;\n', [4]], 'not those of code a template substitutes')
    assert.deepEqual(await layoutBlankLines('a {\n  b: c;\n}\n\n/* x\n\ny */\nd {\n  e: f;\n}\n', 'css'), [3], 'a style sheet\'s comment\'s')
    assert.deepEqual(await layoutBlankLines('{\n  "a": 1,\n\n  "b": 2\n}\n', 'json'), [2], 'JSON\'s')
  })

  it('reads JSON and CSS without oxc\'s peers, as format() does', () => {
    // A node where neither oxc-parser nor oxc-minify can be found.
    const script = `import { registerHooks } from 'node:module'
registerHooks({ resolve(specifier, context, next) {
  if (/^oxc-(?:parser|minify)$/u.test(specifier)) throw Object.assign(new Error('missing'), { code: 'MODULE_NOT_FOUND' })
  return next(specifier, context)
} })
const { layoutBlankLines } = await import(${JSON.stringify(new URL('../pretty.js', import.meta.url).href)})
const lines = await Promise.all([['{\\n  "a": 1,\\n\\n  "b": 2\\n}\\n', 'json'], ['a {\\n  b: c;\\n}\\n\\nd {\\n  e: f;\\n}\\n', 'css']].map(([code, extension]) => layoutBlankLines(code, extension)))
console.log(JSON.stringify(lines))`
    assert.deepEqual(JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' })), [[2], [3]])
  })

  it('numbers none where the copy without them reads otherwise, or can\'t be read', async () => {
    assert.deepEqual(await layoutBlankLines(':root {\n  --x: {\n\n    a: b;\n  };\n}\n\na {\n  b: c;\n}\n', 'css'), [], 'a custom property\'s value, as written')
    assert.deepEqual(await layoutBlankLines('let = ;\n\nx;\n', 'js'), [], 'a script that doesn\'t parse')
    assert.deepEqual(await layoutBlankLines('a\n\nb\n', 'md'), [], 'a kind format() doesn\'t take')
  })
})
