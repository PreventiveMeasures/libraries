/**
 * crates.io: .crate files held to their checksums, yanked versions, and crates' GitHub repos
 *
 * ```js
 * import { getCrate, resolveCrateRepos, verifyChecksum, yankedVersions } from '@preventive/upstream/cargo.js'
 * ```
 *
 * Names, versions (exact semver) and checksums are checked before any request or cache path. The cache is
 * `setCacheDir()`'s (npm.js).
 *
 * @module @preventive/upstream/cargo.js
 */

import type { CacheOptions } from './npm.js';

export { HttpError } from './npm.js';

/** A crate's GitHub repo */
export interface CrateRepo {
  /** `owner/name`, as the crate's `repository` on crates.io names it */
  github: string;
}

/**
 * Throw unless crates.io's index has `checksum` for that version
 *
 * The index is read on every call; nothing is cached.
 *
 * @param checksum - A sha256 in lowercase hex, as Cargo.lock records it
 */
export function verifyChecksum(name: string, version: string, checksum: string): Promise<void>;

/**
 * A published version's .crate, held to its sha256
 *
 * Cargo's own cache (each registry's under $CARGO_HOME/registry/cache, else `~/.cargo`'s) is read first and never
 * written: a file there that does not match is passed over. One in `setCacheDir()`'s cache that does not match
 * throws.
 *
 * @param checksum - As Cargo.lock records it; without one, crates.io's index is read for it on every call
 */
export function getCrate(name: string, version: string, checksum?: string): Promise<Uint8Array>;

/**
 * Of each crate's asked versions, those crates.io has yanked, as `cargo audit` warns of, and those it has never
 * published
 *
 * Not advisories, so not in `advisories()`. Cached 90 minutes.
 */
export function yankedVersions(
  crates: Iterable<{ name: string; versions: string[] }>,
  options?: CacheOptions
): Promise<Map<string, { yanked: string[]; unknown: string[] }>>;

/**
 * Each crate's GitHub repo, cached a month
 *
 * A crate crates.io does not have, one naming no GitHub repo, and those of a request that fails are left out.
 * crates.io is asked a hundred names a request, a second apart, as it asks. `cachedOnly` answers from the cache
 * alone and never fetches.
 */
export function resolveCrateRepos(
  crateNames: Iterable<string>,
  options?: { cachedOnly?: boolean }
): Promise<Map<string, CrateRepo>>;
