// The version is asserted to be an Electron one (`45.5.0`,
// `45.0.0-alpha.16`, `36.0.0-nightly.20250101`), the platform and arch
// ones Electron builds for, and the checksum 64 lowercase hex digits,
// before any request or cache path. The cache is setCacheDir's (npm.js).

import type { CacheOptions } from './npm.js'

export { HttpError } from './npm.js'

export type ElectronPlatform = 'darwin' | 'linux' | 'mas' | 'win32'
export type ElectronArch = 'arm64' | 'armv7l' | 'ia32' | 'x64'

// `electron-v<version>-<platform>-<arch>.zip`, whole, in memory, from the
// GitHub release `v<version>` of electron/electron (electron/nightlies
// for a version naming a nightly), through GitHub's redirect to its asset
// host. The release says nothing a lockfile holds of what the zip hashes
// to, so `checksum` is required: its sha256, as the `electron` package's
// checksums.json gives it. The bytes are checked against it, whether
// downloaded (before they are kept) or read from upstream's or stasis's
// default cache, setCacheDir's, or a `cache` store in its place, where one
// that does not match throws. A kept zip that matches is answered with no
// request at all.
//
// @electron/get's cache is read first, and never written: the zip under
// $electron_config_cache where install.js is told to keep it there, else
// under the platform's cache directory for electron (~/.cache/electron on
// Linux), in the directory named for the sha256 of the release's URL. A
// file there that does not match is passed over.
export function getElectronZip(version: string, platform: ElectronPlatform, arch: ElectronArch, checksum: string, options?: CacheOptions): Promise<Uint8Array>
