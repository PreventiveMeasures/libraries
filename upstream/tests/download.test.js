import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { setCacheDir } from '../src/cache.js'
import { verifiedDownload } from '../src/download.js'
import { serve } from './fetch-stub.js'
import { BYTES, ownDir, plant, sha256 } from './files.js'

const CACHE_DIR = ownDir('download')
setCacheDir(CACHE_DIR)
const LOCAL = join(CACHE_DIR, 'local.tgz')
const SUM = sha256(BYTES)

describe('verifiedDownload', () => {
  it('reads nothing, off disk or the network, without a hash to hold it to', async () => {
    await plant(LOCAL, BYTES)
    await plant(join(CACHE_DIR, 'npm', 'tarballs', 'pkg@1.0.0.tgz'), BYTES)
    const calls = serve(() => new Response(BYTES))
    for (const [algorithm, expected] of [['sha256', undefined], ['sha256', ''], ['sha256', null], ['md5', SUM], [undefined, SUM], ['toString', SUM], ['__proto__', SUM]]) {
      const options = { method: 'm', dir: 'npm/tarballs', what: 'pkg@1.0.0', ext: 'tgz', algorithm, expected, local: [LOCAL], locate: () => 'https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz' }
      await assert.rejects(verifiedDownload(options), /m: nothing to check pkg@1\.0\.0 against/u, `${algorithm} ${expected}`)
    }
    assert.deepEqual(calls, [])
  })
})
