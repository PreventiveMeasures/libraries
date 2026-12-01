/**
 * Versions and constraints as Composer reads them, by composer/semver 3's `VersionParser`
 *
 * ```js
 * import { allows, normalize, parseConstraints } from '@preventive/lockfile/composer-semver.js'
 * ```
 *
 * @module @preventive/lockfile/composer-semver.js
 */

/** A constraint, as `parseConstraints` makes it; read it with `allows` */
export type ComposerConstraint =
  | { readonly all: true }
  | { readonly operator: string; readonly version: string }
  | { readonly multi: readonly ComposerConstraint[]; readonly conjunctive: boolean };

/**
 * A version in normal form: `v1.2` is `1.2.0.0`
 *
 * @returns The normal form; undefined where Composer throws
 */
export function normalize(version: string): string | undefined;

/**
 * Read a constraint, `>=1.0,<1.2|^2.0`
 *
 * @returns The constraint; undefined where Composer throws
 */
export function parseConstraints(text: string): ComposerConstraint | undefined;

/**
 * Whether a constraint allows a version
 *
 * @param version - In normal form, as `normalize` gives it
 */
export function allows(constraint: ComposerConstraint, version: string): boolean;
