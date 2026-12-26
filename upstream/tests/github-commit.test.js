import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { createClient } from '../github.js'
import { forbidRequests, serve } from './fetch-stub.js'
import { commit, commitOf, packOf, pkt, uploadPackAnswer } from './git-pack.js'

const TREE = '4b825dc642cb6eb9a060e54bf8d69288fbe4904d'
const COMMIT = commitOf(TREE)
const UPLOAD_PACK = 'https://github.com/acme/app.git/git-upload-pack'

const getTree = (options) => createClient({ token: null }).getCommitTree({ repo: 'acme/app', sha: COMMIT.id, ...options })

// github.com's git-upload-pack for acme/app, answering with `answer`.
function stub(answer) {
  const calls = []
  serve((url, init) => {
    calls.push({ url, ...init })
    return url === UPLOAD_PACK ? new Response(answer) : new Response('Not Found', { status: 404 })
  })
  return calls
}

describe('getCommitTree', () => {
  it("reads the tree off the commit's own object, fetched as git fetches it and held to its id", async () => {
    const calls = stub(uploadPackAnswer(packOf(COMMIT), { sha: COMMIT.id, piece: 7 }))
    assert.equal(await getTree(), TREE)
    assert.equal(calls.length, 1)
    const [{ url, method, redirect, headers, body }] = calls
    assert.deepEqual([url, method, redirect], [UPLOAD_PACK, 'POST', 'manual'])
    assert.deepEqual(headers, { 'User-Agent': '@preventive/upstream', 'Git-Protocol': 'version=2', 'Content-Type': 'application/x-git-upload-pack-request', Accept: 'application/x-git-upload-pack-result' })
    assert.equal(Buffer.from(body).toString(), `${pkt('command=fetch\n')}${pkt('object-format=sha1\n')}0001${pkt(`want ${COMMIT.id}\n`)}${pkt('deepen 1\n')}${pkt('filter tree:0\n')}${pkt('no-progress\n')}${pkt('done\n')}0000`)
  })

  it('sends the token as git sends one, by Basic', async () => {
    const calls = stub(uploadPackAnswer(packOf(COMMIT)))
    await createClient({ token: 't0ken' }).getCommitTree({ repo: 'acme/app', sha: COMMIT.id })
    assert.equal(calls[0].headers.Authorization, `Basic ${Buffer.from('x-access-token:t0ken').toString('base64')}`)
  })

  it('finds the commit among other objects, and none but it', async () => {
    const other = commitOf(TREE, 'other\n')
    stub(uploadPackAnswer(packOf({ type: 'blob', data: Buffer.from('x') }, other, COMMIT)))
    assert.equal(await getTree(), TREE)
    stub(uploadPackAnswer(packOf(other)))
    await assert.rejects(getTree(), new RegExp(`getCommitTree: GitHub's packfile holds no commit ${COMMIT.id}`, 'u'))
  })

  it('refuses an answer but a sound pack of the commit', async () => {
    const broken = packOf(COMMIT)
    broken[broken.length - 1] ^= 1
    for (const [answer, message] of [
      [pkt('ERR not our ref\n'), /GitHub refused the fetch: not our ref/u],
      [`${pkt('packfile\n')}${pkt('\u0003fatal: no\n')}0000`, /GitHub refused the fetch: fatal: no/u],
      [`${pkt('shallow-info\n')}0000`, /GitHub answered with no packfile/u],
      [uploadPackAnswer(broken), /GitHub's packfile does not match its trailer/u],
      [uploadPackAnswer(Buffer.from('not a pack at all, not at all')), /GitHub's packfile is no packfile/u],
      ['<html>', /GitHub's answer is not git's packet lines/u],
      [uploadPackAnswer(packOf(commit('author x\n'))), /holds no commit/u],
    ]) {
      stub(answer)
      await assert.rejects(getTree(), message, String(message))
    }
    const treeless = commit('parent 0000000000000000000000000000000000000000\n\nx\n')
    stub(uploadPackAnswer(packOf(treeless)))
    await assert.rejects(getTree({ sha: treeless.id }), /names no tree first, as git writes one/u)
  })

  it("throws GitHub's redirect for a repository renamed, rather than follow it", async () => {
    serve(() => new Response('', { status: 301, headers: { location: 'https://github.com/acme/moved.git/git-upload-pack' } }))
    await assert.rejects(getTree(), { name: 'HttpError', status: 301 })
  })

  it('refuses a sha256 or a bad repo before any request', async () => {
    const calls = forbidRequests()
    for (const options of [{ sha: 'a'.repeat(64) }, { sha: COMMIT.id.toUpperCase() }, { sha: undefined }, { repo: 'acme' }]) {
      await assert.rejects(getTree(options), /getCommitTree: (?:repo|sha) must be/u, JSON.stringify(options))
    }
    assert.deepEqual(calls, [])
  })
})
