import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { describe, it } from 'node:test'

import esbuild from 'esbuild'

import { createBundler } from '../src/bundler.js'
import { ASSET_REGISTRY, failureOf, png, run, writeTree } from './fixtures.js'

const APP = {
  'package.json': { name: 'app' },
  'index.js': "import { value } from './lib/value'\nimport { typed, fail } from './lib/typed'\nimport dep from 'dep'\nglobalThis.result = [value, typed, dep]\nglobalThis.fail = fail\n",
  // Resolved by its manifest's main.
  'node_modules/dep/package.json': { name: 'dep', main: 'lib/main.js' },
  'node_modules/dep/lib/main.js': "module.exports = 'dep'\n",
  'lib/value.js': 'export const value = 1\n',
  'lib/typed.ts': "type T = number\n\nexport const typed: T = 2\nexport function fail(): never {\n  throw new Error('typed')\n}\n",
}

const outputOf = ({ outputFiles }, ext) => outputFiles.find(({ path }) => path.endsWith(ext)).text

// A project of `tree` and a bundler of it, both gone as the test `t` ends. ->
// { root, bundler, edit(name, contents), built() }, the last a build's
// globalThis.result.
const bundling = async (t, tree, options = {}) => {
  const { root, cleanup } = writeTree(tree)
  const bundler = await createBundler({ entry: 'index.js', platform: 'ios', outfile: 'out.js', esbuild, projectRoot: root, ...options })
  t.after(async () => {
    await bundler.dispose()
    cleanup()
  })
  return { root, bundler, edit: (name, contents) => writeFileSync(join(root, name), contents), built: async () => run(outputOf(await bundler.rebuild(), '.js')) }
}

describe('createBundler', () => {
  it('reads output maps only when inputs were renamed, resetting that decision on each rebuild', async (t) => {
    let reads = 0
    const counted = { ...esbuild, context: async (options) => {
      const context = await esbuild.context(options)
      return { ...context, rebuild: async () => {
        const result = await context.rebuild()
        return { ...result, outputFiles: result.outputFiles.map((file) => file.path.endsWith('.map') ? {
          path: file.path, contents: file.contents,
          get text() { reads++; return file.text },
        } : file) }
      } }
    } }
    const { bundler, edit } = await bundling(t, {
      'index.js': '',
      'plain.js': 'export const value = 1\n',
      'module.mjs': 'export const value = 2\n',
      'typed.mts': 'export const value: number = 3\n',
    }, { esbuild: counted, sourcemap: true })
    for (const [file, value, expectedReads] of [['plain.js', 1, 0], ['module.mjs', 2, 1], ['typed.mts', 3, 1], ['plain.js', 1, 0]]) {
      edit('index.js', `import { value } from './${file}'\nglobalThis.result = value\n`)
      reads = 0
      const result = await bundler.rebuild()
      assert.equal(reads, expectedReads, file)
      assert.equal(run(outputOf(result, '.js')), value)
      const { sources } = JSON.parse(outputOf(result, '.map'))
      assert.ok(sources.some((source) => source.endsWith(file)), file)
      assert.ok(!sources.some((source) => /\.m[jt]s\.rn\.[jt]s$/u.test(source)))
    }
  })

  it('builds again and again on one context, each build reading the files anew, and says which it read, manifests too', async (t) => {
    const { root, bundler, edit, built } = await bundling(t, APP)
    const first = await bundler.rebuild()
    assert.deepEqual(run(outputOf(first, '.js')), [1, 2, 'dep'])
    for (const file of ['index.js', 'lib/typed.ts', 'lib/value.js', 'node_modules/dep/lib/main.js', 'node_modules/dep/package.json', 'package.json']) assert.ok(first.files.includes(join(root, file)), file)
    edit('lib/value.js', 'export const value = 3\n')
    assert.deepEqual(await built(), [3, 2, 'dep'])
    // A manifest edited: what it resolves to changes.
    edit('node_modules/dep/package.json', '{ "name": "dep", "main": "lib/other.js" }')
    edit('node_modules/dep/lib/other.js', "module.exports = 'other'\n")
    assert.deepEqual(await built(), [3, 2, 'other'])
    edit('lib/value.js', 'export const value = (\n')
    const error = await failureOf(bundler.rebuild())
    assert.ok(Array.isArray(error?.errors), String(error))
    assert.ok(error.files.includes(join(root, 'lib/value.js')))
  })

  it('runs before the entry only what its graph has, as each edit leaves it, as Metro does', async (t) => {
    const ENTRY = 'globalThis.result = globalThis.order ?? null\n'
    const { edit, built } = await bundling(t, { 'index.js': ENTRY, 'setup.js': "globalThis.order = 'setup'\n" }, { runBeforeMain: ['./setup.js'] })
    assert.equal(await built(), null)
    edit('index.js', `${ENTRY}require('./setup')\n`)
    assert.equal(await built(), 'setup')
  })

  it('reads the manifests anew for its first build too, whenever that is', async (t) => {
    const { edit, built } = await bundling(t, APP)
    // The root manifest, which finding what runs before the entry reads, now redirects dep.
    edit('package.json', '{ "name": "app", "react-native": { "dep": "./lib/shim.js" } }')
    edit('lib/shim.js', "module.exports = 'shim'\n")
    assert.deepEqual(await built(), [1, 2, 'shim'])
  })

  it("keeps each file's transform in the cache while its contents are the same", async (t) => {
    const transformed = []
    const babel = (code, path) => {
      transformed.push(basename(path))
      return code
    }
    const { edit, built } = await bundling(t, APP, { babel, cache: new Map() })
    await built()
    await built()
    assert.deepEqual(transformed.toSorted(), ['index.js', 'main.js', 'typed.ts', 'value.js'])
    edit('lib/value.js', 'export const value = 4\n')
    assert.deepEqual(await built(), [4, 2, 'dep'])
    assert.deepEqual(transformed.toSorted(), ['index.js', 'main.js', 'typed.ts', 'value.js', 'value.js'])
  })
})

describe('createBundler, of a build that fails', () => {
  // `error`: of its errors, each a line of `file: text`. `files`: of those it says it read or looked for.
  // `fixed`: what is written then, for the next build to have `result`.
  for (const { what, tree, entry = 'index.js', error, files, fixed, result } of [
    {
      what: 'on an asset it cannot build',
      tree: {
        'index.js': "const { getAssetByID } = require('react-native/Libraries/Image/AssetRegistry')\nglobalThis.result = [require('./img/logo.png'), require('./img/icon.png')].map((id) => getAssetByID(id).width)\n",
        'img/logo.png': '',
        // iOS's own file of the asset, which only building it reads.
        'img/icon.png': png(8, 8),
        'img/icon.ios.png': '',
        'node_modules/react-native/Libraries/Image/AssetRegistry.js': ASSET_REGISTRY,
      },
      error: /cannot be an empty file/u,
      files: ['img/logo.png', 'img/icon.ios.png'],
      fixed: { 'img/logo.png': png(20, 10), 'img/icon.ios.png': png(9, 9) },
      result: [20, 9],
    },
    {
      // Which fails the build, not the bundler.
      what: 'once, on a manifest that is no JSON',
      tree: { 'package.json': '{', 'index.js': 'globalThis.result = 1\n' },
      error: /^: Invalid package\.json: .*package\.json$/u,
      files: ['package.json'],
      fixed: { 'package.json': '{ "name": "app" }' },
      result: 1,
    },
    {
      what: 'on an import written before its module',
      tree: { 'index.js': "globalThis.result = require('./src/later')\n", 'src/other.txt': '' },
      error: /^index\.js: Could not resolve "\.\/src\/later"$/u,
      files: ['src/later.js'],
      fixed: { 'src/later.js': "module.exports = 'later'\n" },
      result: 'later',
    },
    {
      // Latin-1's é, which UTF-8 has no character of alone, not taken for U+FFFD; and a UTF-8 BOM, which is UTF-8.
      what: 'on a file not UTF-8',
      tree: { 'index.js': "globalThis.result = [require('./lib/name'), require('./lib/bom')]\n", 'lib/name.js': Buffer.from("module.exports = 'caf\u00E9'\n", 'latin1'), 'lib/bom.js': "\uFEFFmodule.exports = 'bom'\n" },
      error: /^lib\/name\.js: Not UTF-8: [^\n]*$/u,
      files: ['lib/name.js'],
      fixed: { 'lib/name.js': "module.exports = 'café'\n" },
      result: ['café', 'bom'],
    },
    {
      what: 'on an entry not there',
      tree: { 'src/other.txt': '' },
      entry: 'src/index.js',
      error: /no such file or directory/u,
      files: ['src/index.js'],
      fixed: { 'src/index.js': 'globalThis.result = 1\n' },
      result: 1,
    },
  ]) {
    it(`${what}, says it read or looked for the file, so that a watcher sees it fixed`, async (t) => {
      const { root, bundler, edit, built } = await bundling(t, tree, { entry })
      const failure = await failureOf(bundler.rebuild())
      assert.match(failure?.errors.map(({ text, location }) => `${location?.file ?? ''}: ${text}`).join('\n') ?? '', error)
      for (const file of files) assert.ok(failure.files.includes(join(root, file)), `${file} in ${failure.files}`)
      for (const [file, contents] of Object.entries(fixed)) edit(file, contents)
      assert.deepEqual(await built(), result)
    })
  }
})
