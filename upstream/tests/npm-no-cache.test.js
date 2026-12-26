import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { getTarball, readPackageRepoCache, resolvePackageRepos, setCacheDir, writePackageRepoCache } from '../npm.js'
import { forbidRequests, serve } from './fetch-stub.js'
import { BYTES } from './files.js'
import { DOC, TGZ, stubRegistry } from './npm-stub.js'

// A file of its own, because the cache directory is process-wide and
// this is what a process that never calls setCacheDir gets: no cache to
// write, rather than one somewhere nobody chose, and none to read but ours
// for tarballs (cache-dir.test.js).

// And other tools' caches with nothing in them, as getTarball reads those
// first: a home directory and an npm cache that do not exist.
process.env.HOME = join(tmpdir(), `upstream-npm-no-cache-test-${process.pid}`)
process.env.npm_config_cache = join(process.env.HOME, '.npm')
delete process.env.NPM_CONFIG_CACHE

describe('without setCacheDir', () => {
  it('reads nothing and writes nothing', async () => {
    assert.equal(await writePackageRepoCache('lodash', 'lodash/lodash'), false)
    assert.equal(await readPackageRepoCache('lodash'), null)
  })

  it('asks the registry every time', async () => {
    const calls = serve(() => Response.json({ name: 'lodash', repository: 'lodash/lodash' }))
    const names = new Set(['lodash'])
    assert.deepEqual([...await resolvePackageRepos(names)], [['lodash', { github: 'lodash/lodash' }]])
    assert.deepEqual([...await resolvePackageRepos(names)], [['lodash', { github: 'lodash/lodash' }]])
    assert.deepEqual(calls, ['https://registry.npmjs.org/lodash/latest', 'https://registry.npmjs.org/lodash/latest'])
  })

  it('answers nothing under cachedOnly', async () => {
    const calls = forbidRequests()
    assert.deepEqual([...await resolvePackageRepos(new Set(['lodash']), { cachedOnly: true })], [])
    assert.deepEqual(calls, [])
  })

  it('fetches a tarball every time, still checked', async () => {
    const calls = stubRegistry()
    assert.deepEqual(await getTarball('pkg', '1.0.0'), BYTES)
    assert.deepEqual(await getTarball('pkg', '1.0.0'), BYTES)
    assert.deepEqual(calls, [DOC, TGZ, DOC, TGZ])
  })

  it('refuses a directory that is not one, and stays without a cache', async () => {
    assert.throws(() => setCacheDir(''), /setCacheDir: dir must be a directory path/u)
    assert.equal(await writePackageRepoCache('lodash', 'lodash/lodash'), false)
  })
})
