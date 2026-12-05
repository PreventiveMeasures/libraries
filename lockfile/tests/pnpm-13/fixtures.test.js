import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { brotliDecompressSync } from 'node:zlib'
import { parsePnpmLockfile } from '../../pnpm.js'

// Real lockfiles of 13.0, `lockfile`, each beside `read`, what pnpm read it
// as; see scripts/record-pnpm-13.js.
const FIXTURES = JSON.parse(brotliDecompressSync(readFileSync(new URL('fixtures.json.br', import.meta.url))).toString('utf8'))

const plain = (value) => structuredClone(value)

describe('a lockfile of 13.0 reads to what pnpm reads it as', () => {
  for (const [name, { lockfile, read }] of Object.entries(FIXTURES)) {
    it(name, async () => {
      const ours = plain((await parsePnpmLockfile(lockfile)).lockfile)
      const theirs = plain((await parsePnpmLockfile(read, { current: true })).lockfile)
      assert.equal(ours.lockfileVersion, '13.0')
      // A lockfile of 13.0 keeps no deprecation, which pnpm read anew where
      // it resolved before.
      for (const pkg of Object.values(theirs.packages)) pkg.deprecated = undefined
      assert.deepEqual(ours, theirs)
    })
  }

  it('leads with the env document in v9, where there is one', async () => {
    const { env, lockfile } = await parsePnpmLockfile(FIXTURES['pnpm-13-env'].lockfile)
    assert.equal(env.lockfileVersion, '9.0')
    assert.deepEqual(Object.keys(env.importers['.'].packageManagerDependencies), ['pnpm'])
    assert.equal(lockfile.lockfileVersion, '13.0')
  })

  it('of a directory\'s declarations, checksums and publish times', async () => {
    const hooks = (await parsePnpmLockfile(FIXTURES['pnpm-13-hooks'].lockfile)).lockfile
    const lock = (await parsePnpmLockfile(FIXTURES['pnpm-13'].lockfile)).lockfile
    assert.ok(hooks.packageExtensionsChecksum && hooks.pnpmfileChecksum && Object.keys(hooks.time).length > 0 && lock.packages['local-dir@file:local-dir'].specifiers)
  })
})
