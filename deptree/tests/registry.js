import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { crc32, deflateRawSync, deflateSync } from 'node:zlib'
import { compress } from '@preventive/archive/compression.js'
import { pack } from '@preventive/archive/tar.js'

// upstream looks in npm's and cargo's caches and the home directory before
// the registry: all point at a directory never made, so no local tarball or
// .crate answers.
const NOWHERE = join(tmpdir(), `deptree-test-${process.pid}-nowhere`)
process.env.HOME = NOWHERE
process.env.npm_config_cache = NOWHERE
delete process.env.NPM_CONFIG_CACHE
delete process.env.CARGO_HOME

// Each test stubs fetch for itself.
const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })

const encoder = new TextEncoder()

export const sha1 = (bytes) => createHash('sha1').update(bytes).digest('hex')
export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
export const sri = (bytes, algorithm = 'sha512') => `${algorithm}-${createHash(algorithm).update(bytes).digest('base64')}`
export const url = (name, version) => `https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-${version}.tgz`

// As npm packs one; `files` maps a path to text, or to `{ data, mode }`.
export async function tarball(name, version, files = {}, { manifest = {} } = {}) {
  const all = { 'package.json': JSON.stringify({ name, version, ...manifest }), ...files }
  const entries = Object.entries(all).filter(([, file]) => file !== undefined).map(([path, file]) => {
    const { data, mode } = typeof file === 'string' ? { data: file } : file
    return { name: `package/${path}`, data: typeof data === 'string' ? encoder.encode(data) : data, mode: mode ?? 0o644 }
  })
  const bytes = await compress(pack(entries), 'gzip')
  return { name, version, bytes, integrity: sri(bytes) }
}

// A tar of files under their names as given, which pack would refuse: a
// ustar header each, of `type` or a file's, 0o644, owned by root, from the
// epoch, with the data's size unless `size` gives another.
export function rawTar(entries) {
  const blocks = []
  for (const { name, data, type = '0', size = Buffer.byteLength(data) } of entries) {
    const header = Buffer.alloc(512)
    header.write(name, 0)
    for (const [at, value, width] of [[100, 0o644, 7], [108, 0, 7], [116, 0, 7], [124, size, 11], [136, 0, 11]]) header.write(`${value.toString(8).padStart(width, '0')}\0`, at)
    header.write(`        ${type}`, 148)
    header.write('ustar\u000000', 257)
    header.write(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0')}\0`, 148)
    blocks.push(header, Buffer.from(data), Buffer.alloc(-Buffer.byteLength(data) & 511))
  }
  return new Uint8Array(Buffer.concat([...blocks, Buffer.alloc(1024)]))
}

// For rawTar, names with an empty segment past the package's directory, as @project-serum/sol-wallet-adapter@0.2.6
// has them. Real installs of npm 11.12.1 and 10.9.4, pnpm 10.33.4, 11.28.2, 12.8.1 and 12.26.0, and yarn 1.22.22 put
// each file where its name resolves, `k/l.js` once; npm renames `g//.gitignore` to the `g/.npmignore` it replaces,
// and the `h/.gitignore` it renames replaces `h//.npmignore`, as pacote matches them by the name as stored.
export const withEmptySegments = (manifest) => [
  { name: 'package/package.json', data: manifest },
  { name: 'package/a//b.js', data: 'ab' },
  { name: 'package/f//g//h.js', data: 'fgh' },
  { name: 'package/m//', data: '', type: '5' },
  { name: 'package/g/.npmignore', data: 'N-g' },
  { name: 'package/g//.gitignore', data: 'G-g' },
  { name: 'package/h//.npmignore', data: 'N-h' },
  { name: 'package/h/.gitignore', data: 'G-h' },
  { name: 'package/k//l.js', data: 'kl' },
  { name: 'package/k/l.js', data: 'kl' },
]

// The registry: each tarball at its URL, npm's unless `urlOf` gives another,
// its version's document, with the dist it is served by, `t.dist` over it,
// and `t.document`'s fields beside, and its package's, with `time` of each
// version given a `published` one.
export function stubRegistry(tarballs, urlOf = url) {
  const served = new Map(tarballs.map((t) => [urlOf(t.name, t.version), t.served ?? t.bytes]))
  const documentOf = (t) => ({ name: t.name, version: t.version, dist: { tarball: url(t.name, t.version), integrity: t.integrity, ...t.dist }, ...t.document })
  const documents = new Map(tarballs.map((t) => [`https://registry.npmjs.org/${t.name}/${t.version}`, documentOf(t)]))
  for (const [name, versions] of Map.groupBy(tarballs, (t) => t.name)) {
    const time = Object.fromEntries(versions.map((t) => [t.version, t.published]))
    documents.set(`https://registry.npmjs.org/${name}`, { name, versions: Object.fromEntries(versions.map((t) => [t.version, {}])), time })
  }
  const calls = []
  globalThis.fetch = (input) => {
    calls.push(String(input))
    const document = documents.get(String(input))
    if (document !== undefined) return Promise.resolve(Response.json(document))
    const bytes = served.get(String(input))
    return Promise.resolve(bytes === undefined ? Response.json({ error: 'Not found' }, { status: 404 }) : new Response(bytes))
  }
  return calls
}

// Crates at crates.io's URL of each.
export const stubCrates = (crates) => stubRegistry(crates, (name, version) => `https://static.crates.io/crates/${name}/${name}-${version}.crate`)

// What a version document says of where a package comes from, of one that
// says nothing, or is not fetched.
export const ABOUT = Object.freeze({ commit: undefined, repository: undefined, homepage: undefined, bugs: undefined })

// A cache store in memory, as upstream's CacheOptions take one: what is
// written is `kept` by `<type> <key>`.
export function memoryStore() {
  const kept = new Map()
  return {
    kept,
    read: (type, key) => Promise.resolve(kept.get(`${type} ${key}`)),
    write: (type, key, value) => {
      kept.set(`${type} ${key}`, value)
      return Promise.resolve()
    },
  }
}

// The stubbed fetch, each answer `ms` late unless `now` gives one; what is
// returned tells how many are still coming.
export function slowed(ms, now) {
  const served = globalThis.fetch
  let open = 0
  globalThis.fetch = async (input) => {
    const answer = now(String(input))
    if (answer !== undefined) return answer
    open++
    await delay(ms)
    open--
    return await served(input)
  }
  return () => open
}

// The stubbed fetch, each answer held until `at` fetches are coming at once,
// or a second has gone by, and 5 ms more; what is returned tells the most
// there were at once. A limit of `at` reads as `at` however busy the machine,
// where a timer alone lets the first answer come before the last of them is
// asked for.
export function gathered(at) {
  const served = globalThis.fetch
  let open = 0
  let most = 0
  const { promise: together, resolve } = Promise.withResolvers()
  const timer = setTimeout(resolve, 1000)
  globalThis.fetch = async (input) => {
    most = Math.max(most, ++open)
    if (open >= at) {
      clearTimeout(timer)
      resolve()
    }
    await together
    await delay(5)
    open--
    return await served(input)
  }
  return () => most
}

// `name`@`version` is not found at once, while every other tarball comes
// late; what is returned tells how many are still coming.
export function stubFailingRegistry(tarballs, name, version) {
  stubRegistry(tarballs)
  return slowed(100, (input) => (input === url(name, version) ? Response.json({ error: 'Not found' }, { status: 404 }) : undefined))
}

export const paths = (vfs) => [...vfs.walk('/')].map(({ path, type }) => `${path} ${type}`)

export const HOST = Object.freeze({ pnpm: '10.33.4', node: '24.15.0', os: 'linux', cpu: 'x64', libc: 'glibc' })

// A zip with every field as given, as one from Soldeer's registry or a
// GitHub release may have it, repeats and all; `size` is the size declared,
// whatever the data's, `version` the one needed to extract, 2.0 unless
// given, and `internal` the internal attributes.
export function rawZip(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name)
    const data = Buffer.from(entry.data ?? '')
    const extra = entry.extra ?? Buffer.alloc(0)
    const system = entry.system ?? 3
    const attributes = entry.attributes ?? (entry.mode ?? (name.at(-1) === 0x2f ? 0o40755 : 0o100644)) * 0x10000
    const crc = crc32(data) >>> 0
    const body = entry.deflate ? deflateRawSync(data) : data
    const method = entry.deflate ? 8 : 0
    const size = entry.size ?? data.length
    const version = entry.version ?? 20
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(version, 4); local.writeUInt16LE(entry.flags ?? 0, 6); local.writeUInt16LE(method, 8)
    local.writeUInt16LE(0x21, 12); local.writeUInt32LE(crc, 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(size, 22)
    local.writeUInt16LE(name.length, 26); local.writeUInt16LE(extra.length, 28)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE((system << 8) | 30, 4); central.writeUInt16LE(version, 6); central.writeUInt16LE(entry.flags ?? 0, 8); central.writeUInt16LE(method, 10)
    central.writeUInt16LE(0x21, 14); central.writeUInt32LE(crc, 16); central.writeUInt32LE(body.length, 20); central.writeUInt32LE(size, 24)
    central.writeUInt16LE(name.length, 28); central.writeUInt16LE(extra.length, 30); central.writeUInt16LE(entry.internal ?? 0, 36); central.writeUInt32LE(attributes >>> 0, 38); central.writeUInt32LE(offset, 42)
    const whole = Buffer.concat([local, name, extra, body])
    locals.push(whole)
    centrals.push(Buffer.concat([central, name, extra]))
    offset += whole.length
  }
  const directory = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16)
  return new Uint8Array(Buffer.concat([...locals, directory, end]))
}

const SOLDEER_API = 'https://api.soldeer.xyz/api/v1/revision-cli'
const revisions = (name) => `https://soldeer-revisions.s3.amazonaws.com/${name}/`

export function stubSoldeer(zips) {
  const calls = []
  globalThis.fetch = (input) => {
    const asked = new URL(String(input))
    calls.push(asked.href)
    if (`${asked.origin}${asked.pathname}` === SOLDEER_API) {
      const found = zips.find((z) => z.name === asked.searchParams.get('project_name') && z.version === asked.searchParams.get('revision'))
      return Promise.resolve(Response.json({ status: 'success', data: found === undefined ? [] : [{ version: found.version, url: `${revisions(found.name)}${found.version}.zip` }] }))
    }
    const found = zips.find((z) => asked.href === `${revisions(z.name)}${z.version}.zip`)
    return Promise.resolve(found === undefined ? Response.json({ error: 'Not found' }, { status: 404 }) : new Response(found.bytes))
  }
  return calls
}

const GITHUB_REPOS = 'https://api.github.com/repos/'
const GITHUB_REPO_BY_ID = /^https:\/\/api\.github\.com\/(repositories\/(\d+))$/u
const GITHUB_UPLOAD_PACK = /^https:\/\/github\.com\/([^/]+\/[^/]+)\.git\/git-upload-pack$/u

// A commit of `tree` as git writes one, its id and its object's bytes: the
// commit a stubbed repo is at, whose tree getCommitTree reads off it.
export function commitOf(tree) {
  const object = Buffer.from(`tree ${tree}\nauthor Acme <acme@example.com> 0 +0000\ncommitter Acme <acme@example.com> 0 +0000\n\nacme\n`)
  return { id: sha1(Buffer.concat([Buffer.from(`commit ${object.length}\0`), object])), object }
}

const pkt = (data) => Buffer.concat([Buffer.from((Buffer.byteLength(data) + 4).toString(16).padStart(4, '0')), Buffer.from(data)])

// github.com's answer to a protocol v2 fetch of a commit of commitOf's, as
// getCommitTree reads one: a packfile of that commit alone.
export function uploadPackAnswer({ id, object }) {
  const header = []
  let byte = (1 << 4) | (object.length & 15)
  for (let size = Math.floor(object.length / 16); size > 0; size = Math.floor(size / 128)) {
    header.push(byte | 0x80)
    byte = size & 0x7f
  }
  const packed = Buffer.concat([Buffer.from('PACK'), Buffer.from([0, 0, 0, 2, 0, 0, 0, 1, ...header, byte]), deflateSync(object)])
  const packfile = Buffer.concat([packed, createHash('sha1').update(packed).digest()])
  return Buffer.concat([pkt('shallow-info\n'), pkt(`shallow ${id}\n`), Buffer.from('0001'), pkt('packfile\n'), pkt(Buffer.concat([Buffer.from([1]), packfile])), Buffer.from('0000')])
}

// Beside the fetch stubbed already, GitHub's API for `repos`, each by
// `owner/name`: { id, commit, tree, tarball, listings, history }, the
// listings each tree's entries by its id, `history` the commits the default
// branch, main, is ahead of; or { location } for one renamed or transferred,
// which GitHub redirects there, as it does to the repository by its `id`.
// And github.com's git-upload-pack for each, answering a fetch of `commit`
// with commitOf(tree)'s object, which `commit` has to be the id of.
// Returns what was asked of it, from the repo on.
export function stubGitHub(repos) {
  const served = globalThis.fetch
  const calls = []
  globalThis.fetch = (input, init) => {
    const asked = String(input)
    const notFound = () => Promise.resolve(Response.json({ message: 'Not Found' }, { status: 404 }))
    const git = GITHUB_UPLOAD_PACK.exec(asked)
    if (git !== null) {
      calls.push(`${git[1]}.git/git-upload-pack`)
      const repo = repos[git[1]]
      if (repo === undefined) return notFound()
      if (repo.location !== undefined) return Promise.resolve(new Response('', { status: 301, headers: { location: 'https://github.com/elsewhere.git/git-upload-pack' } }))
      const want = /want ([\da-f]{40})/u.exec(Buffer.from(init.body).toString())?.[1]
      const commit = commitOf(repo.tree)
      if (want !== repo.commit || want !== commit.id) return Promise.resolve(new Response(pkt(`ERR upload-pack: not our ref ${want}\n`)))
      return Promise.resolve(new Response(uploadPackAnswer(commit)))
    }
    const byId = GITHUB_REPO_BY_ID.exec(asked)
    if (byId !== null) {
      calls.push(byId[1])
      const found = Object.entries(repos).find(([, repo]) => repo.id === Number(byId[2]))
      return found === undefined ? notFound() : Promise.resolve(Response.json({ id: found[1].id, full_name: found[0] }))
    }
    if (!asked.startsWith(GITHUB_REPOS)) return served(input, init)
    const path = asked.slice(GITHUB_REPOS.length)
    calls.push(path)
    const [owner, name, ...rest] = path.split('/')
    const repo = repos[`${owner}/${name}`]
    const [kind, id] = [rest.slice(0, -1).join('/'), rest.at(-1)]
    if (repo === undefined) return notFound()
    if (repo.location !== undefined) return Promise.resolve(new Response('', { status: 301, headers: { location: repo.location } }))
    if (rest.length === 0) return Promise.resolve(Response.json({ id: repo.id, full_name: `${owner}/${name}`, default_branch: 'main' }))
    if (kind === 'compare') {
      const [base] = id.split('?')[0].split('...')
      const ahead = (repo.history ?? []).includes(base)
      return Promise.resolve(Response.json({ status: ahead ? 'ahead' : 'diverged', ahead_by: 1, behind_by: ahead ? 0 : 1, base_commit: { sha: base }, merge_base_commit: { sha: ahead ? base : 'f'.repeat(40) } }))
    }
    if (kind === 'tarball' && id === repo.tree) return Promise.resolve(new Response(repo.tarball))
    if (kind === 'git/trees' && repo.listings?.[id] !== undefined) return Promise.resolve(Response.json({ sha: id, tree: repo.listings[id], truncated: false }))
    return notFound()
  }
  return calls
}

// Where trunk's CDN serves a podspec, sharded as CocoaPods shards it.
export function podspecUrl(name, version) {
  const shard = [...createHash('md5').update(name).digest('hex').slice(0, 3)].join('/')
  return `https://cdn.cocoapods.org/Specs/${shard}/${encodeURIComponent(name)}/${version}/${encodeURIComponent(name)}.podspec.json`
}

// Beside the fetch stubbed already, trunk's CDN for `podspecs`, each a
// podspec's bytes by `<name>@<version>`, at the path CocoaPods shards it
// under. Returns what was asked of it.
export function stubTrunk(podspecs) {
  const served = globalThis.fetch
  const calls = []
  const byUrl = new Map(Object.entries(podspecs).map(([id, bytes]) => {
    const [name, version] = id.split('@')
    return [podspecUrl(name, version), bytes]
  }))
  globalThis.fetch = (input, init) => {
    const asked = String(input)
    if (!asked.startsWith('https://cdn.cocoapods.org/')) return served(input, init)
    calls.push(asked)
    return Promise.resolve(byUrl.has(asked) ? new Response(byUrl.get(asked)) : new Response('Not found', { status: 404 }))
  }
  return calls
}

// Beside the fetch stubbed already, GitHub's web host and Maven Central for
// `archives`, each an archive's bytes by its URL there, as GitHub serves a
// tag's archive once its redirect to codeload is followed, and Maven
// Central React Native's once its redirect to repo.reactnative.dev is.
// Returns what was asked of it.
export function stubArchives(archives) {
  const served = globalThis.fetch
  const calls = []
  globalThis.fetch = (input, init) => {
    const asked = String(input)
    const archive = (asked.startsWith('https://github.com/') && !asked.endsWith('/git-upload-pack')) || asked.startsWith('https://repo1.maven.org/')
    if (!archive) return served(input, init)
    calls.push(asked)
    return Promise.resolve(Object.hasOwn(archives, asked) ? new Response(archives[asked]) : new Response('Not Found', { status: 404 }))
  }
  return calls
}
