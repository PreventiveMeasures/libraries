/**
 * rubygems.org: .gem files held to their checksums
 *
 * ```js
 * import { getGem, verifyChecksum } from '@preventive/upstream/rubygems.js'
 * ```
 *
 * Names, versions, platforms (`ruby` for none) and checksums are checked before any request, and pass as
 * `@preventive/lockfile`'s `BundlerSpec` has them. A checksum is a sha256 in lowercase hex, bare or after `sha256=`.
 *
 * @module @preventive/upstream/rubygems.js
 */

export { HttpError } from './npm.js';

/** Throw unless the compact index has `checksum` for that version and platform; nothing is cached */
export function verifyChecksum(name: string, version: string, platform: string, checksum: string): Promise<void>;

/**
 * A published .gem, held to `checksum`, else to the compact index's
 *
 * RubyGems' own caches (each gem directory's `cache/`) are read first and never written; `setCacheDir()`'s (npm.js)
 * is written.
 */
export function getGem(name: string, version: string, platform: string, checksum?: string): Promise<Uint8Array>;
