import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, sep } from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { loadCached, loweredOf } from '@preventive/rn/src/bundle.js'
import { peers, projectBabel } from '@preventive/rn/src/cli.js'
import { configKeyOf, fingerprintOf, withDependencies } from '../src/fingerprint.js'
import { createDevBundler } from '../src/dev-bundler.js'
import { createLoadCache, ownModules } from '../src/load-cache.js'
import { packedRecords, writeTree } from './fixtures.js'

const esbuild = createRequire(import.meta.url)('esbuild')
const babelCore = createRequire(import.meta.url)('@babel/core')
const FINGERPRINTER = fileURLToPath(new URL('../src/fingerprint.js', import.meta.url))
const modules = createRequire(import.meta.url).cache
const BABEL_CORE = `${sep}@babel${sep}core${sep}`
const fail = (message) => assert.fail(message)
const linked = (name) => ({ link: realpathSync(fileURLToPath(new URL(`../node_modules/${name}`, import.meta.url))) })
// A plugin of an output of its own each time it runs: one the same is kept.
const RANDOM = "module.exports = ({ types: t }, { tag = '' }) => ({ name: 'random', visitor: { Program: { exit(path) { path.pushContainer('body', t.expressionStatement(t.stringLiteral(tag + Math.random()))) } } } })\n"


// A project of these files and @babel/core, its cache in it, and a run of
// rn-serve on it: a target of its own, its own workers, a store of its
// own, a build of it started; `load(name, contents, options)` writes the
// file, and loads it as loadCached() does with the store; end() finishes
// the build, its pack written: -> its tally, but its time.
function projectOf(tree) {
  const { root, cleanup } = writeTree({ 'package.json': { name: 'app' }, 'node_modules/@babel/core': linked('@babel/core'), ...tree })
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
  return { root, cleanup, run, entries }
}

describe('loadCached, with a store of load-cache.js', () => {
  const { root, cleanup, run, entries } = projectOf({
    'babel.config.json': { plugins: [['./random.cjs', { tag: 'a' }]] },
    'random.cjs': RANDOM,
    'sub/.keep': '',
    // A plugin a .babelrc of its own directory names, of a file it requires
    // as Babel makes it (in its factory, which Babel's partial config calls not).
    'nested/.babelrc': { plugins: ['../local.cjs'] },
    'local.cjs': "module.exports = ({ types: t }) => {\n  const helper = require('./helper.cjs')\n  return { name: 'local', visitor: { Program: { exit(path) { path.pushContainer('body', t.expressionStatement(t.stringLiteral(helper))) } } } }\n}\n",
    'helper.cjs': "module.exports = 'helped'\n",
  })
  after(cleanup)
  const contents = async (...args) => {
    const each = run()
    const loaded = await each.load(...args)
    await each.end()
    return loaded.contents
  }

  it('keeps each file as it loads, which a run after takes while its name and contents are the same, and counts each', async () => {
    const first = run()
    const loaded = await first.load('a.js', "import a from 'a'\na()")
    assert.match(loaded.contents, /^import a from "a";\na\(\);\n"a0\.\d+";$/u)
    assert.deepEqual(await first.end(), { hits: 0, misses: 1, memory: 0, unkept: {} })
    const second = run()
    assert.deepEqual(await second.load('a.js', "import a from 'a'\na()"), loaded)
    // As in memory, of the build.
    const memory = new Map()
    const options = { esbuild, projectRoot: root, stripFlow: null, babel: second.target.babel, babelPlugins: second.target.babelPlugins, store: second.store, cache: memory }
    await loadCached(options, join(root, 'a.js'), readFileSync(join(root, 'a.js')))
    await loadCached(options, join(root, 'a.js'), readFileSync(join(root, 'a.js')))
    assert.deepEqual(await second.end(), { hits: 2, misses: 0, memory: 1, unkept: {} })
    assert.notEqual(await contents('a.js', 'a()'), loaded.contents)
    writeFileSync(join(root, 'other.js'), "import a from 'a'\na()")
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
    const asked = (each) => {
      let count = 0
      const { fingerprint } = each.target
      each.target.fingerprint = () => {
        count++
        return fingerprint()
      }
      return () => count
    }
    const before = await contents('c.js', 'c()')
    const kept = run()
    const keptAsked = asked(kept)
    assert.equal((await kept.load('c.js', 'c()')).contents, before)
    assert.equal(keptAsked(), 0)
    writeFileSync(join(root, 'random.cjs'), `// Changed.\n${RANDOM}`)
    const changed = run()
    const changedAsked = asked(changed)
    assert.notEqual((await changed.load('c.js', 'c()')).contents, before)
    assert.equal(changedAsked(), 1)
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
  const app = "import './a'\nimport './b'\n"
  const { root, cleanup } = writeTree({ 'index.js': "import './app'\n", 'app.js': app, 'a.js': 'a()\n', 'b.js': 'b()\n', 'other.js': "import './c'\n", 'c.js': 'c()\n' })
  after(cleanup)
  // A run of rn-serve: [hits, misses] of each build, `steps` each an entry or an edit of app.js.
  const run = async (steps) => {
    const loadCache = createLoadCache(join(root, 'cache'), { esbuild })
    const counts = []
    const bundler = createDevBundler({ projectRoot: root, esbuild, targetOptions: () => ({ define: {}, store: loadCache(null) }), onBuild: ({ cached: { hits, misses } }) => counts.push([hits, misses]) })
    try {
      for (const { entryFile = './index', platform = 'ios', edited = null } of steps) {
        if (edited !== null) {
          writeFileSync(join(root, 'app.js'), edited)
          bundler.changed(join(root, 'app.js'), 'change')
        }
        // An edit is built of each bundle asked for so far, one after the other.
        await (edited === null ? bundler.get({ entryFile, platform, dev: true, minify: false }) : bundler.refresh())
        await loadCache.settled()
      }
    } finally {
      await bundler.dispose()
    }
    return counts
  }

  it('loads each file from it of a second bundle, and where the first build failed', async () => {
    const both = [{ entryFile: './index' }, { entryFile: './other' }]
    assert.deepEqual(await run(both), [[0, 4], [0, 2]])
    assert.deepEqual(await run(both), [[4, 0], [2, 0]])
    writeFileSync(join(root, 'app.js'), 'const = 1\n')
    assert.deepEqual(await run([{}, { platform: 'android' }, { edited: app }]), [[1, 1], [1, 1], [3, 0], [3, 0]])
  })
})

describe('loadCached, with a store, of a plugin a .babelrc has of options of its own', () => {
  // A plugin of the helper its options pick, required in its factory, of
  // the root's config, and of a .babelrc of other options.
  const { root, cleanup, run } = projectOf({
    'babel.config.json': { plugins: [['./picks.cjs', { pick: 'a' }]] },
    'optioned/.babelrc': { plugins: [['../picks.cjs', { pick: 'b' }]] },
    'picks.cjs': "module.exports = ({ types: t }, { pick }) => {\n  const value = require(`./pick-${pick}.cjs`)\n  return { name: 'picks', visitor: { Program: { exit(path) { path.pushContainer('body', t.expressionStatement(t.stringLiteral(value))) } } } }\n}\n",
    'pick-a.cjs': "module.exports = 'a'\n",
    'pick-b.cjs': "module.exports = 'b'\n",
  })
  after(cleanup)
  const contents = async (...args) => {
    const each = run()
    const loaded = await each.load(...args)
    await each.end()
    return loaded.contents
  }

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
  const { root, cleanup, run, entries } = projectOf({
    // A config of a function of what it reads as it loads, and of whether a file is there.
    'babel.config.js': "const { existsSync, readFileSync } = require('node:fs')\nconst data = readFileSync(__dirname + '/data.txt', 'utf8').trim() + (existsSync(__dirname + '/flag') ? '!' : '')\nmodule.exports = { plugins: [['./calls.cjs', { value: () => data }]], overrides: [{ test: /external/u, plugins: ['./external.cjs'] }] }\n",
    'calls.cjs': "module.exports = ({ types: t }, { value }) => ({ name: 'calls', visitor: { Program: { exit(path) { path.pushContainer('body', t.expressionStatement(t.stringLiteral(value()))) } } } })\n",
    'data.txt': 'one\n',
    // As random, but its output of a file it names, which may change.
    'external.cjs': "module.exports = (api) => { api.cache.never(); api.addExternalDependency(__dirname + '/dep.txt'); return { name: 'external', visitor: { Program: { exit(path) { path.pushContainer('body', api.types.expressionStatement(api.types.stringLiteral(String(Math.random())))) } } } } }\n",
  })
  after(cleanup)
  const contents = async (...args) => {
    const each = run()
    const loaded = await each.load(...args)
    await each.end()
    return loaded.contents
  }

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
    'node_modules/babel-plugin-lazy/index.js': "module.exports = ({ types: t }) => ({ name: 'lazy', visitor: { Program: { exit(path) { path.pushContainer('body', t.expressionStatement(t.stringLiteral(require('lazy-value')))) } } } })\n",
    'node_modules/lazy-value/package.json': { name: 'lazy-value', version: '1.0.0', main: 'index.js' },
    'node_modules/lazy-value/index.js': "module.exports = 'one'\n",
    'package-lock.json': { lockfileVersion: 3, packages: {} },
  })
  after(cleanup)
  const contents = async (...args) => {
    const each = run()
    const loaded = await each.load(...args)
    return [loaded.contents, (await each.end()).hits]
  }
  // A file written as a package manager writes it: of the mtime its tarball has.
  const installed = (path, text) => {
    writeFileSync(join(root, path), text)
    utimesSync(join(root, path), new Date(499_162_500_000), new Date(499_162_500_000))
  }

  it("keeps each file while what the plugins depend on is as it was, though the lockfile is another; of a dependency's other version, of npm's mtime and the same size, loads it anew", async () => {
    installed('node_modules/lazy-value/package.json', JSON.stringify({ name: 'lazy-value', version: '1.0.0', main: 'index.js' }))
    assert.deepEqual(await contents('l.js', 'l()'), ['l();\n"one";', 0])
    writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/left-pad': { version: '1.3.0' } } }))
    assert.deepEqual(await contents('l.js', 'l()'), ['l();\n"one";', 1])
    installed('node_modules/lazy-value/index.js', "module.exports = 'two'\n")
    installed('node_modules/lazy-value/package.json', JSON.stringify({ name: 'lazy-value', version: '1.0.1', main: 'index.js' }))
    assert.deepEqual(await contents('l.js', 'l()'), ['l();\n"two";', 0])
    assert.deepEqual(await contents('l.js', 'l()'), ['l();\n"two";', 1])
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
      // A target of the plugin the project links to, its workers' fingerprint as they make it.
      const options = { cwd: root }
      let made = 0
      const babel = {
        workerOptions: options,
        fingerprint: () => {
          made++
          const loaded = withDependencies([realpathSync(join(root, 'node_modules/plugin/index.js'))], root)
          return Promise.resolve({ fingerprint: fingerprintOf(loaded, options), options, modules: loaded, reads: [] })
        },
        core: () => babelCore,
        configOptions: { ...options, babelrc: false, configFile: false },
      }
      const key = async () => (await createLoadCache(join(root, 'cache'), { esbuild })(babel).keyOf(join(root, 'a.js'), '', [false, null, false])).key
      const relink = (path, target) => {
        unlinkSync(join(root, path))
        symlinkSync(target, join(root, path))
      }
      const first = await key()
      assert.deepEqual([await key(), made], [first, 1])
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
      // A target of a module of a zip, Yarn's Plug'n'Play's, its workers' fingerprint as they make it.
      const options = { cwd: root }
      const zipped = [join(root, '.yarn/cache/plugin.zip/node_modules/plugin/index.js')]
      let made = 0
      const babel = {
        workerOptions: options,
        fingerprint: () => {
          made++
          return Promise.resolve({ fingerprint: fingerprintOf(zipped, options), options, modules: zipped, reads: [] })
        },
        core: () => babelCore,
        configOptions: { ...options, babelrc: false, configFile: false },
      }
      const key = async () => (await createLoadCache(join(root, 'cache'), { esbuild })(babel).keyOf(join(root, 'a.js'), '', [false, null, false])).key
      const before = await key()
      assert.deepEqual([await key(), made], [before, 1])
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

// (name) => the file's key, as a run has it whose workers' fingerprint has Babel's packages and the project's files `loaded`.
const keyer = (root, loaded = []) => {
  const covered = new Set([...withDependencies([createRequire(import.meta.url).resolve('@babel/core')]), ...loaded.map((name) => join(root, name))])
  const key = configKeyOf(createRequire(join(root, 'index.js'))('@babel/core'), { cwd: root, root }, modules)
  return (name) => key(join(root, name), covered)
}
describe('configKeyOf', () => {
  it("has each item's options as JSON once a run, not once a file's key: of a plugin's many entries (an alias map's), most of its time", () => {
    // Options of an object that counts each time it is JSON.
    const { root, cleanup } = writeTree({
      'package.json': { name: 'app' },
      'node_modules/@babel/core': linked('@babel/core'),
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

  it("is the same whether or not Babel has loaded yet what it loads as it first runs a plugin", () => {
    const { root, cleanup } = writeTree({
      'package.json': { name: 'app' },
      'node_modules/@babel/core': linked('@babel/core'),
      'babel.config.js': "module.exports = { overrides: [{ test: './src', plugins: ['./own.cjs'] }] }\n",
      'own.cjs': "module.exports = () => ({ name: 'own', visitor: {} })\n",
    })
    try {
      for (const path of Object.keys(modules)) if (path.includes(BABEL_CORE)) delete modules[path]
      const key = keyer(root)('src/a.js')
      assert.equal(keyer(root)('src/a.js'), key)
    } finally {
      cleanup()
    }
  })

  it("is of what a plugin of the file's own that is an ES module imports, as of what one requires", () => {
    const { root, cleanup } = writeTree({
      'package.json': { name: 'app' },
      'node_modules/@babel/core': linked('@babel/core'),
      'babel.config.js': "module.exports = { overrides: [{ test: './src', plugins: ['./own.mjs'] }] }\n",
      'own.mjs': "import { name } from './name.mjs'\nexport default () => ({ name, visitor: {} })\n",
      'name.mjs': "export { name } from './names.mjs'\n",
      'names.mjs': "export const name = 'own'\n",
    })
    try {
      const keyOf = (name) => keyer(root)(name)
      const [own, other] = ['src/a.js', 'b.js'].map(keyOf)
      assert.equal(keyOf('src/a.js'), own)
      writeFileSync(join(root, 'names.mjs'), "export const name = 'edited'\n")
      assert.notEqual(keyOf('src/a.js'), own)
      assert.equal(keyOf('b.js'), other)
    } finally {
      cleanup()
    }
  })

  it("is of what each plugin of the file's own given as a function requires, not taken for the root config's or for one before it", () => {
    const factory = (name) => `module.exports = () => ({ name: require('./${name}-name.cjs'), visitor: {} })\n`
    const { root, cleanup } = writeTree({
      'package.json': { name: 'app' },
      'node_modules/@babel/core': linked('@babel/core'),
      'babel.config.js': "module.exports = { plugins: [require('./root.cjs')], overrides: ['a', 'b'].map((name) => ({ test: `./${name}`, plugins: [require(`./${name}.cjs`)] })) }\n",
      'root.cjs': "module.exports = () => ({ name: 'root', visitor: {} })\n",
      'a.cjs': factory('a'),
      'b.cjs': factory('b'),
      'a-name.cjs': "module.exports = 'a'\n",
      'b-name.cjs': "module.exports = 'b'\n",
    })
    try {
      const keysOf = () => ['a/1.js', 'b/1.js', 'c/1.js'].map(keyer(root, ['babel.config.js', 'root.cjs', 'a.cjs', 'b.cjs']))
      const before = keysOf()
      assert.deepEqual(keysOf(), before)
      for (const name of ['a', 'b']) writeFileSync(join(root, `${name}-name.cjs`), "module.exports = 'edited'\n")
      assert.deepEqual(keysOf().map((key, i) => key === before[i]), [false, false, true])
    } finally {
      cleanup()
    }
  })

  it('is of all that a plugin or preset of a package comes to, and of its version, and the same for a target asked after another', () => {
    const { root, cleanup } = writeTree({
      'package.json': { name: 'app' },
      'node_modules/@babel/core': linked('@babel/core'),
      'babel.config.js': "module.exports = { overrides: [{ test: './a', plugins: ['a'] }, { test: './b', presets: ['b'] }] }\n",
      'node_modules/babel-plugin-a/package.json': { name: 'babel-plugin-a', version: '1.0.0', type: 'module', main: 'index.js' },
      'node_modules/babel-plugin-a/index.js': "import { name } from './name.js'\nexport default () => ({ name, visitor: {} })\n",
      'node_modules/babel-plugin-a/name.js': "export const name = 'a'\n",
      'node_modules/babel-preset-b/package.json': { name: 'babel-preset-b', version: '1.0.0', dependencies: { dep: '1' } },
      // `dep` is loaded once: the second time, it requires nothing.
      'node_modules/babel-preset-b/index.js': "module.exports = () => ({ plugins: [require('dep')] })\n",
      'node_modules/dep/package.json': { name: 'dep', version: '1.0.0' },
      'node_modules/dep/index.js': "const name = require('./name')\nmodule.exports = () => ({ name, visitor: {} })\n",
      'node_modules/dep/name.js': "module.exports = 'b'\n",
    })
    try {
      const keysOf = () => ['a/1.js', 'b/1.js', 'c/1.js'].map(keyer(root))
      let before = keysOf()
      const changed = () => {
        const [was, now] = [before, (before = keysOf())]
        return now.map((key, i) => key !== was[i])
      }
      assert.deepEqual(changed(), [false, false, false])
      writeFileSync(join(root, 'node_modules/babel-plugin-a/name.js'), "export const name = 'edited'\n")
      assert.deepEqual(changed(), [true, false, false])
      writeFileSync(join(root, 'node_modules/dep/name.js'), "module.exports = 'edited'\n")
      assert.deepEqual(changed(), [false, true, false])
      writeFileSync(join(root, 'node_modules/dep/package.json'), JSON.stringify({ name: 'dep', version: '1.0.1' }))
      assert.deepEqual(changed(), [false, true, false])
    } finally {
      cleanup()
    }
  })

  it('makes no plugin an override switches off, which may fail with no options', () => {
    const { root, cleanup } = writeTree({
      'package.json': { name: 'app' },
      'node_modules/@babel/core': linked('@babel/core'),
      'babel.config.js': "module.exports = { plugins: [['./own.cjs', { name: 'own' }]], overrides: [{ test: './src', plugins: [['./own.cjs', false]] }] }\n",
      'own.cjs': "module.exports = (_, { name }) => ({ name: name.trim(), visitor: {} })\n",
    })
    try {
      assert.match(String(keyer(root)('src/a.js')), /^[\da-f]{64}$/u)
    } finally {
      cleanup()
    }
  })

  it("is of a file's .babelrc and .babelignore as each build starts: made, edited or gone since the one before", () => {
    const { root, cleanup } = writeTree({ 'package.json': { name: 'app' }, 'node_modules/@babel/core': linked('@babel/core'), 'babel.config.js': 'module.exports = {}\n', 'sub/a.js': '' })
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
    const src = ['assets.js', 'babel-aliases.js', 'babel-shortcuts.js', 'babel-switches.js', 'babel-transformer.js', 'babel-worker.js', 'babelrc.js', 'build-host.js', 'bundle.js', 'defaults.js', 'es-module.js', 'esbuild-names.js', 'esm-imports.js', 'exports.js', 'image-size.js', 'jsval.js', 'load.js', 'metro-calls.js', 'module-resolver.js', 'resolve.js', 'restrictions.js', 'serializer.js', 'source-map.js', 'worklets.js'].map(at(dirname(fileURLToPath(import.meta.resolve('@preventive/rn/src/bundle.js')))))
    assert.deepEqual(ownModules(), [...serve, ...src])
  })
})
