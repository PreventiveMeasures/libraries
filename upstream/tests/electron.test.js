import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, beforeEach, describe, it } from 'node:test'

import { setCacheDir } from '../npm.js'
import { getElectronZip } from '../electron.js'

const CACHE_DIR = join(tmpdir(), `upstream-electron-test-${process.pid}`)
setCacheDir(CACHE_DIR)
const ZIPS = join(CACHE_DIR, 'electron', 'zips')
const HOME = join(CACHE_DIR, 'home')
process.env.HOME = HOME
delete process.env.XDG_CACHE_HOME
delete process.env.electron_config_cache
// @electron/get 2 and 5 name the release's directory so: sha256 of https://github.com/electron/electron/releases/download/v45.5.0
const RELEASE_DIR = '3b240e2bf8f7a3bdbf4436b08f324ce6cefbc1d217c9b8ec4db54ca8fa1ca8de'

const realFetch = globalThis.fetch

beforeEach(async () => {
  await rm(CACHE_DIR, { recursive: true, force: true })
  globalThis.fetch = realFetch
  delete process.env.electron_config_cache
})

after(async () => {
  globalThis.fetch = realFetch
  await rm(CACHE_DIR, { recursive: true, force: true })
})

// Not valid UTF-8, so bytes that went through a string anywhere would
// come back different.
const BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0xff, 0xfe, 0x80, 0x00, 0x42])
const SUM = createHash('sha256').update(BYTES).digest('hex')
const RELEASE = 'https://github.com/electron/electron/releases/download/v45.5.0/electron-v45.5.0-linux-x64.zip'

// Serves `served` at `url`, as fetch answers once it has followed GitHub's redirect.
function stubGitHub({ url = RELEASE, served = BYTES } = {}) {
  const calls = []
  globalThis.fetch = (asked, init) => {
    calls.push([String(asked), init?.redirect])
    if (String(asked) === url) return Promise.resolve(new Response(served))
    return Promise.resolve(new Response('Not Found', { status: 404 }))
  }
  return calls
}

describe('getElectronZip', () => {
  it("fetches the release's zip, following GitHub's redirect to its asset, bytes intact", async () => {
    const calls = stubGitHub()
    const bytes = await getElectronZip('45.5.0', 'linux', 'x64', SUM)
    assert.ok(bytes instanceof Uint8Array)
    assert.deepEqual(new Uint8Array(bytes), BYTES)
    assert.deepEqual(calls, [[RELEASE, 'follow']])
  })

  it('keeps it in the cache, answering a match there with no request', async () => {
    stubGitHub()
    await getElectronZip('45.5.0', 'linux', 'x64', SUM)
    assert.deepEqual(new Uint8Array(await readFile(join(ZIPS, 'electron-v45.5.0-linux-x64.zip'))), BYTES)
    const calls = stubGitHub()
    assert.deepEqual(new Uint8Array(await getElectronZip('45.5.0', 'linux', 'x64', SUM)), BYTES)
    assert.deepEqual(calls, [])
  })

  it('refuses a cached copy that does not match', async () => {
    stubGitHub()
    await getElectronZip('45.5.0', 'linux', 'x64', SUM)
    await writeFile(join(ZIPS, 'electron-v45.5.0-linux-x64.zip'), 'corrupt')
    await assert.rejects(getElectronZip('45.5.0', 'linux', 'x64', SUM), /getElectronZip: integrity mismatch for electron-v45\.5\.0-linux-x64\.zip from the cache/u)
  })

  it('refuses bytes that do not match the checksum, and caches nothing', async () => {
    stubGitHub({ served: new Uint8Array([...BYTES, 0]) })
    await assert.rejects(getElectronZip('45.5.0', 'linux', 'x64', SUM), /getElectronZip: integrity mismatch for electron-v45\.5\.0-linux-x64\.zip from https:\/\/github\.com\/electron\/electron\/releases\/download\/v45\.5\.0\/electron-v45\.5\.0-linux-x64\.zip/u)
    assert.deepEqual(await readdir(ZIPS).catch(() => []), [])
  })

  it("takes a nightly from electron/nightlies, a prerelease from electron/electron, each platform's and arch's", async () => {
    for (const [version, platform, arch, url] of [
      ['36.0.0-nightly.20250101', 'linux', 'x64', 'https://github.com/electron/nightlies/releases/download/v36.0.0-nightly.20250101/electron-v36.0.0-nightly.20250101-linux-x64.zip'],
      ['45.0.0-alpha.16', 'win32', 'arm64', 'https://github.com/electron/electron/releases/download/v45.0.0-alpha.16/electron-v45.0.0-alpha.16-win32-arm64.zip'],
      ['45.5.0', 'darwin', 'arm64', 'https://github.com/electron/electron/releases/download/v45.5.0/electron-v45.5.0-darwin-arm64.zip'],
      ['45.5.0', 'mas', 'x64', 'https://github.com/electron/electron/releases/download/v45.5.0/electron-v45.5.0-mas-x64.zip'],
      ['45.5.0', 'linux', 'armv7l', 'https://github.com/electron/electron/releases/download/v45.5.0/electron-v45.5.0-linux-armv7l.zip'],
    ]) {
      const calls = stubGitHub({ url })
      assert.deepEqual(new Uint8Array(await getElectronZip(version, platform, arch, SUM)), BYTES)
      assert.deepEqual(calls, [[url, 'follow']])
    }
  })

  it('keeps it in a cache store given in place of the cache, and refuses a mismatch there', async () => {
    const kept = new Map()
    const cache = { read: (dir, name) => Promise.resolve(kept.get(`${dir} ${name}`)), write: (dir, name, value) => Promise.resolve(kept.set(`${dir} ${name}`, value)) }
    stubGitHub()
    await getElectronZip('45.5.0', 'linux', 'x64', SUM, { cache })
    assert.deepEqual([...kept.keys()], ['electron/zips electron-v45.5.0-linux-x64'])
    assert.deepEqual(await readdir(ZIPS).catch(() => []), [])
    const calls = stubGitHub()
    assert.deepEqual(new Uint8Array(await getElectronZip('45.5.0', 'linux', 'x64', SUM, { cache })), BYTES)
    assert.deepEqual(calls, [])
    kept.set('electron/zips electron-v45.5.0-linux-x64', new Uint8Array([0]))
    await assert.rejects(getElectronZip('45.5.0', 'linux', 'x64', SUM, { cache }), /integrity mismatch for electron-v45\.5\.0-linux-x64\.zip from the store/u)
  })

  it("reads @electron/get's cache first, never writing it, passing over a copy that does not match", async () => {
    process.env.electron_config_cache = join(CACHE_DIR, 'electron-get')
    const kept = join(CACHE_DIR, 'electron-get', RELEASE_DIR, 'electron-v45.5.0-linux-x64.zip')
    await mkdir(join(kept, '..'), { recursive: true })
    await writeFile(kept, BYTES)
    let calls = stubGitHub()
    assert.deepEqual(new Uint8Array(await getElectronZip('45.5.0', 'linux', 'x64', SUM)), BYTES)
    assert.deepEqual(calls, [])
    assert.deepEqual(await readdir(ZIPS).catch(() => []), [])
    await writeFile(kept, 'corrupt')
    calls = stubGitHub()
    assert.deepEqual(new Uint8Array(await getElectronZip('45.5.0', 'linux', 'x64', SUM)), BYTES)
    assert.deepEqual(calls, [[RELEASE, 'follow']])
    assert.equal(await readFile(kept, 'utf8'), 'corrupt')
  })

  it('looks where @electron/get does without electron_config_cache, and takes no relative one', { skip: process.platform === 'win32' }, async () => {
    const root = process.platform === 'darwin' ? join(HOME, 'Library', 'Caches', 'electron') : join(HOME, '.cache', 'electron')
    await mkdir(join(root, RELEASE_DIR), { recursive: true })
    await writeFile(join(root, RELEASE_DIR, 'electron-v45.5.0-linux-x64.zip'), BYTES)
    process.env.electron_config_cache = 'relative/cache'
    const calls = stubGitHub()
    assert.deepEqual(new Uint8Array(await getElectronZip('45.5.0', 'linux', 'x64', SUM)), BYTES)
    assert.deepEqual(calls, [])
  })

  it('refuses what it is given wrong before any request', async () => {
    const calls = stubGitHub()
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
