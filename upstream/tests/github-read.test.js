import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'

import { HttpError, createClient } from '../github.js'
import { forbidRequests } from './fetch-stub.js'
import { API, SHA, SHA2, client, json, pathsOf, stubGitHub } from './github-stub.js'

describe('createClient', () => {
  it('needs a token, or null for an anonymous client', () => {
    for (const options of [{}, { token: undefined }, { token: '' }, { token: 'a b' }, { token: 't\n' }, { token: 42 }]) {
      assert.throws(() => createClient(options), /createClient: token must be a token, or null for anonymous access/u, JSON.stringify(options))
    }
    assert.throws(() => createClient(), /createClient: options must be an options object/u)
    assert.throws(() => createClient({ token: 't', usrAgent: 'x' }), /createClient: unknown option usrAgent/u)
    assert.throws(() => createClient({ token: 't', userAgent: '' }), /userAgent must be/u)
  })

  it('sends the token, the API version and a user agent on every request', async () => {
    const calls = stubGitHub(() => json({ login: 'octocat' }))
    assert.deepEqual(await client().getCurrentUser(), { login: 'octocat' })
    assert.equal(calls[0].url, 'https://api.github.com/user')
    assert.deepEqual(calls[0].headers, { Authorization: 'Bearer t0ken', Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': '@preventive/upstream' })

    await createClient({ token: 't0ken', userAgent: 'mine' }).getCurrentUser()
    assert.equal(calls[1].headers['User-Agent'], 'mine')
  })

  it('sends no credentials at all when anonymous', async () => {
    const calls = stubGitHub(() => json({ full_name: 'acme/app' }))
    await createClient({ token: null }).getRepo({ repo: 'acme/app' })
    assert.equal('Authorization' in calls[0].headers, false)
  })

  it('reads, and nothing else', () => {
    assert.deepEqual(Object.keys(client()).toSorted(), [
      'compareCommits', 'findRepoLockfiles', 'getAdvisory', 'getCollaboratorPermission', 'getCommitTree', 'getCurrentUser', 'getPullRequest', 'getRepo',
      'getRepoFile', 'getRepoHead', 'getRepoTag', 'getRepoTarball', 'getRepoTreeId', 'getRepoTreeTarball', 'listRepoAdvisories', 'listRepoBranches', 'listRepoDir', 'listRepoTags', 'listRepoTree', 'listUserRepos',
    ])
  })
})

describe('arguments, before any request', () => {
  it('takes a repo name with dots in it', async () => {
    const calls = stubGitHub(() => json({ object: { sha: SHA } }))
    await client().getRepoHead({ repo: 'socketio/socket.io', branch: 'main' })
    await client().getRepoHead({ repo: 'acme/.github', branch: 'main' })
    assert.deepEqual(calls.map(({ url }) => url), [
      'https://api.github.com/repos/socketio/socket.io/git/ref/heads/main',
      'https://api.github.com/repos/acme/.github/git/ref/heads/main',
    ])
  })

  it('refuses a repo that is not `owner/name` by GitHub rules', async () => {
    const calls = forbidRequests()
    const bad = ['octocat', 'a/b/c', '../x', 'a/..', 'a/.', 'git.hub/x', '-acme/x', '_acme/x', 'ac_me/x', '\u212Aelvin/x', `${'a'.repeat(40)}/x`, `a/${'x'.repeat(101)}`, 'a/b?c', 'a/b#c', 'a/b c', '', undefined, ['acme/app']]
    for (const repo of bad) {
      await assert.rejects(client().getRepo({ repo }), /getRepo: repo must be "owner\/name"/u, String(repo))
    }
    assert.deepEqual(calls, [])
  })

  it('refuses what must be an options object, an unknown option, or an argument too many', async () => {
    const calls = forbidRequests()
    await assert.rejects(client().getRepo(), /getRepo: options must be an options object/u)
    await assert.rejects(client().getRepo('acme/app'), /getRepo: options must be an options object/u)
    await assert.rejects(client().getRepo(null), /getRepo: options must be an options object/u)
    await assert.rejects(client().getRepoHead({ repo: 'acme/app', brnach: 'main' }), /getRepoHead: unknown option brnach/u)
    await assert.rejects(client().getRepo({ repo: 'acme/app' }, {}), /getRepo: unexpected arguments/u)
    await assert.rejects(client().getCurrentUser({}), /getCurrentUser: unexpected arguments/u)
    await assert.rejects(client().listUserRepos({ page: 2 }), /listUserRepos: unknown option page/u)
    await assert.rejects(client().listUserRepos({}, {}), /listUserRepos: unexpected arguments/u)
    assert.deepEqual(calls, [])
  })
})

describe('responses', () => {
  it('throws a HttpError with the status and body of a failed request', async () => {
    stubGitHub(() => new Response('{"message":"Not Found"}', { status: 404 }))
    await assert.rejects(client().getCurrentUser(), (err) => {
      assert.ok(err instanceof HttpError)
      assert.equal(err.status, 404)
      assert.equal(err.message, 'GET https://api.github.com/user 404: {"message":"Not Found"}')
      return true
    })
  })

  it('refuses a redirect rather than following it to another repo', async () => {
    const calls = stubGitHub(() => new Response('', { status: 301, headers: { location: 'https://api.github.com/repositories/1' } }))
    await assert.rejects(client().getRepo({ repo: 'acme/old-name' }), { name: 'HttpError', status: 301 })
    assert.equal(calls[0].redirect, 'manual')
  })
})

describe('getRepo', () => {
  it('answers the repository object', async () => {
    const calls = stubGitHub(() => json({ full_name: 'Acme/App', private: false }))
    assert.deepEqual(await client().getRepo({ repo: 'acme/app' }), { full_name: 'Acme/App', private: false })
    assert.equal(calls[0].url, 'https://api.github.com/repos/acme/app')
  })

  it('refuses an answer about another repo', async () => {
    stubGitHub(() => json({ full_name: 'other/app' }))
    await assert.rejects(client().getRepo({ repo: 'acme/app' }), /getRepo: answered for "other\/app", not acme\/app/u)
  })

  const BY_ID = 'https://api.github.com/repositories/42'
  const moved = (location, status = 301) => new Response('', { status, headers: location === undefined ? {} : { location } })
  // GitHub, with acme/old-name moved to repository 42, which it answers for
  // with `found`.
  const stubMoved = (found, status) => stubGitHub(({ url }) => (url.endsWith('/repos/acme/old-name') ? moved(BY_ID, status) : json(found)))
  const follow = () => client().getRepo({ repo: 'acme/old-name', followRedirect: true })

  it('follows a repository renamed or transferred to it by its id, once, where asked', async () => {
    for (const status of [301, 307]) {
      const calls = stubMoved({ id: 42, full_name: 'other/new-name' }, status)
      assert.deepEqual(await follow(), { id: 42, full_name: 'other/new-name' })
      assert.deepEqual(calls.map(({ url, redirect, headers }) => [url, redirect, headers.Authorization]), [
        ['https://api.github.com/repos/acme/old-name', 'manual', 'Bearer t0ken'],
        [BY_ID, 'manual', 'Bearer t0ken'],
      ])
    }
  })

  it('holds a repository not moved to the name asked, with followRedirect too', async () => {
    stubGitHub(() => json({ id: 42, full_name: 'other/app' }))
    await assert.rejects(client().getRepo({ repo: 'acme/app', followRedirect: true }), /getRepo: answered for "other\/app", not acme\/app/u)
  })

  it('refuses a redirect anywhere but to a repository by its id, asking nothing more', async () => {
    const elsewhere = ['https://example.com/repositories/42', 'http://api.github.com/repositories/42', 'https://api.github.com/repos/other/new-name', `${BY_ID}/pulls`,
      `${BY_ID}?x=1`, 'https://api.github.com/repositories/042', 'https://api.github.com/repositories/', '/repositories/42', '', undefined]
    for (const location of elsewhere) {
      const calls = stubGitHub(() => moved(location))
      await assert.rejects(follow(), { name: 'HttpError', status: 301 }, String(location))
      assert.equal(calls.length, 1, String(location))
    }
  })

  it('refuses a second redirect, and the old name where it is gone', async () => {
    const calls = stubGitHub(({ url }) => moved(url === BY_ID ? 'https://api.github.com/repositories/43' : BY_ID))
    await assert.rejects(follow(), { name: 'HttpError', status: 301, message: /^GET https:\/\/api\.github\.com\/repositories\/42 301/u })
    assert.deepEqual(calls.map(({ url }) => url), ['https://api.github.com/repos/acme/old-name', BY_ID])
    stubGitHub(() => json({ message: 'Not Found' }, 404))
    await assert.rejects(follow(), { name: 'HttpError', status: 404 })
  })

  it('refuses an answer for another id, or with no `owner/name`, where it followed one', async () => {
    for (const found of [{ id: 43, full_name: 'other/new-name' }, { id: '42', full_name: 'other/new-name' }, { id: 42 }, { id: 42, full_name: 'other/new/name' }, { id: 42, full_name: '../x' }]) {
      stubMoved(found)
      await assert.rejects(follow(), /getRepo: acme\/old-name redirected to repository 42, answered for /u, JSON.stringify(found))
    }
  })

  it('takes followRedirect as a boolean only', async () => {
    const calls = forbidRequests()
    for (const followRedirect of ['yes', 1, null]) {
      await assert.rejects(client().getRepo({ repo: 'acme/app', followRedirect }), /getRepo: followRedirect must be a boolean/u, String(followRedirect))
    }
    assert.deepEqual(calls, [])
  })
})

describe('getRepoHead', () => {
  it('finds the head of a named branch', async () => {
    const calls = stubGitHub(() => json({ object: { sha: SHA } }))
    assert.deepEqual(await client().getRepoHead({ repo: 'acme/app', branch: 'feat/x' }), { branch: 'feat/x', oid: SHA })
    assert.deepEqual(await client().getRepoHead({ repo: 'acme/app', branch: 'a#b' }), { branch: 'a#b', oid: SHA })
    assert.deepEqual(pathsOf(calls), ['/git/ref/heads/feat%2Fx', '/git/ref/heads/a%23b'])
  })

  it('finds the default branch first when none is named', async () => {
    const calls = stubGitHub(({ url }) => (url.endsWith('/repos/acme/app') ? json({ full_name: 'acme/app', default_branch: 'main' }) : json({ object: { sha: SHA } })))
    assert.deepEqual(await client().getRepoHead({ repo: 'acme/app' }), { branch: 'main', oid: SHA })
    assert.deepEqual(calls.map(({ url }) => url), [API, `${API}/git/ref/heads/main`])
  })

  it('refuses a branch git would not take, and an answer that must be a full sha', async () => {
    const calls = forbidRequests()
    for (const branch of ['', 'a..b', 'a b', 'a~1', 'a^', 'a:b', 'a?', 'a*', 'a[b', 'a\\b', '/a', 'a/', 'a//b', '.a', 'a/.b', 'a.lock', 'a.', '@', '-a', 'a@{1}', 'a\u0000b', 42]) {
      await assert.rejects(client().getRepoHead({ repo: 'acme/app', branch }), /getRepoHead: branch must be a branch or tag name/u, JSON.stringify(branch))
    }
    assert.deepEqual(calls, [])
    stubGitHub(() => json({ object: { sha: 'abc123' } }))
    await assert.rejects(client().getRepoHead({ repo: 'acme/app', branch: 'main' }), /getRepoHead: no commit sha for acme\/app@main/u)
  })
})

describe('getRepoTag', () => {
  const TAG_OBJECT = 'a'.repeat(40)
  const ref = (tag, object) => ({ ref: `refs/tags/${tag}`, object })
  const getTag = (tag, options) => client().getRepoTag({ repo: 'acme/app', tag, ...options })
  // GitHub, for acme/app: `refs` by tag name, `tags` (annotated tag objects) by sha.
  const stub = ({ refs = {}, tags = {} }) => stubGitHub(({ url }) => {
    const path = decodeURIComponent(url.slice(API.length + 1))
    if (path.startsWith('git/ref/tags/') && Object.hasOwn(refs, path.slice(13))) return json(refs[path.slice(13)])
    if (path.startsWith('git/tags/') && Object.hasOwn(tags, path.slice(9))) return json(tags[path.slice(9)])
    return json({ message: 'Not Found' }, 404)
  })
  // The same with one tag, v1, annotated: its object is TAG_OBJECT, on `object`.
  const stubAnnotated = (object, answered = {}) => stub({ refs: { v1: ref('v1', { type: 'tag', sha: TAG_OBJECT }) }, tags: { [TAG_OBJECT]: { sha: TAG_OBJECT, object, ...answered } } })

  it("finds a lightweight tag's commit from its ref alone, a slash in its name encoded", async () => {
    const calls = stub({ refs: { 'release/v1': ref('release/v1', { type: 'commit', sha: SHA }) } })
    assert.deepEqual(await getTag('release/v1'), { tag: 'release/v1', oid: SHA })
    assert.deepEqual(pathsOf(calls), ['/git/ref/tags/release%2Fv1'])
  })

  it("follows an annotated tag's object to the commit, through a tag of a tag", async () => {
    let calls = stubAnnotated({ type: 'commit', sha: SHA })
    assert.deepEqual(await getTag('v1'), { tag: 'v1', oid: SHA })
    assert.deepEqual(pathsOf(calls), ['/git/ref/tags/v1', `/git/tags/${TAG_OBJECT}`])
    calls = stub({ refs: { v1: ref('v1', { type: 'tag', sha: SHA2 }) }, tags: { [SHA2]: { sha: SHA2, object: { type: 'tag', sha: TAG_OBJECT } }, [TAG_OBJECT]: { sha: TAG_OBJECT, object: { type: 'commit', sha: SHA } } } })
    assert.deepEqual(await getTag('v1'), { tag: 'v1', oid: SHA })
    assert.deepEqual(pathsOf(calls), ['/git/ref/tags/v1', `/git/tags/${SHA2}`, `/git/tags/${TAG_OBJECT}`])
  })

  it('refuses a tag on a tree or a blob, or one GitHub names no commit for', async () => {
    for (const object of [{ type: 'tree', sha: SHA }, { type: 'blob', sha: SHA }, { type: 'commit', sha: 'main' }, { type: 'tag' }, null]) {
      stub({ refs: { v1: ref('v1', object) } })
      await assert.rejects(getTag('v1'), /getRepoTag: acme\/app has no commit for tag "v1"$/u, JSON.stringify(object))
    }
    stubAnnotated({ type: 'tree', sha: SHA })
    await assert.rejects(getTag('v1'), /has no commit for tag "v1"$/u)
  })

  it('refuses an answer for another ref or another tag object, and tags of tags without end', async () => {
    for (const answer of [ref('v1.0', { type: 'commit', sha: SHA }), { ...ref('v1', { type: 'commit', sha: SHA }), ref: 'refs/heads/v1' }, [ref('v1', { type: 'commit', sha: SHA })]]) {
      stub({ refs: { v1: answer } })
      await assert.rejects(getTag('v1'), /getRepoTag: GitHub answered for .*, not "refs\/tags\/v1"$/u, JSON.stringify(answer))
    }
    stubAnnotated({ type: 'commit', sha: SHA }, { sha: SHA2 })
    await assert.rejects(getTag('v1'), new RegExp(`getRepoTag: GitHub answered for another tag object than ${TAG_OBJECT}$`, 'u'))
    const calls = stubAnnotated({ type: 'tag', sha: TAG_OBJECT })
    await assert.rejects(getTag('v1'), /has no commit for tag "v1"$/u)
    assert.equal(calls.length, 9)
  })

  it("takes a tag's name as git does, `@` and a leading `-` included, unlike a branch's", async () => {
    const calls = stub({ refs: { '@': ref('@', { type: 'commit', sha: SHA }), '-v1': ref('-v1', { type: 'commit', sha: SHA2 }) } })
    assert.deepEqual(await getTag('@'), { tag: '@', oid: SHA })
    assert.deepEqual(await getTag('-v1'), { tag: '-v1', oid: SHA2 })
    assert.deepEqual(pathsOf(calls), ['/git/ref/tags/%40', '/git/ref/tags/-v1'])
  })

  it('escapes the tag it names in an error', async () => {
    stub({ refs: { 'v1\u202Eevil': ref('v2', { type: 'commit', sha: SHA }) } })
    await assert.rejects(getTag('v1\u202Eevil'), { message: 'getRepoTag: GitHub answered for "refs/tags/v2", not "refs/tags/v1\\u202eevil"' })
  })

  it('takes only a tag name git would take, before any request, and throws a HttpError for a tag GitHub does not have', async () => {
    const calls = forbidRequests()
    for (const tag of [undefined, '', 'v1..2', 'v1^', 'refs/tags/', 'v1.lock', 'a b', 'v1@{0}', '.v1', 'v1/']) {
      await assert.rejects(getTag(tag), /getRepoTag: tag must be a tag name/u, String(tag))
    }
    await assert.rejects(getTag('v1', { sha: SHA }), /getRepoTag: unknown option sha/u)
    assert.deepEqual(calls, [])
    stub({})
    await assert.rejects(getTag('v1'), { name: 'HttpError', status: 404, message: `GET ${API}/git/ref/tags/v1 404: {"message":"Not Found"}` })
  })
})

describe('listRepoBranches', () => {
  const page = (n, count) => Array.from({ length: count }, (_, i) => ({ name: `b${n}/${i}`, commit: { sha: SHA, url: 'https://api.github.com/repos/acme/app/commits/x' }, protected: false }))

  it('reads every page, until a short one, each branch with the commit at its head alone', async () => {
    const calls = stubGitHub(({ url }) => json(url.endsWith('page=1') ? page(1, 100) : page(2, 3)))
    const branches = await client().listRepoBranches({ repo: 'acme/app' })
    assert.equal(branches.length, 103)
    assert.deepEqual([branches[0], branches.at(-1)], [{ branch: 'b1/0', oid: SHA }, { branch: 'b2/2', oid: SHA }])
    assert.deepEqual(pathsOf(calls), ['/branches?per_page=100&page=1', '/branches?per_page=100&page=2'])
  })

  it('stops at maxPages, and refuses a page that is no list, or a branch with no name git would take or no commit', async () => {
    stubGitHub(() => json(page(1, 100)))
    await assert.rejects(client().listRepoBranches({ repo: 'acme/app', maxPages: 2 }), /listRepoBranches: more than 2 pages/u)
    stubGitHub(() => json({ message: 'odd' }))
    await assert.rejects(client().listRepoBranches({ repo: 'acme/app' }), /listRepoBranches: expected an array for page 1/u)
    for (const change of [{ name: undefined }, { name: 'a..b' }, { name: '-x' }, { commit: null }, { commit: { sha: 'main' } }]) {
      stubGitHub(() => json([{ ...page(1, 1)[0], ...change }]))
      await assert.rejects(client().listRepoBranches({ repo: 'acme/app' }), /listRepoBranches: GitHub listed .* in acme\/app, which is no branch name with a commit$/u, JSON.stringify(change))
    }
  })
})

describe('compareCommits', () => {
  const compared = (status, aheadBy, behindBy, { base = SHA, mergeBase = status === 'ahead' || status === 'identical' ? base : SHA2 } = {}) =>
    ({ status, ahead_by: aheadBy, behind_by: behindBy, total_commits: aheadBy, base_commit: { sha: base }, merge_base_commit: { sha: mergeBase }, commits: [], files: [] })
  const compare = (options) => client().compareCommits({ repo: 'acme/app', base: SHA, head: 'main', ...options })

  it('asks GitHub\'s compare of base...head, a commit or a ref each, and tells how head stands to base', async () => {
    const calls = stubGitHub(() => json(compared('ahead', 3, 0)))
    assert.deepEqual(await compare({ head: 'release/1.x' }), { status: 'ahead', aheadBy: 3, behindBy: 0, mergeBase: SHA })
    assert.deepEqual(pathsOf(calls), [`/compare/${SHA}...release%2F1.x?per_page=1`])
    for (const [status, ahead, behind] of [['identical', 0, 0], ['behind', 0, 2], ['diverged', 1, 2]]) {
      stubGitHub(() => json(compared(status, ahead, behind)))
      assert.deepEqual(await compare({ head: SHA2 }), { status, aheadBy: ahead, behindBy: behind, mergeBase: status === 'identical' ? SHA : SHA2 })
    }
  })

  it('takes a commit or a ref name alone, before any request', async () => {
    const calls = forbidRequests()
    for (const base of [undefined, '', 'a..b', 'main^', SHA.slice(0, 7).toUpperCase() + '~1']) {
      await assert.rejects(compare({ base }), /compareCommits: base must be a full commit sha, or a branch or tag name/u, String(base))
    }
    await assert.rejects(compare({ head: undefined }), /compareCommits: head must be/u)
    assert.deepEqual(calls, [])
  })

  it('refuses a status its counts deny, a merge base not the base where head is ahead of it, or another base than the commit asked', async () => {
    for (const body of [
      compared('ahead', 0, 0), compared('identical', 1, 0), compared('behind', 1, 1), compared('diverged', 0, 2), compared('merged', 1, 0), compared('ahead', -1, 0),
      { ...compared('ahead', 1, 0), ahead_by: '1' },
    ]) {
      stubGitHub(() => json(body))
      await assert.rejects(compare(), /compareCommits: GitHub compared acme\/app .* ahead and .* behind$/u, JSON.stringify(body))
    }
    for (const body of [compared('ahead', 1, 0, { mergeBase: SHA2 }), compared('identical', 0, 0, { mergeBase: SHA2 }), compared('ahead', 1, 0, { base: SHA2 }), { ...compared('behind', 0, 1), merge_base_commit: null }]) {
      stubGitHub(() => json(body))
      await assert.rejects(compare(), /compareCommits: GitHub compared acme\/app .* from .*, merge base /u, JSON.stringify(body))
    }
  })
})

describe('listRepoTags', () => {
  const page = (n, count) => Array.from({ length: count }, (_, i) => ({ name: `v${n}.${i}`, commit: { sha: SHA, url: 'https://api.github.com/repos/acme/app/commits/x' }, zipball_url: 'z', tarball_url: 't', node_id: 'n' }))

  it('reads every page, until a short one, each tag with its commit alone', async () => {
    const calls = stubGitHub(({ url }) => json(url.endsWith('page=1') ? page(1, 100) : page(2, 3)))
    const tags = await client().listRepoTags({ repo: 'acme/app' })
    assert.equal(tags.length, 103)
    assert.deepEqual([tags[0], tags.at(-1)], [{ tag: 'v1.0', oid: SHA }, { tag: 'v2.2', oid: SHA }])
    assert.deepEqual(pathsOf(calls), ['/tags?per_page=100&page=1', '/tags?per_page=100&page=2'])
  })

  it('stops at maxPages, and refuses a page that is no list', async () => {
    const calls = stubGitHub(() => json(page(1, 100)))
    await assert.rejects(client().listRepoTags({ repo: 'acme/app', maxPages: 2 }), /listRepoTags: more than 2 pages/u)
    assert.equal(calls.length, 3)
    stubGitHub(() => json({ message: 'odd' }))
    await assert.rejects(client().listRepoTags({ repo: 'acme/app' }), /listRepoTags: expected an array for page 1/u)
  })

  it('refuses a tag listed with no name git would take, or no commit', async () => {
    for (const [change, listed] of [[{ name: undefined }, 'undefined'], [{ name: 'v1..2' }, '"v1..2"'], [{ commit: null }, '"v1.0"'], [{ commit: { sha: 'main' } }, '"v1.0"']]) {
      stubGitHub(() => json([{ ...page(1, 1)[0], ...change }]))
      await assert.rejects(client().listRepoTags({ repo: 'acme/app' }), { message: `listRepoTags: GitHub listed ${listed} in acme/app, which is no tag name with a commit` }, JSON.stringify(change))
    }
  })

  it('lists a tag named `@` or with a leading `-`, as git allows', async () => {
    stubGitHub(() => json([{ ...page(1, 1)[0], name: '@' }, { ...page(1, 1)[0], name: '-v1' }]))
    assert.deepEqual((await client().listRepoTags({ repo: 'acme/app' })).map(({ tag }) => tag), ['@', '-v1'])
  })

  it('reads every page for the repo it was asked for, whatever the options object says later', async () => {
    const options = { repo: 'acme/app' }
    const calls = stubGitHub(({ url }) => {
      options.repo = 'other/thing'
      return json(url.endsWith('page=1') ? page(1, 100) : page(2, 1))
    })
    assert.equal((await client().listRepoTags(options)).length, 101)
    assert.deepEqual(pathsOf(calls), ['/tags?per_page=100&page=1', '/tags?per_page=100&page=2'])
  })

  it('takes a repo and maxPages only, before any request', async () => {
    const calls = forbidRequests()
    await assert.rejects(client().listRepoTags({ repo: 'acme' }), /listRepoTags: repo must be "owner\/name"/u)
    await assert.rejects(client().listRepoTags({ repo: 'acme/app', maxPages: 0 }), /listRepoTags: maxPages must be a positive integer/u)
    await assert.rejects(client().listRepoTags({ repo: 'acme/app', page: 2 }), /listRepoTags: unknown option page/u)
    await assert.rejects(client().listRepoTags(), /listRepoTags: options must be an options object/u)
    assert.deepEqual(calls, [])
  })
})

describe('getRepoFile', () => {
  // git's id for a blob: the sha1 of a header and the bytes.
  const blobSha = (bytes) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
  const read = (path, options) => client().getRepoFile({ repo: 'acme/app', path, ...options })
  const fileAt = (path, text, overrides = {}) => json({ type: 'file', path, size: Buffer.byteLength(text), sha: blobSha(Buffer.from(text)), encoding: 'base64', content: `${Buffer.from(text).toString('base64')}\n`, ...overrides })
  const bigFile = (bytes) => json({ type: 'file', path: 'big.txt', size: bytes.length, sha: blobSha(bytes), encoding: 'none', content: '' })

  it("reads a file's content off GitHub's object for it, each path segment encoded, at a ref", async () => {
    const calls = stubGitHub(({ url }) => fileAt(url.includes('package.json') ? 'dir with space/package.json' : 'a.txt', 'héllo { "name": "app" }'))
    assert.equal(await read('dir with space/package.json', { ref: 'v1.0.0' }), 'héllo { "name": "app" }')
    assert.equal(calls[0].headers.Accept, 'application/vnd.github+json')
    await read('a.txt', { ref: SHA })
    assert.deepEqual(pathsOf(calls), ['/contents/dir%20with%20space/package.json?ref=v1.0.0', `/contents/a.txt?ref=${SHA}`])
  })

  it('reads a file past 1 MB as the blob its object names, which no later push can change', async () => {
    const bytes = Buffer.from('big')
    const calls = stubGitHub(({ headers }) => (headers.Accept === 'application/vnd.github.raw' ? new Response(bytes) : bigFile(bytes)))
    assert.equal(await read('big.txt', { ref: 'main' }), 'big')
    assert.deepEqual(calls.map((call) => [call.url, call.headers.Accept]), [
      [`${API}/contents/big.txt?ref=main`, 'application/vnd.github+json'],
      [`${API}/git/blobs/${blobSha(bytes)}`, 'application/vnd.github.raw'],
    ])
  })

  it('keeps a byte order mark', async () => {
    stubGitHub(() => fileAt('a.csproj', '\uFEFF<Project />'))
    assert.equal(await read('a.csproj'), '\uFEFF<Project />')
  })

  it('refuses a blob that does not hash to what the object named', async () => {
    const bytes = Buffer.from('big')
    for (const served of [Buffer.from('bag'), Buffer.from('bigger'), Buffer.from('[{"type":"dir"}]')]) {
      stubGitHub(({ headers }) => (headers.Accept === 'application/vnd.github.raw' ? new Response(served) : bigFile(bytes)))
      await assert.rejects(read('big.txt'), new RegExp(`getRepoFile: "big.txt" came back as blob ${blobSha(served)}, not ${blobSha(bytes)}`, 'u'))
    }
  })

  it('refuses a directory, a symlink, another path, or content that is not what it says', async () => {
    for (const [answer, error] of [
      [json([{ type: 'file', path: 'dir/a.txt', size: 1 }]), /getRepoFile: acme\/app has no file at "dir"/u],
      [json({ type: 'symlink', path: 'dir', size: 5, target: 'other' }), /getRepoFile: acme\/app has no file at "dir"/u],
      [json({ type: 'submodule', path: 'dir', size: 0 }), /getRepoFile: acme\/app has no file at "dir"/u],
      [fileAt('other', 'x'), /getRepoFile: acme\/app has no file at "dir"/u],
      [fileAt('dir', 'x', { sha: undefined }), /getRepoFile: acme\/app has no file at "dir"/u],
      [fileAt('dir', 'x', { encoding: 'utf-8' }), /getRepoFile: unexpected encoding for "dir"/u],
      [fileAt('dir', 'x', { content: '!!' }), /getRepoFile: unexpected encoding for "dir"/u],
      [fileAt('dir', 'xyz', { size: 2 }), /getRepoFile: "dir" came back as blob/u],
      [fileAt('dir', 'xyz', { sha: blobSha('xyw') }), /getRepoFile: "dir" came back as blob/u],
      [fileAt('dir', 'x', { content: Buffer.from([0xff]).toString('base64'), size: 1, sha: blobSha(Buffer.from([0xff])) }), /Malformed UTF-8/u],
    ]) {
      const calls = stubGitHub(() => answer)
      await assert.rejects(read('dir'), error)
      assert.equal(calls.length, 1)
    }
  })

  it('encodes what URL parsing would otherwise read: a `%2e%2e`, a `#`, a `?`', async () => {
    const calls = stubGitHub(() => fileAt('%2e%2e/a#b?c/(d)', 'x'))
    await read('%2e%2e/a#b?c/(d)', { ref: 'feat/a#b' })
    assert.deepEqual(pathsOf(calls), ['/contents/%252e%252e/a%23b%3Fc/%28d%29?ref=feat%2Fa%23b'])
  })

  it('refuses a path that could step out of the repo, or a bad ref', async () => {
    const calls = forbidRequests()
    for (const path of ['', '../../user', 'a/../../b', './a', 'a/./b', '/a', 'a/', 'a//b', '.', '..', 'a\nb', 42, undefined]) {
      await assert.rejects(read(path), /getRepoFile: path must be a path inside a repository/u, JSON.stringify(path))
    }
    await assert.rejects(read('a', { ref: '../main' }), /getRepoFile: ref must be a branch or tag name/u)
    assert.deepEqual(calls, [])
  })
})

describe('getPullRequest', () => {
  const pr = (fields) => ({ number: 7, title: 'Fix it', state: 'open', merged: false, draft: false, base: { repo: { full_name: 'Acme/App' } }, ...fields })

  it('answers the title and a status, merged over closed over draft over open', async () => {
    const cases = [[{}, 'open'], [{ draft: true }, 'draft'], [{ state: 'closed' }, 'closed'], [{ state: 'closed', merged: true }, 'merged'], [{ state: 'closed', draft: true }, 'closed']]
    for (const [fields, status] of cases) {
      const calls = stubGitHub(() => json(pr(fields)))
      assert.deepEqual(await client().getPullRequest({ repo: 'acme/app', number: 7 }), { title: 'Fix it', status }, JSON.stringify(fields))
      assert.equal(calls[0].url, 'https://api.github.com/repos/acme/app/pulls/7')
      assert.equal(calls[0].redirect, 'manual')
    }
  })

  it('refuses an answer about another pull request or another repo', async () => {
    for (const fields of [{ number: 8 }, { base: { repo: { full_name: 'other/app' } } }, { base: null }]) {
      stubGitHub(() => json(pr(fields)))
      await assert.rejects(client().getPullRequest({ repo: 'acme/app', number: 7 }), /getPullRequest: answered for/u, JSON.stringify(fields))
    }
  })

  it('refuses an answer with no title or no state', async () => {
    for (const fields of [{ title: '' }, { title: '  ' }, { title: 7 }, { state: 'merged' }, { merged: 'yes' }]) {
      stubGitHub(() => json(pr(fields)))
      await assert.rejects(client().getPullRequest({ repo: 'acme/app', number: 7 }), /getPullRequest: acme\/app#7 has no/u, JSON.stringify(fields))
    }
  })

  it('refuses a number that must be a positive integer', async () => {
    const calls = forbidRequests()
    for (const number of [0, -1, 1.5, '7', Number.NaN, Infinity, 2 ** 53, undefined]) {
      await assert.rejects(client().getPullRequest({ repo: 'acme/app', number }), /getPullRequest: number must be a positive integer/u, String(number))
    }
    assert.deepEqual(calls, [])
  })
})

describe('getAdvisory', () => {
  const GHSA = 'GHSA-xvch-5gv4-984h'

  it("answers GitHub's advisory, when it is the one asked for", async () => {
    const body = { ghsa_id: GHSA, cve_id: 'CVE-2021-44906', summary: 'Prototype Pollution in minimist' }
    const calls = stubGitHub(() => json(body))
    assert.deepEqual(await client().getAdvisory({ ghsa: GHSA }), body)
    assert.deepEqual(calls.map(({ url }) => url), [`https://api.github.com/advisories/${GHSA}`])
    stubGitHub(() => json({ ...body, ghsa_id: 'GHSA-vh95-rmgr-6w4m' }))
    await assert.rejects(client().getAdvisory({ ghsa: GHSA }), /getAdvisory: answered for "GHSA-vh95-rmgr-6w4m", not GHSA-xvch-5gv4-984h/u)
  })

  it("reads the repository's copy first, and the global one when the repository fails", async () => {
    const repoCopy = { ghsa_id: GHSA, state: 'published', summary: 'Prototype Pollution in minimist (updated)' }
    const globalCopy = { ghsa_id: GHSA, type: 'reviewed', summary: 'Prototype Pollution in minimist' }
    const REPO_URL = `https://api.github.com/repos/minimistjs/minimist/security-advisories/${GHSA}`
    const GLOBAL_URL = `https://api.github.com/advisories/${GHSA}`
    let calls = stubGitHub(({ url }) => json(url === REPO_URL ? repoCopy : globalCopy))
    assert.deepEqual(await client().getAdvisory({ ghsa: GHSA, repo: 'minimistjs/minimist' }), repoCopy)
    assert.deepEqual(calls.map(({ url }) => url), [REPO_URL])
    for (const failed of [json({ message: 'Not Found' }, 404), json({ message: 'Repository access blocked' }, 451), new Response('', { status: 301, headers: { location: 'https://api.github.com/repositories/1' } })]) {
      calls = stubGitHub(({ url }) => (url === REPO_URL ? failed : json(globalCopy)))
      assert.deepEqual(await client().getAdvisory({ ghsa: GHSA, repo: 'minimistjs/minimist' }), globalCopy)
      assert.deepEqual(calls.map(({ url }) => url), [REPO_URL, GLOBAL_URL])
    }
  })

  it('throws, rather than answer the global copy, when the repository fails without being gone', async () => {
    for (const status of [403, 429, 500, 503]) {
      const calls = stubGitHub(({ url }) => (url.includes('/repos/') ? json({ message: 'x' }, status) : json({ ghsa_id: GHSA })))
      await assert.rejects(client().getAdvisory({ ghsa: GHSA, repo: 'minimistjs/minimist' }), { name: 'HttpError', status }, String(status))
      assert.equal(calls.length, 1)
    }
  })

  it("refuses a repository copy that is not published, or not the one asked for, rather than falling back", async () => {
    const calls = stubGitHub(({ url }) => json(url.includes('/repos/') ? { ghsa_id: GHSA, state: 'draft' } : { ghsa_id: GHSA }))
    await assert.rejects(client().getAdvisory({ ghsa: GHSA, repo: 'minimistjs/minimist' }), /getAdvisory: GHSA-xvch-5gv4-984h is "draft", not published/u)
    stubGitHub(() => json({ ghsa_id: 'GHSA-vh95-rmgr-6w4m', state: 'published' }))
    await assert.rejects(client().getAdvisory({ ghsa: GHSA, repo: 'minimistjs/minimist' }), /getAdvisory: answered for "GHSA-vh95-rmgr-6w4m"/u)
    assert.equal(calls.length, 1)
    await assert.rejects(client().getAdvisory({ ghsa: GHSA, repo: 'minimist' }), /getAdvisory: repo must be "owner\/name"/u)
  })

  it('refuses what is not a GHSA id, before any request', async () => {
    const calls = forbidRequests()
    for (const ghsa of ['CVE-2021-44906', 'GHSA-xvch-5gv4', 'ghsa-xvch-5gv4-984h', 'GHSA-XVCH-5GV4-984H', 'GHSA-xvch-5gv4-984i', `${GHSA}/x`, `../${GHSA}`, undefined]) {
      await assert.rejects(client().getAdvisory({ ghsa }), /getAdvisory: ghsa must be a GHSA id/u, String(ghsa))
    }
    assert.deepEqual(calls, [])
  })
})

describe('listRepoAdvisories', () => {
  const LIST = 'https://api.github.com/repos/acme/app/security-advisories?state=published&per_page=100'
  const page = (n, count) => Array.from({ length: count }, (_, i) => ({ ghsa_id: `GHSA-${n}`, i }))
  // GitHub's links name the repository by its id, and other parameters
  // besides the cursor.
  const linked = (body, next) => json(body, 200, { link: `<https://api.github.com/repositories/1/security-advisories?per_page=100&state=published&before=x&after=${next}>; rel="next", <https://api.github.com/repositories/1/security-advisories?per_page=100&state=published&after=Zmlyc3Q>; rel="first"` })

  it("reads every page, each by the cursor in the one before's Link header, asked of this repository's list", async () => {
    const calls = stubGitHub(({ url }) => {
      if (url === LIST) return linked(page(1, 100), 'Y3Vyc29yOjE%3D')
      if (url === `${LIST}&after=Y3Vyc29yOjE%3D`) return linked(page(2, 100), 'Y3Vyc29yOjI%3D')
      return json(page(3, 2))
    })
    const list = await client().listRepoAdvisories({ repo: 'acme/app' })
    assert.equal(list.length, 202)
    assert.deepEqual([list[0], list.at(-1)], [{ ghsa_id: 'GHSA-1', i: 0 }, { ghsa_id: 'GHSA-3', i: 1 }])
    assert.deepEqual(calls.map(({ url }) => url), [LIST, `${LIST}&after=Y3Vyc29yOjE%3D`, `${LIST}&after=Y3Vyc29yOjI%3D`])
  })

  it('reads one page when there is no next link, however full', async () => {
    const calls = stubGitHub(() => json(page(1, 100)))
    assert.equal((await client().listRepoAdvisories({ repo: 'acme/app' })).length, 100)
    assert.equal(calls.length, 1)
  })

  it('refuses a next link with no cursor, a page that is no list, and more than 100 pages', async () => {
    stubGitHub(() => json([], 200, { link: '<https://api.github.com/repositories/1/security-advisories?page=2>; rel="next"' }))
    await assert.rejects(client().listRepoAdvisories({ repo: 'acme/app' }), /listRepoAdvisories: page 1 links the next with no cursor/u)
    stubGitHub(() => json({ message: 'odd' }))
    await assert.rejects(client().listRepoAdvisories({ repo: 'acme/app' }), /listRepoAdvisories: expected an array for page 1/u)
    const calls = stubGitHub(() => linked([], 'more'))
    await assert.rejects(client().listRepoAdvisories({ repo: 'acme/app' }), /listRepoAdvisories: more than 100 pages/u)
    assert.equal(calls.length, 100)
  })
})

describe('getCollaboratorPermission', () => {
  it("answers GitHub's permission record", async () => {
    const body = { permission: 'write', role_name: 'maintain', user: { login: 'Octocat', id: 1 } }
    const calls = stubGitHub(() => json(body))
    assert.deepEqual(await client().getCollaboratorPermission({ repo: 'acme/app', username: 'octocat' }), body)
    assert.equal(calls[0].url, 'https://api.github.com/repos/acme/app/collaborators/octocat/permission')
  })

  it('refuses an answer about another user, and a username that must be a login', async () => {
    stubGitHub(() => json({ permission: 'admin', user: { login: 'someone-else', id: 2 } }))
    await assert.rejects(client().getCollaboratorPermission({ repo: 'acme/app', username: 'octocat' }), /answered for "someone-else", not octocat/u)
    const calls = forbidRequests()
    for (const username of ['', '../admin', 'a/b', 'octo cat', '-octo', 'x'.repeat(40), undefined]) {
      await assert.rejects(client().getCollaboratorPermission({ repo: 'acme/app', username }), /username must be a GitHub login/u, String(username))
    }
    assert.deepEqual(calls, [])
  })
})

describe('listUserRepos', () => {
  it('reads every page, until a short one', async () => {
    const page = (n, count) => Array.from({ length: count }, (_, i) => ({ full_name: `u/r${n}-${i}` }))
    const calls = stubGitHub(({ url }) => json(url.includes('page=1&') ? page(1, 100) : page(2, 3)))
    const repos = await client().listUserRepos()
    assert.equal(repos.length, 103)
    assert.deepEqual(calls.map(({ url }) => url), [
      'https://api.github.com/user/repos?per_page=100&page=1&sort=full_name',
      'https://api.github.com/user/repos?per_page=100&page=2&sort=full_name',
    ])
  })

  it('stops at 100 pages rather than read on without end', async () => {
    const calls = stubGitHub(() => json(Array.from({ length: 100 }, () => ({}))))
    await assert.rejects(client().listUserRepos(), /listUserRepos: more than 100 pages/u)
    assert.equal(calls.length, 101)
  })

  it('stops at maxPages when given one, and refuses one that is not a positive integer', async () => {
    const calls = stubGitHub(() => json(Array.from({ length: 100 }, () => ({}))))
    await assert.rejects(client().listUserRepos({ maxPages: 2 }), /listUserRepos: more than 2 pages/u)
    assert.equal(calls.length, 3)
    for (const maxPages of [0, -1, 1.5, '2', null]) {
      await assert.rejects(client().listUserRepos({ maxPages }), /listUserRepos: maxPages must be a positive integer/u, String(maxPages))
    }
    await assert.rejects(client().listUserRepos(null), /listUserRepos: options must be an options object/u)
    assert.equal(calls.length, 3)
  })

  it('answers a list of exactly maxPages full pages, once the next page comes back empty', async () => {
    const full = Array.from({ length: 100 }, () => ({}))
    const calls = stubGitHub(({ url }) => json(url.includes('page=3&') ? [] : full))
    assert.equal((await client().listUserRepos({ maxPages: 2 })).length, 200)
    assert.equal(calls.length, 3)
  })

  it('refuses a page that must be a list', async () => {
    stubGitHub(() => json({ message: 'odd' }))
    await assert.rejects(client().listUserRepos(), /listUserRepos: expected an array for page 1/u)
  })
})
