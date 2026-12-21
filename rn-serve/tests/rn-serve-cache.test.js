import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { writeTree } from './fixtures.js'
import { envOf, fetchRaw, linked, run, serve, until } from './rn-serve-app.js'

describe('rn-serve, its cache of each file as it loads', () => {
  const config = (comment) => [
    `// ${comment}`,
    "const { appendFileSync } = require('node:fs')",
    "const { basename, join } = require('node:path')",
    'module.exports = (api) => {',
    '  api.cache(true)',
    "  const logged = () => ({ pre(file) { appendFileSync(join(__dirname, 'transformed.log'), `${basename(file.opts.filename)}\\n`) } })",
    "  return { plugins: ['@babel/plugin-transform-modules-commonjs', logged] }",
    '}',
    '',
  ].join('\n')
  const { root, cleanup } = writeTree({
    'package.json': { name: 'app' },
    'babel.config.js': config('A config.'),
    'index.js': "import { other } from './lib/other'\nglobalThis.result = other\n",
    'lib/other.js': "export const other = 'other'\n",
    'node_modules/@babel/core': linked('@babel/core'),
    'node_modules/@babel/plugin-transform-modules-commonjs': linked('@babel/plugin-transform-modules-commonjs'),
  })
  const tmp = mkdtempSync(join(tmpdir(), 'rn-serve-tmp-'))
  after(() => {
    cleanup()
    rmSync(tmp, { recursive: true, force: true })
  })
  const transformed = () => (existsSync(join(root, 'transformed.log')) ? readFileSync(join(root, 'transformed.log'), 'utf8').trim().split('\n').length : 0)
  // A run of rn-serve, of a bundle: -> its result, how many files Babel
  // transformed, and the cache's status it logs on its build's line.
  const served = async (args = []) => {
    const count = transformed()
    const server = await serve(root, args, tmp)
    try {
      const code = String((await fetchRaw(`${server.url}/index.bundle?platform=ios`)).body)
      const logged = await until(() => /rn-serve: built \S+ for ios in \d+\.\d s, cache \d+\.\d s: ([^\n]*)\n/u.exec(server.output()), 'the build logged')
      return [run(code).result, transformed() - count, logged[1]]
    } finally {
      await server.stop()
    }
  }

  it('keeps each file as it loads in the OS\'s temporary directory, across runs, while the Babel config and the plugins left out of it are the same, and logs on its line its time, hits and misses', async () => {
    assert.deepEqual(await served(), ['other', 2, '0 hits, 2 misses'])
    assert.deepEqual(readdirSync(tmp).filter((name) => name.startsWith('rn-serve-cache')), [`rn-serve-cache-${process.getuid()}`])
    assert.deepEqual(await served(), ['other', 0, '2 hits, 0 misses'])
    // Without the config's CommonJS plugin, which esbuild does for it.
    assert.deepEqual(await served(['--esm']), ['other', 2, '0 hits, 2 misses'])
    assert.deepEqual(await served(['--esm']), ['other', 0, '2 hits, 0 misses'])
    assert.deepEqual(await served(), ['other', 0, '2 hits, 0 misses'])
    writeFileSync(join(root, 'babel.config.js'), config('A config, changed.'))
    assert.deepEqual(await served(), ['other', 2, '0 hits, 2 misses'])
    assert.deepEqual(await served(['--reset-cache']), ['other', 2, '0 hits, 2 misses'])
    assert.deepEqual(await served(), ['other', 0, '2 hits, 0 misses'])
  })

  it('removes, once it has built, the packs no run has used for a week, and the entries of the layout before', async () => {
    const cache = join(tmp, `rn-serve-cache-${process.getuid()}`)
    const stale = join(cache, 'packs', 'stale')
    mkdirSync(stale, { recursive: true })
    writeFileSync(join(stale, 'a.pack'), '')
    const week = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
    utimesSync(stale, week, week)
    mkdirSync(join(cache, 'ab'))
    writeFileSync(join(cache, 'ab', 'cd'), '{}')
    const kept = readdirSync(join(cache, 'packs')).filter((name) => name !== 'stale').toSorted()
    assert.deepEqual(await served(), ['other', 0, '2 hits, 0 misses'])
    assert.deepEqual([existsSync(stale), existsSync(join(cache, 'ab')), readdirSync(join(cache, 'packs')).toSorted(), readdirSync(join(cache, 'entries')).length], [false, false, kept, 1])
  })

  it('builds, as it starts, the bundles an app asked for of its last run, ahead of the app, which then has its bundle at once', async () => {
    const server = await serve(root, [], tmp, { warm: true })
    try {
      await until(() => /rn-serve: built \.\/index for ios in \d+\.\d s, cache [^\n]*: 2 hits, 0 misses\n/u.test(server.output()), 'the bundle built ahead of the app')
      assert.match(server.output(), /rn-serve: building \.\/index for ios\n/u)
      assert.equal(run(String((await fetchRaw(`${server.url}/index.bundle?platform=ios`)).body)).result, 'other')
      assert.equal(server.output().match(/rn-serve: built /gu).length, 1)
    } finally {
      await server.stop()
    }
  })

  it("builds, as it starts, of no run before, the project's one bundle, for iOS on a Mac, else for Android", async () => {
    const fresh = mkdtempSync(join(tmpdir(), 'rn-serve-tmp-'))
    const platform = process.platform === 'darwin' ? 'ios' : 'android'
    const server = await serve(root, [], fresh, { warm: true })
    try {
      await until(() => new RegExp(`rn-serve: built \\./index for ${platform} in \\d+\\.\\d s`, 'u').test(server.output()), 'the bundle built ahead of the app')
      assert.match(server.output(), new RegExp(`rn-serve: building \\./index for ${platform}\n`, 'u'))
    } finally {
      await server.stop()
      rmSync(fresh, { recursive: true, force: true })
    }
  })

  it('keeps none in a directory another may write in', async () => {
    const shared = mkdtempSync(join(tmpdir(), 'rn-serve-tmp-'))
    try {
      mkdirSync(join(shared, `rn-serve-cache-${process.getuid()}`), { mode: 0o777 })
      chmodSync(join(shared, `rn-serve-cache-${process.getuid()}`), 0o777)
      const server = await serve(root, [], shared)
      await server.stop()
      assert.match(server.output(), /rn-serve: keeping no files across runs: \S+ is not this user's alone/u)
    } finally {
      rmSync(shared, { recursive: true, force: true })
    }
  })

  it('is of rn-serve alone: rn-bundle keeps none', () => {
    // @preventive/rn's bin, beside the src/ rn-serve imports.
    const RN_BUNDLE = join(dirname(dirname(fileURLToPath(import.meta.resolve('@preventive/rn/src/bundle.js')))), 'bin/rn-bundle.js')
    const fresh = mkdtempSync(join(tmpdir(), 'rn-serve-tmp-'))
    try {
      const bundled = spawnSync(process.execPath, [RN_BUNDLE, '--platform=ios', `--output=${join(fresh, 'out.js')}`, 'index.js'], { cwd: root, env: envOf(fresh), encoding: 'utf8' })
      assert.equal(bundled.status, 0, bundled.stderr)
      assert.deepEqual(readdirSync(fresh).filter((name) => name.startsWith('rn-serve-cache')), [])
    } finally {
      rmSync(fresh, { recursive: true, force: true })
    }
  })
})
