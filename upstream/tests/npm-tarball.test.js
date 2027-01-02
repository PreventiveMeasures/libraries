import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { hash } from 'node:crypto'
import { appendFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { gunzipSync, gzipSync } from 'node:zlib'

import { getMeta, getPublishTimes, getTarball, setCacheDir, verifyDist } from '../npm.js'
import { mapStore } from './cache-store.js'
import { forbidRequests, serve } from './fetch-stub.js'
import { BYTES, LONGER, clear, namesIn, ownDir, plant, sri } from './files.js'
import { DIST, DOC, TGZ, stubRegistry, tarballUrl } from './npm-stub.js'

const CACHE_DIR = ownDir('npm-tarball')
setCacheDir(CACHE_DIR)
const TARBALLS = join(CACHE_DIR, 'npm', 'tarballs')
const VERSIONS = join(CACHE_DIR, 'npm', 'versions')

// npm's cache and the home directory, where getTarball looks first: this
// file's own too, so no tarball on this machine answers for the stubs.
const LOCAL = ownDir('npm-local')
const HOME = join(LOCAL, 'home')
const NPM_CACHE = join(LOCAL, 'npm-cache')
process.env.HOME = HOME
process.env.npm_config_cache = NPM_CACHE
delete process.env.NPM_CONFIG_CACHE

// An integrity pkg@1.0.0 has not, and bytes that are not its tarball's.
const OTHER = sri(new Uint8Array([1]))
const EVIL = new Uint8Array([0x1f, 0x8b, 0x66, 0x66])

// Where cacache files content: by its sha512, in hex.
const shard = (hex) => [hex.slice(0, 2), hex.slice(2, 4), hex.slice(4)]
const contentPath = (bytes, root = NPM_CACHE) => join(root, '_cacache', 'content-v2', 'sha512', ...shard(hash('sha512', bytes)))

describe('getTarball', () => {
  it('fetches the version document, then its tarball, bytes intact', async () => {
    const calls = stubRegistry()
    assert.deepEqual(await getTarball('pkg', '1.0.0'), BYTES)
    assert.deepEqual(calls, [DOC, TGZ])
  })

  it('refuses bytes that do not match the integrity, and caches nothing', async () => {
    stubRegistry({ served: LONGER })
    await assert.rejects(getTarball('pkg', '1.0.0'), /getTarball: integrity mismatch for pkg@1\.0\.0 from https:\/\/registry\.npmjs\.org\/pkg\/-\/pkg-1\.0\.0\.tgz/u)
    assert.deepEqual(await namesIn(TARBALLS), [])
  })

  it("takes the tarball URL only where it is exactly this version's on the registry", async () => {
    for (const tarball of [
      'https://evil.example/pkg/-/pkg-1.0.0.tgz',
      'https://registry.npmjs.org.evil.example/pkg/-/pkg-1.0.0.tgz',
      'http://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz',
      'https://registry.npmjs.org/other/-/other-1.0.0.tgz',
      'https://registry.npmjs.org/pkg/-/pkg-1.0.1.tgz',
      'https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz?x',
      'https://registry.npmjs.org/pkg/-/../../other/-/other-1.0.0.tgz',
      undefined,
    ]) {
      const calls = stubRegistry({ dist: { tarball } })
      await assert.rejects(getTarball('pkg', '1.0.0'), /getTarball: dist\.tarball must be https:\/\/registry\.npmjs\.org\/pkg\/-\/pkg-1\.0\.0\.tgz, got/u, tarball)
      assert.deepEqual(calls, [DOC])
    }
  })

  // As the registry has express@3.0.0-rc5 and watch@0.3.0.
  it("takes an old version's tarball by the name it was published by", async () => {
    for (const [version, file] of [['3.0.0-rc5', 'pkg-3.0.0rc5.tgz'], ['0.3.0', 'pkg@0.3.0.tgz']]) {
      stubRegistry({ version, dist: { tarball: `https://registry.npmjs.org/pkg/-/${file}` } })
      assert.deepEqual(await getTarball('pkg', version), BYTES, file)
    }
  })

  it("takes a scoped package's tarball, filed under the name without its scope", async () => {
    const calls = stubRegistry({ name: '@scope/pkg' })
    assert.deepEqual(await getTarball('@scope/pkg', '1.0.0'), BYTES)
    assert.deepEqual(calls, ['https://registry.npmjs.org/@scope/pkg/1.0.0', 'https://registry.npmjs.org/@scope/pkg/-/pkg-1.0.0.tgz'])
  })

  it('needs exactly one sha512 as the integrity, as the registry writes it', async () => {
    for (const integrity of [undefined, sri(BYTES, 'sha1'), `${sri(BYTES, 'sha1')} ${sri(BYTES)}`, `${sri(BYTES)} ${sri(BYTES)}`, `${sri(BYTES)}?opt`, ` ${sri(BYTES)}`, sri(BYTES).replace('sha512', 'SHA512')]) {
      const calls = stubRegistry({ dist: { integrity } })
      await assert.rejects(getTarball('pkg', '1.0.0'), /getTarball: dist\.integrity must be "sha512-" and a base64 sha512/u, String(integrity))
      assert.deepEqual(calls, [DOC])
    }
  })

  it('throws on a version the registry does not have', async () => {
    stubRegistry()
    await assert.rejects(getTarball('pkg', '9.9.9'), { name: 'HttpError', status: 404, message: 'GET https://registry.npmjs.org/pkg/9.9.9 404: {"error":"Not found"}' })
  })
})

describe('the tarball cache', () => {
  it('serves the bytes of the next call from disk, still checked against the registry', async () => {
    stubRegistry()
    await getTarball('pkg', '1.0.0')
    const calls = stubRegistry()
    assert.deepEqual(await getTarball('pkg', '1.0.0'), BYTES)
    assert.deepEqual(calls, [DOC])
  })

  it('files only the bytes, a scoped name in one file', async () => {
    stubRegistry({ name: '@scope/pkg' })
    await getTarball('@scope/pkg', '1.0.0')
    assert.deepEqual(await readdir(TARBALLS), ['@scope+pkg@1.0.0.tgz'])
    assert.deepEqual(new Uint8Array(await readFile(join(TARBALLS, '@scope+pkg@1.0.0.tgz'))), BYTES)
  })

  it('throws on cached bytes that no longer match, rather than fetching over them', async () => {
    stubRegistry()
    await getTarball('pkg', '1.0.0')
    await writeFile(join(TARBALLS, 'pkg@1.0.0.tgz'), LONGER)
    const calls = stubRegistry()
    await assert.rejects(getTarball('pkg', '1.0.0'), /getTarball: integrity mismatch for pkg@1\.0\.0 from the cache/u)
    assert.deepEqual(calls, [DOC])
  })

  it('takes nothing the cache says about its own bytes', async () => {
    await plant(join(TARBALLS, 'pkg@1.0.0.tgz'), EVIL)
    await writeFile(join(TARBALLS, 'pkg@1.0.0.json'), JSON.stringify({ name: 'pkg', version: '1.0.0', integrity: sri(EVIL) }))
    stubRegistry()
    await assert.rejects(getTarball('pkg', '1.0.0'), /getTarball: integrity mismatch for pkg@1\.0\.0 from the cache/u)
    forbidRequests()
    await assert.rejects(getTarball('pkg', '1.0.0'), /unexpected request/u)
  })

  it('fetches again where the bytes are gone, and files them again', async () => {
    stubRegistry()
    await getTarball('pkg', '1.0.0')
    await rm(join(TARBALLS, 'pkg@1.0.0.tgz'))
    let calls = stubRegistry()
    assert.deepEqual(await getTarball('pkg', '1.0.0'), BYTES)
    assert.deepEqual(calls, [DOC, TGZ])
    calls = stubRegistry()
    await getTarball('pkg', '1.0.0')
    assert.deepEqual(calls, [DOC])
  })
})

describe('the version document cache', () => {
  const FILE = join(VERSIONS, 'pkg@1.0.0.json.gz')
  const FIELDS = { description: 'A package', dependencies: { dep: '^1.0.0' }, _npmUser: { name: 'someone' } }
  const WHOLE = { name: 'pkg', version: '1.0.0', ...FIELDS, dist: { ...DIST, shasum: 'abc', fileCount: 3 } }
  const serveWhole = () => stubRegistry({ fields: FIELDS, dist: { shasum: 'abc', fileCount: 3 } })
  const compress = (value) => gzipSync(JSON.stringify(value))
  const kept = async () => JSON.parse(gunzipSync(await readFile(FILE)))

  it('keeps the whole document, compressed, from getMeta and getTarball, which ask every time', async () => {
    let calls = serveWhole()
    assert.deepEqual(await getMeta('pkg', '1.0.0'), { name: 'pkg', version: '1.0.0', dist: DIST })
    assert.deepEqual(await readdir(VERSIONS), ['pkg@1.0.0.json.gz'])
    assert.deepEqual(await kept(), WHOLE)
    await getMeta('pkg', '1.0.0')
    await getTarball('pkg', '1.0.0')
    assert.deepEqual(calls, [DOC, DOC, DOC, TGZ])
    calls = serveWhole()
    await getTarball('pkg', '1.0.0')
    assert.deepEqual(calls, [DOC])
    await clear(CACHE_DIR)
    serveWhole()
    await getTarball('pkg', '1.0.0')
    assert.deepEqual(await kept(), WHOLE)
  })

  it('files a scoped name in one file, and each version in its own', async () => {
    stubRegistry({ name: '@scope/pkg' })
    await getMeta('@scope/pkg', '1.0.0')
    stubRegistry({ version: '2.0.0-RC.1' })
    await getMeta('pkg', '2.0.0-RC.1')
    assert.deepEqual((await readdir(VERSIONS)).toSorted(), ['@scope+pkg@1.0.0.json.gz', 'pkg@2.0.0-!r!c.1.json.gz'])
  })

  it('confirms the integrity verifyDist is given, with no request', async () => {
    serveWhole()
    await getMeta('pkg', '1.0.0')
    const calls = forbidRequests()
    await verifyDist('pkg', '1.0.0', DIST)
    assert.deepEqual(calls, [])
  })

  it("asks the registry where the integrity given is not the one kept, and throws on the registry's", async () => {
    serveWhole()
    await getMeta('pkg', '1.0.0')
    const calls = serveWhole()
    await assert.rejects(verifyDist('pkg', '1.0.0', { ...DIST, integrity: OTHER }), { message: `verifyDist: pkg@1.0.0 is ${sri(BYTES)} on the registry, not ${OTHER}` })
    assert.deepEqual(calls, [DOC])
  })

  it('answers getMeta given a dist from the document kept, with no request', async () => {
    stubRegistry({ fields: { ...FIELDS, gitHead: 'a'.repeat(40), homepage: 'https://example.com/pkg' }, dist: { shasum: 'abc', fileCount: 3 } })
    const meta = await getMeta('pkg', '1.0.0')
    const calls = forbidRequests()
    assert.deepEqual(await getMeta('pkg', '1.0.0', { dist: DIST }), meta)
    assert.deepEqual(calls, [])
  })

  it('fetches and keeps the document for getMeta given a dist where none is kept, then answers from it', async () => {
    let calls = serveWhole()
    assert.deepEqual((await getMeta('pkg', '1.0.0', { dist: DIST })).dist, DIST)
    assert.deepEqual(calls, [DOC])
    assert.deepEqual(await kept(), WHOLE)
    calls = forbidRequests()
    await getMeta('pkg', '1.0.0', { dist: DIST })
    assert.deepEqual(calls, [])
  })

  it('passes over a kept document whose dist is not the one getMeta is given, keeping the registry\'s, which throws where it is not either', async () => {
    await plant(FILE, compress({ ...WHOLE, dist: { ...WHOLE.dist, integrity: sri(EVIL) } }))
    let calls = serveWhole()
    assert.deepEqual((await getMeta('pkg', '1.0.0', { dist: DIST })).dist, DIST)
    assert.deepEqual(calls, [DOC])
    assert.deepEqual(await kept(), WHOLE, 'the registry\'s kept in its place')
    calls = serveWhole()
    await assert.rejects(getMeta('pkg', '1.0.0', { dist: { ...DIST, integrity: OTHER } }), { message: `getMeta: pkg@1.0.0 is ${sri(BYTES)} on the registry, not ${OTHER}` })
    assert.deepEqual(calls, [DOC])
  })

  it("keeps the registry's document where it has another integrity, and throws", async () => {
    const calls = serveWhole()
    await assert.rejects(verifyDist('pkg', '1.0.0', { ...DIST, integrity: OTHER }), { message: `verifyDist: pkg@1.0.0 is ${sri(BYTES)} on the registry, not ${OTHER}` })
    assert.deepEqual(calls, [DOC])
    assert.deepEqual(await kept(), WHOLE)
  })

  it('supplies no integrity: getMeta and getTarball pass over a document kept with another', async () => {
    await plant(FILE, compress({ ...WHOLE, dist: { ...DIST, integrity: sri(EVIL) } }))
    await plant(join(TARBALLS, 'pkg@1.0.0.tgz'), EVIL)
    const calls = serveWhole()
    assert.equal((await getMeta('pkg', '1.0.0')).dist.integrity, sri(BYTES))
    await assert.rejects(getTarball('pkg', '1.0.0'), /getTarball: integrity mismatch for pkg@1\.0\.0 from the cache/u)
    assert.deepEqual(calls, [DOC, DOC])
  })

  it('asks the registry in place of one not compressed, cut short, damaged, for another version, or refused', async () => {
    // Its CRC-32 a bit off: what decodes is the document as it was.
    const damaged = compress(WHOLE)
    damaged[damaged.length - 8] ^= 1
    for (const [i, bytes] of [
      JSON.stringify(WHOLE),
      compress(WHOLE).subarray(0, 20),
      damaged,
      compress(null),
      compress([WHOLE]),
      compress({ ...WHOLE, name: 'other' }),
      compress({ ...WHOLE, version: '1.0.1' }),
      compress({ ...WHOLE, dist: { ...WHOLE.dist, tarball: 'https://evil.example/pkg/-/pkg-1.0.0.tgz' } }),
      compress({ ...WHOLE, dist: { ...WHOLE.dist, integrity: `${DIST.integrity} ${DIST.integrity}` } }),
    ].entries()) {
      await plant(FILE, bytes)
      const calls = serveWhole()
      await verifyDist('pkg', '1.0.0', DIST)
      assert.deepEqual(calls, [DOC], String(i))
      assert.deepEqual(await kept(), WHOLE, String(i))
    }
  })

  it('refuses a document the registry does not have, for another version, or with a dist not held to the rules, and keeps none', async () => {
    stubRegistry()
    await assert.rejects(getMeta('pkg', '9.9.9'), { name: 'HttpError', status: 404 })
    stubRegistry({ fields: { version: '1.0.1' } })
    await assert.rejects(getMeta('pkg', '1.0.0'), /getMeta: the registry answered for .*1\.0\.1.*, not pkg@1\.0\.0/u)
    stubRegistry({ dist: { integrity: sri(BYTES, 'sha1') } })
    await assert.rejects(getMeta('pkg', '1.0.0'), /getMeta: dist\.integrity must be/u)
    await assert.rejects(getTarball('pkg', '1.0.0'), /getTarball: dist\.integrity must be/u)
    stubRegistry({ dist: { tarball: 'https://evil.example/pkg/-/pkg-1.0.0.tgz' } })
    await assert.rejects(getMeta('pkg', '1.0.0'), /getMeta: dist\.tarball must be/u)
    await assert.rejects(verifyDist('pkg', '1.0.0', DIST), /verifyDist: dist\.tarball must be/u)
    assert.deepEqual(await namesIn(CACHE_DIR), [])
  })

  it('is read and written nowhere with no cache set', async () => {
    setCacheDir(false)
    try {
      const calls = stubRegistry()
      await getMeta('pkg', '1.0.0')
      await verifyDist('pkg', '1.0.0', DIST)
      assert.deepEqual(calls, [DOC, DOC])
      assert.deepEqual(await namesIn(CACHE_DIR), [])
    } finally {
      setCacheDir(CACHE_DIR)
    }
  })
})

describe("a caller's store, and cache false", () => {
  const DOCUMENT = { name: 'pkg', version: '1.0.0', dist: DIST }
  // Bytes kept as bytes.
  const byteStore = () => mapStore(structuredClone)

  it('keeps version documents and tarballs in the store, by type and name@version, and nothing on disk', async () => {
    const store = byteStore()
    let calls = stubRegistry()
    assert.deepEqual(await getTarball('pkg', '1.0.0', undefined, { cache: store }), BYTES)
    assert.deepEqual(calls, [DOC, TGZ])
    assert.deepEqual(store.log, [['write', 'npm/versions', 'pkg@1.0.0'], ['read', 'npm/tarballs', 'pkg@1.0.0'], ['write', 'npm/tarballs', 'pkg@1.0.0']])
    assert.deepEqual(store.get('npm/versions', 'pkg@1.0.0'), DOCUMENT)
    assert.deepEqual(new Uint8Array(store.get('npm/tarballs', 'pkg@1.0.0')), BYTES)
    calls = stubRegistry()
    assert.deepEqual(await getTarball('pkg', '1.0.0', undefined, { cache: store }), BYTES)
    assert.deepEqual(calls, [DOC])
    calls = forbidRequests()
    assert.deepEqual(await getTarball('pkg', '1.0.0', DIST, { cache: store }), BYTES)
    await verifyDist('pkg', '1.0.0', DIST, { cache: store })
    assert.deepEqual(calls, [])
    calls = stubRegistry()
    await assert.rejects(verifyDist('pkg', '1.0.0', { ...DIST, integrity: OTHER }, { cache: store }), { message: `verifyDist: pkg@1.0.0 is ${sri(BYTES)} on the registry, not ${OTHER}` })
    assert.deepEqual(calls, [DOC])
    store.log.length = 0
    stubRegistry()
    await getMeta('pkg', '1.0.0', { cache: store })
    assert.deepEqual(store.log, [['write', 'npm/versions', 'pkg@1.0.0']], 'getMeta reads no document')
    assert.deepEqual(await namesIn(CACHE_DIR), [])
  })

  it('throws on bytes in the store that do not match, and takes what is not bytes, or a document refused, as a miss', async () => {
    const store = byteStore()
    store.set('npm/tarballs', 'pkg@1.0.0', LONGER)
    stubRegistry()
    await assert.rejects(getTarball('pkg', '1.0.0', DIST, { cache: store }), /getTarball: integrity mismatch for pkg@1\.0\.0 from the store/u)
    for (const kept of [undefined, null, 'bytes', [...BYTES], { 0: 0x1f }]) {
      store.set('npm/tarballs', 'pkg@1.0.0', kept)
      const calls = stubRegistry()
      assert.deepEqual(await getTarball('pkg', '1.0.0', DIST, { cache: store }), BYTES, String(kept))
      assert.deepEqual(calls, [TGZ])
      assert.deepEqual(new Uint8Array(store.get('npm/tarballs', 'pkg@1.0.0')), BYTES)
    }
    for (const kept of [null, 'text', { ...DOCUMENT, version: '1.0.1' }, { ...DOCUMENT, dist: { ...DIST, tarball: 'https://evil.example/pkg-1.0.0.tgz' } }]) {
      store.set('npm/versions', 'pkg@1.0.0', kept)
      const calls = stubRegistry()
      await verifyDist('pkg', '1.0.0', DIST, { cache: store })
      assert.deepEqual(calls, [DOC], JSON.stringify(kept))
      assert.deepEqual(store.get('npm/versions', 'pkg@1.0.0'), DOCUMENT)
    }
  })

  it('shares no bytes with the store, either way', async () => {
    const entries = new Map()
    const keeping = { read: (type, key) => Promise.resolve(entries.get(key)), write: (type, key, value) => Promise.resolve(void entries.set(key, value)) }
    stubRegistry()
    const fetched = await getTarball('pkg', '1.0.0', DIST, { cache: keeping })
    fetched.fill(0)
    assert.deepEqual(new Uint8Array(entries.get('pkg@1.0.0')), BYTES)
    entries.set('pkg@1.0.0', Buffer.from(BYTES))
    const kept = await getTarball('pkg', '1.0.0', DIST, { cache: keeping })
    kept.fill(0)
    assert.deepEqual(new Uint8Array(entries.get('pkg@1.0.0')), BYTES)
    entries.get('pkg@1.0.0').fill(0)
    assert.deepEqual(await getTarball('pkg', '1.0.0', DIST, { cache: { ...keeping, read: () => Promise.resolve(Buffer.from(BYTES)) } }), BYTES)
  })

  it("reads other tools' caches and ours before the store", async () => {
    await plant(contentPath(BYTES), BYTES)
    const store = byteStore()
    const calls = forbidRequests()
    assert.deepEqual(await getTarball('pkg', '1.0.0', DIST, { cache: store }), BYTES)
    assert.deepEqual([calls, store.log], [[], []])
  })

  it('answers getMeta given a dist from the store, writing nothing', async () => {
    const store = byteStore()
    stubRegistry()
    await getMeta('pkg', '1.0.0', { cache: store })
    store.log.length = 0
    const calls = forbidRequests()
    assert.deepEqual((await getMeta('pkg', '1.0.0', { dist: DIST, cache: store })).dist, DIST)
    assert.deepEqual([calls, store.log], [[], [['read', 'npm/versions', 'pkg@1.0.0']]])
  })

  it("passes on the store's own failures", async () => {
    stubRegistry()
    const failing = (what) => () => Promise.reject(new Error(`${what} failed`))
    await assert.rejects(getTarball('pkg', '1.0.0', DIST, { cache: { read: failing('read'), write: () => Promise.resolve() } }), /read failed/u)
    await assert.rejects(getTarball('pkg', '1.0.0', DIST, { cache: { read: () => Promise.resolve(), write: failing('write') } }), /write failed/u)
    await assert.rejects(getMeta('pkg', '1.0.0', { cache: { read: () => Promise.resolve(), write: failing('write') } }), /write failed/u)
    await assert.rejects(verifyDist('pkg', '1.0.0', DIST, { cache: { read: failing('read'), write: () => Promise.resolve() } }), /read failed/u)
  })

  it('with cache false, writes nothing, and reads the cache set as ever', async () => {
    let calls = stubRegistry()
    await getMeta('pkg', '1.0.0', { cache: false })
    assert.deepEqual(await getTarball('pkg', '1.0.0', undefined, { cache: false }), BYTES)
    assert.deepEqual(calls, [DOC, DOC, TGZ])
    assert.deepEqual(await namesIn(CACHE_DIR), [])
    stubRegistry()
    await getTarball('pkg', '1.0.0')
    calls = stubRegistry()
    assert.deepEqual(await getTarball('pkg', '1.0.0', undefined, { cache: false }), BYTES)
    assert.deepEqual(calls, [DOC])
    calls = forbidRequests()
    await verifyDist('pkg', '1.0.0', DIST, { cache: false })
    assert.deepEqual(calls, [])
  })

  it('refuses a cache that is neither false nor a store, and any other option, before any request', async () => {
    const calls = forbidRequests()
    for (const cache of [null, true, {}, { read() {} }, 'dir']) {
      const error = /cache must be false, or a store with read and write/u
      await assert.rejects(getMeta('pkg', '1.0.0', { cache }), error, String(cache))
      await assert.rejects(verifyDist('pkg', '1.0.0', DIST, { cache }), error, String(cache))
      await assert.rejects(getTarball('pkg', '1.0.0', DIST, { cache }), error, String(cache))
      await assert.rejects(getTarball('pkg', '1.0.0', undefined, { cache }), error, String(cache))
    }
    await assert.rejects(getMeta('pkg', '1.0.0', { store: false }), /getMeta: unknown option store/u)
    for (const [dist, error] of [
      [null, /getMeta: dist must be an options object/u],
      [DIST.integrity, /getMeta: dist must be an options object/u],
      [{ integrity: DIST.integrity }, /getMeta: dist\.tarball must be/u],
      [{ ...DIST, integrity: sri(BYTES, 'sha1') }, /getMeta: dist\.integrity must be "sha512-"/u],
      [{ ...DIST, tarball: 'https://evil.example/pkg/-/pkg-1.0.0.tgz' }, /getMeta: dist\.tarball must be https:\/\/registry\.npmjs\.org\/pkg\/-\/pkg-1\.0\.0\.tgz/u],
      [{ ...DIST, shasum: 'abc' }, /getMeta: unknown option dist\.shasum/u],
    ]) {
      await assert.rejects(getMeta('pkg', '1.0.0', { dist }), error, JSON.stringify(dist))
    }
    await assert.rejects(getTarball('pkg', '1.0.0', undefined, null), /getTarball: options must be an options object/u)
    assert.deepEqual(calls, [])
  })
})

describe("npm's own cache, for getMeta given a dist", () => {
  const keyOf = (name) => `make-fetch-happen:request-cache:https://registry.npmjs.org/${name.replace('/', '%2f')}`
  const indexOf = (name) => join(NPM_CACHE, '_cacache', 'index-v5', ...shard(hash('sha256', keyOf(name))))
  // As npm files a response: its body by its sha512, and a line for its key
  // added to the index, which `entry` overrides.
  async function npmKeeps(name, packument, { contentType = 'application/json', entry = {} } = {}) {
    const body = Buffer.from(typeof packument === 'string' ? packument : JSON.stringify(packument))
    await plant(contentPath(body), body)
    const url = keyOf(name).slice('make-fetch-happen:request-cache:'.length)
    const json = JSON.stringify({ key: keyOf(name), integrity: sri(body), time: Date.now(), size: body.length, metadata: { url, reqHeaders: { accept: 'application/json' }, resHeaders: { 'content-type': contentType } }, ...entry })
    await mkdir(dirname(indexOf(name)), { recursive: true })
    await appendFile(indexOf(name), `\n${hash('sha1', json)}\t${json}`)
    return body
  }
  const ABOUT = { gitHead: 'b'.repeat(40), repository: { type: 'git', url: 'git+https://github.com/acme/pkg.git' }, homepage: 'https://acme.example/pkg', bugs: { url: 'https://github.com/acme/pkg/issues' } }
  const entryOf = (overrides = {}) => ({ name: 'pkg', version: '1.0.0', ...ABOUT, dist: { ...DIST, shasum: 'abc', fileCount: 3 }, ...overrides })
  const packumentOf = (versions) => ({ _id: 'pkg', name: 'pkg', 'dist-tags': { latest: '1.0.0' }, versions: versions ?? { '1.0.0': entryOf() } })
  const META = { name: 'pkg', version: '1.0.0', dist: DIST, gitHead: ABOUT.gitHead, repository: { ...ABOUT.repository, directory: undefined }, homepage: ABOUT.homepage, bugs: { ...ABOUT.bugs, email: undefined } }

  it('answers from the full packument npm keeps where the dist matches, reading and writing no other cache, asking nothing', async () => {
    await npmKeeps('pkg', packumentOf())
    const store = mapStore()
    const calls = forbidRequests()
    assert.deepEqual(await getMeta('pkg', '1.0.0', { dist: DIST }), META)
    assert.deepEqual(await getMeta('pkg', '1.0.0', { dist: DIST, cache: store }), META)
    assert.deepEqual([calls, store.log], [[], []])
    assert.deepEqual(await namesIn(CACHE_DIR), [])
  })

  it('finds a scoped name under its escaped URL', async () => {
    const dist = { tarball: tarballUrl('@scope/pkg', '1.0.0'), integrity: sri(BYTES) }
    await npmKeeps('@scope/pkg', { name: '@scope/pkg', versions: { '1.0.0': { name: '@scope/pkg', version: '1.0.0', gitHead: ABOUT.gitHead, dist } } })
    const calls = forbidRequests()
    assert.equal((await getMeta('@scope/pkg', '1.0.0', { dist })).gitHead, ABOUT.gitHead)
    assert.deepEqual(calls, [])
  })

  it('is read only with a dist: getMeta without one, verifyDist and getTarball ask the registry', async () => {
    await npmKeeps('pkg', packumentOf())
    const calls = stubRegistry()
    await getMeta('pkg', '1.0.0')
    await clear(CACHE_DIR)
    await verifyDist('pkg', '1.0.0', DIST)
    await getTarball('pkg', '1.0.0')
    assert.deepEqual(calls, [DOC, DOC, DOC, TGZ])
  })

  it('passes over a packument abbreviated, damaged, deleted, for another name or version, or with another dist', async () => {
    const damage = async (body) => {
      const bad = Buffer.from(body)
      bad[bad.length - 2] ^= 1
      await writeFile(contentPath(body), bad)
    }
    for (const [i, keep] of [
      () => npmKeeps('pkg', packumentOf(), { contentType: 'application/vnd.npm.install-v1+json' }),
      async () => damage(await npmKeeps('pkg', packumentOf())),
      () => npmKeeps('pkg', packumentOf(), { entry: { integrity: null } }),
      async () => {
        await npmKeeps('pkg', packumentOf())
        await npmKeeps('pkg', packumentOf(), { entry: { integrity: null } })
      },
      async () => {
        await npmKeeps('pkg', packumentOf())
        await writeFile(indexOf('pkg'), (await readFile(indexOf('pkg'), 'utf8')).replace(/\n(\w)/u, (line, first) => `\n${first === '0' ? '1' : '0'}`))
      },
      () => npmKeeps('pkg', 'not JSON'),
      () => npmKeeps('pkg', { ...packumentOf(), name: 'other' }),
      () => npmKeeps('pkg', packumentOf({ '1.0.1': entryOf({ version: '1.0.1' }) })),
      () => npmKeeps('pkg', packumentOf({ '1.0.0': entryOf({ version: '1.0.1' }) })),
      () => npmKeeps('pkg', packumentOf({ '1.0.0': entryOf({ dist: { ...DIST, integrity: OTHER } }) })),
    ].entries()) {
      await clear(LOCAL)
      await clear(CACHE_DIR)
      await keep()
      const calls = stubRegistry()
      assert.deepEqual((await getMeta('pkg', '1.0.0', { dist: DIST })).dist, DIST, String(i))
      assert.deepEqual(calls, [DOC], String(i))
    }
  })

  it('takes the last line the index has for the key', async () => {
    await npmKeeps('pkg', packumentOf(), { entry: { integrity: null } })
    await npmKeeps('pkg', packumentOf())
    const calls = forbidRequests()
    assert.equal((await getMeta('pkg', '1.0.0', { dist: DIST })).gitHead, ABOUT.gitHead)
    assert.deepEqual(calls, [])
  })
})

describe('the caches of other tools', () => {
  const legacyPath = (name, version) => join(NPM_CACHE, name, version, 'package.tgz')
  // pkg@1.0.0 and @scope/pkg@2.0.0-rc.1, served with only the version document asked for.
  const servesBoth = async () => {
    for (const [name, version] of [['pkg', '1.0.0'], ['@scope/pkg', '2.0.0-rc.1']]) {
      const calls = stubRegistry({ name, version })
      assert.deepEqual(await getTarball(name, version), BYTES, name)
      assert.deepEqual(calls, [`https://registry.npmjs.org/${name}/${version}`])
    }
  }

  it('serves what cacache filed under the sha512, asking only for the version document', async () => {
    await plant(contentPath(BYTES), BYTES)
    const calls = stubRegistry()
    assert.deepEqual(await getTarball('pkg', '1.0.0'), BYTES)
    assert.deepEqual(calls, [DOC])
    assert.deepEqual(await namesIn(TARBALLS), [])
  })

  it("serves npm 4's <name>/<version>/package.tgz, a scoped name nested", async () => {
    await plant(legacyPath('pkg', '1.0.0'), BYTES)
    await plant(legacyPath('@scope/pkg', '2.0.0-rc.1'), BYTES)
    await servesBoth()
  })

  it('passes over bytes that do not match the registry, and downloads', async () => {
    await plant(contentPath(BYTES), LONGER)
    await plant(legacyPath('pkg', '1.0.0'), LONGER)
    const calls = stubRegistry()
    assert.deepEqual(await getTarball('pkg', '1.0.0'), BYTES)
    assert.deepEqual(calls, [DOC, TGZ])
    assert.deepEqual(new Uint8Array(await readFile(contentPath(BYTES))), LONGER)
    assert.deepEqual(await readdir(TARBALLS), ['pkg@1.0.0.tgz'])
  })

  it('passes over what is not a file', async () => {
    await mkdir(contentPath(BYTES), { recursive: true })
    await mkdir(legacyPath('pkg', '1.0.0'), { recursive: true })
    const calls = stubRegistry()
    assert.deepEqual(await getTarball('pkg', '1.0.0'), BYTES)
    assert.deepEqual(calls, [DOC, TGZ])
  })

  it('comes before the cache of setCacheDir', async () => {
    await plant(contentPath(BYTES), BYTES)
    await plant(join(TARBALLS, 'pkg@1.0.0.tgz'), LONGER)
    const calls = stubRegistry()
    assert.deepEqual(await getTarball('pkg', '1.0.0'), BYTES)
    assert.deepEqual(calls, [DOC])
  })

  it("looks where npm does: npm_config_cache, ~/ expanded, else ~/.npm", { skip: process.platform === 'win32' }, async () => {
    try {
      for (const [set, root] of [
        [() => { process.env.npm_config_cache = '~/elsewhere' }, join(HOME, 'elsewhere')],
        [() => { delete process.env.npm_config_cache }, join(HOME, '.npm')],
        [() => { process.env.NPM_CONFIG_CACHE = join(LOCAL, 'upper') }, join(LOCAL, 'upper')],
      ]) {
        set()
        await clear(LOCAL)
        await plant(contentPath(BYTES, root), BYTES)
        const calls = stubRegistry()
        assert.deepEqual(await getTarball('pkg', '1.0.0'), BYTES, root)
        assert.deepEqual(calls, [DOC], root)
      }
    } finally {
      process.env.npm_config_cache = NPM_CACHE
      delete process.env.NPM_CONFIG_CACHE
    }
  })

  it('serves ~/.audit/cache/tgz/<org>:<name>-<version>.tgz, and passes over a mismatch there', { skip: process.platform === 'win32' }, async () => {
    const audit = join(HOME, '.audit', 'cache', 'tgz')
    await plant(join(audit, 'pkg-1.0.0.tgz'), BYTES)
    await plant(join(audit, 'scope:pkg-2.0.0-rc.1.tgz'), BYTES)
    await servesBoth()
    await plant(join(audit, 'pkg-1.0.0.tgz'), LONGER)
    const calls = stubRegistry()
    assert.deepEqual(await getTarball('pkg', '1.0.0'), BYTES)
    assert.deepEqual(calls, [DOC, TGZ])
  })
})

describe('getMeta, verifyDist, and getTarball with a dist', () => {
  it('answers the name, the version and a dist of only its tarball and integrity', async () => {
    const calls = stubRegistry({ dist: { shasum: 'abc', fileCount: 3, signatures: [] } })
    assert.deepEqual(await getMeta('pkg', '1.0.0'), { name: 'pkg', version: '1.0.0', dist: DIST })
    assert.deepEqual(calls, [DOC])
    stubRegistry({ name: '@scope/pkg' })
    assert.deepEqual(await getMeta('@scope/pkg', '1.0.0'), { name: '@scope/pkg', version: '1.0.0', dist: { tarball: tarballUrl('@scope/pkg', '1.0.0'), integrity: sri(BYTES) } })
  })

  it('answers the gitHead the document names, where it is a full commit id', async () => {
    for (const gitHead of ['a'.repeat(40), 'b'.repeat(64)]) {
      stubRegistry({ fields: { gitHead } })
      assert.deepEqual(await getMeta('pkg', '1.0.0'), { name: 'pkg', version: '1.0.0', dist: DIST, gitHead })
    }
    for (const gitHead of [undefined, null, '', 'a'.repeat(39), 'a'.repeat(41), 'A'.repeat(40), 'g'.repeat(40), ` ${'a'.repeat(40)}`, ['a'.repeat(40)], { sha: 'a'.repeat(40) }]) {
      stubRegistry({ fields: { gitHead } })
      assert.deepEqual(await getMeta('pkg', '1.0.0'), { name: 'pkg', version: '1.0.0', dist: DIST })
    }
  })

  it("answers the unpackedSize the document's dist names, where it is a count, from the document kept too", async () => {
    for (const unpackedSize of [0, 1412415, Number.MAX_SAFE_INTEGER]) {
      stubRegistry({ fields: { unpackedSize: 7 }, dist: { unpackedSize } })
      assert.deepEqual(await getMeta('pkg', '1.0.0'), { name: 'pkg', version: '1.0.0', dist: DIST, unpackedSize })
      const calls = forbidRequests()
      assert.deepEqual(await getMeta('pkg', '1.0.0', { dist: DIST }), { name: 'pkg', version: '1.0.0', dist: DIST, unpackedSize })
      assert.deepEqual(calls, [])
    }
    for (const unpackedSize of [undefined, null, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Infinity, '1412415', [1]]) {
      stubRegistry({ fields: { unpackedSize: 7 }, dist: { unpackedSize } })
      assert.deepEqual(await getMeta('pkg', '1.0.0'), { name: 'pkg', version: '1.0.0', dist: DIST }, String(unpackedSize))
    }
  })

  it('answers the repository, homepage and bugs the document names, in the shapes a package.json gives them', async () => {
    const meta = async (fields) => {
      stubRegistry({ fields })
      const { name, version, dist, ...rest } = await getMeta('pkg', '1.0.0')
      assert.deepEqual({ name, version, dist }, { name: 'pkg', version: '1.0.0', dist: DIST })
      return rest
    }
    const repository = { type: 'git', url: 'git+https://github.com/o/pkg.git', directory: 'packages/pkg' }
    const npm = { repository, homepage: 'https://github.com/o/pkg#readme', bugs: { url: 'https://github.com/o/pkg/issues', email: 'o@example.com' } }
    assert.deepEqual(await meta(npm), npm)
    assert.deepEqual(await meta({ repository: 'github:o/pkg', homepage: '', bugs: 'https://github.com/o/pkg/issues' }), { repository: 'github:o/pkg', homepage: '', bugs: 'https://github.com/o/pkg/issues' })
    assert.deepEqual(await meta({ repository: { url: 'https://github.com/o/pkg', web: 'x', type: 7 }, bugs: { email: 'o@example.com' } }), {
      repository: { type: undefined, url: 'https://github.com/o/pkg', directory: undefined },
      bugs: { url: undefined, email: 'o@example.com' },
    })
    for (const odd of [null, 7, true, [repository], { type: 7 }, {}]) {
      assert.deepEqual(await meta({ repository: odd, homepage: odd, bugs: odd }), {}, JSON.stringify(odd))
    }
  })

  it('refuses a dist not held to the rules before any request', async () => {
    const calls = forbidRequests()
    for (const [dist, error] of [
      [null, /dist must be an options object/u],
      [{ ...DIST, shasum: 'abc' }, /unknown option dist\.shasum/u],
      [{ ...DIST, integrity: `${DIST.integrity} ${DIST.integrity}` }, /dist\.integrity must be "sha512-"/u],
      [{ ...DIST, integrity: sri(BYTES, 'sha1') }, /dist\.integrity must be "sha512-"/u],
      [{ ...DIST, integrity: `sha512-${'A'.repeat(85)}B==` }, /dist\.integrity must be "sha512-"/u],
      [{ ...DIST, tarball: 'https://evil.example/pkg/-/pkg-1.0.0.tgz' }, /dist\.tarball must be https:\/\/registry\.npmjs\.org\/pkg\/-\/pkg-1\.0\.0\.tgz/u],
      [{ integrity: DIST.integrity }, /dist\.tarball must be/u],
    ]) {
      await assert.rejects(verifyDist('pkg', '1.0.0', dist), error, JSON.stringify(dist))
      await assert.rejects(getTarball('pkg', '1.0.0', dist), error, JSON.stringify(dist))
    }
    await assert.rejects(verifyDist('pkg', '1.0.0'), /verifyDist: dist must be an options object/u)
    await assert.rejects(verifyDist('_pkg', '1.0.0', DIST), /verifyDist: name must be an npm package name/u)
    assert.deepEqual(calls, [])
  })

  it('takes only the fields a given dist has of its own', async () => {
    const calls = forbidRequests()
    // eslint-disable-next-line no-extend-native -- a polluted prototype is what this test is about
    for (const key of ['tarball', 'integrity']) Object.defineProperty(Object.prototype, key, { value: DIST[key], configurable: true })
    try {
      await assert.rejects(getTarball('pkg', '1.0.0', {}), /getTarball: dist\.integrity must be/u)
      await assert.rejects(verifyDist('pkg', '1.0.0', {}), /verifyDist: dist\.integrity must be/u)
      await assert.rejects(getTarball('pkg', '1.0.0', { integrity: DIST.integrity }), /getTarball: dist\.tarball must be/u)
    } finally {
      for (const key of ['tarball', 'integrity']) delete Object.prototype[key]
    }
    assert.deepEqual(calls, [])
  })

  it('holds a given dist to what it was when checked, read once', async () => {
    const mutable = { ...DIST }
    let calls = stubRegistry()
    const pending = getTarball('pkg', '1.0.0', mutable)
    Object.assign(mutable, { tarball: tarballUrl('other', '1.0.0'), integrity: OTHER })
    assert.deepEqual(await pending, BYTES)
    assert.deepEqual(calls, [TGZ])
    await clear(CACHE_DIR)
    let reads = 0
    const shifting = { tarball: DIST.tarball, get integrity() { return reads++ === 0 ? DIST.integrity : OTHER } }
    calls = stubRegistry()
    assert.deepEqual(await getTarball('pkg', '1.0.0', shifting), BYTES)
    assert.equal(reads, 1)
    const given = { ...DIST }
    stubRegistry()
    const verifying = verifyDist('pkg', '1.0.0', given)
    given.integrity = OTHER
    await verifying
  })

  it('reads a tarball by a given dist, never asking for the version document', async () => {
    const calls = stubRegistry()
    assert.deepEqual(await getTarball('pkg', '1.0.0', DIST), BYTES)
    assert.deepEqual(calls, [TGZ])
    await clear(CACHE_DIR)
    stubRegistry()
    await assert.rejects(getTarball('pkg', '1.0.0', { ...DIST, integrity: OTHER }), /getTarball: integrity mismatch for pkg@1\.0\.0 from https:/u)
  })
})

describe('getPublishTimes', () => {
  // The whole package's document, as the registry answers for it.
  const servePackument = (doc) => serve(() => Response.json(doc))

  it('answers each version it lists by its time, as toISOString writes it', async () => {
    const time = { created: '2013-05-03T16:37:16.591Z', modified: '2022-06-13T06:42:08.512Z', '0.7.1': '2013-05-03T16:37:16.591Z', '0.8.0': '2014-01-02T03:04:05Z', '0.9.0': '2015-01-01T00:00:00.000Z' }
    const calls = servePackument({ name: 'colour', versions: { '0.7.1': {}, '0.8.0': {} }, time })
    assert.deepEqual(await getPublishTimes('colour'), new Map([['0.7.1', '2013-05-03T16:37:16.591Z'], ['0.8.0', '2014-01-02T03:04:05.000Z']]))
    assert.deepEqual(calls, ['https://registry.npmjs.org/colour'])
    servePackument({ name: '@scope/pkg', versions: { '1.0.0': {} }, time: { '1.0.0': '2020-02-02T02:02:02.002Z' } })
    assert.deepEqual(await getPublishTimes('@scope/pkg'), new Map([['1.0.0', '2020-02-02T02:02:02.002Z']]))
  })

  it('leaves out a version whose time is missing or not an ISO 8601 UTC time', async () => {
    // Date.parse would move each of the last four to another day.
    const times = { a: '2013-05-03', b: 'Fri May 03 2013', c: '2013-13-03T16:37:16.591Z', d: 1367599036591, e: '2013-05-03T16:37:16.591+04:00', g: '2018-02-29T00:00:00Z', h: '2018-02-30T00:00:00Z', i: '2018-04-31T12:00:00.5Z', j: '2018-02-28T24:00:00Z' }
    servePackument({ name: 'pkg', versions: Object.fromEntries([...Object.keys(times), 'f', 'k'].map((v) => [`1.0.0-${v}`, {}])), time: Object.fromEntries(Object.entries({ ...times, k: '2016-02-29T00:00:00.5Z' }).map(([v, t]) => [`1.0.0-${v}`, t])) })
    assert.deepEqual(await getPublishTimes('pkg'), new Map([['1.0.0-k', '2016-02-29T00:00:00.500Z']]))
    servePackument({ name: 'pkg', versions: { '1.0.0': {} } })
    assert.deepEqual(await getPublishTimes('pkg'), new Map())
  })

  it('refuses another package\'s document, and a name npm does not take before any request', async () => {
    servePackument({ name: 'other', versions: {}, time: {} })
    await assert.rejects(getPublishTimes('pkg'), /getPublishTimes: the registry answered for "other", not pkg/u)
    const calls = servePackument({})
    await assert.rejects(getPublishTimes('../pkg'), /getPublishTimes: name must be an npm package name/u)
    assert.deepEqual(calls, [])
  })
})
