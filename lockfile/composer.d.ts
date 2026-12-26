/**
 * composer.lock, as Composer 2.0 to 2.10 write it
 *
 * ```js
 * import { LockfileError, parseComposerLock } from '@preventive/lockfile/composer.js'
 * ```
 *
 * Every Record has a null prototype, and is in the file's order: a lockfile with a key that reads as an
 * integer anywhere but where JavaScript puts it, first and in ascending order, is refused.
 *
 * @module @preventive/lockfile/composer.js
 */

export interface ComposerOptions {
  /**
   * The text of the project's composer.json, which Composer holds the lockfile to: its name, version and
   * branch alias, requirements, conflicts, provides and replaces. A version it does not give, Composer
   * guesses from git; here it meets any requirement, and no conflict but one with `*`. One Composer refuses
   * to load is refused, its `where` under `composerJson`.
   */
  composerJson?: string;
}

export type Stability = 'stable' | 'RC' | 'beta' | 'alpha' | 'dev';

/**
 * A JSON object or array Composer only passes on, as the package has it, never empty
 *
 * An integer in it is a number, or a bigint past +/-(2^53 - 1), as PHP holds 64 bits.
 */
export type ComposerJson = Record<string, unknown> | unknown[];

/** A URL Composer tries before the package's own, where preferred, or after; read as that URL is */
export interface ComposerMirror {
  url: string;
  preferred: boolean;
}

/** What a package is cloned from */
export interface ComposerSource {
  type: 'git' | 'hg' | 'svn' | 'fossil' | 'perforce';
  /** A URL its tool fetches from, git's `[user@]host:path`, a path from the lockfile's directory, or a P4PORT */
  url: string;
  /** A git commit, or a branch or tag of a package defined inline; what its tool takes for another type */
  reference: string;
  mirrors: ComposerMirror[];
}

/** What a package is installed from by default: an archive by http(s) URL or path, or a directory by path */
export interface ComposerDist {
  type: 'zip' | 'tar' | 'gzip' | 'xz' | 'rar' | 'phar' | 'file' | 'path';
  /** A path is from the lockfile's directory */
  url: string;
  /**
   * Composer puts it in the place of the one in a URL of an archive of GitHub's, GitLab's or Bitbucket's;
   * empty where a package defined inline has it so, which is of GitHub's the default branch
   */
  reference: string | undefined;
  /** The sha1 Composer holds the archive to, in lowercase hex; undefined where none, as of GitHub's */
  shasum: string | undefined;
  mirrors: ComposerMirror[];
}

/** A requirement and what meets it */
export interface ComposerRequire {
  /** As written */
  constraint: string;
  /** On PHP, an extension, a library or Composer's API, which the platform meets, or a package providing it */
  platform: boolean;
  /**
   * The keys of `packages` that meet it, by name, alias, provide or replace, among those installed with
   * the package that asks; none where the platform or the root meets it, or, without `composerJson`, may
   */
  targets: string[];
}

export interface ComposerPackage {
  /** As the package has it; Composer installs it into vendor/<name> */
  name: string;
  /** As locked: `v1.2.3`, `dev-main`, `1.0.x-dev` */
  version: string;
  /** As Composer normalizes it: `1.2.3.0`, `dev-main`, `1.0.9999999.9999999-dev` */
  normalized: string;
  stability: Stability;
  /** Of `packages-dev`, which `composer install --no-dev` leaves out */
  dev: boolean;
  /** Versions it goes by besides its own, which a constraint may meet: its branch alias, and the root's */
  aliases: { version: string; normalized: string; root: boolean }[];
  source: ComposerSource | undefined;
  dist: ComposerDist | undefined;
  /** By name in lowercase */
  require: Record<string, ComposerRequire>;
  /** By name in lowercase, constraints as written; `self.version` is the package's own */
  conflict: Record<string, string>;
  provide: Record<string, string>;
  replace: Record<string, string>;
  /** The package's own, which Composer never installs */
  requireDev: Record<string, string>;
  /** By name as written: why */
  suggest: Record<string, string>;
  defaultBranch: boolean;
  /** Paths in the package, which Composer links into vendor/bin */
  bin: string[];
  /** `library` and the like, in lowercase, which picks the installer */
  type: string;
  /** Where PSR-0 code goes under the package's directory; empty for the directory itself */
  targetDir: string | undefined;
  extra: ComposerJson | undefined;
  autoload: ComposerJson | undefined;
  autoloadDev: ComposerJson | undefined;
  /** An http(s) URL Composer posts each install to */
  notificationUrl: string | undefined;
  includePath: string[];
  phpExt: ComposerJson | undefined;
  archive: { name: string | undefined; exclude: string[] };
  /** By event: what the package runs on it, which Composer does of the root's alone */
  scripts: Record<string, string[]>;
  /** By name; asset-packagist.org's packages may have one as a mapping instead, of a `type` and a `url` */
  license: (string | Record<string, unknown>)[];
  authors: ComposerJson | undefined;
  description: string | undefined;
  homepage: string | undefined;
  keywords: string[];
  support: ComposerJson | undefined;
  funding: ComposerJson | undefined;
  /** true, or the name of the package to use instead */
  abandoned: string | true | undefined;
  /** For the downloader: a path repository's `relative` and `symlink`, an HTTP one's options */
  transportOptions: ComposerJson | undefined;
  /** RFC 3339: `2026-08-24T09:21:06+00:00` */
  time: string | undefined;
}

/** An `x as y` the root asks for a package by */
export interface ComposerRootAlias {
  /** A key of `packages` */
  package: string;
  /**
   * The version aliased, normalized: the package's, its branch alias's, or, of `dev-main || dev-other as
   * 2.0`, one the package is not at, which Composer aliases it by all the same
   */
  version: string;
  alias: string;
  aliasNormalized: string;
}

export interface ComposerLockfile {
  /** The md5 of what composer.json asks for, by which Composer tells the lockfile is fresh */
  contentHash: string;
  /**
   * With `composerJson`, whether `contentHash` is its: where not, Composer warns and installs from the
   * lockfile all the same; undefined without
   */
  fresh: boolean | undefined;
  /** Of the Composer that wrote it: 2.0.0, 2.1.0, 2.2.0, 2.3.0 (to 2.5), 2.6.0 (to 2.8), 2.9.0 (to 2.10) */
  pluginApiVersion: string;
  minimumStability: Stability;
  /** By name: what the root asks of each it names with a stability, as `dev-main` or `^7.0@beta` */
  stabilityFlags: Record<string, Stability>;
  preferStable: boolean;
  preferLowest: boolean;
  /** What the root's require asks of the platform, by name */
  platform: Record<string, string>;
  /** What the root's require-dev asks of the platform, by name */
  platformDev: Record<string, string>;
  /**
   * config.platform when locked, which `composer install` takes in the platform's place: the version each
   * package is taken to be at, or false for one taken to be missing
   */
  platformOverrides: Record<string, string | false>;
  /** The root's aliases, in require and require-dev alike */
  aliases: ComposerRootAlias[];
  /** By name in lowercase: `packages` in their order, then `packages-dev` */
  packages: Record<string, ComposerPackage>;
}

/**
 * Read a composer.lock
 *
 * Refuses what Composer would not write as it is, or would not install from as it says, Composer 1's
 * lockfiles among it, and what `composer install` refuses before it installs. The platform is left to the
 * caller: no requirement on PHP, an extension or a library is checked. Without `composerJson`, a
 * requirement nothing in the lockfile meets is let be, as the root may provide it.
 *
 * @throws LockfileError; TypeError for bad arguments
 */
export function parseComposerLock(text: string, options?: ComposerOptions): ComposerLockfile;

/** A refusal */
export class LockfileError extends Error {
  constructor(detail: string, where?: string);
  /**
   * A path into the lockfile, `packages[3].dist.url`, or composer.json, `composerJson.require["psr/log"]`,
   * which the message leads with; undefined for a syntax error of the lockfile, whose message has the line
   */
  where: string | undefined;
}
