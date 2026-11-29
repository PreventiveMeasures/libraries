import { createHash } from 'node:crypto'
import { join, posix } from 'node:path'

import { assertArgs, assertSha256, assertion, matches, optional } from './args.js'
import { absolute, assertCache, cacheDirFor } from './cache.js'
import { verifiedDownload } from './download.js'
import { GITHUB_WEB, buildUrl } from './http.js'

const DIR = 'electron/zips' // No expiry: a zip is held to its checksum.

// As @electron/get names the builds Electron publishes.
const PLATFORMS = new Set(['darwin', 'linux', 'mas', 'win32'])
const ARCHES = new Set(['arm64', 'armv7l', 'ia32', 'x64'])
// No build metadata: the version is a URL segment and a file name.
const assertElectronVersion = assertion('an Electron version', matches(/^(?=.{1,128}$)\d+\.\d+\.\d+(?:-[\dA-Za-z][\dA-Za-z.-]*)?$/u))
const assertOneOf = (set, must) => assertion(must, (value) => set.has(value))
const assertPlatform = assertOneOf(PLATFORMS, `one of ${[...PLATFORMS].join(', ')}`)
const assertArch = assertOneOf(ARCHES, `one of ${[...ARCHES].join(', ')}`)

// Where @electron/get keeps `url`: <root>/<sha256 of its directory's URL>/<file>,
// the root install.js's electron_config_cache, else the platform's cache for electron.
function electronGetPaths(url) {
  const parsed = new URL(url)
  parsed.pathname = posix.dirname(parsed.pathname)
  const dir = createHash('sha256').update(parsed.toString()).digest('hex')
  return [absolute(process.env.electron_config_cache), cacheDirFor('electron')].filter(Boolean).map((root) => join(root, dir, posix.basename(url)))
}

// As @electron/get downloads it for install.js. The redirect to GitHub's asset
// host is followed: the bytes are held to `checksum` wherever they come from.
export async function getElectronZip(version, platform, arch, checksum, options = {}) {
  const method = 'getElectronZip'
  assertElectronVersion(method, 'version', version)
  assertPlatform(method, 'platform', platform)
  assertArch(method, 'arch', arch)
  assertSha256(method, 'checksum', checksum)
  assertArgs(method, options, { cache: optional(assertCache) })
  const name = `electron-v${version}-${platform}-${arch}`
  const repo = version.includes('nightly') ? 'nightlies' : 'electron'
  const url = buildUrl(GITHUB_WEB, ['electron', repo, 'releases', 'download', `v${version}`, `${name}.zip`])
  return await verifiedDownload({ method, dir: DIR, what: `${name}.zip`, entry: name, ext: 'zip', algorithm: 'sha256', expected: checksum, local: electronGetPaths(url), ours: true, cache: options.cache, locate: () => url, options: { redirect: 'follow' } })
}
