/**
 * Metro's resolution and transform as esbuild's onResolve and onLoad, for a build of a React Native
 * project's files other than its app bundle
 *
 * ```js
 * import { createMetroLoader } from '@preventive/rn/metro-loader.js'
 * ```
 *
 * No rn.config.json is read: its restrictions are on the app's bundles (rn-bundle, rn-serve), not on another
 * tool's build, which takes files the app doesn't (tests, and what they import).
 *
 * @module @preventive/rn/metro-loader.js
 */

import type { AliasFor } from './babel-aliases.js';
import type { MetroResolverOptions } from './metro-resolver.js';

/** What `resolve()` reads of esbuild's onResolve arguments */
export interface ResolveArgs {
  /**
   * The specifier: `?metro-require` ends a file's own `require()` of a package it also imports, in what `load()` gives
   *
   * A filter of the build's own for such a package is to match it too.
   */
  path: string;
  importer: string;
  namespace: string;
  resolveDir?: string;
  kind: string;
  pluginData?: unknown;
}

/**
 * A file by its path, or an asset or the empty module in a namespace `load()` loads, or, external, an optional
 * `import()` of what isn't installed, which then rejects
 *
 * esbuild leaves such an `import()` in its output, which Hermes can't compile, but with `'dynamic-import': false` in
 * its `supported`.
 */
export interface ResolveResult {
  path: string;
  namespace?: 'metro-asset' | 'metro-empty';
  external?: true;
}

/** What `load()` reads of esbuild's onLoad arguments */
export interface LoadArgs {
  path: string;
  namespace?: string;
}

/** esbuild's onLoad result: the module, or why there is none */
export type LoadResult =
  | { contents: string; loader: 'js' | 'jsx' | 'ts' | 'tsx' | 'json'; resolveDir?: string; pluginData?: unknown }
  | { errors: Array<{ text: string; location?: object | null }> };

/** What `createMetroLoader` takes */
export interface MetroLoaderOptions {
  /**
   * Absolute: where the project's Babel config, its @babel/core and its packages are found
   *
   * Its babel-plugin-module-resolver maps aliases from the plugin's own `cwd`, else the process's, as under Babel.
   */
  projectRoot: string;
  platform: string;
  /** The esbuild module the build is made with, 0.25 or later */
  esbuild: { transform(code: string, options?: object): Promise<{ code: string; map: string }> };
  /**
   * Sets `__DEV__`, and Babel's env: development, else BABEL_ENV or production (default: false)
   *
   * The Babel config sees NODE_ENV and BABEL_ENV as rn-bundle's does, whatever the process's are.
   */
  dev?: boolean;
  /** Each module's map to its source, inline, for the build to chain (default: false) */
  sourcemap?: boolean;
  /** The profile the Babel config builds for, as `--unstable-transform-profile` takes it (default: `'default'`) */
  transformProfile?: 'default' | 'hermes-stable' | 'hermes-canary';
  /** Metro's resolver options, as `createMetroResolver` takes them, over the disk; metro.config.js is not read */
  resolver?: Omit<MetroResolverOptions, 'dev' | 'host'>;
  /** babel-plugin-module-resolver's aliases, for a project with no Babel config: one with its own is refused */
  aliases?: AliasFor | null;
  /**
   * An asset's module source, given the path of its lowest scale (default: Metro's, registering it with the
   * asset registry of the project's react-native)
   */
  assetSource?: ((path: string) => string) | null;
}

/**
 * esbuild's onResolve and onLoad for the project, and what the build is to be made with
 *
 * Babel runs in worker threads until `close()`. A file is loaded again only when its contents change, but
 * resolutions are kept for the loader's life, so a build that follows which files exist (a watcher's) makes
 * a new loader.
 */
export interface MetroLoader {
  /** `__DEV__` and `process.env.NODE_ENV`, as Metro's prelude sets them: esbuild's `define` */
  define: Record<string, string>;
  /**
   * esbuild's `tsconfigRaw` where the project's Babel config runs, else undefined
   *
   * It is the whole build's, in place of any tsconfig.json, so it applies to the build's other TS files too.
   */
  tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true; useDefineForClassFields: true } } | undefined;
  /**
   * esbuild's `supported`, so that esbuild adds no syntax the Babel config lowers, such as let and const for Hermes
   *
   * esbuild then fails on such syntax left in a file `load()` didn't make; a build for another engine (Node)
   * can leave it out.
   */
  supported(): Promise<Record<string, boolean>>;
  /**
   * onResolve: an import as Metro resolves it for the platform, or an entry point as a path
   *
   * An import from another namespace's file (stdin) resolves from `resolveDir`. Undefined where Metro
   * resolves nothing, which leaves it to esbuild; a file esbuild finds then, `load()` refuses, as rn-bundle
   * does, but where another import resolved to it: esbuild loads a file once.
   */
  resolve(args: ResolveArgs): ResolveResult | undefined;
  /**
   * onLoad: a file `resolve()` resolved, as Metro's transformer makes it (Flow stripped, the Babel config
   * run); an error for any other file
   *
   * A build that makes other contents of what it returns passes its `pluginData` on with them: `resolve()`
   * reads the file's imports and aliases from it.
   */
  load(args: LoadArgs): Promise<LoadResult>;
  /** The file a path `resolve()` gave names, for the build's messages and maps */
  realPath(path: string): string;
  close(): Promise<void>;
}

/**
 * A loader for the project and platform
 *
 * @throws TypeError on an option of the wrong kind; Error where a package the project needs is missing, or
 *   `aliases` is given for a project with a Babel config
 */
export function createMetroLoader(options: MetroLoaderOptions): MetroLoader;
