import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { getCrate, resolveCrateRepos, verifyChecksum } from '../cargo.js'
import { setCacheDir } from '../npm.js'
import { forbidRequests, serve } from './fetch-stub.js'
import { BYTES, LONGER, clear, namesIn, ownDir, plant, sha256 } from './files.js'

const CACHE_DIR = ownDir('cargo')
setCacheDir(CACHE_DIR)
const CRATES = join(CACHE_DIR, 'cargo', 'crates')

// Cargo's home, where getCrate looks first: this file's own, so no crate
// on this machine answers for the stubs.
const CARGO_HOME = ownDir('cargo-home')
process.env.CARGO_HOME = CARGO_HOME

const SUM = sha256(BYTES)
const OTHER = sha256(new Uint8Array([1]))
const INDEX = 'https://index.crates.io/cr/at/crate'
const CRATE = 'https://static.crates.io/crates/crate/crate-1.0.0.crate'

// crates.io, for one crate: its index file, a line per version in
// `versions` (each `{ vers, cksum?, name? }`, or the line itself), and
// every .crate as `served`. `calls` is every URL asked for.
function stubCratesIo({ name = 'crate', index = INDEX, versions = [{ vers: '1.0.0' }], served = BYTES } = {}) {
  const lineOf = (version) => (typeof version === 'string' ? version : JSON.stringify({ name, cksum: SUM, yanked: false, ...version }))
  return serve((url) => {
    if (url === index) return new Response(versions.map(lineOf).join('\n'))
    if (url.startsWith(`https://static.crates.io/crates/${name}/`)) return new Response(served)
    return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 })
  })
}

describe('getCrate', () => {
  it("reads the version's checksum off the index, then fetches the crate, bytes intact", async () => {
    const calls = stubCratesIo({ versions: [{ vers: '0.9.0', cksum: OTHER }, { vers: '1.0.0' }] })
    assert.deepEqual(await getCrate('crate', '1.0.0'), BYTES)
    assert.deepEqual(calls, [INDEX, CRATE])
  })

  it('finds the index file by the lowercased name, as cargo does', async () => {
    for (const [name, index] of [['a', '1/a'], ['cc', '2/cc'], ['Syn', '3/s/syn'], ['Inflector', 'in/fl/inflector']]) {
      const calls = stubCratesIo({ name, index: `https://index.crates.io/${index}` })
      assert.deepEqual(await getCrate(name, '1.0.0'), BYTES)
      assert.deepEqual(calls, [`https://index.crates.io/${index}`, `https://static.crates.io/crates/${name}/${name}-1.0.0.crate`])
    }
  })

  it("encodes a version's build metadata in the crate's URL", async () => {
    const calls = stubCratesIo({ versions: [{ vers: '0.12.26+1.3.0' }] })
    await getCrate('crate', '0.12.26+1.3.0')
    assert.deepEqual(calls, [INDEX, 'https://static.crates.io/crates/crate/crate-0.12.26%2B1.3.0.crate'])
  })

  it('refuses bytes that do not match the checksum, and caches nothing', async () => {
    stubCratesIo({ served: LONGER })
    await assert.rejects(getCrate('crate', '1.0.0'), new RegExp(`getCrate: integrity mismatch for crate@1\\.0\\.0 from ${CRATE.replaceAll('.', '\\.')}: expected ${SUM}`, 'u'))
    assert.deepEqual(await namesIn(CRATES), [])
  })

  it('refuses an index that has not that version, or has it under another name', async () => {
    stubCratesIo({ versions: [{ vers: '1.0.1' }, { vers: '1.0.0-rc.1' }] })
    await assert.rejects(getCrate('crate', '1.0.0'), /getCrate: the index has no crate@1\.0\.0/u)
    stubCratesIo()
    await assert.rejects(getCrate('Crate', '1.0.0'), /getCrate: the index answered for "crate", not Crate/u)
  })

  it('takes a checksum off the index only as sha256 in lowercase hex', async () => {
    for (const cksum of [undefined, null, SUM.toUpperCase(), SUM.slice(1), `sha256-${SUM}`]) {
      const calls = stubCratesIo({ versions: [{ vers: '1.0.0', cksum }] })
      await assert.rejects(getCrate('crate', '1.0.0'), /getCrate: the index cksum must be a sha256 in lowercase hex/u, String(cksum))
      assert.deepEqual(calls, [INDEX])
    }
  })

  it('refuses an index line that is not JSON, and says so printably', async () => {
    const calls = stubCratesIo({ versions: [{ vers: '0.9.0' }, '{"vers":\u001B[2J}'] })
    await assert.rejects(getCrate('crate', '1.0.0'), { message: 'getCrate: the index for crate has a line that is not JSON: {"vers":\\u001b[2J}' })
    assert.deepEqual(calls, [INDEX])
  })

  it('throws on a crate the index does not have', async () => {
    stubCratesIo()
    await assert.rejects(getCrate('other', '1.0.0'), { name: 'HttpError', status: 404 })
  })

  it('with a checksum, asks for the crate alone, and holds the bytes to it', async () => {
    let calls = stubCratesIo()
    assert.deepEqual(await getCrate('crate', '1.0.0', SUM), BYTES)
    assert.deepEqual(calls, [CRATE])
    await clear(CACHE_DIR)
    calls = stubCratesIo()
    await assert.rejects(getCrate('crate', '1.0.0', OTHER), /getCrate: integrity mismatch for crate@1\.0\.0 from https:/u)
    assert.deepEqual(calls, [CRATE])
  })

  it('refuses a malformed name, version or checksum before any request', async () => {
    const calls = forbidRequests()
    for (const args of [
      ['', '1.0.0'], ['1crate', '1.0.0'], ['crate/../x', '1.0.0'], ['a'.repeat(65), '1.0.0'], [undefined, '1.0.0'],
      ['crate', '1.0'], ['crate', 'v1.0.0'], ['crate', '01.0.0'], ['crate', '1.0.0/x'], ['crate', undefined],
      ['crate', '1.0.0', null], ['crate', '1.0.0', ''], ['crate', '1.0.0', SUM.toUpperCase()], ['crate', '1.0.0', { cksum: SUM }],
    ]) {
      await assert.rejects(getCrate(...args), /getCrate: (?:name|version|checksum) must be/u, JSON.stringify(args))
    }
    assert.deepEqual(calls, [])
  })
})

describe('verifyChecksum', () => {
  it("passes a checksum that is the index's, asking for the index alone", async () => {
    const calls = stubCratesIo({ versions: [{ vers: '0.9.0', cksum: OTHER }, { vers: '1.0.0' }] })
    await verifyChecksum('crate', '1.0.0', SUM)
    assert.deepEqual(calls, [INDEX])
  })

  it("throws for a checksum that is not the index's, naming both", async () => {
    stubCratesIo()
    await assert.rejects(verifyChecksum('crate', '1.0.0', OTHER), { message: `verifyChecksum: crate@1.0.0 is ${SUM} on crates.io, not ${OTHER}` })
  })

  it('holds the index to what getCrate does, and caches nothing', async () => {
    stubCratesIo({ versions: [{ vers: '1.0.1' }] })
    await assert.rejects(verifyChecksum('crate', '1.0.0', SUM), /verifyChecksum: the index has no crate@1\.0\.0/u)
    stubCratesIo()
    await assert.rejects(verifyChecksum('Crate', '1.0.0', SUM), /verifyChecksum: the index answered for "crate", not Crate/u)
    stubCratesIo({ versions: [{ vers: '1.0.0', cksum: null }] })
    await assert.rejects(verifyChecksum('crate', '1.0.0', SUM), /verifyChecksum: the index cksum must be a sha256 in lowercase hex/u)
    stubCratesIo()
    await assert.rejects(verifyChecksum('other', '1.0.0', SUM), { name: 'HttpError', status: 404 })
    assert.deepEqual(await namesIn(CACHE_DIR), [])
  })

  it('refuses a malformed name, version or checksum before any request', async () => {
    const calls = forbidRequests()
    for (const args of [['1crate', '1.0.0', SUM], ['crate', '1.0', SUM], ['crate', '1.0.0'], ['crate', '1.0.0', SUM.toUpperCase()]]) {
      await assert.rejects(verifyChecksum(...args), /verifyChecksum: (?:name|version|checksum) must be/u, JSON.stringify(args))
    }
    assert.deepEqual(calls, [])
  })
})

// crates.io's API for many crates at once, answering for those in
// `crates`, each its `repository`; `calls` is every name list asked for.
function stubCratesApi(crates) {
  const calls = []
  serve((url, init) => {
    const asked = new URL(url)
    assert.equal(`${asked.origin}${asked.pathname}`, 'https://crates.io/api/v1/crates')
    assert.match(new Headers(init?.headers).get('user-agent'), /^@preventive\/upstream /u)
    const ids = asked.searchParams.getAll('ids[]')
    calls.push(ids)
    if (crates instanceof Response) return crates
    return Response.json({ crates: ids.filter((id) => Object.hasOwn(crates, id)).map((id) => ({ id, repository: crates[id] })) })
  })
  return calls
}

describe('resolveCrateRepos', () => {
  it("maps each crate to the GitHub repo its repository names, leaving out those that name none or crates.io has not", async () => {
    const calls = stubCratesApi({ serde: 'https://github.com/serde-rs/serde', local: null, gitlab: 'https://gitlab.com/a/b' })
    const repos = await resolveCrateRepos(['serde', 'local', 'gitlab', 'missing', 'serde'])
    assert.deepEqual([...repos], [['serde', { github: 'serde-rs/serde' }]])
    assert.deepEqual(calls, [['serde', 'local', 'gitlab', 'missing']])
  })

  it("reads the repo off a page in its tree, as a workspace's crates give it", async () => {
    stubCratesApi({ 'web-sys': 'https://github.com/wasm-bindgen/wasm-bindgen/tree/master/crates/web-sys' })
    assert.deepEqual([...await resolveCrateRepos(['web-sys'])], [['web-sys', { github: 'wasm-bindgen/wasm-bindgen' }]])
  })

  it('caches a repo found, and with cachedOnly answers from the cache alone', async () => {
    stubCratesApi({ serde: 'https://github.com/serde-rs/serde', local: null })
    await resolveCrateRepos(['serde', 'local'])
    const calls = stubCratesApi({})
    assert.deepEqual([...await resolveCrateRepos(['serde', 'local'], { cachedOnly: true })], [['serde', { github: 'serde-rs/serde' }]])
    assert.deepEqual(calls, [])
    assert.deepEqual([...await resolveCrateRepos(['local', 'serde'])], [['serde', { github: 'serde-rs/serde' }]])
    assert.deepEqual(calls, [['local']], 'only the crate with no repo is asked again')
  })

  it('is fail-soft: a request that fails leaves its crates out', async () => {
    stubCratesApi(Response.json({ errors: [{ detail: 'too many' }] }, { status: 500 }))
    assert.deepEqual([...await resolveCrateRepos(['serde'])], [])
    stubCratesApi(Response.json({ crates: [{ id: 'other', repository: 'https://github.com/a/b' }] }))
    assert.deepEqual([...await resolveCrateRepos(['serde'])], [])
  })

  it('refuses a malformed name, a string, or an unknown option, before any request', async () => {
    const calls = stubCratesApi({})
    await assert.rejects(resolveCrateRepos(['serde', '1crate']), /resolveCrateRepos: name must be a crate name/u)
    await assert.rejects(resolveCrateRepos('serde'), /crateNames must be an iterable of names/u)
    await assert.rejects(resolveCrateRepos(['serde'], { cached: true }), /resolveCrateRepos: unknown option cached/u)
    await assert.rejects(resolveCrateRepos(['serde'], { cachedOnly: 'yes' }), /cachedOnly must be a boolean/u)
    assert.deepEqual(calls, [])
  })
})

describe('the crate cache', () => {
  it('files the bytes, and serves them again with no request where the checksum is given', async () => {
    stubCratesIo({ versions: [{ vers: '1.0.0+meta' }] })
    await getCrate('crate', '1.0.0+meta')
    assert.deepEqual(await readdir(CRATES), ['crate@1.0.0%2Bmeta.crate'])
    assert.deepEqual(new Uint8Array(await readFile(join(CRATES, 'crate@1.0.0%2Bmeta.crate'))), BYTES)
    let calls = stubCratesIo({ versions: [{ vers: '1.0.0+meta' }] })
    assert.deepEqual(await getCrate('crate', '1.0.0+meta'), BYTES)
    assert.deepEqual(calls, [INDEX])
    calls = stubCratesIo()
    assert.deepEqual(await getCrate('crate', '1.0.0+meta', SUM), BYTES)
    assert.deepEqual(calls, [])
  })

  it('throws on cached bytes that no longer match, rather than fetching over them', async () => {
    stubCratesIo()
    await getCrate('crate', '1.0.0')
    await writeFile(join(CRATES, 'crate@1.0.0.crate'), LONGER)
    const calls = stubCratesIo()
    await assert.rejects(getCrate('crate', '1.0.0'), /getCrate: integrity mismatch for crate@1\.0\.0 from the cache/u)
    assert.deepEqual(calls, [INDEX])
  })
})

describe("cargo's own cache", () => {
  const CACHED = join(CARGO_HOME, 'registry', 'cache', 'index.crates.io-1949cf8c6b5b557f', 'crate-1.0.0.crate')

  it("serves a registry's <name>-<version>.crate, still checked, and files nothing", async () => {
    await plant(CACHED, BYTES)
    let calls = stubCratesIo()
    assert.deepEqual(await getCrate('crate', '1.0.0'), BYTES)
    assert.deepEqual(calls, [INDEX])
    calls = stubCratesIo()
    assert.deepEqual(await getCrate('crate', '1.0.0', SUM), BYTES)
    assert.deepEqual(calls, [])
    assert.deepEqual(await namesIn(CRATES), [])
  })

  it('passes over a file that does not match, whatever registry it is under, and downloads', async () => {
    await plant(CACHED, LONGER)
    await plant(join(CARGO_HOME, 'registry', 'cache', 'my-registry-0123456789abcdef', 'crate-1.0.0.crate'), new Uint8Array([0]))
    const calls = stubCratesIo()
    assert.deepEqual(await getCrate('crate', '1.0.0'), BYTES)
    assert.deepEqual(calls, [INDEX, CRATE])
  })

  it('reads nothing but a regular file', async () => {
    await mkdir(CACHED, { recursive: true })
    const calls = stubCratesIo()
    assert.deepEqual(await getCrate('crate', '1.0.0'), BYTES)
    assert.deepEqual(calls, [INDEX, CRATE])
  })
})
