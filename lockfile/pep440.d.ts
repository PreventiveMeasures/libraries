/**
 * PEP 440 versions, as Python's packaging reads them
 *
 * ```js
 * import { compareVersions, normalVersion, parseVersion, versionKey } from '@preventive/lockfile/pep440.js'
 * ```
 *
 * @module @preventive/lockfile/pep440.js
 */

/** A version's parts, numbers as decimal strings */
export interface Pep440Version {
  epoch: string;
  release: string[];
  /** `a`, `b` or `rc` with its number: `rc1` */
  pre: string | undefined;
  post: string | undefined;
  dev: string | undefined;
  local: string[] | undefined;
}

/**
 * Read a version
 *
 * @returns Its parts; undefined for what packaging does not read, and for text past ASCII or with
 *   whitespace around it
 */
export function parseVersion(text: string): Pep440Version | undefined;

/** The normal form, as packaging and uv write it: `1.0rc1.post2` */
export function normalVersion(version: Pep440Version): string;

/** One key for versions packaging takes as equal: `1.0` and `1.0.0` alike */
export function versionKey(version: Pep440Version): string;

/**
 * packaging's order of two versions, each one `parseVersion` reads
 *
 * @returns Negative, zero or positive, as `a` sorts before, with or after `b`
 */
export function compareVersions(a: string, b: string): number;
