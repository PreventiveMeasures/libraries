/**
 * Soldeer's registry: a version's zip, held to its checksum
 *
 * ```js
 * import { getZip } from '@preventive/upstream/soldeer.js'
 * ```
 *
 * @module @preventive/upstream/soldeer.js
 */

export { HttpError } from './npm.js';

/**
 * A version's zip from Soldeer's registry, held to `checksum`
 *
 * Cached in `setCacheDir()`'s cache (npm.js), where a zip that does not match throws and one that matches is
 * answered with no request at all.
 *
 * @param name - A name Soldeer takes
 * @param version - Letters, digits, `.`, `_`, `+` and `-`
 * @param checksum - The zip's sha256 in lowercase hex, as soldeer.lock records it
 */
export function getZip(name: string, version: string, checksum: string): Promise<Uint8Array>;
