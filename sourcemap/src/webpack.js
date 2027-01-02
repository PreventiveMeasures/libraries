import { WEBPACK, edgeList, externalEdge, isEscaped, unescapedSource } from './files.js'
import { fileAt, filesAfter, lastFileWithin, soleFileWithin } from './map.js'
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

// A minifier takes the quotes off an id that needs none, as a hashed one, `RnhZ`, or an external's, `react`.
const keyOf = ({ key, computed }) => (key?.type === 'Identifier' && !computed ? key.name : idOf(key))

// What webpack writes around the whole of a bundle for System, `{ execute: function() { ... } }`, not its table.
const isSystem = ({ properties: [{ key, value }, next] }) => !next && key.name === 'execute' && value.params.length === 0

// An object by id (webpack 5, and 4 by path), or an array by index
// (webpack 4, and 5 with natural ids), of nothing but factories; one that
// starts later is put after a hole, `Array(31).concat([...])`.
function tableOf(node) {
  if (node.type === 'ObjectExpression' && node.properties.length > 0 && node.properties.every((p) => isFunction(p.value) && keyOf(p) !== undefined)) {
    return isSystem(node) ? [] : node.properties.map((property) => [keyOf(property), property.value])
  }
  const hole = node.type === 'CallExpression' && isMember(node.callee, 'concat') && node.callee.object.callee?.name === 'Array' ? node.callee.object.arguments[0]?.value : 0
  const table = hole > 0 ? node.arguments[0] : node
  if (table?.type === 'ArrayExpression' && table.elements.some(Boolean) && table.elements.every((e) => e === null || isFunction(e))) {
    return table.elements.flatMap((element, i) => (element ? [[String(hole + i), element]] : []))
  }
  return []
}

// What a call calls and the id it hands it, for an import() of a module the bundle holds as `require.t(id, mode)`,
// `require.bind(null, id)` or `require.t.bind(null, id, mode)`.
function requested({ callee, arguments: given }) {
  const bound = isMember(callee, 'bind')
  const called = bound ? callee.object : callee
  return { require: isMember(called, 't') ? called.object : called, id: idOf(given[bound ? 1 : 0]) }
}

const isLookup = (callee) => callee.type === 'MemberExpression' && (callee.computed || (callee.property.name === 'call' && callee.object.computed))

const addTo = (lists, key, item) => (lists.get(key) ?? lists.set(key, []).get(key)).push(item)

// A table inside a module is the module's own. `__webpack_require__`, by any name a minifier gave it, is the
// function that passes itself to a factory it looks up: `table[id](..., itself)` or, in webpack 4,
// `table[id].call(..., itself)`.
function read(program, bindings, at) {
  const ids = new Map()
  const factories = new Map()
  const requires = new Set()
  const declared = []
  // The calls, and the variables declared, which may stand for an external.
  const sites = []
  const uses = new Map()
  // The CommonJS modules webpack 5 runs in another's scope, by variable: `a = require.cw(function (module, exports) { ... })`.
  const run = new Map()
  // The expressions whose value no code takes.
  const dropped = new Set()
  // `holder`: the innermost declaration a node is in.
  const visit = (node, factory, holder) => {
    // Each is written from where the one before it ends.
    let start = node.start
    for (const [id, fn] of factory ? [] : tableOf(node)) {
      if (!ids.has(id) && !factories.has(fn) && !at(node)) {
        ids.set(id, fn)
        factories.set(fn, start)
        if (fn.params[2]) requires.add(fn.params[2])
      }
      start = fn.end
    }
    if (bindings.has(node)) addTo(uses, bindings.get(node), { node, holder })
    if (node.type === 'CallExpression') {
      sites.push({ node, factory, holder, ...requested(node) })
      if (isLookup(node.callee)) for (const argument of node.arguments) if (declared.includes(bindings.get(argument))) requires.add(bindings.get(argument))
    } else if (node.type === 'ExpressionStatement') {
      for (const expression of node.expression.expressions ?? [node.expression]) dropped.add(expression).add(expression.callee)
    }
    const name = node.type === 'FunctionDeclaration' ? node.id : null
    const variable = node.type === 'VariableDeclarator' && node.id.type === 'Identifier' ? node.id : null
    if (variable) {
      sites.push({ node: variable, factory, holder: variable })
      if (node.init?.type === 'CallExpression' && isMember(node.init.callee, 'cw')) run.set(variable, node)
    }
    if (name) declared.push(name)
    forEachChild(node, visit, factories.has(node) ? node : factory, factories.has(node) ? null : name ?? variable ?? holder)
    if (name) declared.pop()
  }
  visit(program, null, null)
  return { ids, factories, requires, sites, uses, run, dropped }
}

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

// `bindings`, `at` and `within` are the scope-hoisted reading's; `refer` adds to its edges.
export function webpackEdges(program, map, starts, { bindings, at, within, refer }) {
  const { ids, factories, requires, sites, uses, run, dropped } = read(program, bindings, at)
  // The file a factory is, or where webpack concatenated several modules in it, their root's, which it writes last. One
  // the map says nothing of, as one that only re-exports, is none's.
  const roots = new Map([...factories].map(([factory, start]) => [factory, lastFileWithin(map, starts, start, factory.end)]))
  const soles = new Map([...factories].map(([factory, start]) => [factory, soleFileWithin(map, starts, start, factory.end)]))
  // An external's is no file: what it requires, its users do.
  const ran = new Map([...run].map(([name, { start, end }]) => [name, lastFileWithin(map, starts, start, end)]).filter(([, file]) => file && !isWebpackOwn(file)))
  const { edges, add } = edgeList()
  const link = (from, to) => {
    const external = externalOf(to)
    if (!from || !to || to === from || isWebpackOwn(from) || (isWebpackOwn(to) && !external)) return
    add(from, external ?? to, external ? externalEdge(from, 'dependency', external) : { from, to, kind: 'dependency' })
  }
  const following = filesAfter(map, starts, isWebpackOwn)
  // The file a use or a call is in, or else the declaration that holds it.
  const placeOf = ({ node, holder }) => {
    const file = at(node) ?? (holder ? ran.get(holder) ?? at(holder) : dropped.has(node) ? null : following(node.end))
    return file ? { file } : { holder }
  }
  const requests = []
  for (const site of sites) {
    const { node, factory, require, id } = site
    const isRequire = require?.name === '__webpack_require__' || requires.has(bindings.get(require))
    const to = isRequire ? roots.get(ids.get(id)) : fileAt(map, starts, node.start, within)
    // An external's inlined require webpack maps to its stand-in, as it does the variable of one taken from a global.
    if (!to || !(isRequire || externalOf(to)) || (factory && !roots.get(factory))) continue
    const sole = soles.get(factory)
    requests.push({ to, ...(sole ? { file: sole } : placeOf(site)), after: require && node.end })
  }
  // Modules in one scope take from each other through declarations of webpack's own, `b = require(1)`, `c = require.n(b)`,
  // unmapped, and maybe ahead of a third one's code. So the users are the files whose code names what is declared, or
  // where none does, the file that follows.
  const users = usersOf([...requests.map(({ holder }) => holder), ...ran.keys()], uses, placeOf)
  const using = (holder, after) => users.get(holder) ?? (after === undefined ? [] : [following(after)])
  for (const { to, file, holder, after } of requests) for (const from of file ? [file] : using(holder, after)) link(from, to)
  for (const [name, file] of ran) for (const from of using(name, uses.get(name)?.[0].node.end)) refer(from, file, 'reference')
  return edges
}
