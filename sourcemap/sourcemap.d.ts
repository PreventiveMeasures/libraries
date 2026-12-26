/**
 * Source map reader: a map's source files, each with its path, package and content
 *
 * ```js
 * import { readSourceMap, SourceMapError } from '@preventive/sourcemap'
 * ```
 *
 * Reading a map needs no parser; `@preventive/sourcemap/edges.js` reads the imports between its files.
 *
 * @module @preventive/sourcemap
 */

export interface ReadOptions {
  /**
   * Where the map file is, `/`-separated, from whatever the caller counts from: a package root, a project
   *
   * Its sources are resolved against it, as the format resolves them against the map's URL.
   */
  path?: string;
}

/**
 * The package a file lies in, as the last `node_modules` on its path names it
 */
export interface SourcePackage {
  name: string;
  /** Where the path spells it, as pnpm's, bun's and deno's stores keep `<name>@<version>`; else null */
  version: string | null;
  /** The package's directory */
  root: string;
  /** The file's path inside it */
  path: string;
}

/**
 * One distinct entry of the map's `sources`
 */
export interface SourceFile {
  /** The entry as the map lists it, `sourceRoot` in front; null for a null one */
  source: string | null;
  /**
   * The entry as a normalized `/`-separated path, or null for a null entry
   *
   * A relative one is resolved against `ReadOptions.path`, a `../` above it kept; a `webpack://` one is from webpack's
   * context, its escapes undone where the map shows that esbuild, minifying webpack's bundle, wrote them; a `file:` URL is
   * its path. Other URLs stay URLs, no `..` climbing above their host. A name under any other scheme (`data:`, a
   * bundler's virtual module) is no file, and kept as it is.
   */
  path: string | null;
  package: SourcePackage | null;
  /** Its `sourcesContent` entry */
  content: string | null;
  /** Whether `ignoreList` (or `x_google_ignoreList`) names it */
  ignored: boolean;
}

export interface SourceMap {
  /** One a distinct `sources` string, across an index map's sections too, in the order first listed */
  files: SourceFile[];
}

/**
 * Read a version 3 source map whole, an index map too
 *
 * @param input - JSON text (a leading `)]}'` line skipped), its UTF-8 bytes, or the object `JSON.parse` made of it
 * @throws SourceMapError where the map cannot be read, its `mappings` included
 */
export function readSourceMap(input: string | Uint8Array | object, options?: ReadOptions): SourceMap;

/** Thrown at a source map that cannot be read */
export class SourceMapError extends Error {
  name: 'SourceMapError';
}
