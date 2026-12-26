/**
 * yarn.lock as yarn 4 writes it: `__metadata.version` 8, 9 or 10, one format
 *
 * ```js
 * import { LockfileError, parseYarn4Lockfile } from '@preventive/lockfile/yarn4.js'
 * ```
 *
 * Every Record has a null prototype, and is in its source's order.
 *
 * @module @preventive/lockfile/yarn4.js
 */

/** The semver functions yarn reads ranges and versions with */
export interface Yarn4Semver {
  validRange(range: string): string | null;
  satisfies(version: string, range: string): boolean;
}

export interface Yarn4Options {
  /** The root package.json's `resolutions`; without them, a dependency one rewrites is refused */
  resolutions?: Record<string, string>;
  /** `.yarnrc.yml`'s `catalog`, for `catalog:` ranges */
  catalog?: Record<string, string>;
  /** `.yarnrc.yml`'s `catalogs`, for `catalog:<name>` ranges */
  catalogs?: Record<string, Record<string, string>>;
  /** Whether `semver` must be given (default: true), to check versions against ranges */
  checkVersions?: boolean;
  /** The semver package; yarn 4 bundles semver 7, and other releases may differ at the edges */
  semver?: Yarn4Semver;
}

/** A key of `packages`: a descriptor, `name@range` */
export type Target = string;

/**
 * A resolution, by protocol. A `path`, and a relative patch, is from the directory of `parent`, the locator
 * of what asks for it; `~/` in `patches` is the project's. A workspace's `directory` is from the root's, and
 * starts with `../` where it is outside it. `archiveUrl` is set off the registry's usual URL.
 */
export type Yarn4Source =
  | { type: 'npm'; version: string; archiveUrl: string | undefined }
  | { type: 'workspace'; directory: string }
  | { type: 'patch'; inner: Yarn4Source; source: string; patches: string[]; version: string; hash: string; parent: string | undefined }
  | { type: 'link' | 'portal'; path: string; parent: string }
  | { type: 'file' | 'exec'; path: string; hash: string; parent: string }
  | { type: 'tarball'; url: string }
  | { type: 'git'; repo: string; commit: string; extra: Record<string, string> };

/** A dependency's `dependenciesMeta`, undefined where it says nothing */
export interface Yarn4DependencyMeta {
  built: boolean | undefined;
  optional: boolean | undefined;
  unplugged: boolean | undefined;
}

export interface Yarn4Package {
  /** Its entry's keys, sorted */
  descriptors: string[];
  /** What it resolves to: the alias `esbuild@npm:esbuild-wasm@^0.23.0` resolves to `esbuild-wasm` */
  name: string;
  /** `0.0.0-use.local` for a soft link, which yarn does not lock */
  version: string;
  /** A locator, `name@reference` */
  resolution: string;
  source: Yarn4Source;
  /**
   * `<cacheKey>/<sha512 hex>` of the cached package, the key filled in where yarn 4.0 leaves it out;
   * undefined where yarn writes none, as for a soft link
   */
  checksum: string | undefined;
  languageName: 'node' | 'unknown';
  /** `soft` for a workspace, `link:` and `portal:`, and for a patch of one */
  linkType: 'hard' | 'soft';
  /** Where it installs, as `os=linux & cpu=x64` */
  conditions: string | undefined;
  /** By name, the key each leads to, rewritten, patched and bound as yarn does */
  dependencies: Record<string, Target>;
  /** By name, the ranges as written */
  peerDependencies: Record<string, string>;
  /** By name, or `name@version` */
  dependenciesMeta: Record<string, Yarn4DependencyMeta>;
  peerDependenciesMeta: Record<string, { optional: boolean }>;
  /** By name, the path within the package */
  bin: Record<string, string>;
}

export interface Yarn4Lockfile {
  version: 8 | 9 | 10;
  /** yarn's cache key: its version, then `c` and the compression level unless mixed */
  cacheKey: string;
  /** By directory, `.` for the root, each workspace's key */
  workspaces: Record<string, Target>;
  /**
   * By descriptor, an entry's descriptors sharing one object; every entry, reachable or not, as yarn's
   * packageExtensions add dependencies no entry lists
   */
  packages: Record<string, Yarn4Package>;
}

/**
 * Read a yarn.lock that yarn 4 writes, refusing what yarn 4 would not write, would read otherwise than other
 * parsers, or would install otherwise than it says; and `jsr:` and absolute paths, which are unsupported
 *
 * @throws LockfileError; TypeError for bad arguments, and for `checkVersions` without `semver`
 */
export function parseYarn4Lockfile(text: string, options?: Yarn4Options): Yarn4Lockfile;

/** A refusal */
export class LockfileError extends Error {
  constructor(detail: string, where?: string);
  /** A path into the result, `["q@npm:1.5.1"].checksum`, or the options; undefined for a syntax error */
  where: string | undefined;
}
