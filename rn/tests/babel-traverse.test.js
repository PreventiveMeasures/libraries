import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import Module, { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { transformerOf } from '../src/babel-transformer.js'
import { leanTraversal } from '../src/babel-traverse.js'
import { writeTree } from './fixtures.js'

const CORE = fileURLToPath(import.meta.resolve('@babel/core'))
const require = createRequire(import.meta.url)
const TRAVERSE = dirname(createRequire(CORE).resolve('@babel/traverse'))

// The @babel/traverse that Babel is to load: the one installed, or an older one.
let older = null
const { _resolveFilename: resolveFilename } = Module
Module._resolveFilename = function (request, ...rest) {
  return request === '@babel/traverse' && older !== null ? older : resolveFilename.call(this, request, ...rest)
}

// A Babel of its own modules, so that one can be lean and the other as it ships.
const newBabel = () => {
  for (const path of Object.keys(require.cache)) if (path.includes('/@babel/')) delete require.cache[path]
  const core = require('@babel/core')
  // Loads what it requires only as it runs, before the next one's modules take their place.
  core.transformSync('export default class { a = `${b}` }', { babelrc: false, configFile: false, plugins: [require.resolve('@babel/plugin-transform-modules-commonjs')] })
  assert.ok((older ?? join(TRAVERSE, 'index.js')) in require.cache)
  return core
}
const babels = () => {
  const its = newBabel()
  const lean = newBabel()
  assert.equal(leanTraversal(CORE), true, `src/babel-traverse.js does not know the @babel/traverse installed: compare the files it lists with those of the last version it knows, then add their hash`)
  assert.notEqual(its.traverse, lean.traverse)
  return { its, lean }
}

const at = (node) => (node ? `${node.type}@${node.start ?? '-'}${node.name === undefined ? '' : `:${node.name}`}` : String(node))
const placeOf = (path) => [at(path.node), path.type, at(path.parent), path.parentPath && at(path.parentPath.node), path.listKey, path.key, Array.isArray(path.container), at(path.scope?.block)].join(' ')
const stateOf = (path) => [placeOf(path), path.contexts.length, path._traverseFlags, path.skipKeys && Object.keys(path.skipKeys).join(), path.context?.queue === null, at(path.context?.scope?.block), Object.keys(path.opts ?? {}).length, path.removed].join(' ')
const scopeOf = (scope) => ({
  block: at(scope.block),
  parent: at(scope.parent?.block),
  names: [scope.references, scope.uids, scope.globals].map((names) => Object.keys(names)),
  bindings: Object.entries(scope.bindings).map(([name, { kind, constant, referenced, references, identifier, path, scope: its, referencePaths, constantViolations }]) => [name, kind, constant, referenced, references, at(identifier), at(its.block), placeOf(path), referencePaths.map(placeOf), constantViolations.map(placeOf)]),
})

// What visitors see of a source, in order; the paths and scopes they and crawls leave; and what they make of it.
function traversed(core, source, visitorsOf, syntax) {
  const log = []
  const paths = new Set()
  const see = (what) => (path) => {
    paths.add(path)
    log.push(`${what} ${stateOf(path)}`)
  }
  let program = null
  const first = { visitor: { Program: (path) => void (program = path) } }
  const { code } = core.transformSync(source, { babelrc: false, configFile: false, compact: false, sourceType: 'unambiguous', parserOpts: { errorRecovery: true, plugins: ['decorators', ...syntax] }, plugins: [first, ...visitorsOf.map((visitorOf) => ({ visitor: visitorOf(core, see) }))] })
  const scopes = []
  const collect = (path) => void scopes.push(scopeOf(path.scope))
  // Before and after a crawl of them all anew.
  for (let i = 0; i < 2; i++) {
    log.push('left', ...[...paths].map(stateOf))
    collect(program)
    program.traverse({ Scope: collect })
    program.scope.crawl()
  }
  log.push('left', ...[...paths].map(stateOf))
  return { log, scopes, code, crawledIn: [...paths].at(-1)?.context.constructor.name }
}

const same = ({ its, lean }, sources, visitorsOf, syntax = ['jsx', 'flow']) => {
  let seen = 0
  for (const [name, source] of Object.entries(sources)) {
    const [expected, actual] = [its, lean].map((core) => traversed(core, source, visitorsOf, syntax))
    for (const what of ['log', 'scopes', 'code']) assert.deepEqual(actual[what], expected[what], name)
    seen += expected.log.length
  }
  return seen
}

const SOURCES = {
  scopes: `
import a, { b as c } from 'x'
import * as ns from 'y'
export { a as z }
export const d = 1, [e, { f = c, ...g }] = ns
export default class K extends a { static #p = 1; [d] = this.#p; get [e]() { return super.x } static { var s = f } @(() => d) @dec [(() => d)()]() {} @(function () { return d }) p = 1; m(q = d, ...r) { arguments; return q + r } }
export function h({ i, j: [k] }, l = i) { var i; if (i) { let i = k; var m = i } h = l; return function n() { n(); m++ } }
for (let o = 0; o < d; o++) { setTimeout(() => o) }
for (var p in ns) p
for (e of g) { delete e.x }
for (const { t } of g) label: while (t) { continue label }
try { u } catch ({ v }) { var w = v } finally { undeclared = x => x, y => y }
switch ((() => d)()) { case 1: let aa = 1; break; default: function bb() { aa } }
const cc = class dd { ee = dd }, ff = function gg() { gg = 1 }
;[a.b, c[d]] = [1, 2]; ({ e: ns.x, ...f } = g)
new.target_ ?? \`\${a}\${b}\`;
<a.b c={d} {...e}>{f}<g /></a.b>
async function* hh() { for await (const ii of g) yield* await ii }
`,
  sloppy: 'with_ = 1; if (a) function b() { return b }\nvar b, c = c || {}\n{ function d() {} d = 2 }\nmodule.exports = a ? b + 1 : c\nvar x = b + c, y = [1, 2, 3, f(a)(b, c)(1, a, 2)]\nfunction ret(a) { b; c; return a + b }\nmodule.exports.f = typeof e, void 0; "use strict"; f(function () { "use strict"; this })\n',
  flow: 'type A<T> = { +a: T, [string]: B }\nopaque type B = A<number>\nimport type { C } from "c"\nimport { type D, typeof E } from "d"\nexport type { C }\nfunction f<T: C>(x: T, y?: D): %checks { return (x: any) }\ndeclare var g: E\ndeclare export function h(): void\nenum F { G, H }\nclass I<T> extends J<T> implements K { +p: T = 1; static q: C }\n',
  empty: '',
  one: 'a',
  lists: `[${Array.from({ length: 40 }, (_, i) => `v${i}, ${i}`).join()}]; f(${Array.from({ length: 20 }, (_, i) => `function (a${i}) { return a${i} + v${i} }`).join()})`,
}
const TYPESCRIPT = {
  typescript: 'import A = require("a")\nimport type { B } from "b"\nimport { type C, D } from "c"\nenum E { F = D, G }\ndeclare const h: B\nabstract class I<T> implements J { constructor(private k: C, public l?: T) { super() } declare m: number; abstract n(): void }\nnamespace O { export const p = 1; export namespace Q { let r = p } }\nfunction s(this: B, t: typeof A): t is B { return <any>t as unknown satisfies C }\nexport = s\nlet u: { [v: string]: B } = w!\n',
}
// Real ones: this package's own, ES modules, and @babel/traverse's, CommonJS.
const filesOf = (dir, names = readdirSync(dir)) => Object.fromEntries(names.filter((name) => name.endsWith('.js')).map((name) => [name, readFileSync(join(dir, name), 'utf8')]))
const OWN = fileURLToPath(new URL('../src/', import.meta.url))
const FILES = { ...filesOf(OWN), ...filesOf(join(TRAVERSE, 'path')) }
const FEW = { ...filesOf(OWN, ['babel-transformer.js']), ...filesOf(join(TRAVERSE, 'path'), ['conversion.js']) }

// A plugin's visitor may have no `enter` or `exit` for all nodes: these are of each type.
const everywhere = ({ types }, see) => ({ [Object.keys(types.VISITOR_KEYS).join('|')]: { enter: see('enter'), exit: see('exit') } })
const some = (_core, see) => ({
  'Function|Class': { enter: see('>'), exit: see('<') },
  ReferencedIdentifier: see('reference'),
  BindingIdentifier: see('binding'),
  Scope: see('scope'),
  StringLiteral: see('string'),
})

const suite = (given) => () => {
  const both = {}
  before(() => {
    older = given
    Object.assign(both, babels())
  })

  it('crawls to the paths and scopes Babel does', () => {
    assert.deepEqual([both.its, both.lean].map((core) => traversed(core, 'a', [some], []).crawledIn), ['TraversalContext', 'ScopeContext'])
    for (const visitorsOf of [[everywhere], [some], []]) {
      same(both, SOURCES, visitorsOf)
      same(both, TYPESCRIPT, visitorsOf, ['typescript'])
    }
    assert.ok(same(both, FILES, [some]) > 10_000)
  })

  // Each a plugin beside one that sees every visit, changing what is being traversed, or how.
  const CHANGES = {
    'replaces, inserts, removes and moves nodes': ({ types: t }) => ({
      ArrowFunctionExpression: (path) => void path.arrowFunctionToExpression(),
      TemplateLiteral(path) {
        if (!path.parentPath.isTaggedTemplateExpression()) path.replaceWithSourceString('made(function made() { return made })')
      },
      ReturnStatement: (path) => void path.insertBefore(t.expressionStatement(t.identifier('before'))),
      BreakStatement: (path) => void path.remove(),
      // In the tree itself, as a plugin may, leaving their paths to be found again.
      BlockStatement({ node }) {
        node.body.reverse()
      },
    }),
    'replaces or wraps the parent of what is visited, with others of its list to visit': ({ types: t }, see) => ({
      Identifier({ parentPath, listKey, key }) {
        const { node } = parentPath
        if (listKey !== 'arguments' || key !== 0 || node.moved) return
        node.moved = true
        if (node.arguments.length % 2 === 0) parentPath.replaceWith(Object.assign(t.newExpression(node.callee, node.arguments), { moved: true }))
        else parentPath.replaceWith(t.unaryExpression('!', node))
        see('replaced')(parentPath)
      },
      UnaryExpression: (path) => void path.skip(),
    }),
    'traverses and crawls within': (_core, see) => ({
      Function(path) {
        // Of this path too, which is then in two traversals.
        path.parentPath.traverse({
          Function(inner) {
            inner.scope.getProgramParent().crawl()
            see('inner')(inner)
          },
        })
        path.scope.crawl()
        path.parentPath.scope.crawl()
        see('after')(path)
      },
      // It has a scope yet, but no node.
      SwitchStatement(path) {
        path.remove()
        path.scope.crawl()
      },
    }),
    'renames, moves and makes bindings': ({ types: t }) => ({
      BlockStatement(path) {
        for (const name of Object.keys(path.scope.bindings)) path.scope.rename(name)
        path.scope.push({ id: path.scope.generateUidIdentifier('own'), init: t.nullLiteral() })
      },
    }),
    'has one node in a list twice, and in two places, and crawls there': ({ types: t }, see) => {
      // Of a type with no keys to visit by, too.
      const twice = Object.assign(t.identifier('twice'), { typeAnnotation: { type: 'Unknown' } })
      const shared = t.functionExpression(null, [], t.blockStatement([t.returnStatement(twice)]))
      let crawls = 0
      return {
        CallExpression({ node }) {
          if (!node.arguments.includes(twice)) node.arguments.push(...(node.arguments.length === 0 ? [twice, twice] : [twice, shared, twice, shared]))
        },
        ArrayExpression({ node }) {
          if (!node.elements.includes(shared)) node.elements.push(shared, twice, null, twice)
        },
        'Identifier|FunctionExpression'(path) {
          if ((path.node !== twice && path.node !== shared) || crawls++ > 9) return
          path.scope.getProgramParent().crawl()
          see('crawled')(path)
          path.requeue()
          path.scope.getProgramParent().path.traverse({ Identifier: see('within') })
          path.skip()
        },
      }
    },
  }
  for (const [what, visitorOf] of Object.entries(CHANGES)) {
    it(`does as Babel for a visitor that ${what}`, () => {
      for (const seeing of [everywhere, some]) same(both, SOURCES, [seeing, visitorOf])
      same(both, FEW, [some, visitorOf])
    })
  }

  // Of the Babel last made.
  const method = () => createRequire(CORE)('@babel/traverse').NodePath.prototype.traverse

  it('replaces a Babel once, and none where DEBUG may have it log', () => {
    newBabel()
    const its = method()
    process.env.DEBUG = 'babel'
    try {
      assert.equal(leanTraversal(CORE), false)
      assert.equal(method(), its)
    } finally {
      delete process.env.DEBUG
    }
    assert.equal(leanTraversal(CORE), true)
    const lean = method()
    assert.notEqual(lean, its)
    assert.equal(leanTraversal(CORE), true)
    assert.equal(method(), lean)
  })

  it("is what a transformer crawls by, but --self-test's second one, whose output it is held to", () => {
    const transform = (options) => transformerOf({ corePath: CORE, options: { babelrc: false, configFile: false, ...options } }).transform({ source: 'a()', filename: '/app/a.js', without: [] }).code
    newBabel()
    const its = method()
    const code = transform({ keepPlugins: true })
    assert.equal(method(), its)
    assert.equal(transform({}), code)
    assert.notEqual(method(), its)
  })
}
describe('leanTraversal', suite(null))
describe('leanTraversal, of a Babel before 7.28.5', suite(require.resolve('babel-traverse-7.27')))

it('leaves a @babel/traverse of other code as it is, or none', () => {
  older = null
  const lib = 'node_modules/@babel/traverse/lib'
  const manifest = { 'core.js': '', [`${lib}/../package.json`]: '{ "main": "lib/index.js" }', [`${lib}/index.js`]: 'throw new Error("loaded")\n' }
  const changed = Object.fromEntries(['context.js', 'path/context.js', 'path/index.js', 'traverse-node.js'].map((file) => [`${lib}/${file}`, `${readFileSync(join(TRAVERSE, file), 'utf8')}\n`]))
  for (const tree of [{ ...manifest, ...changed }, manifest, { 'core.js': '' }]) {
    const { root, cleanup } = writeTree(tree)
    try {
      assert.equal(leanTraversal(join(root, 'core.js')), false)
    } finally {
      cleanup()
    }
  }
})
