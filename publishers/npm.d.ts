/**
 * The npm accounts behind npm's most downloaded packages
 *
 * ```js
 * import publishers from '@preventive/publishers/npm.js'
 * ```
 *
 * @module @preventive/publishers/npm.js
 */

/**
 * npm account names with standing on a package with 10M+ downloads a month, the most downloads first
 *
 * Standing is being the package's only publisher (CI aside) or publishing two of its versions 90+ days apart.
 */
declare const publishers: readonly string[];
export default publishers;
