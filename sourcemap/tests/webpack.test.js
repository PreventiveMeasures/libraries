import assert from 'node:assert/strict'
import { cpuUsage } from 'node:process'
import { describe, it } from 'node:test'
import { bundleEdges } from '@preventive/sourcemap/edges.js'
import { bundleEdges as liteEdges } from '@preventive/sourcemap/edges-lite.js'
import { bundle as fixture } from './fixtures.js'
import { handWritten, minified, shown } from './helpers.js'

// webpack keeps a module apart as a factory in a table by its id, and its
// require calls name that id, so an edge is exact; the modules it
// concatenates into one scope read as any scope-hoisted bundle does.

describe('the fixture project (see fixtures.js), as webpack bundled it', () => {
  it('in development: every import, ext\'s as the external webpack left it', () => {
    assert.deepEqual(shown(bundleEdges(...fixture('webpack-development')).edges), [
      'node_modules/cjsdep/index.js -> node_modules/cjsdep/inner.js [dependency]',
      'node_modules/dep/index.js -> node_modules/dep/util.js [dependency]',
      'src/a.js -> src/b.js [dependency]',
      'src/index.js -> (ext, package ext) [dependency]',
      'src/index.js -> node_modules/cjsdep/index.js [dependency]',
      'src/index.js -> node_modules/dep/index.js [dependency]',
      'src/index.js -> src/a.js [dependency]',
      'src/index.js -> src/dead.js [dependency]',
      'src/index.js -> src/side.js [dependency]',
    ])
  })

  it('in production: the CommonJS modules by id, the concatenated ones by name', () => {
    // The minifier folded a() + b() and fromDep() into constants, and
    // side.js's one statement has no name to it.
    assert.deepEqual(shown(bundleEdges(...fixture('webpack-production')).edges), [
      'node_modules/cjsdep/index.js -> node_modules/cjsdep/inner.js [dependency]',
      'src/index.js -> (ext, package ext) [dependency]',
      'src/index.js -> node_modules/cjsdep/index.js [dependency]',
      'src/index.js -> node_modules/dep/index.js [reference]',
      'src/index.js -> src/a.js [reference]',
    ])
  })

  it('which edges-lite.js does not read', () => {
    for (const name of ['webpack-development', 'webpack-production']) assert.throws(() => liteEdges(...fixture(name)), /not a Metro bundle/u)
  })
})

// Bundles written out by hand, each line given to the file named with it.
const RUNTIME = 'webpack://p/webpack/bootstrap'
const EXT = 'webpack://p/external commonjs "ext"'
const generated = (lines) => shown(bundleEdges(...handWritten(lines)).edges)

describe('every shape webpack writes its table in', () => {
  it('webpack 5\'s, minified: methods by number, run by a require that passes itself on', () => {
    assert.deepEqual(generated([
      [RUNTIME, '(()=>{var e={'],
      ['webpack://p/./a.js', '1(e,t,o){o(2);o(3);o(9)},'],
      ['webpack://p/./b.js', '2(e,t,o){o(1)},'],
      [EXT, '3(e){e.exports=require("ext")}};'],
      [RUNTIME, 'function o(r){var n={exports:{}};return e[r](n,n.exports,o),n.exports}'],
      [RUNTIME, 'o(1)})();'],
    ]), ['a.js -> (ext, package ext) [dependency]', 'a.js -> b.js [dependency]', 'b.js -> a.js [dependency]'])
  })

  it('webpack 4\'s: an array of functions in parentheses, each run by .call', () => {
    assert.deepEqual(generated([
      [RUNTIME, '(function(modules){function req(id){var m={exports:{}};modules[id].call(m.exports,m,m.exports,req);return m.exports}return req(req.s=0)})(['],
      ['webpack://p/./a.js', '(function(module,exports,__webpack_require__){__webpack_require__(1);__webpack_require__(2);__webpack_require__(3)}),'],
      ['webpack://p/./b.js', ',(function(module,exports){}),'],
      ['webpack://p/./c.js', '(function(module,exports,n){n(0)})]);'],
    ]), ['a.js -> b.js [dependency]', 'a.js -> c.js [dependency]', 'c.js -> a.js [dependency]'])
  })

  it('under eval devtools\' webpack-internal://, as under webpack://', () => {
    assert.deepEqual(generated([
      ['webpack-internal:///webpack/bootstrap', '(()=>{var e={'],
      ['webpack-internal:///./a.js', '1(e,t,o){o(2);o(3)},'],
      ['webpack-internal:///./b.js', '2(e,t,o){},'],
      ['webpack-internal:///external commonjs "ext"', '3(e){e.exports=require("ext")}};'],
      ['webpack-internal:///webpack/bootstrap', 'function o(r){var n={exports:{}};return e[r](n,n.exports,o),n.exports}o(1)})();'],
    ]), ['a.js -> (ext, package ext) [dependency]', 'a.js -> b.js [dependency]'])
  })

  it('by path, as in development', () => {
    assert.deepEqual(generated([
      [RUNTIME, 'var __webpack_modules__=({'],
      ['webpack://p/./src/a.js', '"./src/a.js":((module,exports,__webpack_require__)=>{__webpack_require__("./src/b.js")}),'],
      ['webpack://p/./src/b.js', '"./src/b.js":((module)=>{})});'],
    ]), ['src/a.js -> src/b.js [dependency]'])
  })

  it('by ids a minifier took the quotes off, but no object of a module\'s own functions', () => {
    // As moduleIds: 'hashed' names a module, and 'named' an external.
    assert.deepEqual(generated([
      [RUNTIME, '(()=>{var e={'],
      ['webpack://p/./a.js', 'RnhZ(e,t,o){o("g/15");o("ext")},'],
      ['webpack://p/./b.js', '"g/15"(e,t,o){},'],
      [EXT, 'ext(e){e.exports=require("ext")}};'],
      [RUNTIME, 'function o(r){var n={exports:{}};return e[r](n,n.exports,o),n.exports}'],
      ['webpack://p/./main.js', 'const own={get(e){return o("RnhZ")},set(e){}};'],
      [RUNTIME, '})();'],
    ]), ['a.js -> (ext, package ext) [dependency]', 'a.js -> b.js [dependency]', 'main.js -> a.js [dependency]'])
  })

  it('in a bundle for System, whose own object of one function around it all is no table', () => {
    assert.deepEqual(generated([
      [null, 'System.register([],function(e,t){return{execute:function(){e((()=>{var e={'],
      ['webpack://p/./a.js', '1(e,t,o){o(2)},'],
      ['webpack://p/./b.js', '2(e,t,o){}};'],
      [RUNTIME, 'return{}})())}}});'],
    ]), ['a.js -> b.js [dependency]'])
  })

  it('and the require calls of concatenated modules, written ahead of their own code', () => {
    // webpack maps no file to a concatenated module's require of a table
    // entry, and an inlined external's to its stand-in.
    assert.deepEqual(generated([
      [RUNTIME, '(()=>{var e={'],
      ['webpack://p/./c.js', '7(e){e.exports=1}};'],
      [RUNTIME, 'function o(r){var n={exports:{}};return e[r](n,n.exports,o),n.exports}'],
      [null, 'var r=o(7);'],
      [EXT, 'const s=require("ext");'],
      ['webpack://p/./main.js', 'module.exports=r+s;'],
      [RUNTIME, '})();'],
    ]), ['main.js -> (ext, package ext) [dependency]', 'main.js -> c.js [dependency]'])
  })

  it('an array whose first id is not 0, put after a hole', () => {
    assert.deepEqual(generated([
      [RUNTIME, 'exports.ids=[1],exports.modules=Array(31).concat(['],
      ['webpack://p/./a.js', 'function(e,t,n){n(32)},'],
      ['webpack://p/./b.js', 'function(e,t,n){n(0);n(1)}]);'],
    ]), ['a.js -> b.js [dependency]'])
  })

  it('an import() of a module in the table, in each call webpack 5 and 4 compile it to', () => {
    assert.deepEqual(generated([
      [RUNTIME, '(()=>{var e={'],
      ['webpack://p/./a.js', '1(e,t,o){p.then(()=>o.t(2,23));p.then(o.bind(null,3));p.then(o.t.bind(null,4,7));o.n(5)},'],
      ['webpack://p/./b.js', '2(){},'],
      ['webpack://p/./c.js', '3(){},'],
      ['webpack://p/./d.js', '4(){},'],
      ['webpack://p/./e.js', '5(){}}})();'],
    ]), ['a.js -> b.js [dependency]', 'a.js -> c.js [dependency]', 'a.js -> d.js [dependency]'])
  })

  it('and calls of its require alone, not of a name a function inside reuses', () => {
    assert.deepEqual(generated([
      [RUNTIME, '(function(t){function n(e){var o={};return t[e].call(o,o,o,n)}n(0)})(['],
      ['webpack://p/./a.js', 'function(e,t,n){n(1)},'],
      ['webpack://p/./b.js', 'function(e,t,n){const r=n(2);e.exports=(e,t,n)=>r([e],()=>n(0))},'],
      ['webpack://p/./c.js', 'function(){}]);'],
    ]), ['a.js -> b.js [dependency]', 'b.js -> c.js [dependency]'])
  })
})

describe('several modules in one scope, whose requires webpack writes itself, mapped to no file', () => {
  const RUN = [
    [RUNTIME, '(()=>{var e={'],
    ['webpack://p/./one.js', '7(e){e.exports=1}};'],
    [RUNTIME, 'function o(r){var n={exports:{}};return e[r](n,n.exports,o),n.exports}'],
  ]

  it('a require is of the files that name what it declares, not of the one that follows it', () => {
    assert.deepEqual(generated([
      ...RUN,
      [null, 'var t=o(7),r=o.n(t);'],
      ['webpack://p/./b.js', 'const s=2;'],
      ['webpack://p/./main.js', 'log(r()(1),s);'],
      ['webpack://p/./other.js', 'log(t);'],
      [RUNTIME, '})();'],
    ]), ['main.js -> b.js [reference]', 'main.js -> one.js [dependency]', 'other.js -> one.js [dependency]'])
  })

  it('or of the file declaring what a minifier put it in, or of the file it is mapped to', () => {
    assert.deepEqual(generated([
      ...RUN,
      ['webpack://p/./a.js', 'const a='],
      [null, 'o(7);'],
      ['webpack://p/./b.js', 'log(2);'],
      ['webpack://p/./main.js', 'o(7)'],
      [RUNTIME, '})();'],
    ]), ['a.js -> one.js [dependency]', 'main.js -> one.js [dependency]'])
  })

  it('or where none names it, as it runs for its effects, of the file that follows', () => {
    assert.deepEqual(generated([...RUN, [null, 'o(7);'], ['webpack://p/./main.js', 'log(1)'], [RUNTIME, '})();']]), ['main.js -> one.js [dependency]'])
  })

  it('or none, where only webpack\'s own code follows, however many requires and however much of it', () => {
    const many = (file, code) => Array.from({ length: 8000 }, () => [file, code])
    const [map, code] = handWritten([...RUN, ...many(null, 'o(7);'), ['webpack://p/./main.js', 'log(1);'], ...many(null, 'o(7);'), ...many(RUNTIME, 'e=e;'), [RUNTIME, '})();']])
    const start = cpuUsage()
    assert.deepEqual(shown(bundleEdges(map, code).edges), ['main.js -> one.js [dependency]'])
    const { user, system } = cpuUsage(start)
    // Quadratic, 7 s.
    assert.ok(user + system < 2_000_000, `took ${(user + system) / 1000}ms of CPU`)
  })

  it('a CommonJS module run there is named as any other is, and names what it requires', () => {
    assert.deepEqual(generated([
      ...RUN,
      [null, 'var r=o.cw(function(r,o){'],
      ['webpack://p/./two.js', 'var e=t();r.exports=e'],
      [null, '}),x=o.cw(function(e){'],
      [EXT, 'e.exports=require("ext")'],
      [null, '}),t=()=>o(7);function i(){return i.c||(i.c=o.n(r()))}r();'],
      ['webpack://p/./b.js', 'log(2);'],
      ['webpack://p/./main.js', 'log(i(),x());'],
      [RUNTIME, '})();'],
    ]), ['main.js -> (ext, package ext) [dependency]', 'main.js -> two.js [reference]', 'two.js -> one.js [dependency]'])
  })

  it('an external taken from a global, which no call loads, is of the files that name it', () => {
    const lines = [
      [RUNTIME, '(()=>{var e={};'],
      ['webpack://p/external "React"', 'const r=React;'],
      [null, 'var n=e.n(r);'],
      ['webpack://p/external "Side"', 'const s=Side;'],
      ['webpack://p/./a.js', 'const a=()=>n().x;'],
      ['webpack://p/./b.js', 'const b=2;'],
      ['webpack://p/./main.js', 'log(a,b,r.y);'],
      [RUNTIME, '})();'],
    ]
    for (const edges of [generated(lines), shown(bundleEdges(...minified(lines)).edges)]) {
      assert.deepEqual(edges, ['a.js -> (React, package React) [dependency]', 'main.js -> (React, package React) [dependency]', 'main.js -> a.js [reference]', 'main.js -> b.js [reference]'])
    }
  })

  it('an external under the name esbuild escapes it to, minifying webpack\'s bundle, is still no file', () => {
    for (const external of ['webpack://p/external%20commonjs%20%22ext%22', 'webpack://@fx/webpack/external%20commonjs%20%22ext%22']) {
      assert.deepEqual(generated([
        [RUNTIME, '(()=>{var e={'],
        ['webpack://p/./a%20b.js', '1(e,t,o){o(3)},'],
        [external, '3(e){e.exports=require("ext")}};'],
        [RUNTIME, 'function o(r){var n={exports:{}};return e[r](n,n.exports,o),n.exports}'],
        [RUNTIME, 'o(1)})();'],
      ]), ['a b.js -> (ext, package ext) [dependency]'])
    }
  })

  it('one of the table the map says nothing of, as esbuild\'s minifier leaves an external, is not the one before it', () => {
    assert.deepEqual(shown(bundleEdges(...minified([
      [RUNTIME, '(()=>{var e={1(e,t,o){'],
      ['webpack://p/./a.js', 'o(2);o(3)'],
      [null, '},2(e){e.exports=require("ext")},4(e,t,o){o(3)},3(e,t,o){'],
      ['webpack://p/./b.js', 'o(2)'],
      [null, '}'],
      [RUNTIME, '};})();'],
    ])).edges), ['a.js -> b.js [dependency]'])
  })

  it('nor is a call in one the external\'s before it, nor one at the table\'s end the module\'s before it', () => {
    assert.deepEqual(shown(bundleEdges(...minified([
      [RUNTIME, '(()=>{var e={1(e,t,o){'],
      ['webpack://p/./a.js', 'o(2);o(3);o(4)'],
      [null, '},2(e){'],
      [EXT, 'e.exports=require("ext")'],
      [null, '},3(e,t,o){o.d(t,{x:()=>n});'],
      ['webpack://p/./b.js', 'const n=7'],
      [null, '}};})();'],
    ])).edges), ['a.js -> (ext, package ext) [dependency]', 'a.js -> b.js [dependency]'])
    // One that only re-exports, `export { x as y } from './b.js'`, last in a chunk.
    assert.deepEqual(shown(bundleEdges(...minified([
      [null, 'exports.ids=[1],exports.modules={1(e,t,o){'],
      ['webpack://p/./a.js', 'o(3)'],
      [null, '},2(e,t,o){o.d(t,{x:()=>n});'],
      ['webpack://p/./b.js', 'const n=7'],
      [null, '},3(e,t,o){o.d(t,{y:()=>n.x});var n=o(2)}};'],
    ])).edges), [])
  })

  it('in a module of the table too, which others require as the last of them', () => {
    assert.deepEqual(generated([
      [RUNTIME, '(()=>{var e={'],
      ['webpack://p/./a.js', '1(e,t,o){o(2)},'],
      [null, '2(e,t,o){var n=o(3);'],
      ['webpack://p/./b.js', 'log(1);log(2);log(3);'],
      ['webpack://p/./root.js', 'log(n)'],
      [null, '},'],
      ['webpack://p/./c.js', '3(e,t,o){}}})();'],
    ]), ['a.js -> root.js [dependency]', 'root.js -> c.js [dependency]'])
  })
})

it('takes no table inside a module for webpack\'s: an array of functions there is the module\'s own', () => {
  assert.deepEqual(generated([
    [RUNTIME, '(()=>{var e={'],
    ['webpack://p/./a.js', '0(e,t,o){o(1)},'],
    ['webpack://p/./b.js', '1(e,t,o){var handlers=[function(){},function(){}];o(0)}};'],
    [RUNTIME, 'function o(r){var n={exports:{}};return e[r](n,n.exports,o),n.exports}'],
    [RUNTIME, '})();'],
  ]), ['a.js -> b.js [dependency]', 'b.js -> a.js [dependency]'])
})

it('a table of functions in a bundle no webpack:// source names is read for names alone', () => {
  assert.deepEqual(generated([
    ['a.js', 'var t={1(e,n,o){o(2)},2(){}};'],
    ['b.js', 'function o(r){return t[r](0,0,o)}'],
  ]), ['b.js -> a.js [reference]'])
})
