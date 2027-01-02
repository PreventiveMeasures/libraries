/**
 * yarn.lock, as yarn 1 writes it
 *
 * ```js
 * import { LockfileError, parseYarn1Lockfile } from '@preventive/lockfile/yarn1.js'
 * ```
 *
 * Every Record has a null prototype, and is in its source's order.
 *
 * @module @preventive/lockfile/yarn1.js
 */

/** The functions of the semver package yarn reads ranges and versions with */
export interface Yarn1Semver {
  valid(version: string): string | null;
  clean(version: string, options: { loose: boolean }): string | null;
  validRange(range: string): string | null;
  satisfies(version: string, range: string, options?: { loose: boolean }): boolean;
}

export interface Yarn1Options {
  /**
   * Each package.json, parsed, by directory from the lockfile's: `.` and its workspaces. Without them
   * there are no importers, and a resolution or a dependency on a workspace is refused.
   */
  manifests?: Record<string, object>;
  /** Whether `semver` must be given (default: true); versions are checked against ranges wherever it is */
  checkVersions?: boolean;
  /**
   * The semver package: yarn 1.22 bundles semver 5.5.0, and another release may read otherwise at the
   * edges, and so take a lockfile yarn would not, or refuse one it would
   */
  semver?: Yarn1Semver;
}

/** A key of `packages`, or `link:` and the directory of a workspace */
export type Target = string;

export interface Yarn1Importer {
  dependencies: Record<string, Target>;
  devDependencies: Record<string, Target>;
  optionalDependencies: Record<string, Target>;
}

/**
 * Where a package comes from: `tarball` an http(s) URL, or `file:` and a path from the lockfile's
 * directory; `sha1` the hex after `resolved`'s `#`; `integrity` subresource integrities, a space apart
 */
export type Yarn1Resolution =
  | { type: 'tarball'; tarball: string; sha1: string | undefined; integrity: string | undefined }
  | { type: 'git'; repo: string; commit: string };

export interface Yarn1Package {
  patterns: string[];
  /** What it is installed as: an alias, `my-q@npm:q@1.5.1`, is `my-q` */
  name: string;
  /** For a directory, `file:` or `link:`, what yarn last read there */
  version: string;
  uid: string | undefined;
  /** Undefined for a directory, `file:` or `link:`, which the lockfile does not lock */
  resolution: Yarn1Resolution | undefined;
  dependencies: Record<string, Target>;
  optionalDependencies: Record<string, Target>;
  /**
   * How it is depended on, by what reaches it from the importers: `dev` only through devDependencies
   * (left out by `--production`); `optional` only through optional dependencies, devDependencies counting
   * as required (left out by `--ignore-optional`); `devOptional` only through either (left out by both).
   * What only a resolution asks for, which yarn does not install, has all three; peers lead nowhere.
   * Undefined without `manifests`.
   */
  dev: boolean | undefined;
  optional: boolean | undefined;
  devOptional: boolean | undefined;
}

export interface Yarn1Lockfile {
  /**
   * By pattern, `name@range`, the patterns of one entry sharing one object; the entry yarn writes for a
   * request a resolution gives a workspace, or a `link:`, is left out, as the request leads to that
   */
  packages: Record<string, Yarn1Package>;
  /** By directory, as `manifests` has them; undefined without them */
  importers: Record<string, Yarn1Importer> | undefined;
}

/**
 * Read a yarn.lock v1
 *
 * Refuses what yarn 1 would not write, would read otherwise than other parsers, or would install otherwise
 * than the lockfile says, the alias entries yarn 1.22.21 and earlier merge among it.
 *
 * @throws LockfileError; TypeError for bad arguments, and for `checkVersions` without `semver`
 */
export function parseYarn1Lockfile(text: string, options?: Yarn1Options): Yarn1Lockfile;

/** A refusal */
export class LockfileError extends Error {
  constructor(detail: string, where?: string);
  /**
   * A path into the result, `["q@1.5.1"].resolved`, or into `manifests`, which the message leads with;
   * undefined for a syntax error, whose message has the line
   */
  where: string | undefined;
}
