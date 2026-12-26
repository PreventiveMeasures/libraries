/**
 * npm's registry: versions' documents and tarballs, held to their integrity, and packages' GitHub repos
 *
 * ```js
 * import { getMeta, getTarball, resolvePackageRepos, setCacheDir } from '@preventive/upstream/npm.js'
 * ```
 *
 * `setCacheDir()` sets where every module of this package caches: nothing is written to a cache until it is called.
 * Names and versions are checked before any request. A scoped package is read with its scope's own token where it
 * is set, `ACME_CORP_NPM_TOKEN`, else `NPM_TOKEN_ACME_CORP`, for `@acme-corp/x` (`.` and `-` read as `_`;
 * `PREVENTIVE_MEASURES_NPM_TOKEN` and `STASIS_NPM_TOKEN` are for every scope, not `@preventive-measures`'s or
 * `@stasis`'s own), else with `PREVENTIVE_MEASURES_NPM_TOKEN`, `STASIS_NPM_TOKEN` or `NPM_TOKEN`, the first set.
 *
 * @module @preventive/upstream/npm.js
 */

/**
 * A caller's store in place of `setCacheDir()`'s directory, and as trusted
 *
 * `read` answers what `write` last stored under `type` and `key`, or null. Values are JSON values, a download's a
 * `Uint8Array`.
 */
export interface CacheStore {
  read(type: string, key: string): Promise<unknown>;
  write(type: string, key: string, value: unknown): Promise<void>;
}

/** Where a call caches */
export interface CacheOptions {
  /** Default: `setCacheDir()`'s cache. A store takes its place; `false` still reads it, but writes nothing. */
  cache?: CacheStore | false;
}

/** A version's tarball and its integrity, as a lockfile records them */
export interface Dist {
  /** Exactly the registry's own URL for the version's tarball, an old one's named after its version as published */
  tarball: string;
  /** One `sha512-<base64>` */
  integrity: string;
}

/** What `getMeta()` may answer from, and where it caches */
export interface MetaOptions extends CacheOptions {
  /** One the caller already has, as a lockfile gives it */
  dist?: Dist;
}

/** `repository` given as an object */
export interface PackageRepository {
  type: string | undefined;
  url: string | undefined;
  directory: string | undefined;
}

/** `bugs` given as an object */
export interface PackageBugs {
  url: string | undefined;
  email: string | undefined;
}

/**
 * A version's registry document, as far as it is read here
 *
 * All of it the publisher's word, held to no repository or tarball. A field missing or not of its shape is absent.
 */
export interface PackageMeta {
  name: string;
  version: string;
  dist: Dist;
  gitHead?: string;
  repository?: string | PackageRepository;
  homepage?: string;
  bugs?: string | PackageBugs;
  unpackedSize?: number;
}

/** Where a package's GitHub repo is */
export interface GitHubLink {
  /** `owner/name` */
  github: string;
  /** Where in the repo the package sits, `''` at its root; absent where unknown */
  directory?: string;
  /** `https://github.com/<github>` */
  url: string;
}

/** Where a package's GitHub repo is, as `resolvePackageRepos()` finds it */
export interface PackageRepo {
  /** `owner/name` */
  github: string;
  /** Where in the repo the package sits, `''` at its root; absent where unknown */
  directory?: string;
}

/** A failed request: `status` is the HTTP status, 404 for a package or version the registry hasn't */
export class HttpError extends Error {
  name: 'HttpError';
  status: number;
  headers?: Headers;
}

/**
 * The platform's cache directory for a program called `name`, or undefined without an absolute home
 *
 * Nothing is made.
 *
 * @param name - 6 to 32 of a-z, A-Z, 0-9, `_` and `-`
 */
export function cacheDirFor(name: string): string | undefined;

/** `cacheDirFor('PreventiveMeasures')`, where `setCacheDir()` caches by default */
export const defaultCacheDir: string | undefined;

/**
 * Set where this package caches, `false` for nowhere
 *
 * What is cached is trusted, so point it only at storage nothing less trusted can write.
 *
 * @param dir - Default: `defaultCacheDir`, which throws where there is none
 */
export function setCacheDir(dir?: string | false): void;

/**
 * A version's registry document, refused unless it is that version's and, where `dist` is given, has that `dist`
 *
 * With `dist`, npm's own cache or ours may answer with no request; without, the registry is always asked. Cached
 * for good.
 */
export function getMeta(name: string, version: string, options?: MetaOptions): Promise<PackageMeta>;

/**
 * When each version was published, as `Date#toISOString` writes it; versions without a valid time are left out
 *
 * Reads the whole package's document, megabytes for some, on every call.
 */
export function getPublishTimes(name: string): Promise<Map<string, string>>;

/** Throw unless `dist` is that version's on the registry; a cached document may confirm it with no request */
export function verifyDist(name: string, version: string, dist: Dist, options?: CacheOptions): Promise<void>;

/**
 * A published version's gzipped tarball, held to its integrity
 *
 * npm's own caches, and this package's and stasis's default ones, are read first and never written: one there that
 * does not match is passed over. One in `setCacheDir()`'s cache (or `cache`) that does not match throws. Without
 * `dist`, the registry is asked for it on every call, tarball cached or not.
 */
export function getTarball(name: string, version: string, dist?: Dist, options?: CacheOptions): Promise<Uint8Array>;

/**
 * The GitHub repo a package's `latest` version names, and where in it the package sits
 *
 * Read as `getRepo()` (package.js) reads it, on every call.
 *
 * @throws Where it names none
 */
export function getGitHub(name: string): Promise<GitHubLink>;

/**
 * Each package's GitHub repo, as `getGitHub()` finds it, cached a month in `setCacheDir()`'s cache
 *
 * A name that resolves to no repo, or whose lookup fails, is left out. `cachedOnly` answers from the cache alone
 * and never fetches.
 */
export function resolvePackageRepos(
  packageNames: Iterable<string>,
  options?: { cachedOnly?: boolean }
): Promise<Map<string, PackageRepo>>;

/** Read `resolvePackageRepos()`'s cache: null where it holds nothing usable, as for an entry over a month old */
export function readPackageRepoCache(name: string): Promise<PackageRepo | null>;

/** Write `resolvePackageRepos()`'s cache: false where it could not, as without `setCacheDir()` */
export function writePackageRepoCache(name: string, github: string, directory?: string): Promise<boolean>;
