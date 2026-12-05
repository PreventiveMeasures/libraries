/**
 * yarn.lock, as yarn 4 writes it: `__metadata.version` 8, 9 or 10, which differ only in the defaults a
 * project had before
 *
 * ```js
 * import { LockfileError, parseYarn4Lockfile } from '@preventive/lockfile/yarn4.js'
 * ```
 *
 * Every Record has a null prototype, and is in its source's order.
 *
 * @module @preventive/lockfile/yarn4.js
 */

/** The functions of the semver package yarn reads ranges and versions with */
export interface Yarn4Semver {
  validRange(range: string): string | null;
  satisfies(version: string, range: string): boolean;
}

export interface Yarn4Options {
  /**
   * The root package.json's `resolutions`, which rewrite what a dependency asks for before it is looked
   * up, as yarn does; without them, a dependency one rewrites is refused, as nothing else says so
   */
  resolutions?: Record<string, string>;
  /** `.yarnrc.yml`'s `catalog`, which a `catalog:` range asks for; without it, one is refused */
  catalog?: Record<string, string>;
  /** `.yarnrc.yml`'s `catalogs`, by name, which a `catalog:<name>` range asks for */
  catalogs?: Record<string, Record<string, string>>;
  /** Whether `semver` must be given (default: true); versions are checked against ranges wherever it is */
  checkVersions?: boolean;
  /**
   * The semver package: yarn 4 bundles semver 7, and another release may read otherwise at the edges,
   * and so take a lockfile yarn would not, or refuse one it would
   */
  semver?: Yarn4Semver;
}

/** A key of `packages`: a descriptor, `name@range`, as yarn looks it up */
export type Target = string;

/**
 * What a package is, by the protocol of its resolution: `npm` the registry's, `archiveUrl` where it is
 * not where the registry's tarballs are; `workspace` a directory from the project's, `.` the root's;
 * `patch` the package `source` resolves to, read as `inner`, with `patches`, as written, `optional!`,
 * `builtin<compat/...>` and `~/` for the project's directory among them, `version` that of what it
 * patches and `hash` of the patches; `link` and `portal` a directory, `file` and `exec` a directory, a
 * tarball or a script, `hash` of what yarn found there; their `path`, and a patch's relative to the
 * project's, is from the directory of `parent`, the locator of what asks for it; `tarball` an http(s)
 * URL; `git` a repository, normalized, its commit, and what else the request said, `workspace` among it
 */
export type Yarn4Source =
  | { type: 'npm'; version: string; archiveUrl: string | undefined }
  | { type: 'workspace'; directory: string }
  | { type: 'patch'; inner: Yarn4Source; source: string; patches: string[]; version: string; hash: string; parent: string | undefined }
  | { type: 'link' | 'portal'; path: string; parent: string }
  | { type: 'file' | 'exec'; path: string; hash: string; parent: string }
  | { type: 'tarball'; url: string }
  | { type: 'git'; repo: string; commit: string; extra: Record<string, string> };

/** What a dependency's manifest says of it, `true` or `false` where it does */
export interface Yarn4DependencyMeta {
  built: boolean | undefined;
  optional: boolean | undefined;
  unplugged: boolean | undefined;
}

export interface Yarn4Package {
  /** The keys of its entry, sorted, as yarn joins them */
  descriptors: string[];
  /** What it resolves to: `esbuild@npm:esbuild-wasm@^0.23.0`, an alias, resolves to `esbuild-wasm` */
  name: string;
  /** `0.0.0-use.local` for a soft link, which yarn does not lock */
  version: string;
  /** A locator, `name@reference` */
  resolution: string;
  source: Yarn4Source;
  /**
   * sha512, in hex, of the package as yarn's cache holds it, after the cache's key and `/`, which yarn 4.0
   * leaves out where it is the lockfile's, and which is read in; undefined where yarn writes none, as for a
   * soft link
   */
  checksum: string | undefined;
  languageName: 'node' | 'unknown';
  /** `soft` for a workspace, `link:` and `portal:`, and for a patch of one */
  linkType: 'hard' | 'soft';
  /** Where it installs, as `os=linux & cpu=x64`, if it says */
  conditions: string | undefined;
  /** By name, as it asks for them, the key each leads to: rewritten, bound and patched, as yarn does */
  dependencies: Record<string, Target>;
  /** By name, the ranges, as written */
  peerDependencies: Record<string, string>;
  /** By name, or `name@version` */
  dependenciesMeta: Record<string, Yarn4DependencyMeta>;
  peerDependenciesMeta: Record<string, { optional: boolean }>;
  /** By name, the path within the package */
  bin: Record<string, string>;
}

export interface Yarn4Lockfile {
  version: 8 | 9 | 10;
  /** The key of yarn's cache: its version, and `c` and the compression level but for mixed */
  cacheKey: string;
  /** By directory, from the project's, `.` the root's, each workspace's key, `name@workspace:<directory>` */
  workspaces: Record<string, Target>;
  /**
   * By descriptor, the descriptors of one entry sharing one object; every entry, reachable or not, as
   * yarn's packageExtensions add dependencies no entry lists
   */
  packages: Record<string, Yarn4Package>;
}

/**
 * Read a yarn.lock that yarn 4 writes
 *
 * Refuses what yarn 4 would not write, would read otherwise than other parsers, or would install
 * otherwise than the lockfile says; and `jsr:`, and paths no other machine has, which are not supported.
 *
 * @throws LockfileError; TypeError for bad arguments, and for `checkVersions` without `semver`
 */
export function parseYarn4Lockfile(text: string, options?: Yarn4Options): Yarn4Lockfile;

/** A refusal */
export class LockfileError extends Error {
  constructor(detail: string, where?: string);
  /**
   * A path into the result, `["q@npm:1.5.1"].checksum`, or into the options, which the message leads
   * with; undefined for a syntax error, whose message has the line
   */
  where: string | undefined;
}
