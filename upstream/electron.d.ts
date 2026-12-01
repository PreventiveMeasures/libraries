/**
 * Electron's release zips, held to their checksums
 *
 * ```js
 * import { getElectronZip } from '@preventive/upstream/electron.js'
 * ```
 *
 * @module @preventive/upstream/electron.js
 */

import type { CacheOptions } from './npm.js';

export { HttpError } from './npm.js';

/** A platform Electron builds for */
export type ElectronPlatform = 'darwin' | 'linux' | 'mas' | 'win32';

/** An architecture Electron builds for */
export type ElectronArch = 'arm64' | 'armv7l' | 'ia32' | 'x64';

/**
 * `electron-v<version>-<platform>-<arch>.zip` from the GitHub release `v<version>` of electron/electron
 * (electron/nightlies for a nightly), held to `checksum`
 *
 * `@electron/get`'s cache ($electron_config_cache, else the platform's cache directory for electron) and this
 * package's and stasis's default caches are read first and never written: a zip there that does not match is passed
 * over. One in `setCacheDir()`'s cache, or `cache`, that does not match throws; one that matches is answered with no
 * request at all.
 *
 * @param version - An Electron version: `45.5.0`, `45.0.0-alpha.16`, `36.0.0-nightly.20250101`
 * @param checksum - Its sha256 in lowercase hex, as the `electron` package's checksums.json gives it
 */
export function getElectronZip(
  version: string,
  platform: ElectronPlatform,
  arch: ElectronArch,
  checksum: string,
  options?: CacheOptions
): Promise<Uint8Array>;
