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
const stateOf = (path) => [placeOf(path), path.contexts.length, path._traverseFlags, path.skipKeys && Object.keys(path.skipKeys).join(), path.context?.queue === null, Object.keys(path.opts ?? {}).length, path.removed].join(' ')
const scopeOf = (scope) => ({
  block: at(scope.block),
  parent: at(scope.parent?.block),
  names: [scope.references, scope.uids, scope.globals].map((names) => Object.keys(names)),
  bindings: Object.entries(scope.bindings).map(([name, { kind, constant, referenced, references, identifier, path, scope: its, referencePaths, constantViolations }]) => [name, kind, constant, referenced, references, at(identifier), at(its.block), placeOf(path), referencePaths.map(placeOf), constantViolations.map(placeOf)]),
})

// What visitors see of a source, in order; the paths and scopes they leave; and what they make of it.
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
  log.push('left', ...[...paths].map(stateOf))
  const scopes = []
  const collect = (path) => void scopes.push(scopeOf(path.scope))
  // Before and after a crawl of them all anew.
  for (let i = 0; i < 2; i++) {
    collect(program)
    program.traverse({ Scope: collect })
    program.scope.crawl()
  }
  return { log, scopes, code }
}

const same = ({ its, lean }, sources, visitorsOf, syntax = ['jsx', 'flow']) => {
  let seen = 0
  for (const [name, source] of Object.entries(sources)) {
    const [expected, actual] = [its, lean].map((core) => traversed(core, source, visitorsOf, syntax))
    // Of so many strings, a mismatch alone is worth a diff.
    if (JSON.stringify(actual) !== JSON.stringify(expected)) assert.deepEqual(actual, expected, name)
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
const TRAVERSE = dirname(createRequire(CORE).resolve('@babel/traverse'))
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

// As it tells of a visitor of no node.
const versionOf = (core) => {
  try {
    core.traverse.explode({ None() {} })
  } catch ({ message }) {
    return message.match(/[\d.]+$/u)[0]
  }
}

const suite = (given) => () => {
  const both = {}
  before(() => {
    older = given
    Object.assign(both, babels())
    const { version } = require(given === null ? join(TRAVERSE, '../package.json') : 'babel-traverse-7.27/package.json')
    assert.deepEqual([both.its, both.lean].map(versionOf), [version, version])
  })

  it("visits what Babel does, in its order, and leaves its paths and scopes as it does", () => {
    for (const visitorsOf of [[everywhere], [some], []]) {
      same(both, SOURCES, visitorsOf)
      same(both, TYPESCRIPT, visitorsOf, ['typescript'])
    }
    assert.ok(same(both, FILES, [some]) > 10_000)
  })

  // Each a plugin beside one that sees every visit, changing what is being traversed, or how.
  const CHANGES = {
    'replaces nodes': ({ types: t }) => ({
      NumericLiteral(path) {
        if (path.node.value < 100) path.replaceWith(t.numericLiteral(path.node.value + 100))
      },
      ArrowFunctionExpression: (path) => void path.arrowFunctionToExpression(),
      IfStatement: (path) => void path.replaceWithMultiple([t.expressionStatement(path.node.test), path.node.consequent]),
      TemplateLiteral(path) {
        if (!path.parentPath.isTaggedTemplateExpression()) path.replaceWithSourceString('made(function made() { return made })')
      },
    }),
    'inserts before and after, in the queue under way': ({ types: t }) => ({
      ReturnStatement(path) {
        if (path.getData('done')) return
        path.setData('done', true)
        path.insertBefore(t.expressionStatement(t.identifier('before')))
        path.insertAfter(t.expressionStatement(t.callExpression(t.identifier('after'), [t.identifier('a')])))
      },
      Program: { exit: (path) => void path.unshiftContainer('body', t.expressionStatement(t.identifier('first'))) },
    }),
    'removes nodes, siblings too': (_core, see) => ({
      VariableDeclaration(path) {
        const next = path.getNextSibling()
        see('next')(next)
        if (path.node.declarations.length > 1) path.get('declarations.0').remove()
        else if (next.isExpressionStatement()) next.remove()
      },
      BreakStatement: (path) => void path.remove(),
      SpreadElement: { exit: (path) => void path.remove() },
    }),
    // As a plugin may, leaving the paths of what it moves to be found again.
    'moves nodes in the tree itself': ({ types: t }, see) => ({
      BlockStatement({ node }) {
        node.body.reverse()
      },
      'ArrayExpression|CallExpression'({ node }) {
        const list = node.elements ?? node.arguments
        if (list.length > 2) list.unshift(t.nullLiteral(), list.pop())
      },
      ConditionalExpression({ node }) {
        ;[node.consequent, node.alternate] = [node.alternate, node.consequent]
      },
      // Moved while it is visited, and those after it in its list, or gone from it.
      ExpressionStatement(path) {
        const { container, node } = path
        if (!path.inList || node.moved) return
        node.moved = true
        if (container.length % 2 === 0) path.parent[path.listKey] = [t.emptyStatement(), ...container]
        else container.splice(path.key + 1, 1)
        see('moved')(path)
      },
      BinaryExpression(path) {
        const { node, parentPath } = path
        if (node.moved) return
        node.moved = true
        if (parentPath.isReturnStatement()) parentPath.node.argument = t.unaryExpression('!', node)
        else if (parentPath.isVariableDeclarator()) parentPath.replaceWith(t.variableDeclarator(parentPath.node.id, node))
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
    'skips': () => ({
      Function: (path) => void path.skip(),
      'ForStatement|CallExpression': (path) => void path.skipKey(path.isForStatement() ? 'body' : 'arguments'),
      Class: (path) => void path.skipKey('superClass'),
    }),
    'stops': () => ({ TryStatement: (path) => void path.stop(), Identifier: (path) => void (path.node.name === 'k' && path.stop()), ReturnStatement: { exit: (path) => void path.stop() } }),
    'requeues': () => {
      const queued = new WeakSet()
      return {
        Identifier(path) {
          if (queued.has(path.node)) return
          queued.add(path.node)
          path.requeue()
          if (path.inList) path.getSibling(0).requeue()
        },
      }
    },
    'traverses and crawls within': ({ types: t }, see) => ({
      Function(path) {
        path.traverse({ Identifier: see('inner'), Function: { exit: (inner) => void inner.skip() } })
        path.scope.crawl()
        path.parentPath.scope.crawl()
        see('after')(path)
      },
      CallExpression(path) {
        for (const argument of path.get('arguments')) see('argument')(argument)
        path.traverse({ noScope: true, enter: see('unscoped') })
        // In a traversal of no scopes, one of a node no scope was found for yet.
        path.traverse({
          noScope: true,
          BlockStatement(inner) {
            inner.node.body.push(t.expressionStatement(t.identifier('fresh')))
            inner.traverse({ Identifier: see('scoped') })
          },
        })
      },
      Program: {
        exit(path) {
          path.traverse({ denylist: ['FunctionDeclaration'], shouldSkip: ({ node }) => node.type === 'ClassBody', enter: see('denied') })
          path.traverse({ blacklist: ['FunctionDeclaration'], noScope: true, exit: see('denied') })
        },
      },
    }),
    'visits its own paths within, and leaves them in the context of that': (_core, see) => {
      const contextOf = (path) => {
        let context = null
        path.parentPath.traverse({ enter: (inner) => void (context ??= inner.context), exit: see('without'), Identifier: see('within') })
        return context
      }
      return {
        'MemberExpression|CallExpression|ReturnStatement': {
          enter(path) {
            if (path.getData('within')) return
            path.setData('within', true)
            path.setContext(contextOf(path))
            see('elsewhere')(path)
          },
          exit: see('left'),
        },
        // Its parent's, which is left after it.
        NumericLiteral: (path) => void path.parentPath.setContext(contextOf(path)),
        ObjectPattern: (path) => void path.setContext(path.parentPath.context),
        Program: {
          exit(path) {
            if (path.node.body.length === 0) return
            const context = contextOf(path.get('body.0'))
            path.traverse({ enter: (inner) => void inner.setContext(context), Identifier: see('own') })
          },
        },
      }
    },
    'renames, moves and makes bindings': ({ types: t }) => ({
      BlockStatement(path) {
        for (const name of Object.keys(path.scope.bindings)) path.scope.rename(name)
        path.scope.push({ id: path.scope.generateUidIdentifier('own'), init: t.nullLiteral() })
      },
    }),
    'has one node in a list twice, and in two places, and crawls there': ({ types: t }, see) => {
      const twice = t.identifier('twice')
      const shared = t.functionExpression(null, [], t.blockStatement([t.returnStatement(twice)]))
      let crawls = 0
      return {
        CallExpression({ node }) {
          if (!node.arguments.includes(twice)) node.arguments.push(twice, shared, twice, shared)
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

  it('fails as Babel does for a visitor that throws, returns or is async', () => {
    const failure = (core, visitor) => {
      try {
        core.traverse(core.parseSync('a', { babelrc: false, configFile: false }), visitor)
      } catch ({ message }) {
        return message
      }
    }
    for (const Identifier of [() => 1, async () => {}, () => { throw new Error('own') }]) {
      const expected = failure(both.its, { Identifier })
      assert.ok(expected)
      assert.equal(failure(both.lean, { Identifier }), expected)
    }
  })

  it('traverses with no path to start from, as traverse() does, with scopes and without', () => {
    const visits = ({ traverse, parseSync }, noScope) => {
      const seen = []
      traverse(parseSync(SOURCES.scopes, { babelrc: false, configFile: false, parserOpts: { errorRecovery: true, plugins: ['jsx', 'decorators'] } }), { noScope, enter: (path) => void seen.push(stateOf(path)) })
      return seen
    }
    for (const noScope of [false, true]) {
      const expected = visits(both.its, noScope)
      assert.ok(expected.length > 100)
      assert.deepEqual(visits(both.lean, noScope), expected)
    }
  })

  // Of the Babel last made.
  const methods = () => ['visit', 'traverse'].map((name) => createRequire(CORE)('@babel/traverse').NodePath.prototype[name])

  it('replaces a Babel once, and none where DEBUG may have it log', () => {
    const { DEBUG } = process.env
    newBabel()
    const its = methods()
    try {
      process.env.DEBUG = 'babel'
      assert.equal(leanTraversal(CORE), false)
      assert.deepEqual(methods(), its)
      delete process.env.DEBUG
      assert.equal(leanTraversal(CORE), true)
      const lean = methods()
      assert.ok(lean.every((method, i) => method !== its[i]))
      assert.equal(leanTraversal(CORE), true)
      assert.deepEqual(methods(), lean)
    } finally {
      if (DEBUG === undefined) delete process.env.DEBUG
      else process.env.DEBUG = DEBUG
    }
  })

  it("is what a transformer traverses by, but --self-test's second one, whose output it is held to", () => {
    const transform = (options) => transformerOf({ corePath: CORE, options: { babelrc: false, configFile: false, ...options } }).transform({ source: 'a()', filename: '/app/a.js', without: [] }).code
    newBabel()
    const its = methods()
    const code = transform({ keepPlugins: true })
    assert.deepEqual(methods(), its)
    assert.equal(transform({}), code)
    assert.ok(methods().every((method, i) => method !== its[i]))
  })
}
describe('leanTraversal', suite(null))
describe('leanTraversal, of a Babel before 7.28.5', suite(require.resolve('babel-traverse-7.27')))

describe('leanTraversal, of what it does not know', () => {
  before(() => {
    older = null
  })

  it('leaves a @babel/traverse of other code as it is, or none', () => {
    const files = Object.fromEntries(['cache.js', 'context.js', 'path/context.js', 'path/index.js', 'traverse-node.js'].map((file) => [`node_modules/@babel/traverse/lib/${file}`, readFileSync(join(TRAVERSE, file), 'utf8')]))
    const changed = { ...files, 'node_modules/@babel/traverse/lib/context.js': `${files['node_modules/@babel/traverse/lib/context.js']}\n` }
    const manifest = { 'node_modules/@babel/traverse/package.json': '{ "main": "lib/index.js" }', 'node_modules/@babel/traverse/lib/index.js': 'throw new Error("loaded")\n', 'core.js': '' }
    for (const [tree, expected] of [[{ ...manifest, ...changed }, false], [manifest, false], [{ 'core.js': '' }, false]]) {
      const { root, cleanup } = writeTree(tree)
      try {
        assert.equal(leanTraversal(join(root, 'core.js')), expected)
      } finally {
        cleanup()
      }
    }
  })
})
