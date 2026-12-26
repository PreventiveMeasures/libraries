// options.esm: false, or the Set of files kept CommonJS, esbuild linking the rest.

import { Buffer } from 'node:buffer'
import { extname, relative, resolve } from 'node:path'

import { FORCED } from './babel-switches.js'
import { TOP_LEVEL_THIS, posixRelative } from './build-host.js'
import { GAP, RESOLVER, resolverOf } from './module-resolver.js'
import { sourceUrl } from './source-map.js'

// Any other file is read as JSX, as @react-native/babel-preset reads JS: react-native's own .js files contain JSX.
const LOADERS = new Map([['.ts', 'ts'], ['.cts', 'ts'], ['.mts', 'ts'], ['.tsx', 'tsx'], ['.json', 'json']])
// Lowered by esbuild before Babel, as @react-native/babel-preset throws on static blocks, `using` and
// auto-accessors (lowered with decorators). Decorators are lowered only to detect them, since esbuild
// drops a field's decorators when it lowers the field.
const BEFORE_BABEL = { 'class-static-blocks': false, using: false, decorators: false }
// Also lowered by esbuild when the Babel config has this plugin without options; Babel then skips it.
// Not arrows: esbuild loses `this` in arrows in class fields.
const LOWERS = new Map([
  ['transform-async-to-generator', { 'async-await': false }],
  ['transform-async-generator-functions', { 'async-generator': false, 'for-await': false }],
  ['transform-export-namespace-from', { 'export-star-as': false }],
])
// Skipped in Babel: esbuild's output has no numeric separators, Flow, `export v from`, static blocks or
// `using`. Flow's strip-types plugin stays for JS, as it also drops fields without a value.
const INERT = [
  'transform-numeric-separator',
  'syntax-numeric-separator',
  'syntax-flow',
  'syntax-flow-parser',
  'syntax-hermes-parser',
  'transform-flow-enums',
  'proposal-export-default-from',
  'syntax-export-default-from',
  'transform-class-static-block',
  'syntax-class-static-block',
  'transform-explicit-resource-management',
  'proposal-explicit-resource-management',
  'syntax-explicit-resource-management',
]
// Also skipped for TS, which esbuild turns into JS with fields without a value dropped.
const INERT_TS = ['transform-typescript', 'syntax-typescript', 'transform-flow-strip-types']
// A call with type arguments: `>`, then only whitespace or comments, then `(` or a backtick.
const MAYBE_TYPE_ARGUMENTS = new RegExp(`(?<!=)>${GAP}[(\`]`, 'u')
// Options of Babel's TS plugin that change which fields and imports it keeps, plus `instances`
// (cli.js's pluginsByKey() for a plugin configured more than once).
const TS_OPTIONS = ['onlyRemoveTypeImports', 'allowDeclareFields', 'jsxPragma', 'jsxPragmaFrag', 'instances']
// With `esm`, esbuild links modules instead of the config's CommonJS plugin. A module using free
// `module` or `exports` is still made CommonJS by Babel's worker, which sees scope (babel-transformer.js).
const COMMONJS = 'transform-modules-commonjs'
const MODULE_SYNTAX = /\b(?:import|export)\b/u
const BLOCK_SCOPING = 'transform-block-scoping'
// transform-classes turns a class into a let.
const BLOCK_SCOPED = /\b(?:let|const|class)\b/u
const MODULE = /^(?:import(?!\s*\()|export)\b/mu
// Appended to TSX with JSX so esbuild keeps React's import, which the JSX left to Babel (classic
// runtime) uses, as Babel's TS plugin does.
const USE_REACT = 'typeof React;\n'

// With `keepPlugins` (--self-test), Babel keeps the plugins it would skip as having nothing to do (INERT,
// idle(), module-resolver), though not LOWERS.
export async function loadFile(options, path, contents) {
  const loader = LOADERS.get(extname(path)) ?? 'jsx'
  if (options.babel !== null && loader !== 'json') return await throughBabel(options, path, contents, loader)
  if (loader !== 'jsx') return { contents, loader }
  let stripped
  try {
    stripped = await withoutFlow(options, contents, path)
  } catch (error) {
    // flow-parser's errors have a location for esbuild to show.
    const file = relative(options.projectRoot, path)
    const location = error?.loc === undefined ? null : { file, ...lineOf(error, contents) }
    return { errors: [{ text: `Can't strip Flow types from ${file}: ${error.message}`, location }] }
  }
  if (stripped === null) return { contents, loader }
  // Flow that is code (`enum`, `component`) isn't stripped.
  const left = await parseErrors(options.esbuild, stripped, loader, path)
  if (left !== null) return { errors: left.map((error) => ({ ...error, text: `Flow syntax flow-remove-types doesn't strip: ${error.text}` })) }
  return { contents: stripped, loader }
}

// esbuild's columns are in bytes. A plugin's error may be of other text it parsed, of more lines.
const lineOf = ({ loc: { line, column } }, contents) => {
  const lineText = contents.split(/\r\n|[\n\r\u2028\u2029]/u)[line - 1]
  if (lineText === undefined) return { line, column }
  return { line, column: Buffer.byteLength(lineText.slice(0, column)), lineText }
}

async function forBabel(options, path, contents, loader) {
  // @react-native/babel-preset's codegen reads a native component's props from its types.
  if (contents.includes('codegenNativeComponent')) return { code: contents, without: [], aliases: null }
  const plugins = (await options.babelPlugins?.(path)) ?? new Map()
  const { code, without } = (loader === 'jsx' ? await javascript(options, plugins, contents, path) : await typescript(options, plugins, contents, loader, path)) ?? { code: contents, without: [] }
  // Switched on in rn.config.json, module-resolver maps them itself.
  const resolver = options.keepPlugins || plugins.get(RESOLVER)?.[FORCED] ? 'babel' : resolverOf(plugins.get(RESOLVER), contents, plugins, path, options.projectRoot, code)
  return resolver === 'babel' ? { code, without, aliases: null } : { code, without: [...without, RESOLVER], aliases: resolver }
}

async function throughBabel(options, path, contents, loader) {
  const { projectRoot, babel, entry, esm = false, keepPlugins } = options
  let source
  try {
    source = await forBabel(options, path, contents, loader)
  } catch (error) {
    if (!Array.isArray(error?.errors)) throw error
    return { errors: error.errors }
  }
  try {
    const commonJs = esm !== false && !esm.has(path) ? [COMMONJS] : []
    const without = keepPlugins ? [...source.without.filter((key) => LOWERS.has(key)), ...commonJs] : [...source.without, ...commonJs, ...idle(source.code)]
    const transformed = await babel(source.code, path, without, entry === undefined ? entry : resolve(projectRoot, entry))
    const { code, imports = [], optional = [], module = null, uncacheable = false } = typeof transformed === 'string' ? { code: transformed } : transformed
    // pluginData: the import specifiers, those of optional import()s and module-resolver's aliases, for the bundle to
    // map requires by, and an ES module's imports and exports, for esm-imports.js to check.
    const pluginData = { ...(imports.length > 0 && { imports }), ...(optional.length > 0 && { optional }), ...(source.aliases !== null && { aliases: source.aliases }), ...(module !== null && { module }) }
    // The source's loader: Babel's output for TS still loads as TS, so esbuild takes exports of missing
    // names as types, and syntax a plugin switched off in rn.config.json leaves (JSX) is left to esbuild.
    return { contents: code, loader, ...(Object.keys(pluginData).length > 0 && { pluginData }), ...(uncacheable && { uncacheable }) }
  } catch (error) {
    // Reported in the file itself, not at the import; with a line only if Babel saw the original source.
    const at = error.loc !== undefined && source.code === contents ? lineOf(error, contents) : {}
    return { errors: [{ text: `Babel: ${error.message.replace(`${path}: `, '')}`, location: { file: posixRelative(projectRoot, path), ...at } }] }
  }
}

async function parseErrors(esbuild, code, loader, path) {
  try {
    await esbuild.transform(code, { loader, sourcefile: path, logLevel: 'silent' })
    return null
  } catch (error) {
    return error.errors
  }
}

// The comments a file opens with (before any code, so before any string).
const LEADING_COMMENTS = /^(?:#![^\n]*)?(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*/u
// With @flow in its leading comments, `f<T>(x)` is a call, not `(f < T) > x`, as in @react-native/babel-preset.
const isFlow = (code) => /@flow\b/u.test(LEADING_COMMENTS.exec(code)[0])

async function withoutFlow({ esbuild, stripFlow }, contents, path) {
  if (stripFlow === null || !(isFlow(contents) || (await parseErrors(esbuild, contents, 'jsx')) !== null)) return null
  return stripFlow(contents, path)
}

async function javascript(options, plugins, contents, path) {
  const { without, ...lowers } = lowering(plugins, INERT)
  // Successful lowering also proves this is JavaScript: don't parse it separately just to decide
  // whether it needs Flow stripping. On failure, keep the Flow and Babel fallbacks below.
  if (options.stripFlow !== null && !isFlow(contents) && !contents.includes('@jsx')) {
    try {
      const lowered = await lower(options, contents, 'jsx', path, lowers)
      return decorated(lowered) ? { code: contents, without: [] } : { code: lowered, without }
    } catch {
      // May be Flow, or syntax that only the Babel config can read.
    }
  }
  let code = contents
  try {
    code = (await withoutFlow(options, contents, path)) ?? contents
  } catch (error) {
    // Left for Babel to report.
    if (!(error instanceof SyntaxError)) throw error
  }
  // Not lowered where esbuild can't parse it, would misread a Flow call with type arguments, would drop JSX
  // pragma comments Babel reads, or would lower decorators, whose semantics the Babel config picks.
  const unlowered = { code, without: [] }
  // flow-remove-types leaves Flow that is code (`component`, `hook`, `enum`) but drops the @flow pragma
  // the config's parser needs. Check only where lowering can't prove it parses, leaving such files to Babel.
  const fallback = async () => (code !== contents && (await parseErrors(options.esbuild, code, 'jsx', path)) !== null ? null : unlowered)
  if ((isFlow(code) && MAYBE_TYPE_ARGUMENTS.test(code)) || code.includes('@jsx')) return fallback()
  let lowered
  try {
    lowered = await lower(options, code, 'jsx', path, lowers)
  } catch (error) {
    // Parse errors have a location; errors in options don't.
    if (!Array.isArray(error?.errors) || !error.errors.every(({ location }) => location)) throw error
    return fallback()
  }
  return decorated(lowered) ? unlowered : { code: lowered, without }
}

// As @react-native/babel-preset's TS plugin strips TS: fields without a value and unused imports (but React
// in TSX with JSX) dropped; tsconfig ignored, as Metro does. esbuild would drop JSX pragmas.
async function typescript(options, plugins, contents, loader, path) {
  const plugin = plugins.get('transform-typescript')
  if (contents.includes('@jsx') || TS_OPTIONS.some((option) => plugin?.[option] !== undefined)) return null
  const tsconfigRaw = (useDefineForClassFields) => ({ compilerOptions: { useDefineForClassFields } })
  const { without, define, supported } = lowering(plugins, [...INERT, ...INERT_TS])
  const code = await lower(options, contents, loader, path, { define, supported, tsconfigRaw: tsconfigRaw(false) })
  if (!decorated(code)) return { code, without }
  // Decorated: strip types only, and leave the classes to the Babel config.
  return { code: await lower(options, contents, loader, path, { define, tsconfigRaw: tsconfigRaw(true) }), without: [] }
}

// None switched on in rn.config.json is skipped: Babel runs it on the syntax as it is.
function lowering(plugins, inert) {
  const supported = { ...BEFORE_BABEL }
  const without = inert.filter((key) => plugins.has(key) && !plugins.get(key)[FORCED])
  for (const [key, features] of LOWERS) {
    const options = plugins.get(key)
    if (options === undefined || options[FORCED] || Object.keys(options).length > 0) continue
    Object.assign(supported, features)
    without.push(key)
  }
  // esbuild makes an ES module's top-level `this` undefined, as Babel's CommonJS does, but not where told to keep it
  // (@react-native/babel-preset's).
  return { supported, without, define: plugins.has(COMMONJS) && !plugins.get(COMMONJS).allowTopLevelThis ? {} : TOP_LEVEL_THIS }
}

// The plugins with nothing to do in `code` (the worker re-lowers what other plugins add). Block scoping
// only in a (strict) module, unless codegen writes const. Never transform-classes: another plugin may
// add a class, whose helpers must then be imported as the config imports them.
function idle(code) {
  return [
    ...(MODULE_SYNTAX.test(code) ? [] : [COMMONJS]),
    ...(MODULE.test(code) && !BLOCK_SCOPED.test(code) && !code.includes('codegenNativeComponent') ? [BLOCK_SCOPING] : []),
  ]
}

// esbuild emits this helper only when it lowers decorators.
const decorated = (code) => code.includes('__decoratorStart(')

// Declared with a name ending in a digit.
const NUMBERED = /\b(?:function\*?|class|const|let|var) ([^\s({[][^\s(=,;]*\d)(?=[\s(,;])/gu
const WORDS = /[\p{ID_Continue}$]+/gu

// esbuild numbers a name that shadows one around it (`const Row = memo(function Row() {})`: Row2), and so the
// function's `name`: as `contents` has it again, each column kept. Only where the code then is the same to esbuild,
// numbered anew: its own variables may be named so too.
async function unnumbered(esbuild, code, contents) {
  const declared = new Set(code.matchAll(NUMBERED).map(([, name]) => name))
  if (declared.size === 0) return code
  // Of thousands of names in a prebuilt bundle: each word is looked up, not each name searched for.
  const own = new Set(contents.match(WORDS))
  const names = new Map([...declared].filter((name) => !own.has(name) && own.has(name.slice(0, -1))).map((name) => [name, name.slice(0, -1).padEnd(name.length)]))
  if (names.size === 0) return code
  const named = code.replace(WORDS, (word) => names.get(word) ?? word)
  const numbered = (source) => esbuild.transform(source, { loader: 'jsx', jsx: 'preserve', logLevel: 'silent', charset: 'utf8' })
  try {
    const [before, after] = await Promise.all([numbered(code), numbered(named)])
    return before.code === after.code ? named : code
  } catch {
    return code
  }
}

// With `sourcemap`, the code ends with its map to `contents` as an inline comment, which Babel reads.
async function lower({ esbuild, sourcemap }, contents, loader, path, options) {
  const transform = async (source) => {
    const lowered = await esbuild.transform(source, { loader, jsx: 'preserve', sourcefile: path, logLevel: 'silent', charset: 'utf8', ...options, ...(sourcemap && { sourcemap: 'external' }) })
    return { ...lowered, code: await unnumbered(esbuild, lowered.code, contents) }
  }
  const url = sourceUrl(path)
  const named = (map) => ({ ...map, sources: map.sources.map((each) => (each === path ? url : each)) })
  const mapOf = (map) => (url === path ? map : JSON.stringify(named(JSON.parse(map))))
  const mapped = ({ code, map }) => (sourcemap ? `${code}//# sourceMappingURL=data:application/json;charset=utf-8;base64,${Buffer.from(mapOf(map)).toString('base64')}\n` : code)
  // Without `<`, TSX cannot contain JSX: no React sentinel or extra parse is needed.
  if (loader === 'tsx' && contents.includes('<')) {
    const lowered = await transform(`${contents}\n;${USE_REACT}`)
    // With JSX (it doesn't parse as plain JS), keep React's import; else drop it, as Babel's TS plugin does.
    if ((await parseErrors(esbuild, lowered.code, 'js', path)) !== null) return mapped({ ...lowered, code: lowered.code.endsWith(USE_REACT) ? lowered.code.slice(0, -USE_REACT.length) : lowered.code })
  }
  return mapped(await transform(contents))
}
