import { WEBPACK, edgeList, externalEdge, isEscaped, unescapedSource } from './files.js'
import { fileBefore, fileOfName, filesAfter, soleFileWithin } from './map.js'
import { forEachChild } from './parser.js'

// webpack keeps each module apart, as a factory in a table keyed by its id (a path in development, a number in
// production), handed `require` as its third parameter, which the bundle's own require passes itself as. An id names
// its module exactly. ES modules webpack concatenates into one scope are left to the scope-hoisted reading.

// A webpack:// (or eval devtools' webpack-internal://) source, after its
// namespace; webpack's runtime, and its stand-ins for externals, which are
// no files.
function inWebpack(file) {
  const source = file?.source ?? ''
  return WEBPACK.test(source) ? (isEscaped(source) ? unescapedSource(source) : source).replace(WEBPACK, '') : ''
}
const externalOf = (file) => /^external (?:[\w-]+ )?"(.+)"$/u.exec(inWebpack(file))?.[1]

export const isWebpack = (map) => map.files.some((file) => WEBPACK.test(file.source ?? ''))
export const isWebpackOwn = (file) => /^(?:webpack\/|external )/u.test(inWebpack(file))

const isFunction = (node) => node?.type === 'FunctionExpression' || node?.type === 'ArrowFunctionExpression'
const idOf = (node) => (node?.type === 'Literal' && ['number', 'string'].includes(typeof node.value) ? String(node.value) : undefined)
const isMember = (node, name) => node.type === 'MemberExpression' && !node.computed && node.property.name === name

// An array's factories by index (webpack 4, and 5 with natural ids), from `first` on.
function arrayTable(node, first) {
  if (node?.type !== 'ArrayExpression' || !node.elements.some(Boolean) || !node.elements.every((e) => e === null || isFunction(e))) return []
  return node.elements.flatMap((element, i) => (element ? [[String(first + i), element]] : []))
}

// A minifier takes the quotes off an id that needs none, as a hashed one, `RnhZ`, or an external's, `react`.
const isBare = ({ key, computed }) => key?.type === 'Identifier' && !computed

// What webpack writes around the whole of a bundle for System with no externals, `{ execute: function() { ... } }`.
const isSystem = ({ properties: [{ key, value }, next] }) => !next && key.name === 'execute' && value.params.length === 0

// An object by id (webpack 5, and 4 by path), or an array by index, one
// that starts later put after a hole, `Array(31).concat([...])`, of nothing
// but factories. By bare names, one the map gives a file, `at` it, is a
// module's own, `{ get() { ... } }`.
function tableOf(node, at) {
  if (node.type === 'ObjectExpression' && node.properties.length > 0 && node.properties.every((p) => isFunction(p.value) && (isBare(p) || idOf(p.key) !== undefined))) {
    if (node.properties.some(isBare) && (at(node) || isSystem(node))) return []
    return node.properties.map((property) => [isBare(property) ? property.key.name : idOf(property.key), property.value])
  }
  if (node.type !== 'CallExpression') return arrayTable(node, 0)
  const hole = isMember(node.callee, 'concat') ? node.callee.object : null
  const first = hole?.type === 'CallExpression' && hole.callee.name === 'Array' ? hole.arguments[0]?.value : undefined
  return Number.isInteger(first) && node.arguments.length === 1 ? arrayTable(node.arguments[0], first) : []
}

// The id a call hands webpack's require: `require(id)`, or, for an import() of a module the bundle holds,
// `require.t(id, mode)`, `require.bind(null, id)` or `require.t.bind(null, id, mode)`.
function requested({ callee, arguments: given }) {
  const bound = isMember(callee, 'bind')
  const called = bound ? callee.object : callee
  return { require: isMember(called, 't') ? called.object : called, id: idOf(given[bound ? 1 : 0]) }
}

const isLookup = (callee) => callee.type === 'MemberExpression' && (callee.computed || (callee.property.name === 'call' && callee.object.computed))

// A table inside a module is the module's own. `__webpack_require__`, by any name a minifier gave it, is the
// function that passes itself to a factory it looks up: `table[id](..., itself)` or, in webpack 4,
// `table[id].call(..., itself)`.
//
// `held`: the declaration a name or a call is in, or the function of a CommonJS module run in another's scope, which
// webpack 5 writes `a = require.cw(function (module, exports) { ... })`; `wrapped`: each such function's name and file.
// `dropped`: the calls, and what they call, whose value no code takes.
function read(program, names, rootOf) {
  const ids = new Map()
  const factories = new Map()
  const calls = []
  const declarators = []
  const requires = new Set()
  const declared = []
  const held = new Map()
  const wrapped = new Map()
  const dropped = new Set()
  const visit = (node, factory, holder) => {
    // Each is written from where the one before it ends.
    let entry = node.start
    for (const [id, fn] of factory ? [] : tableOf(node, names.at)) {
      if (!ids.has(id) && !factories.has(fn)) {
        ids.set(id, fn)
        factories.set(fn, entry)
      }
      entry = fn.end
    }
    if (holder && (node.type === 'Identifier' || node.type === 'CallExpression')) held.set(node, holder)
    if (node.type === 'CallExpression') {
      calls.push([node, factory])
      if (isLookup(node.callee)) for (const argument of node.arguments) if (declared.includes(names.of.get(argument))) requires.add(names.of.get(argument))
    } else if (node.type === 'ExpressionStatement') {
      for (const expression of node.expression.expressions ?? [node.expression]) dropped.add(expression).add(expression.callee)
    } else if (node.type === 'VariableDeclarator' && node.init?.type === 'CallExpression' && isMember(node.init.callee, 'cw')) {
      const [fn] = node.init.arguments
      const root = isFunction(fn) ? rootOf(fn, node.start) : null
      // An external's is no file: what it requires, its users do.
      if (root && !isWebpackOwn(root)) wrapped.set(fn, { name: node.id, root })
    }
    if (node.type === 'VariableDeclarator') declarators.push([node, factory])
    const name = node.type === 'FunctionDeclaration' ? node.id : null
    if (name) declared.push(name)
    const inner = name ?? (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' ? node.id : holder)
    if (factories.has(node)) forEachChild(node, visit, node, null)
    else forEachChild(node, visit, factory, wrapped.has(node) ? node : inner)
    if (name) declared.pop()
  }
  visit(program, null, null)
  return { ids, factories, calls, declarators, requires, held, wrapped, dropped }
}

const addTo = (lists, key, item) => (lists.get(key) ?? lists.set(key, []).get(key)).push(item)

// The files that use each of `declarations`, by way of others or not: from each file back, once, to all it uses.
function usersOf(declarations, uses, placeOf) {
  const reached = new Set(declarations.filter(Boolean))
  const usedIn = new Map()
  for (const declaration of reached) {
    for (const use of uses.get(declaration) ?? []) {
      const { file, holder } = placeOf(use)
      if (holder) reached.add(holder)
      if (file ?? holder) addTo(usedIn, file ?? holder, declaration)
    }
  }
  const users = new Map()
  for (const file of usedIn.keys().filter((place) => !reached.has(place))) {
    const used = new Set(usedIn.get(file))
    for (const declaration of used) {
      addTo(users, declaration, file)
      for (const inner of usedIn.get(declaration) ?? []) used.add(inner)
    }
  }
  return users
}

// `names`: each name's declaration (`of`), each declaration's `uses`, the file a name is in, null for webpack's own code
// (`at`), and fileOfName's `within`, as the scope-hoisted reading has them; `link`, which adds to its edges.
export function webpackEdges(program, map, starts, names, link) {
  // The file a function written from `entry` on is, or where webpack concatenated several modules in it, their
  // root's, which it writes last. One the map says nothing of, as one that only re-exports, is none's.
  const rootOf = ({ body: { end } }, entry) => fileBefore(map, starts, entry, end)
  const { ids, factories, calls, declarators, requires, held, wrapped, dropped } = read(program, names, rootOf)
  const roots = new Map([...factories].map(([factory, entry]) => [factory, rootOf(factory, entry)]))
  const soles = new Map([...roots].map(([factory, root]) => {
    const { start, end } = factory.body
    return [factory, fileBefore(map, starts, start, end) ? soleFileWithin(map, starts, start, end) : root]
  }))
  const { edges, add } = edgeList()
  const depend = (from, to) => {
    const external = externalOf(to)
    if (!from || !to || to === from || isWebpackOwn(from) || (isWebpackOwn(to) && !external)) return
    add(from, external ?? to, external ? externalEdge(from, 'dependency', external) : { from, to, kind: 'dependency' })
  }
  const following = filesAfter(map, starts, isWebpackOwn)
  const after = (node) => following(node.end)
  // The file a name or a call is in, or else the declaration, or null.
  const placeOf = (node) => {
    const holder = held.get(node)
    const file = names.at(node) ?? (wrapped.has(holder) ? wrapped.get(holder).root : holder && names.at(holder))
    // In an expression a minifier put it in.
    if (!file && !holder && !dropped.has(node)) return { file: after(node) }
    return { file, holder: file ? null : holder }
  }
  const requests = []
  for (const [call, factory] of calls) {
    const { require, id } = requested(call)
    const declaration = names.of.get(require)
    const isRequire = factory ? declaration !== undefined && declaration === factory.params[2] : require.name === '__webpack_require__' || requires.has(declaration)
    // An external's inlined require webpack maps to its stand-in.
    const at = isRequire ? null : fileOfName(map, starts, call.start, names.within)
    const to = isRequire && ids.has(id) ? roots.get(ids.get(id)) : at
    // A module of another chunk is no file here, and what one the map says nothing of requires is no file's.
    if (!to || (!isRequire && !externalOf(at)) || (factory && !roots.get(factory))) continue
    const sole = soles.get(factory)
    requests.push({ call, to, ...(sole ? { file: sole } : placeOf(call)) })
  }
  // No call loads an external webpack takes from a global, `c = React`: what its stand-in declares is all there is.
  for (const [{ id }, factory] of declarators) {
    const to = fileOfName(map, starts, id.start, names.within)
    if (externalOf(to) && (!factory || (roots.get(factory) && !soles.get(factory)))) requests.push({ to, holder: id })
  }
  // Modules in one scope take from each other through declarations of webpack's own, `b = require(1)`, `c =
  // require.n(b)`, unmapped and written where the module taken from runs, which may be ahead of a third one's code.
  // So the users are the files whose code names what is declared, by way of any number of these; or where none does,
  // as with a module run for its effects alone, the file that follows.
  const users = usersOf([...requests.map(({ holder }) => holder), ...wrapped.values().map(({ name }) => name)], names.uses, placeOf)
  for (const { call, to, file, holder } of requests) for (const from of file ? [file] : users.get(holder) ?? (call ? [after(call)] : [])) depend(from, to)
  for (const { name, root } of wrapped.values()) for (const from of users.get(name) ?? names.uses.get(name)?.slice(0, 1).map(after) ?? []) link(from, root, 'reference')
  return edges
}
