// What Metro tells of a require or import() by its place in the code its transformer leaves, for bundle.js to resolve
// it as there (isOptionalDependency ported from Metro's collectDependencies: MIT, Copyright (c) Meta Platforms, Inc.
// and affiliates).

// Ends the specifier of a file's own require of a package it imports too: a require Babel made of the import is of the
// same name, but resolves as an import (build-host.js). esbuild looks for what isn't installed without it, as a query.
export const REQUIRED = '?metro-require'

// Of a string or a template of none but text, a comment before it (webpack's).
const REQUIRES = /\brequire\s*\(\s*(?:\/\*.{0,200}?\*\/\s*)?(["'`])([^"'`\n]*)\1/gu
const IMPORTS_CALLED = /\bimport\s*\(/u
const PATH = /^\.{0,2}\//u
const textOf = (node) => (node?.type === 'StringLiteral' ? node.value : node?.type === 'TemplateLiteral' && node.expressions.length === 0 ? node.quasis[0].value.cooked : null)

export const locationKey = ({ start, end }) => [start.line, start.column, end.line, end.column].join()

// A Babel plugin, run after all others. babel-transformer.js's IMPORTS notes the file's `imports`, and where they are.
export const CALLS = {
  name: 'rn-bundle-calls',
  visitor: {
    Program: {
      exit(path, { file }) {
        const { imports, locations } = file.metadata.rnBundle
        const required = new Set([...file.code.matchAll(REQUIRES)].map(([, , name]) => name).filter((name) => imports.has(name) && !PATH.test(name)))
        if (required.size === 0 && !IMPORTS_CALLED.test(file.code)) return
        // Each import()'s specifier, with whether all of it are optional.
        const optional = new Map()
        path.traverse({
          enter(call) {
            const { type, callee, arguments: [argument] = [], source = argument } = call.node
            if (type === 'ImportExpression' || callee?.type === 'Import') {
              const name = textOf(source)
              if (name !== null) optional.set(name, isOptional(call) && optional.get(name) !== false)
            } else if (type === 'CallExpression' && callee.name === 'require' && required.has(textOf(argument)) && call.scope.getBinding('require') === undefined) {
              const from = locationOf(call)
              if (from !== null && !locations.has(locationKey(from))) call.node.arguments[0] = { type: 'StringLiteral', value: textOf(argument) + REQUIRED }
            }
          },
        })
        file.metadata.rnBundle.optional = [...optional.keys()].filter((name) => optional.get(name))
      },
    },
  },
}

// Where the source has the call, if it is its own: what Babel makes of an import has the location around it alone, as has
// one Metro's inline-requires moved, which notes where it was.
function locationOf(call) {
  for (let at = call; at !== null; at = at.parentPath) {
    if (at.node.METRO_INLINE_REQUIRES_INIT_LOC) return at.node.METRO_INLINE_REQUIRES_INIT_LOC
    if (at.node.loc) return at === call ? at.node.loc : null
  }
  return null
}

const isCallback = (node) => node !== undefined && node.type !== 'NullLiteral' && !(node.type === 'Identifier' && node.name === 'undefined')

// In a promise chain that handles its rejection, or in a try block but for two statements at most.
function isOptional(call) {
  for (let at = call; ; at = at.parentPath.parentPath) {
    const member = at.parentPath?.node
    const chained = at.parentPath?.parentPath?.node
    if (member?.type !== 'MemberExpression' || member.object !== at.node || member.computed || chained?.type !== 'CallExpression' || chained.callee !== member) break
    const [first, second] = chained.arguments
    if ((member.property.name === 'catch' && isCallback(first)) || (member.property.name === 'then' && isCallback(second))) return true
  }
  let statements = 0
  for (let at = call; at !== null && statements < 3; at = at.parentPath) {
    if (at.isBlockStatement()) return at.key === 'block' && at.parentPath.isTryStatement()
    if (at.isStatement()) statements++
  }
  return false
}
