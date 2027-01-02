import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, sep } from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import esbuild from 'esbuild'

import { loadCached, loweredOf } from '@preventive/rn/src/bundle.js'
import { peers, projectBabel } from '@preventive/rn/src/cli.js'
import { configKeyOf, fingerprintOf, withDependencies } from '../src/fingerprint.js'
import { createDevBundler } from '../src/dev-bundler.js'
import { createLoadCache, ownModules } from '../src/load-cache.js'
import { linked, packedRecords, writeTree } from './fixtures.js'

const babelCore = createRequire(import.meta.url)('@babel/core')
const FINGERPRINTER = fileURLToPath(new URL('../src/fingerprint.js', import.meta.url))
const modules = createRequire(import.meta.url).cache
const BABEL_CORE = `${sep}@babel${sep}core${sep}`
const fail = (message) => assert.fail(message)

// A plugin that adds a string to the end of each file: `value`, an expression
// of its `options`, and of what `made` does as Babel makes it (of its `api`).
const appending = (value, made = '') => `module.exports = (api, options) => {\n  ${made}\n  return { visitor: { Program: { exit(path) { path.pushContainer('body', api.types.expressionStatement(api.types.stringLiteral(${value}))) } } } }\n}\n`
// Of an output of its own each time it runs: one the same is kept.
const RANDOM = appending('options.tag + Math.random()')

// A project of these files and @babel/core, its cache in it, and a run of
// rn-serve on it: a target of its own, its own workers, a store of its
// own, a build of it started; `load(name, contents, options)` writes the
// file, and loads it as loadCached() does with the store; end() finishes
// the build, its pack written: -> its tally, but its time. And contents(),
// what a run of its own loads.
function projectOf(tree) {
  const { root, cleanup } = writeTree({ 'package.json': { name: 'app' }, ...linked('@babel/core'), ...tree })
  const cacheDir = join(root, 'cache')
  const run = ({ platform = 'ios', dir = cacheDir, babel = true } = {}) => {
    // The project's own modules loaded anew, as by a run of its own, and
    // @babel/core, of what it has loaded of them, which transforms in band.
    for (const path of Object.keys(modules)) if (path.startsWith(`${root}${sep}`) || path.includes(BABEL_CORE)) delete modules[path]
    const target = babel ? projectBabel(root, peers(root, fail), fail, { fingerprinter: FINGERPRINTER, maxWorkers: 1 })({ platform, dev: true }) : null
    const store = createLoadCache(dir, { esbuild })(target)
    // Its build started as it first loads, after a test has its target as it would.
    let started = false
    const load = (name, contents, options = {}) => {
      if (!started) store.start()
      started = true
      writeFileSync(join(root, name), contents)
      return loadCached({ esbuild, projectRoot: root, stripFlow: null, babel: target?.babel ?? null, babelPlugins: target?.babelPlugins ?? null, store, ...options }, join(root, name), readFileSync(join(root, name)))
    }
    const end = async () => {
      const { tally, written } = store.finish()
      await written
      const { ms, ...counts } = tally
      assert.ok(ms >= 0)
      return counts
    }
    return { target, store, load, end }
  }
  const contents = async (...args) => {
    const each = run()
    const loaded = await each.load(...args)
    await each.end()
    return loaded.contents
  }
  // Each record of the packs, and each other file kept.
  const entries = () => {
    let count = 0
    for (const path of readdirSync(cacheDir, { recursive: true })) {
      const full = join(cacheDir, path)
      if (path.endsWith('.pack')) count += packedRecords(readFileSync(full)).length
      else if (!path.startsWith('packs') && statSync(full).isFile()) count++
    }
    return count
  }
  return { root, cleanup, run, contents, entries }
}

describe('loadCached, with a store of load-cache.js', () => {
  const { root, cleanup, run, contents, entries } = projectOf({
    'babel.config.json': { plugins: [['./random.cjs', { tag: 'a' }]] },
    'random.cjs': RANDOM,
    'sub/.keep': '',
    // A plugin a .babelrc of its own directory names, of a file it requires
    // as Babel makes it (in its factory, which Babel's partial config calls not).
    'nested/.babelrc': { plugins: ['../local.cjs'] },
    'local.cjs': appending('helper', "const helper = require('./helper.cjs')"),
    'helper.cjs': "module.exports = 'helped'\n",
  })
  after(cleanup)

  it('keeps each file as it loads, which a run after takes while its name and contents are the same, and counts each', async () => {
    const first = run()
    const loaded = await first.load('a.js', "import a from 'a'\na()")
    assert.match(loaded.contents, /^import a from "a";\na\(\);\n"a0\.\d+";$/u)
    assert.deepEqual(await first.end(), { hits: 0, misses: 1, memory: 0, unkept: {} })
    const second = run()
    assert.deepEqual(await second.load('a.js', "import a from 'a'\na()"), loaded)
    // As in memory, of the build.
    const cache = new Map()
    await second.load('a.js', "import a from 'a'\na()", { cache })
    await second.load('a.js', "import a from 'a'\na()", { cache })
    assert.deepEqual(await second.end(), { hits: 2, misses: 0, memory: 1, unkept: {} })
    assert.notEqual(await contents('a.js', 'a()'), loaded.contents)
    assert.notEqual(await contents('other.js', "import a from 'a'\na()"), loaded.contents)
    // Three files, and the target's fingerprint.
    assert.equal(entries(), 4)
  })

  it("loads anew where the config Babel loads for the file changes, of a file it didn't load before too", async () => {
    const before = await contents('sub/b.js', 'b()')
    writeFileSync(join(root, 'babel.config.json'), JSON.stringify({ plugins: [['./random.cjs', { tag: 'changed' }]] }))
    const changed = await contents('sub/b.js', 'b()')
    assert.notEqual(changed, before)
    assert.match(changed, /"changed0\.\d+";$/u)
    // A .babelrc of its directory, whose options Babel takes over the config's.
    writeFileSync(join(root, 'sub/.babelrc'), JSON.stringify({ plugins: [['../random.cjs', { tag: 'sub' }]] }))
    assert.match(await contents('sub/b.js', 'b()'), /^b\(\);\n"sub0\.\d+";$/u)
    assert.equal(await contents('sub/b.js', 'b()'), await contents('sub/b.js', 'b()'))
  })

  it("loads anew where a plugin's code changes, or the target, asking its workers for its fingerprint then alone", async () => {
    // -> what a run of its own loads, and how often it asks for the fingerprint.
    const loaded = async () => {
      let asked = 0
      const { target, load } = run()
      const { fingerprint } = target
      target.fingerprint = () => (asked++, fingerprint())
      return [(await load('c.js', 'c()')).contents, asked]
    }
    const before = await contents('c.js', 'c()')
    assert.deepEqual(await loaded(), [before, 0])
    writeFileSync(join(root, 'random.cjs'), `// Changed.\n${RANDOM}`)
    const [changed, asked] = await loaded()
    assert.notEqual(changed, before)
    assert.equal(asked, 1)
    assert.notEqual((await run({ platform: 'android' }).load('c.js', 'c()')).contents, await contents('c.js', 'c()'))
  })

  it("loads anew where a plugin the file's own config names changes, or what it requires", async () => {
    // Its plugin after the config's, which Babel merges it into.
    assert.match(await contents('nested/g.js', 'g()'), /\n"helped";$/u)
    writeFileSync(join(root, 'helper.cjs'), "module.exports = 'changed'\n")
    assert.match(await contents('nested/g.js', 'g()'), /\n"changed";$/u)
  })

  it('keeps each as --esm loads it apart: an ES module, or one left CommonJS', async () => {
    const plain = await contents('d.js', 'd()')
    const esModule = await contents('d.js', 'd()', { esm: new Set() })
    assert.notEqual(esModule, plain)
    assert.notEqual(await contents('d.js', 'd()', { esm: new Set([join(root, 'd.js')]) }), esModule)
    assert.equal(await contents('d.js', 'd()'), plain)
    assert.equal(await contents('d.js', 'd()', { esm: new Set() }), esModule)
  })

  it("keeps what is of the entry's config, as loweredOf() has it, which a run after then loads none of", async () => {
    writeFileSync(join(root, 'index.js'), '')
    const options = (each) => ({ babel: each.target.babel, babelPlugins: each.target.babelPlugins, projectRoot: root, entry: 'index.js', store: each.store })
    const first = run()
    assert.deepEqual(await loweredOf(options(first)), {})
    const second = run()
    second.target.babelPlugins = () => assert.fail('the config loaded')
    assert.deepEqual(await loweredOf(options(second)), {})
  })

  it("loads, though the cache can't be written", async () => {
    const blocked = join(root, 'blocked')
    // Its packs' directory a file, and each other entry's.
    mkdirSync(blocked)
    for (const name of ['packs', ...Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'))]) writeFileSync(join(blocked, name), '')
    const each = run({ dir: blocked })
    assert.match((await each.load('i.js', 'i()')).contents, /^i\(\);\n"/u)
    assert.deepEqual(await each.end(), { hits: 0, misses: 1, memory: 0, unkept: {} })
  })

  it('keeps none that fails, nor any of a target with no fingerprint, and counts each, and why', async () => {
    const count = entries()
    const failing = run()
    assert.equal((await failing.load('f.js', 'const = 1')).errors.length, 1)
    assert.deepEqual(await failing.end(), { hits: 0, misses: 1, memory: 0, unkept: { failed: 1 } })
    assert.equal(entries(), count)
    const unprinted = run()
    unprinted.target.fingerprint = () => Promise.reject(new Error('no fingerprint'))
    unprinted.target.workerOptions = { other: true }
    await unprinted.load('g.js', 'g()')
    assert.deepEqual(await unprinted.end(), { hits: 0, misses: 1, memory: 0, unkept: { fingerprint: 1 } })
    assert.equal(entries(), count)
  })

  it('keeps each file as it loads without Babel too: its Flow stripped, by flow-remove-types', async () => {
    let stripped = 0
    const stripFlow = (source) => {
      stripped++
      return source.replace(': number', '')
    }
    const flow = '// @flow\nconst n: number = 1\n'
    const before = run({ babel: false })
    const first = await before.load('flow.js', flow, { stripFlow })
    await before.end()
    assert.deepEqual([first.contents, stripped], ['// @flow\nconst n = 1\n', 1])
    assert.deepEqual(await run({ babel: false }).load('flow.js', flow, { stripFlow }), first)
    assert.equal(stripped, 1)
  })
})

describe('a dev bundler, with a store', () => {
  const APP = "import './a'\n"
  const { root, cleanup } = writeTree({ 'index.js': "import './app'\n", 'app.js': APP, 'a.js': '', 'other.js': '' })
  after(cleanup)
  // -> [hits, misses] of each build of a run of rn-serve.
  const run = async (steps) => {
    const store = createLoadCache(join(root, 'cache'), { esbuild })
    const counts = []
    const bundler = createDevBundler({ projectRoot: root, esbuild, targetOptions: () => ({ store: store(null) }), onBuild: ({ cached: { hits, misses } }) => counts.push([hits, misses]) })
    await steps((entryFile) => bundler.get({ entryFile, platform: 'ios', dev: true, minify: false }), (code) => {
      writeFileSync(join(root, 'app.js'), code)
      bundler.changed(join(root, 'app.js'), 'change')
    })
    await bundler.dispose()
    await store.settled()
    return counts
  }

  it('loads from it each file of a second bundle, and of a build after one that failed', async () => {
    assert.deepEqual(await run(async (get) => [await get('./index'), await get('./other')]), [[0, 3], [0, 1]])
    assert.deepEqual(await run(async (get, edit) => {
      edit('const = 1')
      await get('./index')
      edit(APP)
      await get('./index')
      await get('./other')
    }), [[1, 1], [2, 0], [1, 0]])
  })
})

describe('loadCached, with a store, of a plugin a .babelrc has of options of its own', () => {
  // A plugin of the helper its options pick, required in its factory, of
  // the root's config, and of a .babelrc of other options.
  const { root, cleanup, contents } = projectOf({
    'babel.config.json': { plugins: [['./picks.cjs', { pick: 'a' }]] },
    'optioned/.babelrc': { plugins: [['../picks.cjs', { pick: 'b' }]] },
    'picks.cjs': appending('value', 'const value = require(`./pick-${options.pick}.cjs`)'),
    'pick-a.cjs': "module.exports = 'a'\n",
    'pick-b.cjs': "module.exports = 'b'\n",
  })
  after(cleanup)

  it('loads anew where what the plugin requires of those options changes', async () => {
    assert.equal(await contents('optioned/x.js', 'x()'), 'x();\n"b";')
    assert.equal(await contents('y.js', 'y()'), 'y();\n"a";')
    writeFileSync(join(root, 'pick-b.cjs'), "module.exports = 'b2'\n")
    assert.equal(await contents('optioned/x.js', 'x()'), 'x();\n"b2";')
    assert.equal(await contents('y.js', 'y()'), 'y();\n"a";')
    writeFileSync(join(root, 'pick-a.cjs'), "module.exports = 'a2'\n")
    assert.equal(await contents('y.js', 'y()'), 'y();\n"a2";')
  })
})

describe('loadCached, with a store, of a config of what it reads as it loads', () => {
  const { root, cleanup, run, contents, entries } = projectOf({
    // A config of a function of what it reads as it loads, and of whether a file is there.
    'babel.config.js': "const { existsSync, readFileSync } = require('node:fs')\nconst data = readFileSync(__dirname + '/data.txt', 'utf8').trim() + (existsSync(__dirname + '/flag') ? '!' : '')\nmodule.exports = { plugins: [['./calls.cjs', { value: () => data }]], overrides: [{ test: /external/u, plugins: ['./external.cjs'] }] }\n",
    'calls.cjs': appending('options.value()'),
    'data.txt': 'one\n',
    // As random, but its output of a file it names, which may change.
    'external.cjs': appending('String(Math.random())', "api.cache.never(); api.addExternalDependency(__dirname + '/dep.txt')"),
  })
  after(cleanup)

  it('loads anew where what the config read or looked for as it loaded changes, which a function of its options may keep', async () => {
    assert.equal(await contents('h.js', 'h()'), 'h();\n"one";')
    assert.equal(await contents('h.js', 'h()'), 'h();\n"one";')
    writeFileSync(join(root, 'data.txt'), 'two\n')
    assert.equal(await contents('h.js', 'h()'), 'h();\n"two";')
    writeFileSync(join(root, 'flag'), '')
    assert.equal(await contents('h.js', 'h()'), 'h();\n"two!";')
  })

  it("keeps none of a plugin's of files it names", async () => {
    const count = entries()
    assert.notEqual(await contents('external.js', 'e()'), await contents('external.js', 'e()'))
    assert.equal(entries(), count)
    const each = run()
    await each.load('external.js', 'e()')
    assert.deepEqual(await each.end(), { hits: 0, misses: 1, memory: 0, unkept: { external: 1 } })
  })
})

describe('loadCached, with a store, of a plugin of a package that requires another as it transforms', () => {
  // A plugin of a package, which requires its dependency's value as it
  // first transforms, not as Babel makes it; the project's lockfile.
  const { root, cleanup, run } = projectOf({
    'babel.config.json': { plugins: ['babel-plugin-lazy'] },
    'node_modules/babel-plugin-lazy/package.json': { name: 'babel-plugin-lazy', version: '1.0.0', main: 'index.js', dependencies: { 'lazy-value': '^1.0.0' } },
    'node_modules/babel-plugin-lazy/index.js': appending("require('lazy-value')"),
    'node_modules/lazy-value/package.json': { name: 'lazy-value', version: '1.0.0', main: 'index.js' },
    'node_modules/lazy-value/index.js': "module.exports = 'one'\n",
    'package-lock.json': { lockfileVersion: 3, packages: {} },
  })
  after(cleanup)
  // What a run of its own loads, and how much of it the cache had.
  const loaded = async () => {
    const each = run()
    const { contents } = await each.load('l.js', 'l()')
    return [contents, (await each.end()).hits]
  }
  // A file written as a package manager writes it: of the mtime its tarball has.
  const installed = (path, text) => {
    writeFileSync(join(root, path), text)
    utimesSync(join(root, path), new Date(499_162_500_000), new Date(499_162_500_000))
  }

  it("keeps each file while what the plugins depend on is as it was, though the lockfile is another; of a dependency's other version, of npm's mtime and the same size, loads it anew", async () => {
    installed('node_modules/lazy-value/package.json', JSON.stringify({ name: 'lazy-value', version: '1.0.0', main: 'index.js' }))
    assert.deepEqual(await loaded(), ['l();\n"one";', 0])
    writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/left-pad': { version: '1.3.0' } } }))
    assert.deepEqual(await loaded(), ['l();\n"one";', 1])
    installed('node_modules/lazy-value/index.js', "module.exports = 'two'\n")
    installed('node_modules/lazy-value/package.json', JSON.stringify({ name: 'lazy-value', version: '1.0.1', main: 'index.js' }))
    assert.deepEqual(await loaded(), ['l();\n"two";', 0])
    assert.deepEqual(await loaded(), ['l();\n"two";', 1])
  })
})

describe('withDependencies', () => {
  it("has each module's package's package.json, and of what each depends on, as Node finds it, but the project's own", () => {
    const { root, cleanup } = writeTree({
      'package.json': { name: 'app', dependencies: { 'left-pad': '1' } },
      'node_modules/left-pad/package.json': { name: 'left-pad' },
      'node_modules/@s/plugin/package.json': { name: '@s/plugin', dependencies: { helper: '1' }, optionalDependencies: { missing: '1' }, peerDependencies: { '@babel/core': '7' } },
      'node_modules/@s/plugin/lib/index.js': '',
      'node_modules/@s/plugin/node_modules/helper/package.json': { name: 'helper', dependencies: { deep: '1' } },
      'node_modules/deep/package.json': { name: 'deep' },
      'node_modules/@babel/core/package.json': { name: '@babel/core' },
    })
    try {
      const given = [join(root, 'babel.config.js'), join(root, 'node_modules/@s/plugin/lib/index.js')]
      const found = withDependencies(given)
      assert.deepEqual(found.slice(0, 2), given)
      assert.deepEqual(found.slice(2).map((path) => path.slice(root.length + 1)).toSorted(), ['node_modules/@babel/core/package.json', 'node_modules/@s/plugin/node_modules/helper/package.json', 'node_modules/@s/plugin/package.json', 'node_modules/deep/package.json'])
    } finally {
      cleanup()
    }
  })
})

describe('withDependencies, of pnpm\'s layout', () => {
  it("has a package's dependencies as Node finds them from its real path, beside it in pnpm's store", () => {
    // Each package in the store, its dependencies links beside it.
    const store = 'node_modules/.pnpm'
    const { root, cleanup } = writeTree({
      [`${store}/plugin@1/node_modules/plugin/package.json`]: { name: 'plugin', dependencies: { helper: '1' } },
      [`${store}/plugin@1/node_modules/plugin/index.js`]: '',
      [`${store}/plugin@1/node_modules/helper`]: { link: '../../helper@1/node_modules/helper' },
      [`${store}/helper@1/node_modules/helper/package.json`]: { name: 'helper', dependencies: { deep: '1' } },
      [`${store}/helper@1/node_modules/deep`]: { link: '../../deep@1/node_modules/deep' },
      [`${store}/deep@1/node_modules/deep/package.json`]: { name: 'deep' },
    })
    try {
      const found = withDependencies([join(root, `${store}/plugin@1/node_modules/plugin/index.js`)])
      // Each by its real path, and by the link it was found of.
      assert.deepEqual(found.slice(1).map((path) => path.slice(root.length + 1)).toSorted(), [`${store}/deep@1/node_modules/deep/package.json`, `${store}/helper@1/node_modules/deep/package.json`, `${store}/helper@1/node_modules/helper/package.json`, `${store}/plugin@1/node_modules/helper/package.json`, `${store}/plugin@1/node_modules/plugin/package.json`])
    } finally {
      cleanup()
    }
  })
})

// Of a target of the modules loaded() gives, its workers' fingerprint as they
// make it. -> { key(), made() }: a.js's key of a run of its own, and how many
// fingerprints were made.
const keysOf = (root, loaded) => {
  const options = { cwd: root }
  let made = 0
  const target = {
    workerOptions: options,
    fingerprint: () => {
      made++
      const paths = loaded()
      return Promise.resolve({ fingerprint: fingerprintOf(paths, options), options, modules: paths, reads: [] })
    },
    core: () => babelCore,
    configOptions: { ...options, babelrc: false, configFile: false },
  }
  return { key: async () => (await createLoadCache(join(root, 'cache'), { esbuild })(target).keyOf(join(root, 'a.js'), '', [false, null, false])).key, made: () => made }
}

describe('createLoadCache, of a fingerprint of pnpm\'s layout', () => {
  it('keys each file anew where a link to a package, of a dependency or of the project, is to another version, the one before kept', async () => {
    const store = 'node_modules/.pnpm'
    const version = (name, at, more = {}) => ({ [`${store}/${name}@${at}/node_modules/${name}/package.json`]: { name, version: `${at}.0.0`, ...more } })
    const { root, cleanup } = writeTree({
      ...version('plugin', 1, { dependencies: { helper: '*' } }),
      ...version('plugin', 2, { dependencies: { helper: '*' } }),
      [`${store}/plugin@1/node_modules/plugin/index.js`]: '',
      [`${store}/plugin@2/node_modules/plugin/index.js`]: '',
      [`${store}/plugin@1/node_modules/helper`]: { link: '../../helper@1/node_modules/helper' },
      [`${store}/plugin@2/node_modules/helper`]: { link: '../../helper@2/node_modules/helper' },
      ...version('helper', 1),
      ...version('helper', 2),
      'node_modules/plugin': { link: '.pnpm/plugin@1/node_modules/plugin' },
      'a.js': '',
    })
    try {
      const { key, made } = keysOf(root, () => withDependencies([realpathSync(join(root, 'node_modules/plugin/index.js'))], root))
      const relink = (path, target) => {
        unlinkSync(join(root, path))
        symlinkSync(target, join(root, path))
      }
      const first = await key()
      assert.deepEqual([await key(), made()], [first, 1])
      relink(`${store}/plugin@1/node_modules/helper`, '../../helper@2/node_modules/helper')
      const second = await key()
      assert.notEqual(second, first)
      relink('node_modules/plugin', '.pnpm/plugin@2/node_modules/plugin')
      assert.ok(![first, second].includes(await key()))
    } finally {
      cleanup()
    }
  })
})

describe('createLoadCache, of a fingerprint of a module of none there to read', () => {
  it("keys each file anew where the project's lockfile changes, though what else the fingerprint is of is as it was", async () => {
    const { root, cleanup } = writeTree({ 'yarn.lock': 'a\n', 'a.js': '' })
    try {
      // Of a zip, Yarn's Plug'n'Play's.
      const { key, made } = keysOf(root, () => [join(root, '.yarn/cache/plugin.zip/node_modules/plugin/index.js')])
      const before = await key()
      assert.deepEqual([await key(), made()], [before, 1])
      writeFileSync(join(root, 'yarn.lock'), 'b\n')
      assert.notEqual(await key(), before)
    } finally {
      cleanup()
    }
  })
})

describe('fingerprintOf', () => {
  it("is of the project's lockfile where a module of it can't be read (a zip's), and else not", () => {
    const { root, cleanup } = writeTree({ 'yarn.lock': 'a\n', 'plugin.js': '' })
    try {
      const of = (module) => fingerprintOf([join(root, module)], { cwd: root })
      const before = [of('plugin.js'), of('.yarn/cache/plugin.zip/index.js')]
      writeFileSync(join(root, 'yarn.lock'), 'b\n')
      assert.deepEqual([of('plugin.js') === before[0], of('.yarn/cache/plugin.zip/index.js') === before[1]], [true, false])
    } finally {
      cleanup()
    }
  })
})

describe('configKeyOf', () => {
  it("has each item's options as JSON once a run, not once a file's key: of a plugin's many entries (an alias map's), most of its time", () => {
    // Options of an object that counts each time it is JSON.
    const { root, cleanup } = writeTree({
      'package.json': { name: 'app' },
      ...linked('@babel/core'),
      'babel.config.js': "module.exports = { plugins: [['./noop.cjs', { alias: { toJSON() { globalThis.shownAlias = (globalThis.shownAlias ?? 0) + 1; return 'alias' } } }]] }\n",
      'noop.cjs': 'module.exports = () => ({ visitor: {} })\n',
    })
    try {
      const key = configKeyOf(createRequire(join(root, 'index.js'))('@babel/core'), { cwd: root, root }, modules)
      const keys = ['a.js', 'b.js', 'c.js'].map((name) => key(join(root, name)))
      assert.deepEqual([keys.every((each) => typeof each === 'string'), new Set(keys).size, globalThis.shownAlias], [true, 3, 1])
    } finally {
      delete globalThis.shownAlias
      cleanup()
    }
  })

  it("is of all each plugin of the file's own comes to, alone, and the same of each run", () => {
    const { root, cleanup } = writeTree({
      'package.json': { name: 'app' },
      ...linked('@babel/core'),
      'babel.config.js': "module.exports = { plugins: [() => ({ visitor: {} })], overrides: [{ test: './esm', plugins: ['./own.mjs'] }, { test: './given', plugins: [() => require('./given.cjs')] }, { test: './package', plugins: ['own'] }, { test: './shared', plugins: [() => require('shared')('./other')] }] }\n",
      'own.mjs': "import plugin from './made.mjs'\nexport default () => plugin\n",
      'made.mjs': 'export default { visitor: {} }\n',
      'given.cjs': 'module.exports = { visitor: {} }\n',
      'node_modules/babel-plugin-own/package.json': { name: 'babel-plugin-own', main: 'index.js' },
      'node_modules/babel-plugin-own/index.js': "module.exports = () => require('./made')\n",
      'node_modules/babel-plugin-own/made.js': 'module.exports = { visitor: {} }\n',
      'node_modules/shared/package.json': { name: 'shared' },
      'node_modules/shared/index.js': 'module.exports = (name) => require(name)\n',
      'node_modules/shared/other.js': 'module.exports = { visitor: {} }\n',
    })
    const DIRS = ['esm', 'given', 'package', 'shared']
    let keys = []
    // The files of keys other than before an edit.
    const changed = (edited) => {
      if (edited !== null) appendFileSync(join(root, edited), '\n')
      // As where the root config requires `shared` too, for another of its files.
      const covered = new Set([...['babel.config.js', 'node_modules/shared/package.json', 'node_modules/shared/index.js'].map((path) => join(root, path)), ...withDependencies([createRequire(import.meta.url).resolve('@babel/core')])])
      const key = configKeyOf(createRequire(join(root, 'index.js'))('@babel/core'), { cwd: root, root }, modules)
      const before = keys
      keys = DIRS.map((dir) => key(join(root, dir, 'a.js'), covered))
      return DIRS.filter((_, i) => keys[i] !== before[i])
    }
    try {
      for (const path of Object.keys(modules)) if (path.includes(BABEL_CORE)) delete modules[path]
      const edits = [null, null, 'made.mjs', 'given.cjs', 'node_modules/babel-plugin-own/made.js', 'node_modules/babel-plugin-own/package.json', 'node_modules/shared/other.js']
      assert.deepEqual(edits.map(changed), [DIRS, [], ['esm'], ['given'], ['package'], ['package'], ['shared']])
    } finally {
      cleanup()
    }
  })

  it("is of a file's .babelrc and .babelignore as each build starts: made, edited or gone since the one before", () => {
    const { root, cleanup } = writeTree({ 'package.json': { name: 'app' }, ...linked('@babel/core'), 'babel.config.js': 'module.exports = {}\n', 'sub/a.js': '' })
    try {
      const key = configKeyOf(createRequire(join(root, 'index.js'))('@babel/core'), { cwd: root, root }, modules)
      const [file, babelrc, ignored] = ['sub/a.js', 'sub/.babelrc', 'sub/.babelignore'].map((path) => join(root, path))
      const started = () => (key.start(), key(file))
      // Each write of an mtime of its own, by which Babel keeps what it read of these files: two in one tick of
      // the kernel's coarse clock have the same.
      let seconds = 0
      const write = (path, text) => {
        writeFileSync(path, text)
        seconds++
        utimesSync(path, seconds, seconds)
      }
      const none = started()
      write(babelrc, '{ "comments": false }')
      assert.equal(key(file), none)
      const made = started()
      write(babelrc, '{ "comments": false, "minified": true }')
      const edited = started()
      assert.equal(new Set([none, made, edited]).size, 3)
      write(ignored, 'a.js\n')
      assert.equal(started(), null)
      unlinkSync(babelrc)
      unlinkSync(ignored)
      assert.equal(started(), none)
    } finally {
      cleanup()
    }
  })
})

describe('ownModules', () => {
  it("has the code each kept file is of: the chain's, and each module of rn-serve's or rn's it imports", () => {
    const at = (dir) => (name) => join(dir, name)
    const serve = ['bundler.js', 'fingerprint.js', 'load-cache.js', 'load-pack.js', 'mappings.js', 'modules.js', 'resolution.js'].map(at(fileURLToPath(new URL('../src/', import.meta.url))))
    // rn's, as rn-serve imports it: @preventive/rn's src/.
    const src = ['assets.js', 'babel-aliases.js', 'babel-shortcuts.js', 'babel-switches.js', 'babel-transformer.js', 'babel-worker.js', 'babelrc.js', 'build-host.js', 'bundle.js', 'defaults.js', 'es-module.js', 'esm-imports.js', 'exports.js', 'image-size.js', 'jsval.js', 'load.js', 'metro-calls.js', 'module-resolver.js', 'resolve.js', 'restrictions.js', 'serializer.js', 'source-map.js', 'worklets.js'].map(at(dirname(fileURLToPath(import.meta.resolve('@preventive/rn/src/bundle.js')))))
    assert.deepEqual(ownModules(), [...serve, ...src])
  })
})
