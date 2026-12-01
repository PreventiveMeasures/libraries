/**
 * CocoaPods trunk's podspecs, and the archives podspecs name, held to their checksums
 *
 * ```js
 * import { getPodArchive, getPodspec, isPodArchiveUrl } from '@preventive/upstream/cocoapods.js'
 * ```
 *
 * Arguments are checked before any request or cache path. The cache is `setCacheDir()`'s (npm.js). A pod built
 * from a commit of a GitHub repo, as a podspec's `source` or CHECKOUT OPTIONS may name, is `getRepoTarball()`'s
 * (github.js).
 *
 * @module @preventive/upstream/cocoapods.js
 */

export { HttpError } from './npm.js';

/**
 * A version's podspec from trunk's CDN, the JSON CocoaPods reads, held to `checksum`
 *
 * CocoaPods' own spec repos (each under $CP_REPOS_DIR, else $CP_HOME_DIR/repos, else `~/.cocoapods/repos`) are read
 * first and never written: a file there that does not match is passed over. One in `setCacheDir()`'s cache that
 * does not match throws. A podspec is not fixed: `pod trunk deprecate` rewrites the latest version's, after which a
 * checksum recorded before matches no download, which throws.
 *
 * @param name - A root's, as Podfile.lock writes it
 * @param checksum - Its sha1 in lowercase hex, as Podfile.lock records it in SPEC CHECKSUMS
 */
export function getPodspec(name: string, version: string, checksum: string): Promise<Uint8Array>;

/**
 * Whether `getPodArchive()` takes `url`: a path under `https://github.com/<owner>/<repo>/`, or a `.tar.gz` or
 * `.zip` under `https://repo1.maven.org/maven2/com/facebook/`
 *
 * Spelled exactly as URL parsing writes it back, with no query, fragment, credentials or port, and each segment of
 * the path letters, digits, `_`, `.`, `~`, `@`, `-` or %-escapes in capitals.
 */
export function isPodArchiveUrl(url: unknown): boolean;

/**
 * An archive a podspec's `source` names by `:http`, held to its `:sha256`
 *
 * Redirects are followed, as the bytes are held to the hash whoever answers. Cached by the hash alone; a cached
 * copy that does not match throws.
 *
 * @param url - One `isPodArchiveUrl()` takes
 * @param sha256 - In lowercase hex; a `:sha1`, which two archives made to collide share, is not taken
 */
export function getPodArchive(url: string, sha256: string): Promise<Uint8Array>;
