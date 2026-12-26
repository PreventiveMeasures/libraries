/**
 * Versions and requirements as the Rust semver crate 1.0 reads and matches them, as Cargo does
 *
 * ```js
 * import { matches, parseVersion, parseVersionReq } from '@preventive/lockfile/rust-semver.js'
 * ```
 *
 * @module @preventive/lockfile/rust-semver.js
 */

/** A version: major, minor and patch are u64s */
export interface RustVersion {
  major: bigint;
  minor: bigint;
  patch: bigint;
  /** What follows `-`, or `''` */
  pre: string;
  /** What follows `+`, or `''` */
  build: string;
}

/**
 * One comparator: `*` for a wildcard minor or patch with no operator, `^` for no operator at all
 *
 * Minor and patch are undefined where not written, and a prerelease is written only after a patch.
 */
export interface RustComparator {
  op: '=' | '>' | '>=' | '<' | '<=' | '~' | '^' | '*';
  major: bigint;
  minor: bigint | undefined;
  patch: bigint | undefined;
  pre: string;
}

/**
 * Read a version, as `Version::parse`
 *
 * @returns The version; undefined where the crate's parse fails, or past 2^20 characters
 * @throws TypeError for anything but a string
 */
export function parseVersion(text: string): RustVersion | undefined;

/**
 * Read a requirement, as `VersionReq::parse`: comparators a comma apart, at most 32
 *
 * @returns The comparators, none for `*`, `x` or `X` alone; undefined where the crate's parse fails, or one
 *   is past 2^20 characters
 * @throws TypeError for anything but a string
 */
export function parseVersionReq(text: string): RustComparator[] | undefined;

/**
 * Whether a version meets every comparator, as `VersionReq::matches`
 *
 * A prerelease does only where a comparator with a prerelease names its major, minor and patch.
 *
 * @throws TypeError for a version or comparators the parsers would not make
 */
export function matches(comparators: readonly RustComparator[], version: RustVersion): boolean;
