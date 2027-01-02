// What Metro tells of a require or import() by its place in the code Babel leaves, for bundle.js to resolve it so
// (isOptional ported from Metro's collectDependencies: MIT, Copyright (c) Meta Platforms, Inc. and affiliates).

// Ends the specifier of a file's own require of what it also imports, as Babel makes the import a require of the same.
// esbuild takes it for a query, and looks for the file without it.
export const REQUIRED = '?metro-require'

const textOf = (node) => (node?.type === 'TemplateLiteral' && node.expressions.length === 0 ? node.quasis[0].value.cooked : node?.value)

// A Babel plugin, run after all others.
export const CALLS = {
  name: 'rn-bundle-calls',
  visitor: {
    Program: {
      exit(path, { file }) {
        const { rnBundle } = file.metadata
        const required = String(file.code.match(/\brequire\s*\([^)]*/gu))
        if (!rnBundle.imports.values().some((name) => required.includes(name)) && !/\bimport\s*\(/u.test(file.code)) return
        const optional = new Set()
        const needed = new Set()
        path.traverse({
          enter(call) {
            const { type, callee, arguments: [argument] = [], source = argument } = call.node
            const name = textOf(source)
            if (name === undefined) return
            if (type === 'ImportExpression' || callee?.type === 'Import') {
              (isOptional(call) ? optional : needed).add(name)
            } else if (type === 'CallExpression' && callee.name === 'require' && rnBundle.imports.has(name) && isOwn(call, rnBundle.locations)) {
              call.node.arguments[0] = { type: 'StringLiteral', value: name + REQUIRED }
            }
          },
        })
        rnBundle.optional = [...optional.difference(needed)]
      },
    },
  },
}

// The require Babel makes of an import has no location itself; one Metro's inline-requires moved notes where it was.
function isOwn(call, imported) {
  if (call.scope.getBinding('require') !== undefined) return false
  const at = call.find(({ node }) => node.METRO_INLINE_REQUIRES_INIT_LOC || node.loc)
  const moved = at?.node.METRO_INLINE_REQUIRES_INIT_LOC
  return moved ? !imported.has(moved) : at === call
}

// In a try block, but for two statements at most.
function isOptional(call) {
  let statements = 0
  for (let at = call; at !== null && statements < 3; at = at.parentPath) {
    if (at.isBlockStatement()) return at.key === 'block' && at.parentPath.isTryStatement()
    if (at.isStatement()) statements++
  }
  return false
}
