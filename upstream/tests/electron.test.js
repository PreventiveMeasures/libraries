import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { beforeEach, describe, it } from 'node:test'

import { setCacheDir } from '../npm.js'
import { getElectronZip } from '../electron.js'
import { mapStore } from './cache-store.js'
import { forbidRequests, serveAt } from './fetch-stub.js'
import { BYTES, LONGER, namesIn, ownDir, plant, sha256 } from './files.js'

const CACHE_DIR = ownDir('electron')
setCacheDir(CACHE_DIR)
const ZIPS = join(CACHE_DIR, 'electron', 'zips')
const HOME = join(CACHE_DIR, 'home')
process.env.HOME = HOME
delete process.env.XDG_CACHE_HOME
// @electron/get 2 and 5 name the release's directory so: sha256 of https://github.com/electron/electron/releases/download/v45.5.0
const RELEASE_DIR = '3b240e2bf8f7a3bdbf4436b08f324ce6cefbc1d217c9b8ec4db54ca8fa1ca8de'

const SUM = sha256(BYTES)
const NAME = 'electron-v45.5.0-linux-x64.zip'
const RELEASE = `https://github.com/electron/electron/releases/download/v45.5.0/${NAME}`

beforeEach(() => {
  delete process.env.electron_config_cache
})

describe('getElectronZip', () => {
  it("fetches the release's zip, following GitHub's redirect to its asset, bytes intact", async () => {
    const calls = serveAt(RELEASE, BYTES)
    assert.deepEqual(await getElectronZip('45.5.0', 'linux', 'x64', SUM), BYTES)
    assert.deepEqual(calls, [[RELEASE, 'follow']])
  })

  it('keeps it in the cache, answering a match there with no request', async () => {
    serveAt(RELEASE, BYTES)
    await getElectronZip('45.5.0', 'linux', 'x64', SUM)
    assert.deepEqual(new Uint8Array(await readFile(join(ZIPS, NAME))), BYTES)
    const calls = serveAt(RELEASE, BYTES)
    assert.deepEqual(await getElectronZip('45.5.0', 'linux', 'x64', SUM), BYTES)
    assert.deepEqual(calls, [])
  })

  it('refuses a cached copy that does not match', async () => {
    serveAt(RELEASE, BYTES)
    await getElectronZip('45.5.0', 'linux', 'x64', SUM)
    await writeFile(join(ZIPS, NAME), 'corrupt')
    await assert.rejects(getElectronZip('45.5.0', 'linux', 'x64', SUM), /getElectronZip: integrity mismatch for electron-v45\.5\.0-linux-x64\.zip from the cache/u)
  })

  it('refuses bytes that do not match the checksum, and caches nothing', async () => {
    serveAt(RELEASE, LONGER)
    await assert.rejects(getElectronZip('45.5.0', 'linux', 'x64', SUM), /getElectronZip: integrity mismatch for electron-v45\.5\.0-linux-x64\.zip from https:\/\/github\.com\/electron\/electron\/releases\/download\/v45\.5\.0\/electron-v45\.5\.0-linux-x64\.zip/u)
    assert.deepEqual(await namesIn(ZIPS), [])
  })

  it("takes a nightly from electron/nightlies, a prerelease from electron/electron, each platform's and arch's", async () => {
    for (const [version, platform, arch, url] of [
      ['36.0.0-nightly.20250101', 'linux', 'x64', 'https://github.com/electron/nightlies/releases/download/v36.0.0-nightly.20250101/electron-v36.0.0-nightly.20250101-linux-x64.zip'],
      ['45.0.0-alpha.16', 'win32', 'arm64', 'https://github.com/electron/electron/releases/download/v45.0.0-alpha.16/electron-v45.0.0-alpha.16-win32-arm64.zip'],
      ['45.5.0', 'darwin', 'arm64', 'https://github.com/electron/electron/releases/download/v45.5.0/electron-v45.5.0-darwin-arm64.zip'],
      ['45.5.0', 'mas', 'x64', 'https://github.com/electron/electron/releases/download/v45.5.0/electron-v45.5.0-mas-x64.zip'],
      ['45.5.0', 'linux', 'armv7l', 'https://github.com/electron/electron/releases/download/v45.5.0/electron-v45.5.0-linux-armv7l.zip'],
    ]) {
      const calls = serveAt(url, BYTES)
      assert.deepEqual(await getElectronZip(version, platform, arch, SUM), BYTES)
      assert.deepEqual(calls, [[url, 'follow']])
    }
  })

  it('keeps it in a cache store given in place of the cache, and refuses a mismatch there', async () => {
    const cache = mapStore(structuredClone)
    serveAt(RELEASE, BYTES)
    await getElectronZip('45.5.0', 'linux', 'x64', SUM, { cache })
    assert.deepEqual(cache.log, [['read', 'electron/zips', 'electron-v45.5.0-linux-x64'], ['write', 'electron/zips', 'electron-v45.5.0-linux-x64']])
    assert.deepEqual(await namesIn(ZIPS), [])
    const calls = serveAt(RELEASE, BYTES)
    assert.deepEqual(await getElectronZip('45.5.0', 'linux', 'x64', SUM, { cache }), BYTES)
    assert.deepEqual(calls, [])
    cache.set('electron/zips', 'electron-v45.5.0-linux-x64', new Uint8Array([0]))
    await assert.rejects(getElectronZip('45.5.0', 'linux', 'x64', SUM, { cache }), /integrity mismatch for electron-v45\.5\.0-linux-x64\.zip from the store/u)
  })

  it("reads @electron/get's cache first, never writing it, passing over a copy that does not match", async () => {
    process.env.electron_config_cache = join(CACHE_DIR, 'electron-get')
    const kept = join(CACHE_DIR, 'electron-get', RELEASE_DIR, NAME)
    await plant(kept, BYTES)
    let calls = serveAt(RELEASE, BYTES)
    assert.deepEqual(await getElectronZip('45.5.0', 'linux', 'x64', SUM), BYTES)
    assert.deepEqual(calls, [])
    assert.deepEqual(await namesIn(ZIPS), [])
    await writeFile(kept, 'corrupt')
    calls = serveAt(RELEASE, BYTES)
    assert.deepEqual(await getElectronZip('45.5.0', 'linux', 'x64', SUM), BYTES)
    assert.deepEqual(calls, [[RELEASE, 'follow']])
    assert.equal(await readFile(kept, 'utf8'), 'corrupt')
  })

  it('looks where @electron/get does without electron_config_cache, and takes no relative one', { skip: process.platform === 'win32' }, async () => {
    const root = process.platform === 'darwin' ? join(HOME, 'Library', 'Caches', 'electron') : join(HOME, '.cache', 'electron')
    await plant(join(root, RELEASE_DIR, NAME), BYTES)
    process.env.electron_config_cache = 'relative/cache'
    const calls = serveAt(RELEASE, BYTES)
    assert.deepEqual(await getElectronZip('45.5.0', 'linux', 'x64', SUM), BYTES)
    assert.deepEqual(calls, [])
  })

  it('refuses what it is given wrong before any request', async () => {
    const calls = forbidRequests()
    for (const [args, message] of [
      [['45.5', 'linux', 'x64', SUM], /version must be an Electron version/u],
      [['v45.5.0', 'linux', 'x64', SUM], /version must be an Electron version/u],
      [['45.5.0+build', 'linux', 'x64', SUM], /version must be an Electron version/u],
      [['45.5.0-../../x', 'linux', 'x64', SUM], /version must be an Electron version/u],
      [['45.5.0', 'freebsd', 'x64', SUM], /platform must be one of darwin, linux, mas, win32/u],
      [['45.5.0', 'linux', 'arm', SUM], /arch must be one of arm64, armv7l, ia32, x64/u],
      [['45.5.0', 'linux', 'x64', SUM.toUpperCase()], /checksum must be a sha256 in lowercase hex/u],
      [['45.5.0', 'linux', 'x64', undefined], /checksum must be a sha256 in lowercase hex/u],
      [['45.5.0', 'linux', 'x64', SUM, { cache: true }], /cache must be false, or a store with read and write/u],
      [['45.5.0', 'linux', 'x64', SUM, { mirror: 'https://example.com/' }], /unknown option mirror/u],
    ]) {
      await assert.rejects(getElectronZip(...args), message, JSON.stringify(args))
    }
    assert.deepEqual(calls, [])
  })
})
