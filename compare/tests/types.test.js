import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cpuUsage } from 'node:process'
import { pathToFileURL } from 'node:url'
import { describe, it } from 'node:test'
import { compareTrees, proveTypeOnly } from '../compare.js'
import { leftover } from '../src/erasure.js'
import { proveTypeOnly as portable } from '../src/types.js'
import { proveWith } from '../src/types.node.js'

// A declaration file is left out of a diff only where it is proven to run nothing: Node reads
// one as the `.ts` it is named, and nothing keeps code out of it.

const tree = (files) => Object.entries(files).map(([name, data]) => ({ name, data }))
const refused = (reason, at) => ({ proven: false, reason, at })

// As tsc writes one, and as @types packages are written by hand.
const EMITTED = `/// <reference types="node" />
import type { Readable } from 'node:stream';
export interface Entry {
    name: string;
    data?: string | Uint8Array; // text or bytes
}
export type Status = 'added' | 'deleted' | 'modified';
export declare function compareTrees(a: Iterable<Entry>, b: Iterable<Entry>): Status[];
export declare class CompareError extends Error {
    path: string | undefined;
    constructor(detail: string, path?: string);
}
export declare const enum Kind { File = 0 }
export declare namespace compareTrees {
    var limit: number;
}
export type { Options } from './options.js';
export type * as streams from './streams.js';
export {};
`
const UMD = `#!/usr/bin/env node
/* Type definitions for lib 1.0 -- \u00E9, \u{1F600} */
export as namespace lib;
declare global {
    interface Window { lib: typeof import('lib') }
}
declare module 'lib' {
    const value: number;
    export default value;
}
namespace Lib { export interface Options {} namespace Inner { type T = 1 } }
import type Value = require('lib');
export default interface Shape { value: Value }
`

describe('Node runs a .d.ts as the .ts it is named', () => {
  it('loads what it imports a type from by name, and runs its code', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'compare-types-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    writeFileSync(join(dir, 'side.mjs'), 'globalThis.compareTypesRan = (globalThis.compareTypesRan ?? 0) + 1\n')
    writeFileSync(join(dir, 'a.d.mts'), "import { type A } from './side.mjs'\nexport declare const x: A\n")
    writeFileSync(join(dir, 'b.d.mts'), 'export declare const x: number\nglobalThis.compareTypesRan += 10\n')
    await import(pathToFileURL(join(dir, 'a.d.mts')).href)
    await import(pathToFileURL(join(dir, 'b.d.mts')).href)
    assert.equal(globalThis.compareTypesRan, 11)
    delete globalThis.compareTypesRan
  })
})

describe('proveTypeOnly', () => {
  it('proves a file that erases whole: its runtime is empty', () => {
    for (const text of ['', '// nothing\n', '\uFEFFdeclare const x: 1\n', 'export type { A }\nexport type * from "m"\n',
      'import type { A } from "m"\nexport declare const x: A\n', 'declare const x = 1, y: 2\n',
      'export declare class A extends f() { static { g() } }\n', 'declare namespace N { const x = 1 }\n']) {
      assert.deepEqual(proveTypeOnly(text), { proven: true, runtime: '', loads: false }, text)
    }
  })

  // The run statements stripping leaves -- module loads and `export {}` -- are the file's `runtime`, which a
  // change must leave untouched to be types only. Imports load their module inline `type` or not.
  it("proves a file's module loads and `export {}` as its runtime", () => {
    assert.deepEqual(proveTypeOnly('export {};\n'), { proven: true, runtime: 'export {};', loads: true })
    assert.deepEqual(proveTypeOnly('declare const x: 1\nexport {}\n'), { proven: true, runtime: 'export {}', loads: true })
    assert.deepEqual(proveTypeOnly("import { X } from 'a'\nexport declare const y: X\n"), { proven: true, runtime: "import { X } from 'a'", loads: true })
    assert.deepEqual(proveTypeOnly("export { X } from 'a'\n"), { proven: true, runtime: "export { X } from 'a'", loads: true })
    assert.deepEqual(proveTypeOnly("export * from 'a'\n"), { proven: true, runtime: "export * from 'a'", loads: true })
    // `export default <identifier>` re-exports a binding by name -- the idiom a declaration file's default
    // export takes -- so it is a run statement, not code: ES module syntax, hence `loads`.
    assert.deepEqual(proveTypeOnly('declare const _d: 1\nexport default _d\n'), { proven: true, runtime: 'export default _d', loads: true })
    assert.deepEqual(proveTypeOnly('#!/usr/bin/env node\ndeclare const x: 1\n'), { proven: true, runtime: '#!/usr/bin/env node', loads: false })
    // A triple-slash directive and a source-map pragma steer a tool though stripping keeps them as comments:
    // they join the runtime, in source order, so a change to one is not types only. Neither is a module load,
    // so a directive- or pragma-only runtime does not gate the module format (`loads` is false).
    assert.deepEqual(proveTypeOnly('declare const x: 1\n//# sourceMappingURL=x.map\n'), { proven: true, runtime: '//# sourceMappingURL=x.map', loads: false })
    // Its const enum, which stripping erases, joins the runtime too (as the next test has it).
    assert.deepEqual(proveTypeOnly(EMITTED), { proven: true, runtime: '/// <reference types="node" />\ndeclare const enum Kind { File = 0 }\nexport {};', loads: true })
    // A type-only specifier within a kept import blanks; the module still loads, so it is runtime.
    const r = proveTypeOnly("import { type A, B } from 'b'\nexport declare const x: A\n")
    assert.equal(r.proven, true)
    assert.match(r.runtime, /^import \{ *B \} from 'b'$/u)
  })

  // An enum erases whole and runs nothing in Node, yet its members are values, not types: tsc writes a const
  // enum's member into the code that reads it (`E.A` emitted as `1`), and a const enum's member may be
  // computed from any enum's. Each joins the runtime wherever it stands, read as the text has it: a comment
  // within one reduced as a run statement's is, its names, its values and the blanks within them kept.
  it('proves an enum as part of its runtime, wherever it stands, a comment within it reduced', () => {
    assert.deepEqual(proveTypeOnly('export declare const enum E { A = 1 }\n'), { proven: true, runtime: 'declare const enum E { A = 1 }', loads: false })
    assert.deepEqual(proveTypeOnly('declare enum E { A }\nexport interface I {}\n'), { proven: true, runtime: 'declare enum E { A }', loads: false })
    const nested = 'declare namespace N { const enum C { A = 1 } }\ndeclare global { const enum G { B } }\n'
      + 'declare module "m" { enum M { C } }\nexport declare namespace O.P { const enum Q { D } }\n'
    assert.deepEqual(proveTypeOnly(nested), { proven: true, runtime: 'const enum C { A = 1 }\nconst enum G { B }\nenum M { C }\nconst enum Q { D }', loads: false })
    const rt = (text) => proveTypeOnly(text).runtime
    assert.equal(rt('declare const enum E { /** a */ A = 1 }\n'), rt('declare const enum E { /** a longer doc */ A = 1 }\n'), "a member's doc")
    assert.equal(rt('/** a */\ndeclare const enum E { A = 1 }\n'), rt('/** another */\ndeclare const enum E { A = 1 }\n'), "the enum's own doc")
    assert.notEqual(rt('declare const enum E { A = "a b" }\n'), rt('declare const enum E { A = "a  b" }\n'), 'the blanks within a value')
    assert.notEqual(rt('declare const enum E { A, B }\n'), rt('declare const enum E { B, A }\n'), 'members reordered, each numbered by its place')
  })

  // An import or re-export whose only specifier is an inline type still loads its module, so it is runtime,
  // not a side-effect load: these prove, the load their runtime.
  it('proves an inline-type-only import or re-export, its load its runtime', () => {
    const imp = proveTypeOnly("import { type A } from 'a'\nexport declare const x: A\n")
    assert.equal(imp.proven, true, 'inline-type import')
    assert.match(imp.runtime, /^import \{\s*\} from 'a'$/u)
    const exp = proveTypeOnly("export { type A } from 'a'\nexport declare const y: 1\n")
    assert.equal(exp.proven, true, 'inline-type re-export')
    assert.match(exp.runtime, /^export \{\s*\} from 'a'$/u)
  })

  // Stripping blanks an inline type specifier to a run of blanks whose width tracks the type's name, and a
  // comment within a kept import would stand verbatim in the runtime; each is reduced so a change touching
  // only those leaves the runtime untouched and the diff stays types only. What stripping keeps stands byte
  // for byte: a module specifier's own blanks among it, so a load of another module still differs.
  it('reduces an inline type specifier and a comment within a kept import, but keeps the module specifier', () => {
    const rt = (text) => proveTypeOnly(text).runtime
    assert.equal(rt("import { type A, B } from 'm'\n"), rt("import { type Longer, B } from 'm'\n"), 'inline-type name change')
    assert.equal(rt("import { B, type A } from 'm'\n"), rt("import { B, type Other } from 'm'\n"), 'trailing inline-type change')
    // A comment and its adjacent blanks collapse together, so adding or changing a comment within a load does
    // not shift the rest: the gap reads the same with no comment, a short one, or a long one.
    assert.equal(rt('import { B } from "m"\n'), rt('import /* c */ { B } from "m"\n'), 'comment added within the import')
    assert.equal(rt('import /* v1 */ { B } from "m"\n'), rt('import /* a longer one */ { B } from "m"\n'), 'comment within the import changed')
    // The module specifier is kept byte for byte: a different module, or one whose own blanks differ, is a
    // different runtime, so such a change is not types only -- the normalization adds no false stamp.
    assert.notEqual(rt('import { B } from "./a b.js"\n'), rt('import { B } from "./a  b.js"\n'), 'specifier blanks are kept')
    assert.notEqual(rt("import { B } from 'm'\n"), rt("import { C } from 'm'\n"), 'a value binding is kept')
  })

  it('proves a file in time linear in its statements', { timeout: 20_000 }, () => {
    const start = cpuUsage()
    const icons = Array.from({ length: 20_000 }, (_, i) => `export * from './icons/Icon${i}';`)
    assert.deepEqual(proveTypeOnly(icons.join('\n')), { proven: true, runtime: icons.join('\n'), loads: true })
    const { user, system } = cpuUsage(start)
    assert.ok(user + system < 2_000_000)
  })

  // `export { type A }` is `export {}` only after stripping removes its specifiers; the source is a value
  // export declaration. `export as namespace N` is left verbatim, invalid as JavaScript, so importing throws.
  it('refuses code: an inline-type export, a namespace export, and arbitrary statements', () => {
    for (const text of ['export { type A }', 'export { type A as B }', 'export { type A, type B }', 'declare const A: 1\nexport { type A }',
      'export as namespace Foo', 'export as namespace Foo;\nexport {}']) {
      assert.equal(proveTypeOnly(text).proven, false, text)
      assert.equal(proveTypeOnly(text).reason, 'code', text)
    }
    assert.deepEqual(proveTypeOnly('declare const x: 1\nexport as namespace N'), refused('code', 19))
    const umd = proveTypeOnly(UMD)
    assert.equal(umd.proven, false)
    assert.equal(umd.reason, 'code')
    assert.ok(UMD.slice(umd.at).startsWith('export as namespace'), 'at the namespace export')
  })

  it('refuses `import = require`, which Node does not strip', () => {
    for (const text of ["import a = require('a')", "export import a = require('a')"]) assert.equal(proveTypeOnly(text).proven, false, text)
  })

  // A declaration file imports to name a type; an import or re-export binding nothing loads a module for
  // its side effects alone -- code a `.d.ts` has no reason to hold, so it is raised, not stamped.
  it('refuses a side-effect import or a bindingless module load, which name no type', () => {
    for (const [text, at] of [["import 'a'", 0], ["import {} from 'a'", 0], ["export {} from 'a'", 0],
      ["import 'a'\nexport {}\n", 0], ["declare const x: 1\nimport 'a'\n", 19]]) {
      assert.deepEqual(proveTypeOnly(text), refused('code', at), text)
    }
  })

  it('refuses code, and anything else stripping leaves but comments', () => {
    for (const [text, at] of [['console.log(1)', 0], ['declare const x: 1; f()', 20], ['export class A { m(): void }', 0], ['abstract class A {}', 0],
      ['enum E { A }', 0], ['namespace N { export const x = 1 }', 0], ['namespace N { declare const x: 1 }', 0], ['namespace N { declare namespace M { const x = 1 } }', 0],
      ['@d declare class A {}', 0], ['declare const x: 1\nexport default {}', 19], ['export { x }', 0], ['export = x', 0], ['"use strict"', 0], ['type A = 1;;', 11],
      ['declare const x: 1 // c\u2028f()', 24], ['let x: number', 0], ['import A = B.C', 0]]) {
      assert.deepEqual(proveTypeOnly(text), refused('code', at), text)
    }
  })

  it('refuses what Node or oxc finds an error in, what only a declaration file may write among it', () => {
    for (const [text, at] of [['export const x: number', null], ['type A = 1 /* unclosed', null], ['declare const x: 1\n<!-- a comment to a script', null],
      ['declare namespace N { f() }', 22]]) {
      assert.deepEqual(proveTypeOnly(text), refused('unparsed', at), text)
    }
  })

  it('throws where the input is neither a well-formed string nor bytes', () => {
    for (const bad of [null, undefined, 42, {}, [0x61], 'type A = "\uD800"', '\uFEFFtype A = "\uDC00"', 'declare const x: 1 // \uDBFF']) {
      assert.throws(() => proveTypeOnly(bad), TypeError, String(bad))
    }
    assert.deepEqual(proveTypeOnly(Buffer.from('type A = 1')), { proven: true, runtime: '', loads: false }, "a Buffer's bytes, as its text")
  })
})

// Node reads a file's bytes as UTF-8, and the proof compares what its stripping leaves with the text unit for
// unit: a text proves something of the file only where it is those bytes decoded, which they must be.
describe('proveTypeOnly reads a file from its bytes only where they are UTF-8', () => {
  const utf8 = (text) => new TextEncoder().encode(text)
  const latin1 = (text) => Uint8Array.from(text, (unit) => unit.codePointAt(0))

  it('proves bytes that are UTF-8 as their text, and refuses bytes that are not, which a decoding reads as another', () => {
    for (const text of [EMITTED, UMD, '﻿type A = "é\u{1F600}"\n', "import { type A } from 'ü'\nexport type B = A\n", 'let x = 1\n']) {
      assert.deepEqual(proveTypeOnly(utf8(text)), proveTypeOnly(text), text)
    }
    const bytes = latin1('export type A = "é";\n')
    assert.deepEqual(proveTypeOnly(bytes), refused('unparsed', null), "é as Latin-1's one byte")
    assert.deepEqual(proveTypeOnly(new TextDecoder().decode(bytes)), { proven: true, runtime: '', loads: false }, 'a text it decodes to proves, of no file')
    // An overlong NUL, a surrogate, a code point past U+10FFFF, a sequence cut short: each in a comment.
    for (const wrong of [[0xc0, 0x80], [0xed, 0xa0, 0x80], [0xf4, 0x90, 0x80, 0x80], [0xe4, 0xb8]]) {
      assert.deepEqual(proveTypeOnly(Uint8Array.of(0x2f, 0x2f, 0x20, ...wrong, 0x0a)), refused('unparsed', null), String(wrong))
    }
    assert.throws(() => proveTypeOnly([0x61]), TypeError)
  })

  it('stamps a declaration file given as bytes only where they are UTF-8', () => {
    const [before, after] = [latin1('export type A = "é";\n'), latin1('export type A = "è";\n')]
    const [change] = compareTrees(tree({ 'a.d.ts': before }), tree({ 'a.d.ts': after }))
    assert.equal(change.typeOnly, undefined, 'not UTF-8: no text is either file')
    assert.equal(new TextDecoder().decode(before), new TextDecoder().decode(after), 'decoded, the two read alike')
    const [utf8Change] = compareTrees(tree({ 'a.d.ts': utf8('export type A = "é";\n') }), tree({ 'a.d.ts': utf8('export type A = "è";\n') }))
    assert.equal(utf8Change.typeOnly, true, 'UTF-8, stamped')
  })
})

describe("proveTypeOnly holds oxc's tree and Node's stripping to each other", () => {
  const text = 'declare const x: 1 // c\n'
  // Node's stripping, but for `text`, which it strips as given; or throws, where given a function.
  const strip = (code, of = text) => (t, { mode }) => {
    if (t !== of) return stripTypeScriptTypes(t, { mode })
    if (typeof code === 'function') return code()
    return code
  }
  const throwing = (code, Kind = Error) => () => {
    throw Object.assign(new Kind('stripping failed'), { code })
  }

  it('proves nothing where Node strips nothing, or has no stripping', () => {
    assert.deepEqual(proveWith(text, strip(text.replace(/[^\n]/gu, ' '))), { proven: true, runtime: '', loads: false }, 'comments blanked too')
    assert.deepEqual(proveWith(text, undefined), refused('unsupported', null))
    assert.deepEqual(proveWith(text, throwing('ERR_NO_TYPESCRIPT')), refused('unsupported', null))
    assert.deepEqual(portable(text), refused('unsupported', null), 'nor off Node')
    // A fresh result each call, never a shared object a caller could mutate into another's.
    assert.notStrictEqual(proveWith(text, undefined), proveWith(text, undefined))
  })

  it('takes any blank but a line break for one stripping writes, as it writes one of as many UTF-8 bytes', () => {
    const wide = 'type A = "\u00E9\u4E00\u{1F600}" /* \u4E00 */\ninterface B { /** \u4E00\u{1F600} */ b: "\u3000" }\n'
    assert.deepEqual(proveTypeOnly(wide), { proven: true, runtime: '', loads: false })
    assert.deepEqual(proveWith(text, strip('\u3000\u2002\t\v\f\u00A0\uFEFF            // c\n')), { proven: true, runtime: '', loads: false })
  })

  // amaro 1.2 on, Node's stripping since, writes a space for each unit it erases, where 1.1 wrote a blank of
  // its bytes: as Node strips here, each unit it changed a space. Trusted as 1.1 is, it proves alike.
  it('trusts a stripping that writes a space for each unit it erases, as amaro 1.2 does, and proves as with 1.1', () => {
    const spaced = (t, { mode }) => {
      const code = stripTypeScriptTypes(t, { mode })
      if (mode !== 'strip') return code
      let out = ''
      for (let i = 0; i < code.length; i++) out += code[i] === t[i] ? code[i] : ' '
      return out
    }
    const wide = 'type A = "\u00E9\u4E00\u{1F600}" /* \u4E00 */\ninterface B { /** \u4E00\u{1F600} */ b: "\u3000" }\n'
    const loads = "import { type \u00C4, b } from '\u00FC\u{1F600}'\nexport type T = \"\u4E00\" | b\nexport declare const \u00E9: T\n"
    assert.deepEqual(proveWith(wide, spaced), { proven: true, runtime: '', loads: false })
    for (const t of [text, wide, loads, EMITTED, UMD, '\uFEFF// \u4E00\ntype A = "\u00E9"\n', 'let x: "\u00E9" = 1\n']) assert.deepEqual(proveWith(t, spaced), proveTypeOnly(t), t)
    const tabbed = (t, { mode }) => spaced(t, { mode }).replaceAll(' ', '\t')
    assert.deepEqual(proveWith(text, tabbed), refused('unsupported', null), 'a stripping that writes neither, untrusted still')
  })

  it('refuses where stripping keeps what oxc finds erased, or blanks otherwise', () => {
    assert.deepEqual(proveWith(text, strip(text)), refused('disagree', 0), 'kept whole')
    assert.deepEqual(proveWith(text, strip('                   f() \n')), refused('disagree', 19), 'a comment written over')
    assert.deepEqual(proveWith(text, strip('                   // c ')), refused('disagree', 23), 'a line break blanked')
    assert.deepEqual(proveWith(text, strip('                   // c')), refused('disagree', null), 'a unit dropped')
    assert.deepEqual(proveWith(text, strip('\n                  // c\n')), refused('disagree', 0), 'a line break written')
    const added = 'declare const x: 1\n/* a */'
    assert.deepEqual(proveWith(added, strip('                  \n/* a */f', added)), refused('disagree', null), 'a unit added')
    assert.deepEqual(proveWith(text, strip('                  x// c\n')), refused('disagree', 18))
  })

  // Node 26 has no transform mode, and refuses it as an argument: the proof asks for strip mode alone.
  it('proves on a Node whose stripping has no transform mode, as Node 26 has none', () => {
    const stripOnly = (t, { mode }) => {
      if (mode !== 'strip') throw Object.assign(new TypeError(`The property 'options.mode' must be one of: 'strip'. Received '${mode}'`), { code: 'ERR_INVALID_ARG_VALUE' })
      return stripTypeScriptTypes(t, { mode })
    }
    for (const t of [text, EMITTED, UMD, "import { type A } from 'a'\nexport type B = A\n", 'let x = 1\n', 'enum E { A }\n', 'namespace N { export type T = 1 }\n']) {
      assert.deepEqual(proveWith(t, stripOnly), proveTypeOnly(t), t)
    }
    assert.deepEqual(proveWith(text, stripOnly), { proven: true, runtime: '', loads: false }, 'trusted still, asked again')
  })

  it('refuses where stripping refuses the text', () => {
    assert.deepEqual(proveWith(text, strip(throwing('ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX'))), refused('disagree', null))
  })

  // Stopped partway, Node's stripping may throw on every text from then on: one that failed so once is
  // trusted no more, whatever it does after.
  it('asks nothing more of a stripping that threw anything but its refusal, or strips the canary wrong', () => {
    const overflowing = strip(throwing(undefined, RangeError))
    assert.deepEqual(proveWith(text, overflowing), refused('unparsed', null), 'not read whole, so not for oxc to read')
    assert.deepEqual(proveWith('type A = 1', overflowing), refused('unsupported', null), 'nor anything after')
    const stopped = strip(throwing('ERR_INTERNAL_ASSERTION'), 'type A = 1')
    assert.deepEqual(proveWith(text, stopped), { proven: true, runtime: '', loads: false })
    assert.deepEqual(proveWith('type A = 1', stopped), refused('unparsed', null))
    assert.deepEqual(proveWith(text, stopped), refused('unsupported', null))
    const wrong = (t, options) => (t.startsWith('let a') ? t : stripTypeScriptTypes(t, options))
    assert.deepEqual(proveWith(text, wrong), refused('unsupported', null), 'the canary kept whole')
    assert.deepEqual(proveTypeOnly(text), { proven: true, runtime: '', loads: false }, "and Node's own stripping still trusted")
  })
})

describe('what Node leaves of a declaration file, read token by token', () => {
  it('may hold blanks, comments, a hashbang first, and `export {}` with any trailing `;`', () => {
    for (const text of ['', ' \t\n\r\v\f\u00A0\uFEFF\u2028\u2029\u3000', '// a\n/* b\n */', '#!/usr/bin/env node\n// x', 'export {};', 'export {        }\n',
      'export /* a */ { // b\n}', 'export {}\nexport {}']) assert.equal(leftover(text), -1, text)
  })

  it('holds nothing else, a bare `;` and `export as namespace N` among it', () => {
    for (const [text, at] of [['f()', 0], ['// a\u2028f()', 5], ['// a\u2029f()', 5], ['/* a', 0], ['<!-- a', 0], ['--> a', 0], [';', 0], ["export {} from 'a'", 10],
      ['export * from "a"', 0], ['exports {}', 0], ['export\u200C{}', 0], ['export as namespace Foo', 0], ['export as namespace a.b', 0], [' #!/a', 1],
      ['export default {}', 0], ['"use strict"', 0], ['export {}\nx', 10]]) assert.equal(leftover(text), at, text)
  })
})

describe('compareTrees stamps a declaration file holding types alone on each side', () => {
  const stamps = (a, b, options) => compareTrees(tree(a), tree(b), options).map(({ status, old, new: fresh, typeOnly }) => [`${status} ${(fresh ?? old).path}`, typeOnly])

  it('modified, added and deleted, statuses alone too', () => {
    const a = { 'a.d.ts': 'export declare const a: 1\n', 'b.d.mts': 'export interface B {}\n', 'c.d.cts': 'declare const c: 1\n', 'd.d.css.ts': 'declare const d: 1\n' }
    const b = { 'a.d.ts': 'export declare const a: 2\n', 'b.d.mts': 'export interface B { b: 1 }\n', 'e.d.ts': '// nothing\n' }
    const expected = [['modified a.d.ts', true], ['modified b.d.mts', true], ['deleted c.d.cts', true], ['deleted d.d.css.ts', true], ['added e.d.ts', true]]
    assert.deepEqual(stamps(a, b, { renames: false }), expected)
    assert.deepEqual(stamps(a, b, { renames: false, lines: false }), expected)
  })

  it('none where either side holds anything else, or is no declaration file', () => {
    const changes = stamps(
      { 'a.d.ts': 'export declare const a: 1\n', 'b.d.ts': 'export declare const b: 1\n', 'c.ts': 'export type C = 1\n', 'd.d.ts': 'export interface D {}\n',
        'e.d.ts': 'export interface E {}\n', 'f.d.ts': new Uint8Array([0xFF]) },
      { 'a.d.ts': 'export declare const a: 1\nglobalThis.a = 1\n', 'b.d.ts': "import { type B } from './b.js'\n", 'c.ts': 'export type C = 2\n',
        'd.js': 'export interface D {}\n', 'e.d.ts': 'export interface E { e: 1 }\0\n', 'f.d.ts': 'declare const f: 1\n' }, { renames: false })
    assert.deepEqual(changes, [['modified a.d.ts', undefined], ['modified b.d.ts', undefined], ['modified c.ts', undefined], ['deleted d.d.ts', true],
      ['added d.js', undefined], ['modified e.d.ts', undefined], ['modified f.d.ts', undefined]])
    const link = compareTrees(tree({ 'a.d.ts': 'declare const a: 1\n' }), [{ name: 'a.d.ts', type: 'symlink', linkname: 'a.js' }])
    assert.equal(link[0].typeOnly, undefined, 'a link, which may lead anywhere')
  })

  // A mode changing, an executable bit set, is a change even where the content is types alone: a `.d.ts`
  // with a Node hashbang goes from denied to running once executable, which a consumer must not miss.
  it('none where the mode changed, stamped where it held and only types did', () => {
    const entry = (mode) => [{ name: 'a.d.ts', data: '#!/usr/bin/env node\nexport declare const a: 1\n', mode }]
    assert.equal(compareTrees(entry(0o644), entry(0o755))[0].typeOnly, undefined, 'the mode changed')
    const typed = (c) => [{ name: 'a.d.ts', data: `#!/usr/bin/env node\nexport declare const a: ${c}\n`, mode: 0o644 }]
    assert.equal(compareTrees(typed(1), typed(2))[0].typeOnly, true, 'the mode held, only types changed')
  })

  // An enum's members compile into the code that reads them, so a change to one is not types only, as tsc,
  // reading `Role.Admin` of this file, writes its value where it is read; a change to its docs, or to the
  // types beside it, still is.
  it('none where an enum changed, as its members compile into what reads them', () => {
    const roles = (admin, doc = 'a') => `/** ${doc} */\nexport declare const enum Role {\n    User = 1,\n    /** ${doc} */\n    Admin = ${admin}\n}\nexport interface User { role: Role }\n`
    assert.deepEqual(stamps({ 'a.d.ts': roles(4) }, { 'a.d.ts': roles(1) }, { renames: false }), [['modified a.d.ts', undefined]], 'a value')
    assert.deepEqual(stamps({ 'a.d.ts': roles(4) }, { 'a.d.ts': roles(4, 'b, said otherwise') }, { renames: false }), [['modified a.d.ts', true]], 'its docs alone')
    assert.deepEqual(stamps({ 'a.d.ts': roles(4) }, { 'a.d.ts': `${roles(4)}export type Other = 1\n` }, { renames: false }), [['modified a.d.ts', true]], 'types beside it')
    // A const enum's member computed from an enum that is none is written as that one's value, so it changes with it.
    const based = (admin) => `export declare enum Base { Admin = ${admin} }\nexport declare const enum Role { Admin = Base.Admin }\n`
    assert.deepEqual(stamps({ 'a.d.ts': based(4) }, { 'a.d.ts': based(1) }, { renames: false }), [['modified a.d.ts', undefined]], 'an enum another is computed from')
    const nested = (value) => `export declare namespace N {\n    const enum E { A = ${value} }\n}\n`
    assert.deepEqual(stamps({ 'a.d.ts': nested(1) }, { 'a.d.ts': nested(2) }, { renames: false }), [['modified a.d.ts', undefined]], 'within a namespace')
    assert.deepEqual(stamps({}, { 'a.d.ts': nested(1) }, { renames: false }), [['added a.d.ts', undefined]], 'added')
    assert.deepEqual(stamps({ 'a.d.ts': nested(1) }, {}, { renames: false }), [['deleted a.d.ts', undefined]], 'deleted')
  })

  it('a rename where both are declaration files', () => {
    const text = 'export declare const a: 1\nexport declare const b: 2\nexport declare const c: 3\n'
    assert.deepEqual(compareTrees(tree({ 'a.d.ts': text }), tree({ 'b.d.ts': text })).map(({ status, typeOnly }) => [status, typeOnly]), [['renamed', true]])
    assert.deepEqual(compareTrees(tree({ 'a.d.ts': text }), tree({ 'a.js': text })).map(({ status, typeOnly }) => [status, typeOnly]), [['renamed', undefined]])
  })

  // A change to or from `export as namespace N` flips the file between importable and throwing on import,
  // so it is not type-only however little of the rest is code.
  it('none where a side gains a namespace export, left as invalid JavaScript', () => {
    for (const ext of ['d.ts', 'd.mts']) {
      assert.deepEqual(stamps({ [`a.${ext}`]: 'declare const a: 1\n' }, { [`a.${ext}`]: 'export as namespace A\n' }, { renames: false }), [[`modified a.${ext}`, undefined]])
    }
    assert.deepEqual(stamps({}, { 'a.d.ts': 'export as namespace A\n' }, { renames: false }), [['added a.d.ts', undefined]])
  })

  // The same runtime -- a bare `export {}`, or a module load -- on both sides cancels: the change between
  // them touches only erased types. A modification keeps its path and so its module format; a one-sided add
  // or removal changes the runtime and never stamps.
  it('cancels a runtime unchanged on both sides of a modification, whatever the extension', () => {
    for (const ext of ['d.ts', 'd.mts', 'd.cts', 'd.css.ts']) {
      for (const run of ['export {}', "import { X } from './x.js'"]) {
        assert.deepEqual(stamps({ [`a.${ext}`]: `${run}\nexport declare const x: 1\n` }, { [`a.${ext}`]: `${run}\nexport declare const x: 2\n` }, { renames: false }), [[`modified a.${ext}`, true]], `${ext} ${run}`)
        // Added or removed on one side alone: the runtimes differ.
        assert.deepEqual(stamps({ [`a.${ext}`]: 'declare const x: 1\n' }, { [`a.${ext}`]: `${run}\ndeclare const x: 1\n` }, { renames: false }), [[`modified a.${ext}`, undefined]], `${ext} ${run}`)
      }
    }
    // An import changing -- a different module loaded -- is a runtime change, not types only.
    assert.deepEqual(stamps({ 'a.d.ts': "import { X } from './x.js'\nexport declare const y: X\n" }, { 'a.d.ts': "import { X } from './y.js'\nexport declare const y: X\n" }, { renames: false }), [['modified a.d.ts', undefined]])
    // An inline type specifier changing within an otherwise unchanged load touches only erased types: the
    // value binding and the module are the same, so it is stamped though stripping blanks the specifier to a
    // different width on each side.
    assert.deepEqual(stamps({ 'a.d.ts': "import { type A, X } from './x.js'\nexport declare const y: A | X\n" }, { 'a.d.ts': "import { type Longer, X } from './x.js'\nexport declare const y: Longer | X\n" }, { renames: false }), [['modified a.d.ts', true]])
    // An added or deleted file with a runtime: the side not there is empty, so not stamped; one that erases whole is.
    assert.deepEqual(stamps({ 'a.d.mts': 'export {}\n' }, {}, { renames: false }), [['deleted a.d.mts', undefined]])
    assert.deepEqual(stamps({}, { 'a.d.ts': 'export declare const x: 1\n' }, { renames: false }), [['added a.d.ts', true]])
    for (const run of ["import { X } from './x.js'", 'export {}\nexport {}', '#!/usr/bin/env node\nexport {}', '/// <reference types="node" />\nexport {};']) {
      assert.deepEqual(stamps({}, { 'a.d.ts': `${run}\ndeclare const x: 1\n` }, { renames: false }), [['added a.d.ts', undefined]], run)
    }
  })

  // An added file whose runtime is a single bare `export {}` is stamped: nothing loaded it before, and
  // whatever loads it now, a change of its own, runs nothing of it as a module and throws on it as CommonJS,
  // so no extension's format is needed. A deleted one is not.
  it('stamps an added declaration file whose runtime is a single bare `export {}`', () => {
    for (const ext of ['d.ts', 'd.mts', 'd.cts', 'd.css.ts']) {
      for (const text of ['export {};\n', 'export {}', 'export{}', 'export /* a */ { } ;\n', 'declare global {\n  interface Window { z: 1 }\n}\nexport {};\n']) {
        assert.deepEqual(stamps({}, { [`a.${ext}`]: text }, { renames: false }), [[`added a.${ext}`, true]], `${ext} ${text}`)
      }
    }
    assert.deepEqual(stamps({}, { 'a.d.ts': 'export {};\n' }, { renames: false, lines: false }), [['added a.d.ts', true]], 'statuses alone')
    assert.deepEqual(stamps({}, { 'a.ts': 'export {};\n' }, { renames: false }), [['added a.ts', undefined]], 'no declaration file')
  })

  // A runtime cancels across a rename between two extensions that fix the same module format -- two `.d.ts`
  // (both package-resolved), two `.d.mts`, or two `.d.cts`. A module load or `export {}` runs as a module on
  // one side and throws as CommonJS on the other, so a rename whose extensions fix different formats does not
  // cancel; two of a kind share a format, read from the extension, a differing `package.json` not traced.
  it('cancels a runtime on a rename only between extensions that fix the same module format', () => {
    for (const run of ['export {}', "import { X } from './x.js'"]) {
      const text = `${run}\nexport declare const a: X\n`
      const stamp = (from, to) => compareTrees(tree({ [from]: text }), tree({ [to]: text }))[0].typeOnly
      assert.equal(stamp('a.d.mts', 'b.d.cts'), undefined, `module to commonjs: ${run}`)
      assert.equal(stamp('a.d.ts', 'b.d.mts'), undefined, `the package to a module: ${run}`)
      assert.equal(stamp('a.d.mts', 'b.d.mts'), true, `module to module: ${run}`)
      assert.equal(stamp('a.d.cts', 'b.d.cts'), true, `commonjs to commonjs: ${run}`)
      assert.equal(stamp('a.d.ts', 'b.d.ts'), true, `the package both ways: ${run}`)
      // Two `.d.ts` share a format read from the extension; a differing governing `package.json` at the
      // destination could flip it, but that is the move's doing, not traced here, so this still cancels.
      assert.equal(stamp('esm/a.d.ts', 'cjs/a.d.ts'), true, `across packages, format not traced: ${run}`)
      // The directory does not matter: a rename is taken by its matching source, and where a relative load
      // resolves once the file moves is the rename's doing, shown as a rename, not traced. Only the fixed
      // format gates it, so a same-format rename to another directory still cancels.
      assert.equal(stamp('one/a.d.mts', 'two/a.d.mts'), true, `another directory, same format: ${run}`)
    }
    // Erasing whole, with no runtime, a rename across formats is still type-only.
    const erased = 'export declare const a: 1\nexport declare const b: 2\n'
    assert.equal(compareTrees(tree({ 'a.d.mts': erased }), tree({ 'b.d.cts': erased }))[0].typeOnly, true)
    // A hashbang is not format-sensitive, so a hashbang-only runtime cancels across a rename of any format,
    // and a package-resolved one too; only a module load or `export {}` gates the format.
    const hashbang = '#!/usr/bin/env node\nexport declare const a: 1\n'
    const stampHb = (from, to) => compareTrees(tree({ [from]: hashbang }), tree({ [to]: hashbang }))[0].typeOnly
    assert.equal(stampHb('a.d.mts', 'b.d.cts'), true, 'hashbang across formats')
    assert.equal(stampHb('a.d.ts', 'b.d.ts'), true, 'hashbang, package-resolved')
  })

  // Real lit-html directive .d.ts files: value imports of their base classes and a source-map pragma, all
  // unchanged across the version bump, with only an interface modifier and a comment touched -- a types-only
  // modification. The pragma, kept on both sides, cancels; only a change to it would stand in the way.
  it('stamps a directive declaration whose value imports and pragma are unchanged', () => {
    const litHtml = (readonly, falsy) => `import { AttributePart, noChange } from '../lit-html.js';\n` +
      `import { Directive, DirectiveParameters, PartInfo } from '../directive.js';\n` +
      `export interface ClassInfo {\n    ${readonly}[name: string]: string | boolean | number;\n}\n` +
      `declare class ClassMapDirective extends Directive {\n    render(classInfo: ClassInfo): string;\n}\n` +
      `// a directive; a ${falsy} value removes the class\nexport declare const classMap: (classInfo: ClassInfo) => unknown;\nexport type { ClassMapDirective };\n` +
      `//# sourceMappingURL=class-map.d.ts.map\n`
    assert.deepEqual(stamps({ 'class-map.d.ts': litHtml('readonly ', 'falsey') }, { 'class-map.d.ts': litHtml('', 'falsy') }, { renames: false }), [['modified class-map.d.ts', true]])
  })

  // A triple-slash directive and a source-map pragma steer a tool though they are comments: the same one on
  // both sides cancels like any runtime, but a change to one is not types only.
  it('holds a directive or a pragma to match across a change', () => {
    const ref = (types, c) => `/// <reference types="${types}" />\nexport declare const x: ${c}\n`
    assert.deepEqual(stamps({ 'a.d.ts': ref('node', 1) }, { 'a.d.ts': ref('node', 2) }, { renames: false }), [['modified a.d.ts', true]], 'directive unchanged')
    assert.deepEqual(stamps({ 'a.d.ts': ref('node', 1) }, { 'a.d.ts': ref('bun', 1) }, { renames: false }), [['modified a.d.ts', undefined]], 'directive changed')
    // TypeScript lowercases the tag before matching, so a mixed-case tag is a directive all the same: it joins
    // the runtime and a change to it is not types only. (The pragma name stays case-sensitive, as V8 reads it.)
    const upper = (types, c) => `/// <REFERENCE types="${types}" />\nexport declare const x: ${c}\n`
    assert.equal(proveTypeOnly(upper('node', 1)).runtime, '/// <REFERENCE types="node" />', 'mixed-case directive joins the runtime')
    assert.deepEqual(stamps({ 'a.d.ts': upper('node', 1) }, { 'a.d.ts': upper('node', 2) }, { renames: false }), [['modified a.d.ts', true]], 'mixed-case directive unchanged')
    assert.deepEqual(stamps({ 'a.d.ts': upper('node', 1) }, { 'a.d.ts': upper('bun', 1) }, { renames: false }), [['modified a.d.ts', undefined]], 'mixed-case directive changed')
    // Only TypeScript's named tags are directives; a `/// <summary>` or other triple-slash comment is prose,
    // so changing it alongside types is still types only. A named tag without an attribute (`/// <reference>`)
    // is not a directive either -- a real one carries an attribute, so whitespace follows the name.
    for (const tag of ['<summary>', '<reference>', '<reference/>', '<amd-module>']) {
      const doc = (text, c) => `/// ${tag}${text}\nexport declare const x: ${c}\n`
      assert.deepEqual(stamps({ 'a.d.ts': doc('old', 1) }, { 'a.d.ts': doc('new', 2) }, { renames: false }), [['modified a.d.ts', true]], `prose: ${tag}`)
    }
    // Below the first declaration a triple-slash directive is ineffective, so moving it out of the prologue
    // is a change; an ineffective directive on both sides is ignored and does not block stamping.
    const below = (c) => `export declare const x: ${c}\n/// <reference types="node" />\n`
    assert.deepEqual(stamps({ 'a.d.ts': ref('node', 1) }, { 'a.d.ts': below(1) }, { renames: false }), [['modified a.d.ts', undefined]], 'directive moved below a declaration')
    assert.deepEqual(stamps({ 'a.d.ts': below(1) }, { 'a.d.ts': below(2) }, { renames: false }), [['modified a.d.ts', true]], 'ineffective directive both sides')
    const map = (name, c) => `export declare const x: ${c}\n//# sourceMappingURL=${name}\n`
    assert.deepEqual(stamps({ 'a.d.ts': map('a.map', 1) }, { 'a.d.ts': map('a.map', 2) }, { renames: false }), [['modified a.d.ts', true]], 'pragma unchanged')
    assert.deepEqual(stamps({ 'a.d.ts': map('a.map', 1) }, { 'a.d.ts': map('b.map', 1) }, { renames: false }), [['modified a.d.ts', undefined]], 'pragma changed')
    // A comment that is not an effective pragma -- no whitespace after `#`, or an empty value -- is prose:
    // out of the runtime, so a change to it stays types only.
    const prose = (url, c) => `export declare const x: ${c}\n//#sourceMappingURL=${url}\n`
    assert.deepEqual(stamps({ 'a.d.ts': prose('old.map', 1) }, { 'a.d.ts': prose('new.map', 2) }, { renames: false }), [['modified a.d.ts', true]], 'no-space pragma is prose')
    assert.equal(proveTypeOnly('//# sourceMappingURL=\nexport declare const x: 1\n').runtime, '', 'empty-value pragma is prose')
    // The engine skips blanks between `=` and the value (`//# sourceMappingURL=  a.map` names `a.map`), so a
    // pragma so spelled is real: it joins the runtime and a change to its value is not types only.
    const spaced = (name, c) => `export declare const x: ${c}\n//# sourceMappingURL=  ${name}\n`
    assert.equal(proveTypeOnly(spaced('a.map', 1)).runtime, '//# sourceMappingURL=  a.map', 'spaced-value pragma joins the runtime')
    assert.deepEqual(stamps({ 'a.d.ts': spaced('a.map', 1) }, { 'a.d.ts': spaced('a.map', 2) }, { renames: false }), [['modified a.d.ts', true]], 'spaced-value pragma unchanged')
    assert.deepEqual(stamps({ 'a.d.ts': spaced('a.map', 1) }, { 'a.d.ts': spaced('b.map', 1) }, { renames: false }), [['modified a.d.ts', undefined]], 'spaced-value pragma changed')
  })
})
