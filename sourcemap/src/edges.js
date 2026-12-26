import { edgeList, externalEdge, indexFiles, languageOf, resolveSpecifier } from './files.js'
import { fileOfName, lastAtOrBefore, lineStarts, soleFileWithin } from './map.js'
import { metroEdges } from './metro.js'
import { forEachChild, parse, specifierOf, specifiersOf } from './parser.js'
import { scanSpecifiers } from './scan.js'
import { isWebpack, isWebpackOwn, webpackEdges } from './webpack.js'

export function importEdges(map, { callees = [] } = {}) {
  const index = indexFiles(map.files)
  const named = new Set(callees)
  const { edges, add } = edgeList()
  const failed = []
  const unscanned = []
  for (const from of map.files) {
    const lang = from.path === null ? null : languageOf(from.path)
    if (lang === 'json') continue
    if (lang === null || from.content === null) {
      unscanned.push(from)
      continue
    }
    const { program, error } = parse(from.content, lang)
    if (!program) failed.push({ file: from, error })
    for (const { kind, specifier, callee } of program ? specifiersOf(program, named) : scanSpecifiers(from.content, named)) {
      const target = specifier === null ? { to: null } : resolveSpecifier(index, from, specifier)
      const key = `${kind}\0${callee ?? ''}\0${JSON.stringify(specifier)}`
      if (target.to !== from) add(from, key, { from, kind, specifier, ...(callee && { callee }), ...target })
    }
  }
  return { edges, failed, unscanned }
}

// Enough of JavaScript's scoping to follow a name in a bundle, where a
// minifier reuses short names in scope after scope. Two passes, the first
// declaring, so that a use ahead of its declaration resolves too.

function lookup(scope, name) {
  for (let s = scope; s !== null; s = s.parent) {
    if (s.names.has(name)) return s.names.get(name)
  }
  return null
}

function patternNames(pattern, out = []) {
  const type = pattern?.type
  if (type === 'Identifier') {
    out.push(pattern)
  } else if (type === 'ObjectPattern') {
    for (const p of pattern.properties) patternNames(p.type === 'RestElement' ? p.argument : p.value, out)
  } else if (type === 'ArrayPattern') {
    for (const p of pattern.elements) patternNames(p, out)
  } else if (type === 'AssignmentPattern' || type === 'RestElement') {
    patternNames(pattern.left ?? pattern.argument, out)
  }
  return out
}

// Types say nothing about what runs.
const TYPES = new Set(['TSTypeAnnotation', 'TSTypeParameterDeclaration', 'TSTypeParameterInstantiation', 'TSInterfaceDeclaration', 'TSTypeAliasDeclaration', 'TSDeclareFunction'])

function scopeFor(node, parent, isFunction, pass) {
  if (!pass.declaring) return pass.scopes.get(node)
  const scope = { parent, names: new Map() }
  scope.fn = isFunction || parent === null ? scope : parent.fn
  pass.scopes.set(node, scope)
  return scope
}

// `holder`: the declaration whole, whose own code a map may leave out.
function declare(scope, pass, identifiers, holder, imported) {
  if (!pass.declaring) return
  for (const id of identifiers) {
    pass.declared.set(id, { holder, imported })
    if (!scope.names.has(id.name)) scope.names.set(id.name, id)
  }
}

const children = (node, scope, pass) => forEachChild(node, visit, scope, pass)

function visitFunction(node, scope, pass) {
  const inner = scopeFor(node, scope, true, pass)
  // An ordinary function's own `arguments`, no file's declaration.
  if (pass.declaring && node.type !== 'ArrowFunctionExpression') inner.names.set('arguments', null)
  if (node.id) declare(node.type === 'FunctionDeclaration' ? scope : inner, pass, [node.id], node)
  declare(inner, pass, node.params.flatMap((param) => patternNames(param.type === 'TSParameterProperty' ? param.parameter : param)), node)
  for (const param of node.params) visit(param, inner, pass)
  // The body's block is the function's own scope, not one inside it; but
  // with parameters more than names, which may hold initializers, the
  // body's declarations are a scope those do not see.
  if (node.body?.type !== 'BlockStatement') {
    if (node.body) visit(node.body, inner, pass)
    return
  }
  const body = node.params.every((param) => param.type === 'Identifier') ? inner : scopeFor(node.body, inner, true, pass)
  children(node.body, body, pass)
}

function visitClass(node, scope, pass) {
  const inner = scopeFor(node, scope, false, pass)
  if (node.id) declare(node.type === 'ClassDeclaration' ? scope : inner, pass, [node.id], node)
  if (node.superClass) visit(node.superClass, inner, pass)
  visit(node.body, inner, pass)
}

// What esbuild calls for `require` in an ES module, by any name a minifier gave it: `f(function (x) { if (typeof
// require ...) return require.apply(this, arguments); throw ... })`.
function isRequireShim({ init }) {
  const [fn] = init?.type === 'CallExpression' ? init.arguments : []
  const guard = fn?.type === 'FunctionExpression' ? fn.body.body[0] : null
  const callee = guard?.type === 'IfStatement' ? guard.consequent.argument?.callee : null
  return callee?.type === 'MemberExpression' && callee.object.name === 'require' && callee.property.name === 'apply'
}

// A require() of a `require` the bundle declares is the bundle's own, not
// left to the runtime.
function external(node, scope, pass) {
  if (pass.declaring) return
  const name = pass.shims.size > 0 ? node.callee?.name : undefined
  const shim = name !== undefined && pass.shims.has(lookup(scope, name))
  const named = specifierOf(node, shim ? new Set([name]) : undefined)
  if (named === null || (named.kind === 'require' && !shim && lookup(scope, 'require') !== null)) return
  pass.addExternal(node, named.kind, named.specifier)
}

// Their keys are names, but where computed.
const KEYED = new Set(['Property', 'MethodDefinition', 'PropertyDefinition', 'AccessorProperty'])

function reference(node, scope, pass) {
  if (pass.declaring || pass.declared.has(node)) return
  const binding = lookup(scope, node.name)
  if (binding === null) return
  if (pass.names) {
    pass.names.of.set(node, binding)
    const uses = pass.names.uses.get(binding) ?? pass.names.uses.set(binding, []).get(binding)
    uses.push(node)
  }
  const declaration = pass.declared.get(binding)
  if (declaration.imported === undefined) {
    pass.link(pass.at(node), pass.fileOf(binding, declaration), 'reference')
  } else {
    pass.addExternal(node, 'import', declaration.imported)
  }
}

function visit(node, scope, pass) {
  if (TYPES.has(node.type)) return
  // A minifier makes one declaration of several files', so each of its declarators counts.
  if (pass.declaring && /(?:Statement|Declarat(?:ion|or))$/u.test(node.type)) pass.statements.push(node)
  switch (node.type) {
    case 'Identifier':
      return reference(node, scope, pass)
    // A component JSX names, `<Button>`, or `<ui.Card>`'s `ui`; a lowercase
    // `<div>` is the host's own element.
    case 'JSXOpeningElement': {
      let name = node.name
      while (name.type === 'JSXMemberExpression') name = name.object
      if (name.type === 'JSXIdentifier' && (name !== node.name || !/^[a-z]/u.test(name.name))) reference(name, scope, pass)
      for (const attribute of node.attributes) visit(attribute, scope, pass)
      return
    }
    case 'ImportDeclaration':
      declare(scope, pass, node.specifiers.map((specifier) => specifier.local), node, node.source.value)
      return external(node, scope, pass)
    case 'ExportAllDeclaration':
      return external(node, scope, pass)
    // Re-exported from another module, its specifiers name nothing here.
    case 'ExportNamedDeclaration':
      return node.source === null ? children(node, scope, pass) : external(node, scope, pass)
    case 'ExportSpecifier':
      return visit(node.local, scope, pass)
    case 'ImportExpression':
    case 'CallExpression':
      external(node, scope, pass)
      return children(node, scope, pass)
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
      return visitFunction(node, scope, pass)
    case 'ClassDeclaration':
    case 'ClassExpression':
      return visitClass(node, scope, pass)
    case 'VariableDeclaration':
      for (const declarator of pass.declaring ? node.declarations : []) {
        declare(node.kind === 'var' ? scope.fn : scope, pass, patternNames(declarator.id), declarator)
        if (isRequireShim(declarator)) pass.shims.add(declarator.id)
      }
      return children(node, scope, pass)
    case 'CatchClause': {
      const inner = scopeFor(node, scope, false, pass)
      if (node.param) declare(inner, pass, patternNames(node.param), node)
      return children(node, inner, pass)
    }
    case 'BlockStatement':
    case 'StaticBlock':
    case 'ForStatement':
    case 'ForInStatement':
    case 'ForOfStatement':
      return children(node, scopeFor(node, scope, node.type === 'StaticBlock', pass), pass)
    // Its discriminant is read before its cases' block is a scope.
    case 'SwitchStatement': {
      visit(node.discriminant, scope, pass)
      const inner = scopeFor(node, scope, false, pass)
      for (const branch of node.cases) visit(branch, inner, pass)
      return
    }
    case 'MemberExpression':
      visit(node.object, scope, pass)
      if (node.computed) visit(node.property, scope, pass)
      return
    case 'LabeledStatement':
      return visit(node.body, scope, pass)
    case 'BreakStatement':
    case 'ContinueStatement':
    case 'MetaProperty':
      return
    default:
      if (!KEYED.has(node.type)) return children(node, scope, pass)
      if (node.computed) visit(node.key, scope, pass)
      if (node.value) visit(node.value, scope, pass)
  }
}

// Whether the innermost of `statements` open at one offset is open at a later one still.
function openness(statements) {
  const points = []
  const ends = []
  const open = [Infinity]
  const mark = (point) => {
    points.push(point)
    ends.push(open.at(-1))
  }
  const close = (offset) => {
    while (open.at(-1) <= offset) mark(open.pop())
  }
  for (const { start, end } of statements.toSorted((a, b) => a.start - b.start || b.end - a.end)) {
    close(start)
    open.push(end)
    mark(start)
  }
  close(Number.MAX_VALUE)
  return (from, to) => (ends[lastAtOrBefore(points, 0, points.length, from)] ?? Infinity) > to
}

// A scope-hoisted bundle (esbuild, rollup) drops the imports and leaves one scope where every module's names
// meet: code from one file naming a declaration from another is that file using the other.
function referenceEdges(program, map, starts) {
  const skip = new Set(map.files.filter(isWebpackOwn))
  const kept = (file) => (skip.has(file) ? null : file)
  const at = ({ start }) => kept(fileOfName(map, starts, start, shared.within))
  // One whose name the map leaves out is the file all of it that is mapped came from: esbuild's wrapper, its module's.
  // Kept by declaration, as one may hold any number of names.
  const soles = new Map()
  const fileOf = (id, { holder }) => {
    const file = at(id)
    if (!file && !soles.has(holder)) soles.set(holder, kept(soleFileWithin(map, starts, holder.start, holder.end)))
    return file ?? soles.get(holder)
  }
  const { edges, add, link } = edgeList()
  const addExternal = (node, kind, specifier) => {
    const from = at(node)
    if (from) add(from, `${kind}\0${JSON.stringify(specifier)}`, externalEdge(from, kind, specifier))
  }
  const shared = { scopes: new Map(), declared: new Map(), shims: new Set(), statements: [] }
  const walk = (pass) => children(program, scopeFor(program, null, true, pass), pass)
  walk({ ...shared, declaring: true })
  shared.within = openness(shared.statements)
  const names = isWebpack(map) ? { of: new Map(), uses: new Map(), at, within: shared.within } : null
  walk({ ...shared, at, fileOf, link, addExternal, names })
  if (!names) return edges
  const dependencies = webpackEdges(program, map, starts, names, link)
  return [...dependencies, ...edges]
}

export function bundleEdges(map, code) {
  const metro = metroEdges(map, code)
  if (metro) return { edges: metro }
  if (code == null) return { edges: importEdges(map).edges }
  const { program, error } = parse(code, 'jsx')
  if (!program) throw new Error(`bundleEdges: the bundle does not parse: ${error}`)
  return { edges: referenceEdges(program, map, lineStarts(code)) }
}
