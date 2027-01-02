import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { beforeEach, describe, it } from 'node:test'
import { gzipSync } from 'node:zlib'

import { BYTES, LONGER, clear, namesIn, ownDir, plant, sri } from './files.js'
import { DOC, TGZ, stubRegistry } from './npm-stub.js'

// A file of its own, since defaultCacheDir is read from the environment
// once, when the module is first imported: the environment is this file's
// before it is, and every cache it names is under LOCAL.
const LOCAL = ownDir('cache-dir')
const HOME = join(LOCAL, 'home')
const XDG = join(LOCAL, 'xdg')
process.env.HOME = HOME
process.env.XDG_CACHE_HOME = XDG
process.env.LOCALAPPDATA = join(LOCAL, 'local')
process.env.npm_config_cache = join(LOCAL, 'npm-cache')
delete process.env.NPM_CONFIG_CACHE

const { cacheDirFor, defaultCacheDir, getTarball, setCacheDir, verifyDist } = await import('../npm.js')
const { readCache, writeCache } = await import('../src/cache.js')

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
const ENV = { ...process.env }

beforeEach(() => {
  setCacheDir(false)
})

// cacheDirFor(name) as if on `platform`, with the environment changed by
// `env` (undefined deletes).
function dirOn(platform, env = {}, name = 'mytool') {
  Object.defineProperty(process, 'platform', { ...realPlatform, value: platform })
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return cacheDirFor(name)
  } finally {
    Object.defineProperty(process, 'platform', realPlatform)
    for (const key of Object.keys(env)) {
      if (ENV[key] === undefined) delete process.env[key]
      else process.env[key] = ENV[key]
    }
  }
}

// os.homedir() reads USERPROFILE on Windows, not HOME.
describe('cacheDirFor', { skip: process.platform === 'win32' }, () => {
  it('follows XDG_CACHE_HOME where it is absolute, else ~/.cache', () => {
    assert.equal(dirOn('linux'), join(XDG, 'mytool'))
    assert.equal(dirOn('freebsd'), join(XDG, 'mytool'))
    for (const xdg of [undefined, '', 'relative/cache']) {
      assert.equal(dirOn('linux', { XDG_CACHE_HOME: xdg }), join(HOME, '.cache', 'mytool'), String(xdg))
    }
  })

  it('takes ~/Library/Caches on macOS, whatever XDG_CACHE_HOME says', () => {
    assert.equal(dirOn('darwin', {}, 'MyTool'), join(HOME, 'Library', 'Caches', 'MyTool'))
  })

  it('takes %LOCALAPPDATA%\\<name>\\Cache on Windows, where it is absolute', () => {
    assert.equal(dirOn('win32'), join(LOCAL, 'local', 'mytool', 'Cache'))
    for (const local of [undefined, '', 'relative']) {
      assert.equal(dirOn('win32', { LOCALAPPDATA: local }), join(HOME, 'AppData', 'Local', 'mytool', 'Cache'), String(local))
    }
  })

  it('answers undefined where no absolute directory is there to start from', () => {
    assert.equal(dirOn('linux', { XDG_CACHE_HOME: undefined, HOME: 'relative' }), undefined)
    assert.equal(dirOn('darwin', { HOME: 'relative' }), undefined)
    assert.equal(dirOn('linux', { HOME: 'relative' }), join(XDG, 'mytool'), 'XDG_CACHE_HOME needs no home')
  })

  it('takes 6 to 32 of a-z, A-Z, 0-9, _ and -, and nothing else', () => {
    for (const name of ['stasis', 'PreventiveMeasures', 'my_tool-2', 'a'.repeat(32)]) assert.equal(dirOn('linux', {}, name), join(XDG, name), name)
    for (const name of ['', 'tools', 'a'.repeat(33), 'my.tool', 'my tool', '.hidden', '../tool', 'my/tool', 'my\\tool', 'mytool\n', 'é'.repeat(6), 'COM¹tool', 1, undefined]) {
      assert.throws(() => cacheDirFor(name), /^AssertionError.*cacheDirFor: name must be 6 to 32 of a-z, A-Z, 0-9, _ and -/u, String(name))
    }
  })
})

describe('setCacheDir', () => {
  it('caches in defaultCacheDir where given nothing, and nowhere for false', async () => {
    assert.equal(defaultCacheDir, join(XDG, 'PreventiveMeasures'))
    setCacheDir()
    assert.equal(await writeCache('npm/repos', 'x.json', '{}'), true)
    assert.deepEqual(await readdir(join(defaultCacheDir, 'npm', 'repos')), ['x.json'])
    setCacheDir(false)
    assert.equal(await readCache('npm/repos', 'x.json'), null)
    assert.equal(await writeCache('npm/repos', 'y.json', '{}'), false)
  })

  // A copy of the module of its own, which reads defaultCacheDir from an
  // environment with no home; os.homedir() reads USERPROFILE on Windows.
  it('throws where there is no default to cache in', { skip: process.platform === 'win32' }, async () => {
    process.env.HOME = 'relative'
    delete process.env.XDG_CACHE_HOME
    const fresh = await import('../src/cache.js?no-home').finally(() => Object.assign(process.env, { HOME, XDG_CACHE_HOME: XDG }))
    assert.equal(fresh.defaultCacheDir, undefined)
    assert.throws(() => fresh.setCacheDir(), /^AssertionError.*setCacheDir: there is no default cache directory, as no absolute home directory is known: give one$/u)
  })
})

describe('getTarball reads our caches, set or not', () => {
  const filed = (base) => join(base, 'npm', 'tarballs', 'pkg@1.0.0.tgz')

  for (const name of ['PreventiveMeasures', 'stasis']) {
    it(`reads cacheDirFor(${JSON.stringify(name)}) with no cache set, and with another set`, async () => {
      for (const set of [false, join(LOCAL, 'elsewhere')]) {
        setCacheDir(set)
        await plant(filed(cacheDirFor(name)), BYTES)
        const calls = stubRegistry()
        assert.deepEqual(await getTarball('pkg', '1.0.0'), BYTES)
        assert.deepEqual(calls, [DOC], String(set))
        await clear(LOCAL)
      }
    })
  }

  it('passes over bytes there that do not match, but for the cache set', async () => {
    await plant(filed(defaultCacheDir), LONGER)
    await plant(filed(cacheDirFor('stasis')), LONGER)
    let calls = stubRegistry()
    assert.deepEqual(await getTarball('pkg', '1.0.0'), BYTES)
    assert.deepEqual(calls, [DOC, TGZ])
    setCacheDir()
    calls = stubRegistry()
    await assert.rejects(getTarball('pkg', '1.0.0'), /getTarball: integrity mismatch for pkg@1\.0\.0 from the cache/u)
    assert.deepEqual(calls, [DOC])
  })

  it('reads no version document from them unless set, even to confirm an integrity', async () => {
    const kept = { name: 'pkg', version: '1.0.0', dist: { tarball: TGZ, integrity: sri(new Uint8Array([1])) } }
    await plant(join(defaultCacheDir, 'npm', 'versions', 'pkg@1.0.0.json.gz'), gzipSync(JSON.stringify(kept)))
    const calls = stubRegistry()
    await assert.rejects(verifyDist('pkg', '1.0.0', kept.dist), /verifyDist: pkg@1\.0\.0 is sha512-\S+ on the registry, not /u)
    assert.deepEqual(calls, [DOC])
  })

  it('writes nothing to them unless set', async () => {
    stubRegistry()
    await getTarball('pkg', '1.0.0')
    assert.deepEqual(await namesIn(LOCAL), [])
    setCacheDir()
    await getTarball('pkg', '1.0.0')
    assert.deepEqual(await readdir(join(defaultCacheDir, 'npm', 'tarballs')), ['pkg@1.0.0.tgz'])
    assert.deepEqual(await readdir(join(defaultCacheDir, 'npm', 'versions')), ['pkg@1.0.0.json.gz'])
  })
})
