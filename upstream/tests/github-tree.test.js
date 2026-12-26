import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { gunzipSync, gzipSync } from 'node:zlib'

import { pack } from '@preventive/archive/tar.js'

import { createClient } from '../github.js'
import { setCacheDir } from '../npm.js'
import { gitTreeOfTarball } from '../src/tree.js'
import { forbidRequests } from './fetch-stub.js'
import { clear, namesIn, ownDir } from './files.js'
import { API, SHA, json, pathsOf, stubGitHub } from './github-stub.js'
import { CRLF, CRLF_ANDROID, CRLF_TGZ, EMPTIES, EMPTIES_D, EMPTIES_N, EMPTIES_TGZ, LISTINGS, NESTED, NESTED_LIB, NESTED_TGZ, SUBMODULE, SUBMODULE_COMMIT, SUBMODULE_TGZ, TREE, TREE_LIB, TREE_TGZ } from './tree-fixtures.js'

const CACHE_DIR = ownDir('github-tree')
setCacheDir(CACHE_DIR)
const TREES = join(CACHE_DIR, 'github', 'trees')

const client = () => createClient({ token: 't0ken' })
const treeTarball = (tree, options) => client().getRepoTreeTarball({ repo: 'acme/app', tree, ...options })
const gzip = (bytes) => new Response(bytes, { headers: { 'content-type': 'application/x-gzip' } })

// GitHub, for acme/app: `tarballs` by the ref asked, `commits` and
// `listings` by id.
function stub({ tarballs = {}, commits = {}, listings = {} } = {}) {
  return stubGitHub(({ url }) => {
    const { pathname, search } = new URL(url)
    const path = pathname.slice('/repos/acme/app/'.length)
    const [kind, id] = [path.slice(0, path.lastIndexOf('/')), path.slice(path.lastIndexOf('/') + 1)]
    if (kind === 'tarball' && Object.hasOwn(tarballs, id)) return gzip(tarballs[id])
    if (kind === 'git/commits' && Object.hasOwn(commits, id)) return json(commits[id])
    if (kind === 'git/trees' && search === '' && Object.hasOwn(listings, id)) return json(listings[id])
    return json({ message: 'Not Found' }, 404)
  })
}
// GitHub's listing of a tree, as it answers one, a `url` on each entry.
const listingOf = (id, tree = LISTINGS[id]) => ({ sha: id, url: `${API}/git/trees/${id}`, tree: tree.map((entry) => ({ ...entry, url: `${API}/git/${entry.type}s/${entry.sha}` })), truncated: false })
const listingsOf = (...ids) => Object.fromEntries(ids.map((id) => [id, listingOf(id)]))

describe('getRepoTreeTarball', () => {
  it('fetches the tarball of a tree by its id, following the redirect, and holds it to the id', async () => {
    const calls = stub({ tarballs: { [TREE]: TREE_TGZ } })
    assert.deepEqual(await treeTarball(TREE), new Uint8Array(TREE_TGZ))
    assert.deepEqual(calls.map(({ url, redirect, headers }) => [url, redirect, headers.Authorization]), [[`${API}/tarball/${TREE}`, 'follow', 'Bearer t0ken']])
  })

  it('refuses the tarball of another tree, or of this one changed, and caches nothing', async () => {
    const tar = Buffer.from(gunzipSync(TREE_TGZ))
    tar.write('export []', tar.indexOf('export {}'), 'latin1')
    for (const [tree, served] of [[SUBMODULE, TREE_TGZ], [TREE, gzipSync(tar)]]) {
      stub({ tarballs: { [tree]: served }, listings: { [tree]: { tree: [] } } })
      await assert.rejects(treeTarball(tree), new RegExp(`getRepoTreeTarball: integrity mismatch for ${tree} from ${API.replaceAll('.', '\\.')}/tarball/${tree}: expected ${tree}, got [\\da-f]{40}$`, 'u'))
    }
    assert.deepEqual(await namesIn(TREES), [])
  })

  it("takes a submodule's commit from GitHub's listing of the tree, asked only for a tarball with one", async () => {
    let calls = stub({ tarballs: { [SUBMODULE]: SUBMODULE_TGZ }, listings: listingsOf(SUBMODULE) })
    assert.deepEqual(Buffer.from(await treeTarball(SUBMODULE)), SUBMODULE_TGZ)
    assert.deepEqual(pathsOf(calls), [`/tarball/${SUBMODULE}`, `/git/trees/${SUBMODULE}`])
    calls = stub({ listings: listingsOf(SUBMODULE) })
    await treeTarball(SUBMODULE)
    assert.deepEqual(pathsOf(calls), [`/git/trees/${SUBMODULE}`])
  })

  it('walks down to a submodule a directory listing at a time, never by an id that is not one', async () => {
    const listings = listingsOf(NESTED, NESTED_LIB)
    let calls = stub({ tarballs: { [NESTED]: NESTED_TGZ }, listings })
    assert.deepEqual(Buffer.from(await treeTarball(NESTED)), NESTED_TGZ)
    assert.deepEqual(pathsOf(calls), [`/tarball/${NESTED}`, `/git/trees/${NESTED}`, `/git/trees/${NESTED_LIB}`])
    await clear(CACHE_DIR)
    calls = stub({ tarballs: { [NESTED]: NESTED_TGZ }, listings: { ...listings, [NESTED]: { tree: [{ path: 'lib', mode: '040000', type: 'tree', sha: '../x' }] } } })
    await assert.rejects(treeTarball(NESTED), /got no tree: an empty directory, "lib\/sub", and no submodule there$/u)
    assert.deepEqual(pathsOf(calls), [`/tarball/${NESTED}`, `/git/trees/${NESTED}`])
  })

  it('puts back the subtrees with no file in them that the tarball leaves out, from the listings of those whose id differs', async () => {
    const calls = stub({ tarballs: { [EMPTIES]: EMPTIES_TGZ }, listings: listingsOf(EMPTIES, EMPTIES_D, EMPTIES_N) })
    assert.deepEqual(Buffer.from(await treeTarball(EMPTIES)), EMPTIES_TGZ)
    assert.deepEqual(pathsOf(calls), [`/tarball/${EMPTIES}`, ...[EMPTIES, EMPTIES_D, EMPTIES_N].map((id) => `/git/trees/${id}`)])
  })

  it('takes a file GitHub has with CRLF for `eol=crlf` as a checkout writes it, held to the blob the listing has with LF', async () => {
    const listings = listingsOf(CRLF, CRLF_ANDROID)
    let calls = stub({ tarballs: { [CRLF]: CRLF_TGZ }, listings })
    assert.deepEqual(Buffer.from(await treeTarball(CRLF)), CRLF_TGZ)
    const asked = [CRLF, CRLF_ANDROID].map((id) => `/git/trees/${id}`)
    assert.deepEqual(pathsOf(calls), [`/tarball/${CRLF}`, ...asked])
    // Cached as GitHub has it, so held to the listings again when read back.
    calls = stub({ listings })
    assert.deepEqual(Buffer.from(await treeTarball(CRLF)), CRLF_TGZ)
    assert.deepEqual(pathsOf(calls), asked)
  })

  it('refuses a submodule the listing has not, or names another commit for', async () => {
    for (const tree of [[], [{ path: 'sub', mode: '160000', type: 'commit', sha: SHA }], [{ path: 'sub', type: 'tree', sha: SUBMODULE_COMMIT }]]) {
      stub({ tarballs: { [SUBMODULE]: SUBMODULE_TGZ }, listings: { [SUBMODULE]: listingOf(SUBMODULE, tree) } })
      await assert.rejects(treeTarball(SUBMODULE), /getRepoTreeTarball: integrity mismatch for [\da-f]{40} from https:/u, JSON.stringify(tree))
    }
    assert.deepEqual(await namesIn(TREES), [])
  })

  it('keeps it by the tree id alone, serving it again with no request, and throws on cached bytes that no longer match', async () => {
    stub({ tarballs: { [TREE]: TREE_TGZ } })
    await treeTarball(TREE)
    assert.deepEqual(await namesIn(TREES), [`${TREE}.tgz`])
    assert.deepEqual(await readFile(join(TREES, `${TREE}.tgz`)), TREE_TGZ)
    const calls = forbidRequests()
    assert.deepEqual(Buffer.from(await treeTarball(TREE, { repo: 'acme/fork' })), TREE_TGZ)
    await writeFile(join(TREES, `${TREE}.tgz`), TREE_TGZ.subarray(0, 100))
    await assert.rejects(treeTarball(TREE), /getRepoTreeTarball: integrity mismatch for [\da-f]{40} from the cache/u)
    assert.deepEqual(calls, [])
  })

  it('takes only a full tree id, before any request', async () => {
    const calls = forbidRequests()
    for (const tree of [undefined, '', 'main', 'v1.0.0', TREE.slice(0, 7), TREE.toUpperCase(), `${TREE}0`, 'a'.repeat(64), `${TREE}/..`]) {
      await assert.rejects(treeTarball(tree), /getRepoTreeTarball: tree must be a full tree id/u, String(tree))
    }
    await assert.rejects(treeTarball(TREE, { repo: 'acme' }), /getRepoTreeTarball: repo must be "owner\/name"/u)
    await assert.rejects(treeTarball(TREE, { path: 'lib' }), /getRepoTreeTarball: unknown option path/u)
    for (const symlinksAbove of [-1, 1.5, '1', null]) {
      await assert.rejects(treeTarball(TREE, { symlinksAbove }), /getRepoTreeTarball: symlinksAbove must be a whole number of levels/u, String(symlinksAbove))
    }
    assert.deepEqual(calls, [])
  })

  it('holds a symlink above the tarball to `symlinksAbove`, downloaded or cached', async () => {
    // A subdirectory's, its LICENSE linked to the repo's root, one level
    // above the tarball's, as a monorepo package's is.
    const owned = { mode: 0o777, uname: 'root', gname: 'root' }
    const tgz = gzipSync(pack([{ name: 'top', type: 'directory', ...owned, mode: 0o775 }, { name: 'top/LICENSE', type: 'symlink', linkname: '../../LICENSE', ...owned }], { format: 'ustar', symlinksAbove: 1 }))
    const tree = await gitTreeOfTarball(tgz, { symlinksAbove: 1 })
    stub({ tarballs: { [tree]: tgz } })
    await assert.rejects(treeTarball(tree), /got no tree: symlink "top\/LICENSE" points outside the archive, to "\.\.\/\.\.\/LICENSE"/u)
    assert.deepEqual(await namesIn(TREES), [], 'nothing cached')
    assert.deepEqual(Buffer.from(await treeTarball(tree, { symlinksAbove: 1 })), tgz)
    forbidRequests()
    assert.deepEqual(Buffer.from(await treeTarball(tree, { symlinksAbove: 1 })), tgz, 'served from the cache')
    await assert.rejects(treeTarball(tree), /from the cache: expected [\da-f]{40}, got no tree: symlink "top\/LICENSE" points outside the archive/u, 'held to it from the cache too')
  })

  it('throws a HttpError for a failed tarball', async () => {
    stub()
    await assert.rejects(treeTarball(TREE), { name: 'HttpError', status: 404, message: `GET ${API}/tarball/${TREE} 404: {"message":"Not Found"}` })
  })
})

describe('getRepoTarball', () => {
  const commit = { sha: SHA, tree: { sha: TREE } }

  it("fetches the tarball of the tree GitHub names for the commit, following the redirect, held to that tree", async () => {
    const calls = stub({ commits: { [SHA]: commit }, tarballs: { [TREE]: TREE_TGZ } })
    assert.deepEqual(Buffer.from(await client().getRepoTarball({ repo: 'acme/app', sha: SHA })), TREE_TGZ)
    assert.deepEqual(calls.map(({ url, redirect, headers }) => [url, redirect, headers.Authorization]), [[`${API}/git/commits/${SHA}`, 'manual', 'Bearer t0ken'], [`${API}/tarball/${TREE}`, 'follow', 'Bearer t0ken']])
    assert.deepEqual(await namesIn(TREES), [`${TREE}.tgz`])
  })

  it('shares the cache with getRepoTreeTarball, asking only for the commit', async () => {
    stub({ tarballs: { [TREE]: TREE_TGZ } })
    await treeTarball(TREE)
    const calls = stub({ commits: { [SHA]: commit } })
    assert.deepEqual(Buffer.from(await client().getRepoTarball({ repo: 'acme/app', sha: SHA })), TREE_TGZ)
    assert.deepEqual(pathsOf(calls), [`/git/commits/${SHA}`])
  })

  it('refuses a commit GitHub answers for another sha or without a tree, and a tarball of another tree', async () => {
    for (const answer of [{ ...commit, sha: SUBMODULE_COMMIT }, { sha: SHA }, { sha: SHA, tree: { sha: TREE.toUpperCase() } }, null]) {
      stub({ commits: { [SHA]: answer }, tarballs: { [TREE]: TREE_TGZ } })
      await assert.rejects(client().getRepoTarball({ repo: 'acme/app', sha: SHA }), new RegExp(`getRepoTarball: GitHub names no tree for acme/app@${SHA}`, 'u'), JSON.stringify(answer))
    }
    stub({ commits: { [SHA]: { sha: SHA, tree: { sha: SUBMODULE } } }, tarballs: { [SUBMODULE]: TREE_TGZ }, listings: { [SUBMODULE]: { tree: [] } } })
    await assert.rejects(client().getRepoTarball({ repo: 'acme/app', sha: SHA }), new RegExp(`getRepoTarball: integrity mismatch for ${SUBMODULE} from ${API.replaceAll('.', '\\.')}/tarball/${SUBMODULE}`, 'u'))
    assert.deepEqual(await namesIn(TREES), [])
  })

  it('takes only a full commit sha, not a branch, a tag, a path or an abbreviation', async () => {
    const calls = forbidRequests()
    for (const sha of [undefined, '', 'main', 'v1.0.0', '..', 'abc123', SHA.toUpperCase(), `${SHA}/..`, `${SHA}0`, 'a'.repeat(65)]) {
      await assert.rejects(client().getRepoTarball({ repo: 'acme/app', sha }), /getRepoTarball: sha must be a full commit sha/u, String(sha))
    }
    assert.deepEqual(calls, [])
  })

  it('throws a HttpError for a commit GitHub does not have', async () => {
    stub()
    await assert.rejects(client().getRepoTarball({ repo: 'acme/app', sha: SHA }), { name: 'HttpError', status: 404, message: `GET ${API}/git/commits/${SHA} 404: {"message":"Not Found"}` })
  })
})

// A commit of TREE, or of SUBMODULE.
const GITHUB = { commits: { [SHA]: { sha: SHA, tree: { sha: TREE } } }, listings: listingsOf(TREE, TREE_LIB, SUBMODULE) }
const GITHUB_SUBMODULE = { ...GITHUB, commits: { [SHA]: { sha: SHA, tree: { sha: SUBMODULE } } } }

const treeId = (options) => client().getRepoTreeId({ repo: 'acme/app', sha: SHA, ...options })
const listDir = (options) => client().listRepoDir({ repo: 'acme/app', sha: SHA, ...options })
// A listing as it is answered, with no size or url.
const listed = (id) => LISTINGS[id].map(({ path, mode, type, sha }) => ({ path, mode, type, sha }))

describe('getRepoTreeId', () => {
  it("is the commit's tree without a path, asking only for the commit", async () => {
    const calls = stub(GITHUB)
    assert.equal(await treeId(), TREE)
    assert.deepEqual(pathsOf(calls), [`/git/commits/${SHA}`])
  })

  it("is a directory's tree, from the listings down to it, the last one not asked for", async () => {
    let calls = stub(GITHUB)
    assert.equal(await treeId({ directory: 'lib' }), TREE_LIB)
    assert.deepEqual(pathsOf(calls), [`/git/commits/${SHA}`, `/git/trees/${TREE}`])
    calls = stub(GITHUB)
    assert.equal(await treeId({ directory: 'a' }), 'b2f4425009094fc2bf650841d1150197a61c62fc')
  })

  it('takes `path`, its old name for `directory`, alike', async () => {
    const calls = stub(GITHUB)
    assert.equal(await treeId({ path: 'lib' }), TREE_LIB)
    assert.deepEqual(await listDir({ path: 'lib' }), listed(TREE_LIB))
    assert.deepEqual(pathsOf(calls), [`/git/commits/${SHA}`, `/git/trees/${TREE}`, `/git/commits/${SHA}`, `/git/trees/${TREE}`, `/git/trees/${TREE_LIB}`])
  })

  it('refuses a directory that is none: a file, a symlink, a submodule, nothing, or under a file', async () => {
    for (const directory of ['run', 'link', 'nope', 'Lib', 'lib/a.js', 'lib/nope', 'run/x']) {
      stub(GITHUB)
      await assert.rejects(treeId({ directory }), new RegExp(`^AssertionError.*getRepoTreeId: acme/app@${SHA} has no directory at ${JSON.stringify(directory).replace('/', '\\/')}$`, 'u'), directory)
    }
    stub(GITHUB_SUBMODULE)
    await assert.rejects(treeId({ directory: 'sub' }), /getRepoTreeId: acme\/app@\w+ has no directory at "sub"$/u)
  })

  it("refuses a listing on the way that is not the tree's: an entry changed, left out or added", async () => {
    const entries = LISTINGS[TREE]
    for (const tree of [entries.with(5, { ...entries[5], sha: SHA }), entries.slice(0, -1), [...entries, { path: 'x', mode: '100644', type: 'blob', sha: SHA }]]) {
      const calls = stub({ ...GITHUB, listings: { ...GITHUB.listings, [TREE]: listingOf(TREE, tree) } })
      await assert.rejects(treeId({ directory: 'lib' }), new RegExp(`getRepoTreeId: GitHub's listing of tree ${TREE} in acme/app is not that tree$`, 'u'))
      assert.equal(calls.length, 2)
    }
    stub({ ...GITHUB, listings: { [TREE]: { message: 'no tree' } } })
    await assert.rejects(treeId({ directory: 'lib' }), /is not that tree$/u)
  })

  it('refuses a commit GitHub answers for another sha or without a tree', async () => {
    for (const commit of [{ sha: SUBMODULE_COMMIT, tree: { sha: TREE } }, { sha: SHA }, null]) {
      stub({ ...GITHUB, commits: { [SHA]: commit } })
      await assert.rejects(treeId(), new RegExp(`getRepoTreeId: GitHub names no tree for acme/app@${SHA}$`, 'u'))
    }
  })

  it('takes only a full commit sha and a directory inside the repo, before any request', async () => {
    const calls = forbidRequests()
    for (const sha of [undefined, 'main', SHA.slice(0, 7), SHA.toUpperCase()]) {
      await assert.rejects(treeId({ sha }), /getRepoTreeId: sha must be a full commit sha/u, String(sha))
    }
    for (const directory of ['', '/', '/lib', 'lib/', 'a//b', '.', '..', 'lib/..', '.git', 42]) {
      await assert.rejects(treeId({ directory }), /getRepoTreeId: directory must be a path inside a repository/u, String(directory))
      await assert.rejects(treeId({ path: directory }), /getRepoTreeId: path must be a path inside a repository/u, String(directory))
    }
    await assert.rejects(treeId({ directory: 'lib', path: 'lib' }), /getRepoTreeId: directory and path are one option, pass directory alone/u)
    await assert.rejects(treeId({ ref: 'main' }), /getRepoTreeId: unknown option ref/u)
    await assert.rejects(treeId({ repo: 'acme' }), /getRepoTreeId: repo must be "owner\/name"/u)
    assert.deepEqual(calls, [])
  })

  it('throws a HttpError for a commit or a tree GitHub does not have', async () => {
    stub()
    await assert.rejects(treeId(), { name: 'HttpError', status: 404, message: `GET ${API}/git/commits/${SHA} 404: {"message":"Not Found"}` })
    stub({ commits: GITHUB.commits })
    await assert.rejects(treeId({ directory: 'lib' }), { name: 'HttpError', status: 404, message: `GET ${API}/git/trees/${TREE} 404: {"message":"Not Found"}` })
  })
})

describe('listRepoDir', () => {
  it("lists the commit's root without a path, as git has it, with no size or url", async () => {
    const calls = stub(GITHUB)
    assert.deepEqual(await listDir(), listed(TREE))
    assert.deepEqual(pathsOf(calls), [`/git/commits/${SHA}`, `/git/trees/${TREE}`])
  })

  it('lists a directory, a submodule as the commit it is at', async () => {
    const calls = stub(GITHUB)
    assert.deepEqual(await listDir({ directory: 'lib' }), listed(TREE_LIB))
    assert.deepEqual(pathsOf(calls), [`/git/commits/${SHA}`, `/git/trees/${TREE}`, `/git/trees/${TREE_LIB}`])
    stub(GITHUB_SUBMODULE)
    assert.deepEqual(await listDir(), listed(SUBMODULE))
  })

  it("refuses a listing that is not the tree's, cut short included, and a path that is no directory", async () => {
    stub({ ...GITHUB, listings: { ...GITHUB.listings, [TREE_LIB]: { ...listingOf(TREE_LIB, []), truncated: true } } })
    await assert.rejects(listDir({ directory: 'lib' }), new RegExp(`listRepoDir: GitHub's listing of tree ${TREE_LIB} in acme/app is not that tree$`, 'u'))
    stub(GITHUB)
    await assert.rejects(listDir({ directory: 'run' }), new RegExp(`listRepoDir: acme/app@${SHA} has no directory at "run"$`, 'u'))
  })

  it('takes only a full commit sha and a directory inside the repo, before any request', async () => {
    const calls = forbidRequests()
    await assert.rejects(listDir({ sha: 'main' }), /listRepoDir: sha must be a full commit sha/u)
    await assert.rejects(listDir({ directory: '../x' }), /listRepoDir: directory must be a path inside a repository/u)
    await assert.rejects(client().listRepoDir(), /listRepoDir: options must be an options object/u)
    assert.deepEqual(calls, [])
  })
})
