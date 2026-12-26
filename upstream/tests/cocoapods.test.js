import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { beforeEach, describe, it } from 'node:test'

import { HttpError, getPodArchive, getPodspec, isPodArchiveUrl } from '../cocoapods.js'
import { setCacheDir } from '../npm.js'
import { forbidRequests, serveAt } from './fetch-stub.js'
import { BYTES, LONGER, clear, namesIn, ownDir, plant, sha1, sha256 } from './files.js'

const CACHE_DIR = ownDir('cocoapods')
setCacheDir(CACHE_DIR)
const PODSPECS = join(CACHE_DIR, 'cocoapods', 'podspecs')
const ARCHIVES = join(CACHE_DIR, 'cocoapods', 'archives')

// CocoaPods' home, where getPodspec looks first: this file's own, so no
// spec repo on this machine answers for the stubs.
const CP_HOME = ownDir('cocoapods-home')
const REPOS = join(CP_HOME, 'repos')
process.env.CP_HOME_DIR = CP_HOME

beforeEach(() => {
  delete process.env.CP_REPOS_DIR
})

// Alamofire 5.8.1's podspec, as trunk serves it, and its checksum, as
// CocoaPods 1.17.0 wrote it in a Podfile.lock (lockfile's fixtures).
const PODSPEC = new TextEncoder().encode(`${JSON.stringify({
  name: 'Alamofire',
  version: '5.8.1',
  license: 'MIT',
  summary: 'Elegant HTTP Networking in Swift',
  homepage: 'https://github.com/Alamofire/Alamofire',
  authors: { 'Alamofire Software Foundation': 'info@alamofire.org' },
  source: { git: 'https://github.com/Alamofire/Alamofire.git', tag: '5.8.1' },
  documentation_url: 'https://alamofire.github.io/Alamofire/',
  platforms: { ios: '10.0', osx: '10.12', tvos: '10.0', watchos: '3.0' },
  swift_versions: ['5'],
  source_files: 'Source/*.swift',
  frameworks: 'CFNetwork',
  swift_version: '5',
}, null, 2)}\n`)
const ALTERED = new Uint8Array([...PODSPEC, 0x0a])
const SUM = '3ca42e259043ee0dc5c0cdd76c4bc568b8e42af7'
const URL_OF = 'https://cdn.cocoapods.org/Specs/d/a/2/Alamofire/5.8.1/Alamofire.podspec.json'
// Kept by version and checksum, a capital written `!` and the letter, as
// the cache names a file.
const FILE = '!alamofire@5.8.1-3ca42e259043ee0dc5c0cdd76c4bc568b8e42af7.podspec.json'

describe('getPodspec', () => {
  it("fetches a version's podspec from the CDN, by the md5 of its name, following its redirect to jsDelivr, and holds it to Podfile.lock's checksum", async () => {
    assert.equal(sha1(PODSPEC), SUM)
    const calls = serveAt(URL_OF, PODSPEC)
    assert.deepEqual(await getPodspec('Alamofire', '5.8.1', SUM), PODSPEC)
    assert.deepEqual(calls, [[URL_OF, 'follow']])
  })

  it('encodes a name and a version in the URL, and shards by the name as written, bytes intact', async () => {
    const ANY = "!\"#$%&'*+,-.0123456789:;<=>?@AZ[]^_`az{|}~"
    const ANY_ENCODED = '%21%22%23%24%25%26%27%2A%2B%2C-.0123456789%3A%3B%3C%3D%3E%3F%40AZ%5B%5D%5E_%60az%7B%7C%7D~'
    for (const [name, version, url] of [
      ['NSObject+Rx', '5.2.2', 'https://cdn.cocoapods.org/Specs/5/a/1/NSObject%2BRx/5.2.2/NSObject%2BRx.podspec.json'],
      ['GoogleUtilities', '7.13.3', 'https://cdn.cocoapods.org/Specs/0/8/4/GoogleUtilities/7.13.3/GoogleUtilities.podspec.json'],
      ['React-Core', '0.74.0-rc.1', 'https://cdn.cocoapods.org/Specs/a/b/2/React-Core/0.74.0-rc.1/React-Core.podspec.json'],
      ['A~B\'C', '1.0+build.1', 'https://cdn.cocoapods.org/Specs/0/5/6/A~B%27C/1.0%2Bbuild.1/A~B%27C.podspec.json'],
      // Every character a name has in Podfile.lock.
      [ANY, '1.0', `https://cdn.cocoapods.org/Specs/e/c/c/${ANY_ENCODED}/1.0/${ANY_ENCODED}.podspec.json`],
    ]) {
      const calls = serveAt(url, BYTES)
      assert.deepEqual(await getPodspec(name, version, sha1(BYTES)), BYTES)
      assert.deepEqual(calls, [[url, 'follow']])
    }
  })

  it('refuses bytes that do not match the checksum, and caches nothing', async () => {
    serveAt(URL_OF, ALTERED)
    await assert.rejects(getPodspec('Alamofire', '5.8.1', SUM), /getPodspec: integrity mismatch for Alamofire@5\.8\.1 from https:\/\/cdn\.cocoapods\.org\/Specs\/d\/a\/2\/Alamofire\/5\.8\.1\/Alamofire\.podspec\.json: expected 3ca42e/u)
    assert.deepEqual(await namesIn(PODSPECS), [])
  })

  it('throws on a version the CDN does not have', async () => {
    serveAt(URL_OF, PODSPEC)
    await assert.rejects(getPodspec('Alamofire', '9.9.9', SUM), (error) => error instanceof HttpError && error.status === 404)
  })

  it('refuses a malformed name, version or checksum before any request', async () => {
    const calls = forbidRequests()
    for (const args of [
      ['Firebase/Core', '1.0.0', SUM], ['.hidden', '1.0.0', SUM], ['My Pod', '1.0.0', SUM], ['Pod(1)', '1.0.0', SUM], ['a\\b', '1.0.0', SUM], ['', '1.0.0', SUM], ['Pod\n', '1.0.0', SUM],
      ['Podé', '1.0.0', SUM], ['P'.repeat(1025), '1.0.0', SUM], [undefined, '1.0.0', SUM],
      ['Alamofire', '', SUM], ['Alamofire', 'v5.8.1', SUM], ['Alamofire', '5..8', SUM], ['Alamofire', '5.8.1/../x', SUM], ['Alamofire', '5.8.1 ', SUM], ['Alamofire', '~> 5.8', SUM], ['Alamofire', '5.8.1+', SUM], ['Alamofire', 5, SUM],
      ['Alamofire', '5.8.1'], ['Alamofire', '5.8.1', SUM.toUpperCase()], ['Alamofire', '5.8.1', SUM.slice(1)], ['Alamofire', '5.8.1', `${SUM}0`], ['Alamofire', '5.8.1', 'a'.repeat(64)],
    ]) {
      await assert.rejects(getPodspec(...args), /getPodspec: (?:name|version|checksum) must be/u, JSON.stringify(args))
    }
    assert.deepEqual(calls, [])
  })
})

describe('the podspec cache', () => {
  it('files the bytes by version and checksum, and serves them again with no request', async () => {
    serveAt(URL_OF, PODSPEC)
    await getPodspec('Alamofire', '5.8.1', SUM)
    assert.deepEqual(await readdir(PODSPECS), [FILE])
    assert.deepEqual(new Uint8Array(await readFile(join(PODSPECS, FILE))), PODSPEC)
    const calls = serveAt(URL_OF, PODSPEC)
    assert.deepEqual(await getPodspec('Alamofire', '5.8.1', SUM), PODSPEC)
    assert.deepEqual(calls, [])
  })

  it('keeps a podspec trunk has rewritten beside the one it replaced, each for its own checksum', async () => {
    serveAt(URL_OF, PODSPEC)
    await getPodspec('Alamofire', '5.8.1', SUM)
    const deprecated = new TextEncoder().encode(`${new TextDecoder().decode(PODSPEC).slice(0, -3)},\n  "deprecated": true\n}\n`)
    let calls = serveAt(URL_OF, deprecated)
    assert.deepEqual(await getPodspec('Alamofire', '5.8.1', sha1(deprecated)), deprecated)
    assert.deepEqual(calls, [[URL_OF, 'follow']])
    assert.equal((await readdir(PODSPECS)).length, 2)
    calls = serveAt(URL_OF, deprecated)
    assert.deepEqual(await getPodspec('Alamofire', '5.8.1', SUM), PODSPEC)
    assert.deepEqual(await getPodspec('Alamofire', '5.8.1', sha1(deprecated)), deprecated)
    assert.deepEqual(calls, [])
  })

  it('throws on cached bytes that do not match, rather than fetching over them', async () => {
    serveAt(URL_OF, PODSPEC)
    await getPodspec('Alamofire', '5.8.1', SUM)
    await writeFile(join(PODSPECS, FILE), ALTERED)
    const calls = serveAt(URL_OF, PODSPEC)
    await assert.rejects(getPodspec('Alamofire', '5.8.1', SUM), /getPodspec: integrity mismatch for Alamofire@5\.8\.1 from the cache/u)
    assert.deepEqual(calls, [])
  })
})

describe("CocoaPods' own spec repos", () => {
  const pathIn = (repos, name) => join(repos, name, 'Specs', 'd', 'a', '2', 'Alamofire', '5.8.1', 'Alamofire.podspec.json')

  it("serves a spec repo's podspec under $CP_HOME_DIR/repos, still checked, and files nothing", async () => {
    await plant(pathIn(REPOS, 'trunk'), PODSPEC)
    const calls = serveAt(URL_OF, PODSPEC)
    assert.deepEqual(await getPodspec('Alamofire', '5.8.1', SUM), PODSPEC)
    assert.deepEqual(calls, [])
    assert.deepEqual(await namesIn(PODSPECS), [])
  })

  it('reads $CP_REPOS_DIR in place of $CP_HOME_DIR/repos', async () => {
    const elsewhere = join(CP_HOME, 'elsewhere')
    process.env.CP_REPOS_DIR = elsewhere
    await plant(pathIn(elsewhere, 'master'), PODSPEC)
    let calls = serveAt(URL_OF, PODSPEC)
    assert.deepEqual(await getPodspec('Alamofire', '5.8.1', SUM), PODSPEC)
    assert.deepEqual(calls, [])
    await rm(elsewhere, { recursive: true })
    await plant(pathIn(REPOS, 'trunk'), new Uint8Array([0]))
    calls = serveAt(URL_OF, PODSPEC)
    await getPodspec('Alamofire', '5.8.1', SUM)
    assert.deepEqual(calls, [[URL_OF, 'follow']])
  })

  it('passes over a file that does not match, whatever spec repo it is in, and downloads', async () => {
    await plant(pathIn(REPOS, 'trunk'), ALTERED)
    await plant(pathIn(REPOS, 'acme-specs'), new Uint8Array([0]))
    const calls = serveAt(URL_OF, PODSPEC)
    assert.deepEqual(await getPodspec('Alamofire', '5.8.1', SUM), PODSPEC)
    assert.deepEqual(calls, [[URL_OF, 'follow']])
  })

  it('reads nothing but a regular file', async () => {
    await mkdir(pathIn(REPOS, 'trunk'), { recursive: true })
    const calls = serveAt(URL_OF, PODSPEC)
    assert.deepEqual(await getPodspec('Alamofire', '5.8.1', SUM), PODSPEC)
    assert.deepEqual(calls, [[URL_OF, 'follow']])
  })
})

describe('getPodArchive', () => {
  const ARCHIVE = 'https://github.com/ekscrypto/Base64/archive/refs/tags/1.1.2.tar.gz'
  const SHA256 = sha256(BYTES)

  it("fetches a GitHub archive a podspec names, following GitHub's redirect, and holds it to the podspec's sha256", async () => {
    const calls = serveAt(ARCHIVE, BYTES)
    assert.deepEqual(await getPodArchive(ARCHIVE, SHA256), BYTES)
    assert.deepEqual(calls, [[ARCHIVE, 'follow']])
  })

  it('refuses bytes that are not of the sha256, and caches nothing', async () => {
    serveAt(ARCHIVE, LONGER)
    await assert.rejects(getPodArchive(ARCHIVE, SHA256), /getPodArchive: integrity mismatch for https:\/\/github\.com\/ekscrypto\/Base64\/archive\/refs\/tags\/1\.1\.2\.tar\.gz from https:/u)
    assert.deepEqual(await namesIn(ARCHIVES), [])
  })

  it('caches it by its hash alone, and serves it again with no request', async () => {
    serveAt(ARCHIVE, BYTES)
    await getPodArchive(ARCHIVE, SHA256)
    assert.deepEqual(await readdir(ARCHIVES), [`sha256-${SHA256}.archive`])
    const calls = forbidRequests()
    assert.deepEqual(await getPodArchive('https://github.com/acme/other/releases/download/v1/Other.tar.gz', SHA256), BYTES)
    assert.deepEqual(calls, [])
    await writeFile(join(ARCHIVES, `sha256-${SHA256}.archive`), new Uint8Array([0]))
    await assert.rejects(getPodArchive(ARCHIVE, SHA256), /getPodArchive: integrity mismatch for .* from the cache/u)
  })

  it("fetches a .tar.gz or a .zip under Maven Central's com/facebook/, following its redirect, held to the sha256", async () => {
    for (const url of [
      'https://repo1.maven.org/maven2/com/facebook/react/react-native-artifacts/0.76.0/react-native-artifacts-0.76.0-hermes-ios-debug.tar.gz',
      'https://repo1.maven.org/maven2/com/facebook/hermes/hermes-ios/0.14.0/hermes-ios-0.14.0.zip',
    ]) {
      assert.equal(isPodArchiveUrl(url), true, url)
      await clear(CACHE_DIR)
      const calls = serveAt(url, BYTES)
      assert.deepEqual(await getPodArchive(url, SHA256), BYTES, url)
      assert.deepEqual(calls, [[url, 'follow']], url)
      serveAt(url, LONGER)
      await clear(CACHE_DIR)
      await assert.rejects(getPodArchive(url, SHA256), /getPodArchive: integrity mismatch for https:\/\/repo1\.maven\.org\/maven2\/com\/facebook\//u, url)
    }
  })

  it("refuses a URL on Maven Central but a .tar.gz or a .zip under com/facebook/, as the URL parser writes it, before any request", async () => {
    const calls = forbidRequests()
    const url = 'https://repo1.maven.org/maven2/com/facebook/x/1/x-1.tar.gz'
    for (const refused of [
      ...['.tgz', '.tar', '.tar.bz2', '.jar', '.aar', '.TAR.GZ', '.tar.gz.sha256', '/'].map((end) => url.replace('.tar.gz', end)),
      ...[['/facebook/', '/google/'], ['/facebook/', '/facebookx/'], ['/facebook/', '/Facebook/'], ['/maven2/', '/'], ['/maven2/', '/maven3/'], ['https:', 'http:'],
        ['repo1.maven.org', 'repo.maven.apache.org'], ['repo1.maven.org', 'repo.reactnative.dev'], ['repo1.maven.org', 'repo1.maven.org:443'], ['https://', 'https://user@'],
        ['/x/1/', '//'], ['x-1', 'x+1'], ['x/1/x-1', 'a%2fb']].map(([from, to]) => url.replace(from, to)),
      ...['?x=1', '#x', '?', '#'].map((end) => `${url}${end}`),
      // Normalized, its text would not be the URL fetched: out from under com/facebook/, by `..` above all.
      ...[['https:', 'HTTPS:'], ['repo1', 'REPO1'], ['x-1', 'x 1'], ['/x/', '/./x/'], ['/x/', '/../google/x/'], ['/x/', '/%2e%2e/google/x/'], ['/x/', '/%2E%2E/google/x/']].map(([from, to]) => url.replace(from, to)),
      'https://repo1.maven.org/maven2/com/facebook/', 'https://repo1.maven.org/maven2/com/facebook.tar.gz',
    ]) {
      assert.equal(isPodArchiveUrl(refused), false, refused)
      await assert.rejects(getPodArchive(refused, SHA256), /getPodArchive: url must be an https URL of a GitHub repository's, with a path under it, or of a \.tar\.gz or a \.zip under Maven Central's com\/facebook\//u, refused)
    }
    assert.deepEqual(calls, [])
  })

  it('throws on an archive GitHub does not have', async () => {
    serveAt('nowhere', BYTES)
    await assert.rejects(getPodArchive(ARCHIVE, SHA256), { name: 'HttpError', status: 404 })
  })

  it('refuses a URL but an https one of a GitHub repository, or a hash but a sha256, before any request', async () => {
    const calls = forbidRequests()
    for (const args of [
      ['http://github.com/ekscrypto/Base64/archive/refs/tags/1.1.2.tar.gz', SHA256], ['https://gitlab.com/ekscrypto/Base64/archive/1.1.2.tar.gz', SHA256],
      ['https://codeload.github.com/ekscrypto/Base64/tar.gz/refs/tags/1.1.2', SHA256], ['https://GitHub.com/ekscrypto/Base64/archive/1.1.2.tar.gz', SHA256],
      ['https://github.com/ekscrypto/Base64', SHA256], ['https://github.com/ekscrypto/Base64/', SHA256], ['https://github.com/ekscrypto', SHA256],
      [`${ARCHIVE}?x=1`, SHA256], [`${ARCHIVE}#x`, SHA256], [`${ARCHIVE}?`, SHA256], [`${ARCHIVE}#`, SHA256], ['https://user@github.com/ekscrypto/Base64/archive/1.1.2.tar.gz', SHA256],
      ['https://github.com:443/ekscrypto/Base64/archive/1.1.2.tar.gz', SHA256], ['https://github.com/ekscrypto/Base64/../x/archive/1.tar.gz', SHA256],
      ['https://github.com/ekscrypto/Base64/archive//1.tar.gz', SHA256], ['https://github.com/ekscrypto/Base64/archive/a%2fb.tar.gz', SHA256],
      ['https://github.com/ekscrypto/Base64/archive/v1+2.tar.gz', SHA256], ['https://github.com/-acme/Base64/archive/1.tar.gz', SHA256], [undefined, SHA256],
      [ARCHIVE, SHA256.toUpperCase()], [ARCHIVE, sha1(BYTES)], [ARCHIVE, `sha256-${SHA256}`], [ARCHIVE],
    ]) {
      await assert.rejects(getPodArchive(...args), /getPodArchive: (?:url|sha256) must be/u, JSON.stringify(args))
    }
    assert.deepEqual(calls, [])
  })
})
