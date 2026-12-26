import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, it } from 'node:test'

import { advisories } from '../advisories.js'
import { getGitHub, getMeta, getTarball, resolvePackageRepos, verifyDist } from '../npm.js'
import { withNpmToken } from '../src/npm/registry.js'
import { serve } from './fetch-stub.js'
import { BYTES, sri } from './files.js'
import { DOC, TGZ, tarballUrl } from './npm-stub.js'

// No cache here, so every answer is the stub's.
process.env.HOME = join(tmpdir(), `upstream-npm-token-test-${process.pid}`)
process.env.npm_config_cache = join(process.env.HOME, '.npm')
delete process.env.NPM_CONFIG_CACHE

const TOKEN = 'npm_TestToken0123456789'
const BEARER = `Bearer ${TOKEN}`

// @acme/private@1.0.0: its version document, its latest one's, and its dist.
const PRIVATE_DOC = 'https://registry.npmjs.org/@acme/private/1.0.0'
const LATEST = 'https://registry.npmjs.org/@acme/private/latest'
const PRIVATE = { tarball: 'https://registry.npmjs.org/@acme/private/-/private-1.0.0.tgz', integrity: sri(BYTES) }

function unsetTokens() {
  for (const name of Object.keys(process.env)) if (name.toUpperCase().includes('NPM_TOKEN')) delete process.env[name]
}

beforeEach(() => {
  unsetTokens()
  process.env.NPM_TOKEN = TOKEN
})

// Scoped packages answer only with the token. `calls` is every URL asked
// for, with what authorized it.
function stubRegistry() {
  const calls = []
  serve((url, init) => {
    const auth = init?.headers?.Authorization
    calls.push([url, auth])
    const [, name, rest] = /^https:\/\/registry\.npmjs\.org\/((?:@[^/]+\/)?[^/]+)\/(.*)$/u.exec(url) ?? []
    if (name?.startsWith('@') && auth !== BEARER) return Response.json({ error: 'Not found' }, { status: 404 })
    if (rest === '1.0.0') return Response.json({ name, version: '1.0.0', dist: { tarball: tarballUrl(name, '1.0.0'), integrity: sri(BYTES) } })
    if (rest === 'latest') return Response.json({ name, version: '1.0.0', repository: 'github:acme/app' })
    if (url === tarballUrl(name, '1.0.0')) return new Response(BYTES)
    return Response.json({ error: 'Not found' }, { status: 404 })
  })
  return calls
}

// What authorizes a request for a package's URL, its latest version's by default.
const authFor = (name, url = `https://registry.npmjs.org/${name}/latest`, options = {}) => withNpmToken(name, url, options).headers?.Authorization

describe('NPM_TOKEN', () => {
  it("goes with a scoped package's version document and tarball", async () => {
    const calls = stubRegistry()
    assert.deepEqual(await getTarball('@acme/private', '1.0.0'), BYTES)
    assert.deepEqual(await getTarball('@acme/private', '1.0.0', PRIVATE), BYTES)
    assert.deepEqual((await getMeta('@acme/private', '1.0.0')).dist, PRIVATE)
    await verifyDist('@acme/private', '1.0.0', PRIVATE)
    assert.deepEqual(calls, [[PRIVATE_DOC, BEARER], [PRIVATE.tarball, BEARER], [PRIVATE.tarball, BEARER], [PRIVATE_DOC, BEARER], [PRIVATE_DOC, BEARER]])
  })

  it("goes with a scoped package's `latest`, for its repo", async () => {
    const calls = stubRegistry()
    assert.equal((await getGitHub('@acme/private')).github, 'acme/app')
    const repos = await resolvePackageRepos(['@acme/private', 'lodash'])
    assert.deepEqual([...repos.keys()], ['@acme/private', 'lodash'])
    assert.deepEqual(calls.toSorted(), [
      [LATEST, BEARER],
      [LATEST, BEARER],
      ['https://registry.npmjs.org/lodash/latest', undefined],
    ])
  })

  it('never goes with an unscoped name', async () => {
    const calls = stubRegistry()
    assert.deepEqual(await getTarball('pkg', '1.0.0'), BYTES)
    assert.equal((await getGitHub('lodash')).github, 'acme/app')
    assert.deepEqual(calls, [[DOC, undefined], [TGZ, undefined], ['https://registry.npmjs.org/lodash/latest', undefined]])
  })

  it('is not sent where it is unset or empty', async () => {
    for (const token of [undefined, '']) {
      if (token === undefined) delete process.env.NPM_TOKEN
      else process.env.NPM_TOKEN = token
      const calls = stubRegistry()
      await assert.rejects(getTarball('@acme/private', '1.0.0'), { name: 'HttpError', status: 404 })
      assert.deepEqual(calls, [[PRIVATE_DOC, undefined]])
    }
  })

  it('never goes with the bulk advisories request, which names many packages', async () => {
    const calls = []
    serve((url, init) => {
      calls.push([url, init?.headers?.Authorization])
      return Response.json({})
    })
    assert.deepEqual(await advisories([{ ecosystem: 'npm', name: '@acme/private', versions: ['1.0.0'] }]), [])
    assert.deepEqual(calls, [['https://registry.npmjs.org/-/npm/v1/security/advisories/bulk', undefined]])
  })

  it('never goes with the check, for osv, that the registry serves a name to anyone', async () => {
    const calls = []
    serve((url, { method = 'GET', headers } = {}) => {
      calls.push([method, url, headers?.Authorization])
      if (url.endsWith('/latest')) return Response.json('Not Found', { status: 404 })
      if (method === 'HEAD') return new Response(null, { status: 404 })
      return Response.json({})
    })
    assert.deepEqual(await advisories([{ ecosystem: 'npm', name: '@acme/private', versions: ['1.0.0'] }], { osv: true }), [])
    assert.deepEqual(calls.toSorted(), [
      ['GET', LATEST, undefined],
      ['HEAD', 'https://registry.npmjs.org/@acme/private', undefined],
      ['POST', 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk', undefined],
    ], 'its latest version, then the package\'s document, neither with a token; and OSV never asked')
  })

  it("is only ever for a GET of that name's own URLs on the registry", () => {
    assert.equal(authFor('@acme/private', LATEST), BEARER)
    assert.equal(authFor('@acme/private', 'https://registry.npmjs.org/@acme/private'), BEARER, 'the whole package\'s document, as getPublishTimes reads it')
    assert.equal(authFor('@acme/private', PRIVATE.tarball, { method: 'GET', as: 'bytes' }), BEARER)
    assert.equal(authFor('pkg', 'https://registry.npmjs.org/pkg/latest'), undefined)
    let reads = 0
    const shifty = { get method() { return reads++ === 0 ? 'GET' : 'POST' } }
    assert.equal(withNpmToken('@acme/private', LATEST, shifty).method, 'GET')
    for (const [name, url, options] of [
      ['@acme/private', LATEST, { method: 'POST' }],
      ['@acme/private', 'https://registry.npmjs.org/@acme/other/latest'],
      ['@acme/private', 'https://registry.npmjs.org/@acme/private-other/latest'],
      ['@acme/private', 'https://registry.npmjs.org/@acme/privat'],
      ['@acme/private', 'https://registry.npmjs.org/@acme/private-other'],
      ['@acme/private', 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk'],
      ['@acme/private', 'https://evil.example/@acme/private/latest'],
      ['@acme/private', 'https://registry.npmjs.org/@acme/private/../other/latest'],
      ['@acme/private', 'https://registry.npmjs.org/@acme/private/%2e%2e/%2E%2E/@acme/other/latest'],
      ['@acme/private', 'https://registry.npmjs.org/@acme/private/./latest'],
      ['@acme/private', 'https://registry.npmjs.org/@acme/private/..\\..\\@acme/other/latest'],
      ['pkg', 'https://registry.npmjs.org/other/latest'],
    ]) {
      assert.throws(() => withNpmToken(name, url, options), (err) => /Unexpected request for /u.test(err.message) && !err.message.includes(TOKEN), `${options?.method ?? 'GET'} ${url}`)
    }
  })

  it('is PREVENTIVE_MEASURES_NPM_TOKEN, else STASIS_NPM_TOKEN, else NPM_TOKEN, the first set and not empty', () => {
    for (const [env, token] of [
      [{ PREVENTIVE_MEASURES_NPM_TOKEN: 'npm_A', STASIS_NPM_TOKEN: 'npm_B', NPM_TOKEN: 'npm_C' }, 'npm_A'],
      [{ STASIS_NPM_TOKEN: 'npm_B', NPM_TOKEN: 'npm_C' }, 'npm_B'],
      [{ PREVENTIVE_MEASURES_NPM_TOKEN: '', STASIS_NPM_TOKEN: 'npm_B', NPM_TOKEN: 'npm_C' }, 'npm_B'],
      [{ PREVENTIVE_MEASURES_NPM_TOKEN: '', STASIS_NPM_TOKEN: '', NPM_TOKEN: 'npm_C' }, 'npm_C'],
      [{ PREVENTIVE_MEASURES_NPM_TOKEN: 'npm_A' }, 'npm_A'],
      [{ PREVENTIVE_MEASURES_NPM_TOKEN: '', STASIS_NPM_TOKEN: '', NPM_TOKEN: '' }, undefined],
    ]) {
      unsetTokens()
      Object.assign(process.env, env)
      assert.equal(authFor('@acme/private'), token && `Bearer ${token}`, JSON.stringify(env))
    }
  })

  it("is the scope's own where it is set, before any other", async () => {
    Object.assign(process.env, { ACME_NPM_TOKEN: 'npm_S', PREVENTIVE_MEASURES_NPM_TOKEN: 'npm_A', NPM_TOKEN: 'npm_C' })
    assert.equal(authFor('@acme/x'), 'Bearer npm_S')
    assert.equal(authFor('@other/x'), 'Bearer npm_A')
    assert.equal(authFor('@acme-corp/x'), 'Bearer npm_A', 'not @acme')
    assert.equal(authFor('acme'), undefined, 'not for an unscoped name')
    process.env.ACME_NPM_TOKEN = ''
    assert.equal(authFor('@acme/x'), 'Bearer npm_A', 'not when empty')
    process.env.ACME_CORP_NPM_TOKEN = 'npm_D'
    assert.equal(authFor('@acme-corp/x'), 'Bearer npm_D')
    assert.equal(authFor('@acme.corp/x'), 'Bearer npm_D', '. and - read as _')

    process.env.ACME_NPM_TOKEN = TOKEN
    process.env.NPM_TOKEN = 'npm_C'
    const calls = stubRegistry()
    assert.deepEqual(await getTarball('@acme/private', '1.0.0'), BYTES)
    assert.equal((await getGitHub('@acme/private')).github, 'acme/app')
    assert.deepEqual(calls, [[PRIVATE_DOC, BEARER], [PRIVATE.tarball, BEARER], [LATEST, BEARER]])
  })

  it('is NPM_TOKEN_<scope> where <scope>_NPM_TOKEN is unset or empty', () => {
    Object.assign(process.env, { NPM_TOKEN_ACME: 'npm_T', PREVENTIVE_MEASURES_NPM_TOKEN: 'npm_A', NPM_TOKEN: 'npm_C' })
    assert.equal(authFor('@acme/x'), 'Bearer npm_T')
    assert.equal(authFor('@other/x'), 'Bearer npm_A')
    assert.equal(authFor('acme'), undefined, 'not for an unscoped name')
    process.env.ACME_NPM_TOKEN = ''
    assert.equal(authFor('@acme/x'), 'Bearer npm_T', 'past an empty ACME_NPM_TOKEN')
    process.env.ACME_NPM_TOKEN = 'npm_S'
    assert.equal(authFor('@acme/x'), 'Bearer npm_S', 'second to ACME_NPM_TOKEN')
    delete process.env.ACME_NPM_TOKEN
    process.env.NPM_TOKEN_ACME = ''
    assert.equal(authFor('@acme/x'), 'Bearer npm_A', 'not when empty')
    process.env.NPM_TOKEN_ACME_CORP = 'npm_D'
    assert.equal(authFor('@acme-corp/x'), 'Bearer npm_D')
    assert.equal(authFor('@acme.corp/x'), 'Bearer npm_D', '. and - read as _')
  })

  it("is never STASIS_NPM_TOKEN as @stasis's own, which is stasis's for every scope", () => {
    Object.assign(process.env, { PREVENTIVE_MEASURES_NPM_TOKEN: 'npm_A', STASIS_NPM_TOKEN: 'npm_B', NPM_TOKEN: 'npm_C' })
    assert.equal(authFor('@stasis/x'), 'Bearer npm_A')
    delete process.env.PREVENTIVE_MEASURES_NPM_TOKEN
    assert.equal(authFor('@stasis/x'), 'Bearer npm_B')
    assert.equal(authFor('@other/x'), 'Bearer npm_B')
    process.env.NPM_TOKEN_STASIS = 'npm_E'
    assert.equal(authFor('@stasis/x'), 'Bearer npm_E', "NPM_TOKEN_STASIS is @stasis's own")
    assert.equal(authFor('@other/x'), 'Bearer npm_B')
  })

  it("is never PREVENTIVE_MEASURES_NPM_TOKEN as @preventive-measures's own, which is for every scope", () => {
    Object.assign(process.env, { PREVENTIVE_MEASURES_NPM_TOKEN: 'npm_A', NPM_TOKEN_PREVENTIVE_MEASURES: 'npm_E', NPM_TOKEN: 'npm_C' })
    assert.equal(authFor('@preventive-measures/x'), 'Bearer npm_E', 'NPM_TOKEN_PREVENTIVE_MEASURES before it')
    assert.equal(authFor('@preventive.measures/x'), 'Bearer npm_E')
    assert.equal(authFor('@other/x'), 'Bearer npm_A')
    delete process.env.NPM_TOKEN_PREVENTIVE_MEASURES
    assert.equal(authFor('@preventive-measures/x'), 'Bearer npm_A')
    process.env.PREVENTIVE_NPM_TOKEN = 'npm_P'
    assert.equal(authFor('@preventive/x'), 'Bearer npm_P', "@preventive's own")
  })

  it('stays out of an error', async () => {
    serve(() => new Response('Unauthorized', { status: 401 }))
    await assert.rejects(getTarball('@acme/private', '1.0.0'), (err) => err.status === 401 && !err.message.includes(TOKEN))
    process.env.NPM_TOKEN = `${TOKEN}\r\nX-Injected: 1`
    await assert.rejects(getTarball('@acme/private', '1.0.0'), (err) => /Unexpected header/u.test(err.message) && !err.message.includes(TOKEN))
  })
})
