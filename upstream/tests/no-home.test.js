import assert from 'node:assert/strict'
import { it } from 'node:test'

import { getCrate } from '../cargo.js'
import { getPodspec } from '../cocoapods.js'
import { getTarball, setCacheDir } from '../npm.js'
import { serve } from './fetch-stub.js'
import { BYTES, ownDir, plant, sha1, sha256 } from './files.js'
import { DIST } from './npm-stub.js'

setCacheDir(false)
const DIR = ownDir('no-home')

it('reads no other tool\'s cache in the working directory where no home is known', { skip: process.platform === 'win32' }, async () => {
  for (const name of ['npm_config_cache', 'NPM_CONFIG_CACHE', 'CARGO_HOME', 'CP_HOME_DIR', 'CP_REPOS_DIR']) delete process.env[name]
  process.env.HOME = ''
  const tarball = () => getTarball('pkg', '1.0.0', DIST)
  for (const [path, get] of [
    ['.npm/pkg/1.0.0/package.tgz', tarball],
    ['.audit/cache/tgz/pkg-1.0.0.tgz', tarball],
    ['.cargo/registry/cache/crates/crate-1.0.0.crate', () => getCrate('crate', '1.0.0', sha256(BYTES))],
    ['.cocoapods/repos/trunk/Specs/d/a/2/Alamofire/5.8.1/Alamofire.podspec.json', () => getPodspec('Alamofire', '5.8.1', sha1(BYTES))],
  ]) {
    await plant(`${DIR}/${path}`, BYTES)
    process.chdir(DIR)
    const calls = serve(() => new Response(BYTES))
    assert.deepEqual(await get(), BYTES)
    assert.equal(calls.length, 1, path)
  }
})
