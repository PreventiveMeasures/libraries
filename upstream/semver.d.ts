/**
 * npm's own semver, borrowed from the npm beside node and passed through as it is
 *
 * ```js
 * import { compareVersions, satisfies, valid } from '@preventive/upstream/semver.js'
 * ```
 *
 * Where there is no npm, the `semver` package, an optional peer dependency. Without either, every call throws, but
 * `valid()` and `isExactVersion()` on a plain `MAJOR.MINOR.PATCH` with no options.
 *
 * @module @preventive/upstream/semver.js
 */

/** Whether `version` is in `range` */
export function satisfies(
  version: string,
  range: string,
  options?: { includePrerelease?: boolean; loose?: boolean }
): boolean;

/** -1, 0 or 1 as `a` is below, equal to or above `b`; throws for one that is not a version */
export function compareVersions(a: string, b: string, options?: { loose?: boolean }): -1 | 0 | 1;

/** The version as semver spells it, or null: `v1.2.3` answers `1.2.3` */
export function valid(version: unknown, options?: { loose?: boolean }): string | null;

/** Whether `version` is a string `valid()` answers unchanged */
export function isExactVersion(version: unknown): version is string;

/** The range as semver normalizes it, or null where it is not one */
export function validRange(range: unknown, options?: { loose?: boolean; includePrerelease?: boolean }): string | null;

/** Whether some version is in both ranges; throws for one that is not a range */
export function intersects(a: string, b: string, options?: { loose?: boolean; includePrerelease?: boolean }): boolean;

/** The version as semver cleans it, spaces and a leading `=` or `v` dropped, or null: ` =v1.2.3 ` answers `1.2.3` */
export function clean(version: string, options?: { loose?: boolean } | boolean): string | null;

/** The version's major; throws for one that is not a version */
export function major(version: string, options?: { loose?: boolean } | boolean): number;
