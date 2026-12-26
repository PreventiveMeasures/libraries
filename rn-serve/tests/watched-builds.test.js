import assert from 'node:assert/strict'
import { once } from 'node:events'
import { cpSync, existsSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { connect } from 'node:net'
import { basename, join, relative } from 'node:path'
import { after, describe, it } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { createContext, runInContext } from 'node:vm'

import esbuild from 'esbuild'

import { keptLookups, resolutionOf } from '../src/resolution.js'
import { diskHost } from '@preventive/rn/src/defaults.js'
import { babelWorkers } from '@preventive/rn/src/babel-worker.js'
import { restrictionsOf } from '@preventive/rn/src/restrictions.js'
import { createDevBundler } from '../src/dev-bundler.js'
import { indexMappings } from '../src/mappings.js'
import { createDevServer } from '../src/serve.js'
import { outcomeSourceMap, servedSourceMap, sourceRoutes } from '../src/source-map.js'
import { png, writeTree } from './fixtures.js'

describe('keptLookups', () => {
  it("keeps what it looked up after a file's contents change, a save by rename, or a path it never looked up added; not after a package.json changes, nor a path it looked up is added, removed or made another kind", () => {
    const { root, cleanup } = writeTree({ 'a/x.js': '', 'a/package.json': '{}', 'b/y.js': '' })
    try {
      const at = (path) => join(root, path)
      const kept = keptLookups(diskHost)
      const read = new Set()
      kept.attach(read)
      assert.deepEqual([kept.host.isFile(at('a/x.js')), kept.host.isFile(at('a/x.ios.js')), kept.host.isFile(at('b/y.js'))], [true, false, true])
      assert.deepEqual([...read].toSorted(), [at('a/x.ios.js'), at('a/x.js'), at('b/y.js')])
      // A later build's `read` has each path looked up before.
      const again = new Set()
      kept.attach(again)
      assert.equal(again.size, 3)
      assert.equal(kept.keeps([{ path: at('a/x.js'), event: 'change' }]), true)
      // An editor's save: another file renamed over it.
      writeFileSync(at('a/x.js.tmp'), 'saved')
      renameSync(at('a/x.js.tmp'), at('a/x.js'))
      assert.equal(kept.keeps([{ path: at('a/x.js.tmp'), event: 'rename' }, { path: at('a/x.js'), event: 'rename' }]), true)
      // One never looked up, added: its directory listed anew.
      writeFileSync(at('a/new.js'), '')
      assert.equal(kept.keeps([{ path: at('a/new.js'), event: 'rename' }]), true)
      assert.equal(kept.host.isFile(at('a/new.js')), true)
      writeFileSync(at('a/x.ios.js'), '')
      assert.equal(kept.keeps([{ path: at('a/x.ios.js'), event: 'rename' }]), false)
      assert.equal(kept.keeps([{ path: at('a/package.json'), event: 'change' }]), false)
      assert.equal(kept.keeps([{ path: at('b'), event: 'rename' }]), false)
      rmSync(at('a/x.js'))
      assert.equal(kept.keeps([{ path: at('a/x.js'), event: 'rename' }]), false)
    } finally {
      cleanup()
    }
  })

  it("keeps them after changes of a path it looked up that isn't there still, but not one removed, whichever change of its directory comes first", () => {
    const { root, cleanup } = writeTree({ 'a/x.js': '', 'a/y.js': '', 'a/dir/z.js': '' })
    try {
      const at = (path) => join(root, path)
      const lookedUp = () => {
        const kept = keptLookups(diskHost)
        kept.attach(new Set())
        assert.deepEqual(['a/x.js', 'a/y.js', 'a/missing.js'].map((path) => kept.host.isFile(at(path))), [true, true, false])
        assert.deepEqual(['a/dir', 'a/gone'].map((path) => kept.host.isDirectory(at(path))), [true, false])
        return kept
      }
      const renames = (...paths) => paths.map((path) => ({ path: at(path), event: 'rename' }))
      assert.equal(lookedUp().keeps(renames('a/missing.js', 'a/gone')), true)
      // Made, and removed again.
      const kept = lookedUp()
      writeFileSync(at('a/missing.js'), '')
      rmSync(at('a/missing.js'))
      assert.equal(kept.keeps(renames('a/missing.js')), true)
      // y.js is listed no more as x.js, saved by rename before it, has the directory listed anew.
      const [before, dirBefore] = [lookedUp(), lookedUp()]
      rmSync(at('a/y.js'))
      assert.equal(before.keeps(renames('a/x.js', 'a/y.js')), false)
      rmSync(at('a/dir'), { recursive: true })
      assert.equal(dirBefore.keeps(renames('a/x.js', 'a/dir')), false)
    } finally {
      cleanup()
    }
  })
})

describe('keptLookups, of many changes in a directory', () => {
  it('lists it anew once', () => {
    const { root, cleanup } = writeTree({ 'a/x.js': '' })
    try {
      let listed = 0
      const kept = keptLookups({ ...diskHost, dirents: (dir) => (listed++, diskHost.dirents(dir)) })
      const missing = Array.from({ length: 20 }, (_, i) => join(root, `a/m${i}.ios.js`))
      for (const path of missing) assert.equal(kept.host.isFile(path), false)
      assert.equal(listed, 1)
      assert.equal(kept.keeps(missing.map((path) => ({ path, event: 'rename' }))), true)
      assert.equal(listed, 2)
    } finally {
      cleanup()
    }
  })
})

describe('resolutionOf', () => {
  it('resolves each import once across watcher-caused builds, and anew of a full build or of changes it no longer holds after', () => {
    const { root, cleanup } = writeTree({ 'index.js': '', 'a.js': '', 'package.json': '{}' })
    try {
      let lookups = 0
      const host = { ...diskHost, dirents: (dir) => (lookups++, diskHost.dirents(dir)) }
      const resolution = resolutionOf({ host, assetExts: [] })
      const resolve = (changes) => resolution(changes, new Set())(join(root, 'index.js'), './a', { platform: 'ios', isESMImport: true })
      assert.equal(resolve(null)?.filePath, join(root, 'a.js'))
      const looked = lookups
      assert.ok(looked > 0)
      assert.equal(resolve([{ path: join(root, 'a.js'), event: 'change' }])?.filePath, join(root, 'a.js'))
      assert.equal(lookups, looked)
      assert.equal(resolve(null)?.filePath, join(root, 'a.js'))
      assert.ok(lookups > looked)
      // a.ios.js, which the resolver looked for, made: resolved anew, to it.
      writeFileSync(join(root, 'a.ios.js'), '')
      assert.equal(resolve([{ path: join(root, 'a.ios.js'), event: 'rename' }])?.filePath, join(root, 'a.ios.js'))
    } finally {
      cleanup()
    }
  })
})

describe('a dev bundler, of watcher-caused builds', () => {
  const { root, cleanup } = writeTree({
    'index.js': "import { a } from './a'\nglobalThis.result = a\n",
    'a.js': "export const a = 'one'\n",
  })
  after(cleanup)
  const runtime = createRequire(import.meta.url).resolve('metro-runtime/src/polyfills/require.js')
  const request = { kind: 'bundle', entryFile: './index', platform: 'ios', dev: true, minify: false }

  it("reads only the files the watcher saw change, resolving only what may change, its result as a full build's; and, of a reload's (changed() of no path), resolves and reads each anew", async () => {
    const reads = []
    let lookups = 0
    const host = {
      ...diskHost,
      readFile: (path) => {
        if (path.startsWith(root)) reads.push(relative(root, path))
        return diskHost.readFile(path)
      },
      dirents: (dir) => (lookups++, diskHost.dirents(dir)),
    }
    const devBundler = createDevBundler({ projectRoot: root, esbuild, runtime, host, targetOptions: () => ({ define: {} }) })
    // A build of the bundle: the project's files it read, whether it listed any directory, and its result.
    const built = async () => {
      reads.length = 0
      lookups = 0
      const outcome = await devBundler.get(request)
      const context = createContext({})
      runInContext(outcome.js, context)
      return [reads.toSorted(), lookups > 0, context.result]
    }
    const changed = (path, event) => devBundler.changed(join(root, path), event)
    try {
      assert.deepEqual(await built(), [['a.js', 'index.js'], true, 'one'])
      writeFileSync(join(root, 'a.js'), "export const a = 'two'\n")
      changed('a.js', 'change')
      assert.deepEqual(await built(), [['a.js'], false, 'two'])
      // A file added, and imported: it resolves, its directory listed anew.
      writeFileSync(join(root, 'b.js'), "export const b = 'b'\n")
      writeFileSync(join(root, 'a.js'), "import { b } from './b'\nexport const a = 'three ' + b\n")
      changed('b.js', 'rename')
      changed('a.js', 'change')
      assert.deepEqual(await built(), [['a.js', 'b.js'], true, 'three b'])
      // A file kept in memory, imported no more, then changed, then imported again: read again, as changed.
      writeFileSync(join(root, 'a.js'), "export const a = 'four'\n")
      changed('a.js', 'change')
      assert.deepEqual(await built(), [['a.js'], false, 'four'])
      writeFileSync(join(root, 'b.js'), "export const b = 'b2'\n")
      changed('b.js', 'change')
      assert.deepEqual(await built(), [[], false, 'four'])
      writeFileSync(join(root, 'a.js'), "import { b } from './b'\nexport const a = 'five ' + b\n")
      changed('a.js', 'change')
      assert.deepEqual(await built(), [['a.js', 'b.js'], false, 'five b2'])
      devBundler.changed()
      assert.deepEqual(await built(), [['a.js', 'b.js', 'index.js'], true, 'five b2'])
    } finally {
      await devBundler.dispose()
    }
  })
})

describe('a dev bundler, of a change as it builds, and of files no build reads', () => {
  const runtime = createRequire(import.meta.url).resolve('metro-runtime/src/polyfills/require.js')
  const request = { kind: 'bundle', entryFile: './index', platform: 'ios', dev: true, minify: false }
  // A dev bundler of a project of these files, its host calling onRead(path) as it reads one; -> { root,
  // built() (the bundle's result), changed(path, event), cleanup() }.
  const projectOf = (tree, onRead = () => {}) => {
    const { root, cleanup } = writeTree(tree)
    const host = {
      ...diskHost,
      readFile: (path) => {
        const bytes = diskHost.readFile(path)
        if (path.startsWith(root)) onRead(relative(root, path))
        return bytes
      },
    }
    const devBundler = createDevBundler({ projectRoot: root, esbuild, runtime, host, targetOptions: () => ({ define: {} }) })
    const built = async () => {
      const context = createContext({})
      runInContext((await devBundler.get(request)).js, context)
      return context.result
    }
    return { root, built, devBundler, cleanup: async () => (await devBundler.dispose(), cleanup()) }
  }

  for (const [told, event] of [['lib/a.js', 'change'], ['lib', 'rename']]) {
    it(`reads again a file the watcher saw change as a build read it, which that build kept as it read it, told of ${told}`, async () => {
      let edit = null
      const project = projectOf({ 'index.js': "import { a } from './lib/a'\nglobalThis.result = a\n", 'lib/a.js': "export const a = 'one'\n" }, (path) => {
        if (path === join('lib', 'a.js') && edit !== null) edit = edit()
      })
      const { root, built, devBundler } = project
      const change = (text) => {
        writeFileSync(join(root, 'lib/a.js'), `export const a = '${text}'\n`)
        devBundler.changed(join(root, told), event)
      }
      try {
        assert.equal(await built(), 'one')
        change('two')
        // As the build reads 'two', the file changes again, the watcher seeing it.
        edit = () => (change('three'), null)
        assert.equal(await built(), 'two')
        assert.equal(await built(), 'three')
      } finally {
        await project.cleanup()
      }
    })
  }

  it('says a change was seen as it first built, which a refresh then passes over', async () => {
    const { root, cleanup } = writeTree({ 'index.js': "globalThis.result = 'one'\n" })
    const behind = []
    const devBundler = createDevBundler({ projectRoot: root, esbuild, runtime, targetOptions: () => ({ define: {} }), onBuild: (build) => behind.push(build.behind) })
    try {
      const first = devBundler.get(request)
      while (devBundler.stateOf(devBundler.keyOf(request))?.changes?.length !== 0) await tick()
      devBundler.changed(join(root, 'index.js'), 'change')
      assert.deepEqual(await devBundler.refresh(), [])
      const was = await first
      const [{ before, after: built }] = await devBundler.refresh()
      assert.deepEqual([before === was, built === was, behind], [true, false, [true, false]])
    } finally {
      await devBundler.dispose()
      cleanup()
    }
  })

  it('reads again a file kept in memory that a build no longer read, which the watcher then watched no more', async () => {
    const project = projectOf({ 'index.js': "import { a } from './a'\nglobalThis.result = a\n", 'a.js': "import { b } from './b'\nexport const a = b\n", 'b.js': "export const b = 'b'\n" })
    const { root, built, devBundler } = project
    const changed = (path, event = 'change') => devBundler.changed(join(root, path), event)
    try {
      assert.equal(await built(), 'b')
      writeFileSync(join(root, 'a.js'), "export const a = 'no b'\n")
      changed('a.js')
      assert.equal(await built(), 'no b')
      // A reload's build, of a resolver anew, which no longer looks b.js up: the watcher sees no change of it.
      devBundler.changed()
      assert.equal(await built(), 'no b')
      assert.equal(devBundler.files().has(join(root, 'b.js')), false)
      writeFileSync(join(root, 'b.js'), "export const b = 'b, changed unwatched'\n")
      writeFileSync(join(root, 'a.js'), "import { b } from './b'\nexport const a = b\n")
      changed('a.js')
      assert.equal(await built(), 'b, changed unwatched')
    } finally {
      await project.cleanup()
    }
  })
})

describe("a dev bundler, of the modules a watcher's changes left as they were", () => {
  const runtime = createRequire(import.meta.url).resolve('metro-runtime/src/polyfills/require.js')
  const request = { kind: 'bundle', entryFile: './index', platform: 'ios', dev: true, minify: false }
  const TREE = {
    'package.json': { name: 'app' },
    'index.js': "import { a } from './a'\nimport { lib } from 'lib'\nglobalThis.result = [a, lib]\n",
    'a.js': "import { b, nothing } from './b'\nimport { shared } from './shared'\nlet optional = null\ntry {\n  optional = require('./optional').optional\n} catch {}\nexport const a = [b, shared, optional, nothing === undefined]\n",
    'b.js': "import { shared } from './shared'\nexport const b = 'b ' + shared\n",
    'c.js': "import { b } from './b'\nexport const c = 'c ' + b\n",
    'shared.js': "export const shared = 'shared'\n",
    'node_modules/lib/package.json': { name: 'lib', main: 'main.js' },
    'node_modules/lib/main.js': "exports.lib = 'main'\n",
    'node_modules/lib/other.js': "exports.lib = 'other'\n",
  }
  const bundlerOf = (root, options = {}) => createDevBundler({ projectRoot: root, esbuild, runtime, targetOptions: () => ({ define: {}, ...options }) })
  // What a build comes to, whatever ids its modules have.
  const shownOf = (outcome) => {
    if (!outcome.ok) return outcome.errors.map(({ text, location }) => [text, location?.file ?? null])
    const context = createContext({})
    runInContext(outcome.js, context)
    const named = (id) => outcome.modules.get(id).name
    return {
      result: JSON.stringify(context.result),
      modules: [...outcome.modules.values()].map(({ name, factory, deps }) => [name, factory, deps.map(named)]).toSorted(([one], [other]) => (one < other ? -1 : 1)),
      warnings: outcome.warnings,
      files: [...outcome.files].toSorted(),
    }
  }

  it("builds after each change what a new bundler builds: imports added and gone, one not there made, a build that fails, a package's directory replaced, and its main changed", async () => {
    const { root, cleanup } = writeTree(TREE)
    const bundler = bundlerOf(root)
    const edit = (path, text) => {
      if (text === null) rmSync(join(root, path))
      else writeFileSync(join(root, path), text)
      return path
    }
    const change = (path, text) => bundler.changed(join(root, edit(path, text)), 'change')
    const rename = (path, text, told = path) => {
      edit(path, text)
      bundler.changed(join(root, told), 'rename')
    }
    const results = []
    const same = async (what) => {
      const fresh = bundlerOf(root)
      try {
        const [kept, anew] = [shownOf(await bundler.get(request)), shownOf(await fresh.get(request))]
        // The kept resolver's watched paths are of all it looked up, so these are more.
        assert.ok(kept.files === undefined || new Set(kept.files).isSupersetOf(new Set(anew.files)), what)
        assert.deepEqual({ ...kept, files: null }, { ...anew, files: null }, what)
        results.push(kept.result ?? kept.map(([, file]) => file).join())
      } finally {
        await fresh.dispose()
      }
    }
    try {
      await same('first')
      change('shared.js', "export const shared = 'edited'\n")
      await same('a leaf edited')
      change('b.js', "import { c } from './c'\nexport const b = 'b, ' + typeof c\n")
      await same('an import of a module not built, which imports one kept')
      change('c.js', 'export const c = (\n')
      await same('a syntax error')
      change('shared.js', "export const shared = 'edited as it fails'\n")
      await same('another change as it fails')
      change('c.js', "export const c = 'c'\n")
      await same('fixed')
      rename('optional.js', "export const optional = 'made'\n")
      await same('an optional import made')
      change('b.js', "export const b = 'b alone'\n")
      await same('imports gone')
      rename('optional.js', null)
      await same('the optional import gone')
      // The watcher tells of the directory alone.
      renameSync(join(root, 'node_modules/lib'), join(root, 'node_modules/.lib-old'))
      cpSync(join(root, 'node_modules/.lib-old'), join(root, 'node_modules/lib'), { recursive: true })
      rename('node_modules/lib/main.js', "exports.lib = 'installed'\n", 'node_modules/lib')
      await same("a package's directory replaced")
      change('node_modules/lib/package.json', '{ "name": "lib", "main": "other.js" }')
      await same("a package's main changed")
      assert.deepEqual(results, [
        '[["b shared","shared",null,true],"main"]',
        '[["b edited","edited",null,true],"main"]',
        '[["b, string","edited",null,true],"main"]',
        'c.js',
        'c.js',
        '[["b, string","edited as it fails",null,true],"main"]',
        '[["b, string","edited as it fails","made",true],"main"]',
        '[["b alone","edited as it fails","made",true],"main"]',
        '[["b alone","edited as it fails",null,true],"main"]',
        '[["b alone","edited as it fails",null,true],"installed"]',
        '[["b alone","edited as it fails",null,true],"other"]',
      ])
    } finally {
      await bundler.dispose()
      cleanup()
    }
  })

  it('warns again of an import a module left as it was has of what another lacks, fails again on one restricted, and watches a linked package by its real path', async () => {
    const { 'node_modules/lib/package.json': manifest, 'node_modules/lib/main.js': main, 'node_modules/lib/other.js': _other, ...app } = TREE
    const { root, cleanup } = writeTree({ ...app, 'index.js': "import './a'\nimport './viaLib'\n", 'viaLib.js': "import { lib } from 'lib'\nglobalThis.result = lib\n", 'packages/lib/package.json': manifest, 'packages/lib/main.js': main, 'node_modules/lib': { link: '../packages/lib' } })
    // An ES module's exports are known of Babel's output alone.
    const babel = babelWorkers(fileURLToPath(import.meta.resolve('@babel/core')), { babelrc: false, configFile: false, compact: false, plugins: [fileURLToPath(import.meta.resolve('@babel/plugin-transform-modules-commonjs'))] })
    const restricted = restrictionsOf({ disallowedModules: ['forbidden'] }, root)
    const bundler = bundlerOf(root, { restrict: restricted, checkImports: true, babel })
    const change = (path, text) => {
      writeFileSync(join(root, path), text)
      bundler.changed(join(root, path), 'change')
    }
    try {
      const first = await bundler.get(request)
      assert.match(first.warnings.map(({ text }) => text).join(), /No matching export in "b\.js" for import "nothing"/u)
      const watched = ['packages/lib/main.js', 'packages/lib/package.json'].map((path) => join(root, path))
      assert.deepEqual(watched.filter((path) => first.files.has(path)), watched)
      change('shared.js', "export const shared = 'edited'\n")
      const second = await bundler.get(request)
      assert.deepEqual([second.warnings, watched.filter((path) => second.files.has(path))], [first.warnings, watched])
      change('packages/lib/package.json', '{ "name": "forbidden", "main": "main.js" }')
      assert.match(String(shownOf(await bundler.get(request))), /packages\/lib\/main\.js is of forbidden.*,viaLib\.js/u)
      change('shared.js', "export const shared = 'again'\n")
      assert.match(String(shownOf(await bundler.get(request))), /packages\/lib\/main\.js is of forbidden.*,viaLib\.js/u)
    } finally {
      await bundler.dispose()
      cleanup()
    }
  })

  it("serves and indexes its map, of its modules' own, as of the whole map", async () => {
    const { root, cleanup } = writeTree(TREE)
    const bundler = bundlerOf(root)
    try {
      const built = await bundler.get(request)
      const module = await bundler.get({ ...request, kind: 'map', entryFile: './b.js', shallow: true })
      assert.ok(module.ok && module.js.startsWith('__d('))
      for (const outcome of [built, module]) {
        const options = { projectRoot: root, routes: sourceRoutes(root, []) }
        for (const given of [{}, { urlServer: true }, { excludeSource: true }, { urlServer: true, excludeSource: true }]) assert.equal(outcomeSourceMap(outcome, { ...options, ...given }), servedSourceMap(outcome.map, { ...options, ...given }))
        const { mappings, sources } = JSON.parse(outcome.map)
        const [ofMap, own] = [indexMappings(mappings), outcome.index()]
        assert.equal(own.sources.length, sources.length)
        assert.ok(own.sources.includes(join(root, 'b.js')))
        for (let line = 1; line <= outcome.js.split('\n').length; line++) for (const column of [0, 6, 20]) assert.deepEqual(own.originalPositionFor(line, column), ofMap.originalPositionFor(line, column))
      }
    } finally {
      await bundler.dispose()
      cleanup()
    }
  })
})

for (const [format, options] of [['module', { runtime: createRequire(import.meta.url).resolve('metro-runtime/src/polyfills/require.js') }], ['bundle', {}]]) {
  describe(`a dev bundler of the ${format} format, of assets`, () => {
    it('reads one again after a change of it or of what is beside it, or where it was watched no more, and no other', async () => {
      const { root, cleanup } = writeTree({
        'index.js': "import './Logo'\nimport './text'\n",
        'Logo.js': "require('./img/logo.png')\n",
        'text.js': '',
        'img/logo.png': png(20, 10),
        'node_modules/react-native/package.json': { name: 'react-native' },
        'node_modules/react-native/Libraries/Image/AssetRegistry.js': 'exports.registerAsset = (asset) => (globalThis.assets = [asset.width, asset.height, asset.scales, asset.hash]).length\n',
      })
      const reads = []
      const host = { ...diskHost, readFile: (path) => (path.endsWith('.png') && reads.push(relative(join(root, 'img'), path)), diskHost.readFile(path)) }
      const bundler = createDevBundler({ projectRoot: root, esbuild, host, targetOptions: () => ({ define: {} }), ...options })
      const hashes = new Set()
      // Whether it read an image, and the asset as registered, its hash apart.
      const built = async () => {
        reads.length = 0
        const outcome = await bundler.get({ kind: 'bundle', entryFile: './index', platform: 'ios', dev: true, minify: false })
        assert.equal(outcome.ok, true, JSON.stringify(outcome.errors))
        const context = createContext({})
        runInContext(outcome.js, context)
        const [width, height, scales, hash] = JSON.parse(JSON.stringify(context.assets ?? [null, null, null, null]))
        hashes.add(hash)
        // Those the watcher is to watch, though it read none.
        return [reads.length > 0, width, height, scales, [...bundler.files().keys()].filter((path) => path.endsWith('.png') && existsSync(path)).map((path) => basename(path)).toSorted()]
      }
      const edit = (path, data, event = 'change') => {
        if (data === null) rmSync(join(root, path))
        else writeFileSync(join(root, path), data)
        bundler.changed(join(root, path), event)
      }
      try {
        assert.deepEqual(await built(), [true, 20, 10, [1], ['logo.png']])
        edit('text.js', '1\n')
        assert.deepEqual(await built(), [false, 20, 10, [1], ['logo.png']])
        assert.equal(hashes.size, 1)
        edit('img/logo.png', png(30, 15))
        assert.deepEqual(await built(), [true, 30, 15, [1], ['logo.png']])
        // Of a scale the resolver looks for none of.
        edit('img/logo@5x.png', png(150, 75), 'rename')
        assert.deepEqual(await built(), [true, 30, 15, [1, 5], ['logo.png', 'logo@5x.png']])
        edit('text.js', '2\n')
        assert.deepEqual(await built(), [false, 30, 15, [1, 5], ['logo.png', 'logo@5x.png']])
        edit('img/logo@5x.png', null, 'rename')
        assert.deepEqual(await built(), [true, 30, 15, [1], ['logo.png']])
        // Its hash of its scales, as before with logo.png alone.
        assert.equal(hashes.size, 3)
        // Imported no more, and after a reload watched no more; changed; imported again.
        edit('Logo.js', '')
        await built()
        bundler.changed()
        assert.deepEqual(await built(), [false, null, null, null, []])
        writeFileSync(join(root, 'img/logo.png'), png(40, 20))
        edit('Logo.js', "require('./img/logo.png')\n")
        assert.deepEqual(await built(), [true, 40, 20, [1], ['logo.png']])
      } finally {
        await bundler.dispose()
        cleanup()
      }
    })
  })
}

describe('a dev server, of /reload', () => {
  it('reloads the apps alone, of the bundles as the watcher\'s changes leave them, as `r` does (`b` builds them anew)', async () => {
    const calls = []
    const devBundler = { changed: (...args) => calls.push(args) }
    const { server } = createDevServer({ projectRoot: process.cwd(), esbuild, devBundler, gate: () => null })
    await new Promise((done) => {
      server.listen(0, '127.0.0.1', done)
    })
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/reload`, { method: 'POST' })
      assert.deepEqual([response.status, await response.text(), calls], [200, 'OK', []])
    } finally {
      server.close()
    }
  })
})

describe('a dev server, of the build each app with Fast Refresh runs', () => {
  const runtime = createRequire(import.meta.url).resolve('metro-runtime/src/polyfills/require.js')
  const label = (n) => `module.exports = 'label ${n}'\n`
  // -> { launch(path), edit(file, text), remove(file), refresh(), stop() }. launch() gets an app its bundle; ->
  // register(), which connects it to /hot; -> told(), what it was told since: each error, each update's
  // [isInitialUpdate, ...labels].
  const serving = async () => {
    const { root, cleanup } = writeTree({ 'index.js': "require('./label')\nrequire('./other')\n", 'label.js': label(1), 'other.js': label(1) })
    const devBundler = createDevBundler({ projectRoot: root, esbuild, runtime, targetOptions: () => ({ define: {} }) })
    const { server, hotUpdate, hotError, close } = createDevServer({ projectRoot: root, esbuild, devBundler, gate: () => null })
    await new Promise((done) => {
      server.listen(0, '127.0.0.1', done)
    })
    const url = `127.0.0.1:${server.address().port}`
    const launch = async (path = 'index.bundle') => {
      const entryPoint = `http://${url}/${path}?platform=ios`
      await (await fetch(entryPoint)).text()
      return async () => {
        const app = new WebSocket(`ws://${url}/hot`)
        const messages = []
        app.addEventListener('message', ({ data }) => {
          const { type, body } = JSON.parse(data)
          messages.push(type === 'update' ? [body.isInitialUpdate, ...[...body.added, ...body.modified].map(({ module: [, code] }) => /label \d/u.exec(code)[0])] : type)
        })
        await once(app, 'open')
        app.send(JSON.stringify({ type: 'register-entrypoints', entryPoints: [entryPoint] }))
        while (messages.at(-1) !== 'bundle-registered') await once(app, 'message')
        return async () => {
          // Answered after what was sent before it.
          app.send(JSON.stringify({ type: 'heartbeat' }))
          while (messages.at(-1) !== 'heartbeat') await once(app, 'message')
          return messages.splice(0).filter((message) => Array.isArray(message) || message === 'error')
        }
      }
    }
    return {
      launch,
      edit: (file, text) => {
        writeFileSync(join(root, file), text)
        devBundler.changed(join(root, file), 'change')
      },
      remove: (file) => {
        rmSync(join(root, file))
        devBundler.changed(join(root, file), 'rename')
      },
      refresh: async () => {
        for (const { key, before, after: built, good } of await devBundler.refresh()) {
          if (built.ok) hotUpdate(key, good, built, { recovered: !before.ok })
          else hotError({ type: 'TransformError' }, [key])
        }
      },
      stop: async () => {
        close()
        await devBundler.dispose()
        cleanup()
      },
    }
  }

  it('gives an app that connects what was built since its bundle was served, or the error of that, as Metro does', async () => {
    const { launch, edit, refresh, stop } = await serving()
    try {
      const register = await launch()
      edit('label.js', label(2))
      await refresh()
      const told = await register()
      assert.deepEqual(await told(), [[true, 'label 2']])
      edit('other.js', label(3))
      await refresh()
      assert.deepEqual(await told(), [[false, 'label 3']])
      edit('other.js', 'const broken = (\n')
      await refresh()
      assert.deepEqual(await told(), ['error'])
      // One of the bundle first served, launched before all of them.
      const late = await register()
      assert.deepEqual(await late(), ['error'])
      edit('other.js', label(4))
      await refresh()
      assert.deepEqual([await told(), await late()], [[[false, 'label 4']], [[false, 'label 2', 'label 4']]])
    } finally {
      await stop()
    }
  })

  it('updates each app from the build it runs, though another had the change built before the refresh', async () => {
    const { launch, edit, refresh, stop } = await serving()
    try {
      const first = await (await launch())()
      edit('label.js', label(2))
      const second = await (await launch())()
      await refresh()
      assert.deepEqual([await first(), await second()], [[[false, 'label 2']], []])
      edit('label.js', 'const broken = (\n')
      await launch()
      await refresh()
      assert.deepEqual([await first(), await second()], [['error'], ['error']])
      edit('label.js', label(2))
      await launch()
      await refresh()
      assert.deepEqual([await first(), await second()], [[[false]], [[false]]])
    } finally {
      await stop()
    }
  })

  it('updates an app of the entry another named otherwise first', async () => {
    const { launch, edit, refresh, stop } = await serving()
    try {
      await launch('index.js.bundle')
      const told = await (await launch())()
      edit('label.js', label(2))
      await refresh()
      assert.deepEqual(await told(), [[false, 'label 2']])
      edit('label.js', 'const broken = (\n')
      await refresh()
      assert.deepEqual(await told(), ['error'])
    } finally {
      await stop()
    }
  })

  it('tells an app of the error of its entry removed, which its URL then names no build of', async () => {
    const { launch, edit, remove, refresh, stop } = await serving()
    try {
      const told = await (await launch())()
      remove('index.js')
      await refresh()
      assert.deepEqual(await told(), ['error'])
      edit('index.js', "require('./label')\nrequire('./other')\n")
      await refresh()
      assert.deepEqual(await told(), [[false]])
    } finally {
      await stop()
    }
  })
})

describe("a dev server, of an app's WebSockets", () => {
  it('has an app killed go, though its connection ends of no close frame', async () => {
    const { server, broadcast, close } = createDevServer({ projectRoot: process.cwd(), esbuild, devBundler: {}, gate: () => null })
    await new Promise((done) => {
      server.listen(0, '127.0.0.1', done)
    })
    try {
      const { port } = server.address()
      const app = connect({ port, host: '127.0.0.1' })
      app.write(`GET /message HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${Buffer.alloc(16, 7).toString('base64')}\r\n\r\n`)
      await once(app, 'data')
      assert.equal(broadcast('devMenu'), 1)
      await once(app, 'data')
      app.end()
      // Of the server's side ended in turn.
      await once(app, 'end', { signal: AbortSignal.timeout(2000) })
      assert.equal(broadcast('devMenu'), 0)
    } finally {
      close()
    }
  })
})

describe('a dev server, of a module in a top-level assets/ directory', () => {
  it('serves its bundle and map, as an update names them, where an asset would be', async () => {
    const asked = []
    const devBundler = {
      get: (request) => (asked.push([request.kind, request.entryFile, request.shallow]), { ok: true, js: 'module', map: '{"version":3,"sources":[],"names":[],"mappings":""}' }),
      asset: () => null,
    }
    const { server } = createDevServer({ projectRoot: process.cwd(), esbuild, devBundler, gate: () => null })
    await new Promise((done) => {
      server.listen(0, '127.0.0.1', done)
    })
    try {
      const at = (path) => fetch(`http://127.0.0.1:${server.address().port}${path}`)
      const query = '?platform=ios&dev=true&minify=false&modulesOnly=true&runModule=false&shallow=true'
      assert.deepEqual([(await at(`/assets/icons.js.bundle${query}`)).status, (await at(`/assets/icons.js.map${query}`)).status], [200, 200])
      assert.deepEqual(asked, [['bundle', './assets/icons.js', true], ['map', './assets/icons.js', true]])
      // An asset, still.
      assert.equal(await (await at('/assets/img/logo.png?platform=ios')).text(), 'rn-serve: no such asset in a bundle served\n')
    } finally {
      server.close()
    }
  })
})

describe('a dev bundler, serving sources', () => {
  it('serves current sources from retained builds, including the last good build during errors, and drops evicted sources', async () => {
    const oldRuntime = createRequire(import.meta.url).resolve('metro-runtime-0.81/src/polyfills/require.js')
    for (const runtime of [null, oldRuntime]) {
      const tree = {
        'index.js': "globalThis.value = require('./dep')\n",
        'dep.js': "module.exports = 'first'\n",
        'other.js': "globalThis.value = 'other'\n",
        'private.js': "module.exports = 'unbundled'\n",
      }
      const { root, cleanup } = writeTree(tree)
      const bundler = createDevBundler({ projectRoot: root, esbuild, runtime, targetOptions: () => ({ define: {} }), maxBuilds: 1 })
      const request = { kind: 'bundle', entryFile: './index', platform: 'ios', dev: true, minify: false }
      const source = (file) => [bundler.sourceFile(join(root, file))?.toString() ?? null, bundler.readSource(join(root, file))]
      const edit = (file, text) => writeFileSync(join(root, file), text)
      try {
        assert.deepEqual(source('index.js'), [null, null])
        assert.equal((await bundler.get(request)).ok, true)
        assert.deepEqual(source('dep.js'), [tree['dep.js'], tree['dep.js']])
        // Source requests still read disk; only membership comes from the retained sets.
        edit('dep.js', "module.exports = 'edited'\n")
        assert.deepEqual(source('dep.js'), ["module.exports = 'edited'\n", "module.exports = 'edited'\n"])
        // Removed since: none, as of a file no build read, for a stack to be symbolicated without its code frame.
        rmSync(join(root, 'dep.js'))
        assert.deepEqual(source('dep.js'), [null, null])
        edit('dep.js', "module.exports = 'edited'\n")
        bundler.files().add(join(root, 'private.js'))
        assert.deepEqual(source('private.js'), [null, null])
        // The failed build no longer reads dep.js, but the running app's last good build did.
        edit('index.js', 'const broken = (\n')
        bundler.changed()
        assert.equal((await bundler.get(request)).ok, false)
        assert.notEqual(source('dep.js')[0], null)
        edit('index.js', 'globalThis.value = 2\n')
        bundler.changed()
        assert.equal((await bundler.get(request)).ok, true)
        assert.deepEqual(source('dep.js'), [null, null])
        assert.equal((await bundler.get({ ...request, entryFile: './other' })).ok, true)
        assert.deepEqual(source('index.js'), [null, null])
        assert.deepEqual(source('other.js'), [tree['other.js'], tree['other.js']])
        await bundler.dispose()
        assert.deepEqual(source('other.js'), [null, null])
      } finally {
        await bundler.dispose()
        cleanup()
      }
    }
  })
})

describe('a dev bundler, serving assets', () => {
  it('serves the assets of the last good build while a rebuild fails, as its app runs that', async () => {
    const { root, cleanup } = writeTree({
      'index.js': "globalThis.logo = require('./img/logo.png')\n",
      'img/logo.png': png(20, 10),
      'node_modules/react-native/package.json': { name: 'react-native' },
      'node_modules/react-native/Libraries/Image/AssetRegistry.js': 'exports.registerAsset = () => 1\n',
    })
    const bundler = createDevBundler({ projectRoot: root, esbuild, targetOptions: () => ({ define: {} }) })
    const request = { kind: 'bundle', entryFile: './index', platform: 'ios', dev: true, minify: false }
    const logo = () => bundler.asset('/assets/img', 'logo', 'png')?.name ?? null
    try {
      assert.equal((await bundler.get(request)).ok, true)
      assert.equal(logo(), 'logo')
      writeFileSync(join(root, 'index.js'), 'const broken = (\n')
      bundler.changed()
      assert.equal((await bundler.get(request)).ok, false)
      assert.equal(logo(), 'logo')
    } finally {
      await bundler.dispose()
      cleanup()
    }
  })
})

describe('a dev bundler, serving a module alone', () => {
  it('serves that of the last good build while a rebuild fails, as its app runs that', async () => {
    const { root, cleanup } = writeTree({ 'index.js': "require('./label')\nrequire('./other')\n", 'label.js': "module.exports = 'label'\n", 'other.js': '1\n' })
    const runtime = createRequire(import.meta.url).resolve('metro-runtime/src/polyfills/require.js')
    const bundler = createDevBundler({ projectRoot: root, esbuild, runtime, targetOptions: () => ({ define: {} }) })
    const request = { kind: 'bundle', entryFile: './index', platform: 'ios', dev: true, minify: false }
    const label = async () => (await bundler.get({ ...request, entryFile: './label.js', shallow: true }))?.index().sources
    try {
      assert.equal((await bundler.get(request)).ok, true)
      assert.deepEqual(await label(), [join(root, 'label.js')])
      writeFileSync(join(root, 'other.js'), 'const broken = (\n')
      bundler.changed(join(root, 'other.js'), 'change')
      assert.equal((await bundler.get(request)).ok, false)
      assert.deepEqual(await label(), [join(root, 'label.js')])
    } finally {
      await bundler.dispose()
      cleanup()
    }
  })
})
