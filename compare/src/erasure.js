// Nothing here parses; types.node.js gives both oxc's tree and Node's stripped text.

export const CODE = 'code', ERASED = 'erased', IMPORT = 'imports', INERT = 'inert'

const TYPES = new Set(['TSInterfaceDeclaration', 'TSTypeAliasDeclaration'])

// A namespace TypeScript emits nothing for. One declared within it is held to the same, as Node holds it:
// `namespace N { declare namespace M { const x = 1 } }` is refused.
function typesAlone(namespace) {
  if (namespace.kind !== 'namespace') return false
  if (namespace.body?.type === 'TSModuleDeclaration') return typesAlone(namespace.body)
  if (namespace.body?.type !== 'TSModuleBlock') return false
  return namespace.body.body.every((statement) => {
    const node = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement
    return TYPES.has(node?.type) || (node?.type === 'TSModuleDeclaration' && typesAlone(node))
  })
}

// A decorator is code, kept where the class it decorates is erased (`@d declare class A {}` leaves `@d`).
function erased(node) {
  switch (node.type) {
    case 'TSInterfaceDeclaration': case 'TSTypeAliasDeclaration': case 'TSDeclareFunction': return true
    case 'VariableDeclaration': case 'TSEnumDeclaration': return node.declare === true
    case 'ClassDeclaration': return node.declare === true && !(node.decorators?.length > 0)
    case 'TSModuleDeclaration': return node.declare === true || typesAlone(node)
    default: return false
  }
}

// `import { type A }` loads its module all the same; `export { type A }` is code, as it is `export {}` only once
// stripped. A load binding nothing (a side-effect `import`, `import {}`, `export {}` with a source) loads for
// effects alone: code a declaration file has no reason to hold.
export function strippedAs(statement) {
  switch (statement.type) {
    case 'ImportDeclaration':
      if (statement.importKind === 'type') return ERASED
      return statement.specifiers.length === 0 ? CODE : IMPORT
    case 'ExportAllDeclaration': return statement.exportKind === 'type' ? ERASED : IMPORT
    case 'TSImportEqualsDeclaration':
      if (statement.importKind === 'type') return ERASED
      return statement.moduleReference.type === 'TSExternalModuleReference' ? IMPORT : CODE
    case 'ExportNamedDeclaration':
      if (statement.declaration) return erased(statement.declaration) ? ERASED : strippedAs(statement.declaration)
      if (statement.exportKind === 'type') return ERASED
      if (statement.source) return statement.specifiers.length === 0 ? CODE : IMPORT
      // A bare `export {}`, with no source, is a marker.
      return statement.specifiers.length === 0 ? INERT : CODE
    case 'ExportDefaultDeclaration':
      if (statement.declaration.type === 'TSInterfaceDeclaration' || statement.declaration.type === 'TSDeclareFunction') return ERASED
      // `export default E` re-exports a binding by name, the idiom of a declaration file's default (`declare const
      // _d: T; export default _d`): inert, running as an ES module and throwing as CommonJS, as `export {}` does.
      return statement.declaration.type === 'Identifier' ? INERT : CODE
    // Stripping leaves `export as namespace N` verbatim, invalid JavaScript: importing the file throws.
    case 'TSNamespaceExportDeclaration': return CODE
    default: return erased(statement) ? ERASED : CODE
  }
}

// A stripped text may hold blanks, comments, a hashbang first, and `export {}` (empty, or what was all type
// specifiers) with any trailing `;`; read token by token, as no parser reads it.
const LINE_END = /[\n\r\u2028\u2029]/gu
export const BLANK = /\s/u
const EXPORT_EMPTY = [/export(?![\w$])/uy, /\{/uy, /\}/uy]

function lineEnd(text, at) {
  LINE_END.lastIndex = at
  return LINE_END.test(text) ? LINE_END.lastIndex - 1 : text.length
}

// An unclosed comment stays, for what follows to refuse.
function skip(text, at) {
  for (;;) {
    const close = text.startsWith('/*', at) ? text.indexOf('*/', at + 2) : -1
    if (BLANK.test(text[at] ?? '')) at++
    else if (text.startsWith('//', at)) at = lineEnd(text, at)
    else if (close === -1) return at
    else at = close + 2
  }
}

function exportEmptyEnd(text, from) {
  let at = from
  for (const token of EXPORT_EMPTY) {
    token.lastIndex = skip(text, at)
    if (!token.test(text)) return -1
    at = token.lastIndex
  }
  const semicolon = skip(text, at)
  return text[semicolon] === ';' ? semicolon + 1 : at
}

export function leftover(text) {
  let at = text.startsWith('#!') ? lineEnd(text, 0) : 0
  for (;;) {
    at = skip(text, at)
    if (at === text.length) return -1
    const end = exportEmptyEnd(text, at)
    if (end === -1) return at
    at = end
  }
}
