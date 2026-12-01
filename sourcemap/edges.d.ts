/**
 * The imports between a source map's files, read from their sources or from the bundle
 *
 * ```js
 * import { bundleEdges, importEdges } from '@preventive/sourcemap/edges.js'
 * ```
 *
 * Needs the optional peer `oxc-parser`, but for Metro's output, which `@preventive/sourcemap/edges-lite.js` reads
 * without it.
 *
 * @module @preventive/sourcemap/edges.js
 */

import type { SourceFile, SourceMap } from './sourcemap.js';

/** How a file names a module: a static import, an export from another, a `require()` call or an `import()` */
export type ImportKind = 'import' | 'export-from' | 'require' | 'dynamic-import';

export interface ImportOptions {
  /** Functions that take a module's name as `require` does (`internalBinding`): their calls are `require` edges */
  callees?: string[];
}

/**
 * An edge from one file of a map to another, or to no file of it
 *
 * Where `to` is null, `path`, `package` or `builtin` says what is known of the target.
 */
export interface Edge {
  from: SourceFile;
  /** The file it leads to, or null where no file of the map is the target */
  to: SourceFile | null;
  /** `'dependency'`: one the bundler resolved or added; `'reference'`: one file's code naming another's declaration */
  kind: ImportKind | 'dependency' | 'reference';
  /** The specifier as written; null for a computed one */
  specifier?: string | null;
  /** The function of `ImportOptions.callees` called */
  callee?: string;
  /** A path specifier's target: relative, `/`-led or a URL, resolved from the importing file */
  path?: string;
  /** The package a bare specifier names */
  package?: string;
  /** Set for one of Node's own modules */
  builtin?: true;
}

export interface ImportEdges {
  /** The specifiers each file's own source names, each once a kind, `import type` and `export type` left out */
  edges: (Edge & { kind: ImportKind; specifier: string | null })[];
  /** Files oxc did not parse, Flow mostly, with its error: their imports are read with no parser instead */
  failed: { file: SourceFile; error: string }[];
  /**
   * Files with no `sourcesContent`, or not a script by their extension; one with no extension is read, as a bin script
   *
   * JSON files, which import nothing, are listed nowhere.
   */
  unscanned: SourceFile[];
}

/**
 * Each file's imports, read from its `sourcesContent` and resolved among the map's files
 *
 * Resolved as a resolver would with no package.json (no `exports`, no aliases), React Native platform files and
 * TypeScript sources by their output names included; a package's entry is guessed where it has no index file.
 */
export function importEdges(map: SourceMap, options?: ImportOptions): ImportEdges;

/**
 * The edges a bundle shows between its map's files
 *
 * From a Metro map alone, its files' imports, and as `dependency` edges what the build adds (Babel's helpers among it);
 * from any other map alone, `importEdges`'s. From `code`: Metro's and webpack's (4 and 5) modules' dependencies, as
 * `dependency` edges; in a scope-hoisted bundle (esbuild, rollup, webpack's concatenated modules), `reference` edges,
 * and import-kind edges to no file for the modules left to the runtime.
 *
 * @param code - The bundle's JavaScript, not Hermes bytecode
 * @throws Error where the bundle does not parse, or is Metro's but a module's define call cannot be read; or where a
 *   Metro map alone has no `sourcesContent`
 */
export function bundleEdges(map: SourceMap, code?: string | null): { edges: Edge[] };
