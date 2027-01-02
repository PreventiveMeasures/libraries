import assert from 'node:assert/strict'
import { once } from 'node:events'
import { cpSync, existsSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join, relative } from 'node:path'
import { after, describe, it } from 'node:test'

import esbuild from 'esbuild'

import { keptLookups, resolutionOf } from '../src/resolution.js'
import { diskHost } from '@preventive/rn/src/defaults.js'
import { restrictionsOf } from '@preventive/rn/src/restrictions.js'
import { createDevBundler } from '../src/dev-bundler.js'
import { indexMappings } from '../src/mappings.js'
import { createDevServer } from '../src/serve.js'
import { outcomeSourceMap, servedSourceMap, sourceRoutes } from '../src/source-map.js'
import { METRO, OLD_RUNTIME, RUNTIME, commonJsBabel, png, run, runApp, writeTree } from './fixtures.js'
import { socket } from './rn-serve-app.js'

const REQUEST = { kind: 'bundle', entryFile: './index', platform: 'ios', dev: true, minify: false }
const devBundlerOf = (root, options = {}) => createDevBundler({ projectRoot: root, esbuild, targetOptions: () => ({ define: {} }), ...options })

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
    let listed = 0
    const kept = keptLookups({ ...diskHost, dirents: () => (listed++, []) })
    const changes = ['/a/x.js', '/a/y.js'].map((path) => ({ path, event: 'rename' }))
    for (const { path } of changes) kept.host.isFile(path)
    assert.deepEqual([kept.keeps(changes), listed], [true, 2])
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
    const devBundler = devBundlerOf(root, { runtime: RUNTIME, host })
    // A build of the bundle: the project's files it read, whether it listed any directory, and its result.
    const built = async () => {
      reads.length = 0
      lookups = 0
      const result = run((await devBundler.get(REQUEST)).js)
      return [reads.toSorted(), lookups > 0, result]
    }
    // An edit, the watcher seeing it.
    const edit = (path, text, event = 'change') => {
      writeFileSync(join(root, path), text)
      devBundler.changed(join(root, path), event)
    }
    try {
      assert.deepEqual(await built(), [['a.js', 'index.js'], true, 'one'])
      edit('a.js', "export const a = 'two'\n")
      assert.deepEqual(await built(), [['a.js'], false, 'two'])
      // A file added, and imported: it resolves, its directory listed anew.
      edit('b.js', "export const b = 'b'\n", 'rename')
      edit('a.js', "import { b } from './b'\nexport const a = 'three ' + b\n")
      assert.deepEqual(await built(), [['a.js', 'b.js'], true, 'three b'])
      // A file kept in memory, imported no more, then changed, then imported again: read again, as changed.
      edit('a.js', "export const a = 'four'\n")
      assert.deepEqual(await built(), [['a.js'], false, 'four'])
      edit('b.js', "export const b = 'b2'\n")
      assert.deepEqual(await built(), [[], false, 'four'])
      edit('a.js', "import { b } from './b'\nexport const a = 'five ' + b\n")
      assert.deepEqual(await built(), [['a.js', 'b.js'], false, 'five b2'])
      devBundler.changed()
      assert.deepEqual(await built(), [['a.js', 'b.js', 'index.js'], true, 'five b2'])
    } finally {
      await devBundler.dispose()
    }
  })
})

describe('a dev bundler, of a change as it builds, and of files no build reads', () => {
  // A dev bundler of a project of these files, its host calling onRead(path) as it reads one; -> { root,
  // built() (the bundle's result), devBundler, cleanup() }.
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
    const devBundler = devBundlerOf(root, { runtime: RUNTIME, host })
    const built = async () => run((await devBundler.get(REQUEST)).js)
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

  it('says a change was seen as it built, and refreshes from the build before, though a request had the change built', async () => {
    const { root, cleanup } = writeTree({ 'index.js': '' })
    const behind = []
    const readFile = (path) => {
      if (behind.length === 0 && path === join(root, 'index.js')) devBundler.changed(path, 'change')
      return diskHost.readFile(path)
    }
    const devBundler = devBundlerOf(root, { host: { ...diskHost, readFile, readFileAsync: undefined }, onBuild: (build) => behind.push(build.behind) })
    try {
      const first = await devBundler.get(REQUEST)
      const second = await devBundler.get(REQUEST)
      const [{ before, after: last }] = await devBundler.refresh()
      assert.deepEqual([before === first, last === second, behind], [true, true, [true, false]])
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
  const bundlerOf = (root, options = {}) => devBundlerOf(root, { runtime: RUNTIME, targetOptions: () => ({ define: {}, ...options }) })
  // What a build comes to, whatever ids its modules have.
  const shownOf = (outcome) => {
    if (!outcome.ok) return outcome.errors.map(({ text, location }) => [text, location?.file ?? null])
    const named = (id) => outcome.modules.get(id).name
    return {
      // Where its modules require each other, metro-runtime warns of it.
      result: runApp(outcome.js).result,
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
        const [kept, anew] = [shownOf(await bundler.get(REQUEST)), shownOf(await fresh.get(REQUEST))]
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
        [['b shared', 'shared', null, true], 'main'],
        [['b edited', 'edited', null, true], 'main'],
        [['b, string', 'edited', null, true], 'main'],
        'c.js',
        'c.js',
        [['b, string', 'edited as it fails', null, true], 'main'],
        [['b, string', 'edited as it fails', 'made', true], 'main'],
        [['b alone', 'edited as it fails', 'made', true], 'main'],
        [['b alone', 'edited as it fails', null, true], 'main'],
        [['b alone', 'edited as it fails', null, true], 'installed'],
        [['b alone', 'edited as it fails', null, true], 'other'],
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
    const bundler = bundlerOf(root, { restrict: restrictionsOf({ disallowedModules: ['forbidden'] }, root), checkImports: true, babel: commonJsBabel() })
    const change = (path, text) => {
      writeFileSync(join(root, path), text)
      bundler.changed(join(root, path), 'change')
    }
    try {
      const first = await bundler.get(REQUEST)
      assert.match(first.warnings.map(({ text }) => text).join(), /No matching export in "b\.js" for import "nothing"/u)
      const watched = ['packages/lib/main.js', 'packages/lib/package.json'].map((path) => join(root, path))
      assert.deepEqual(watched.filter((path) => first.files.has(path)), watched)
      change('shared.js', "export const shared = 'edited'\n")
      const second = await bundler.get(REQUEST)
      assert.deepEqual([second.warnings, watched.filter((path) => second.files.has(path))], [first.warnings, watched])
      change('packages/lib/package.json', '{ "name": "forbidden", "main": "main.js" }')
      assert.match(String(shownOf(await bundler.get(REQUEST))), /packages\/lib\/main\.js is of forbidden.*,viaLib\.js/u)
      change('shared.js', "export const shared = 'again'\n")
      assert.match(String(shownOf(await bundler.get(REQUEST))), /packages\/lib\/main\.js is of forbidden.*,viaLib\.js/u)
    } finally {
      await bundler.dispose()
      cleanup()
    }
  })

  it("serves and indexes its map, of its modules' own, as of the whole map", async () => {
    const { root, cleanup } = writeTree(TREE)
    const bundler = bundlerOf(root)
    try {
      const built = await bundler.get(REQUEST)
      const module = await bundler.get({ ...REQUEST, kind: 'map', entryFile: './b.js', shallow: true })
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

for (const [format, runtime] of [['module', RUNTIME], ['bundle', null]]) {
  describe(`a dev bundler of the ${format} format, of assets`, () => {
    it('reads one again after a change of it or of what is beside it, or where it was watched no more, and no other', async () => {
      const { root, cleanup } = writeTree({
        'index.js': "import './Logo'\nimport './text'\n",
        'Logo.js': "require('./img/logo.png')\n",
        'text.js': '',
        'img/logo.png': png(20, 10),
        'node_modules/react-native/package.json': { name: 'react-native' },
        'node_modules/react-native/Libraries/Image/AssetRegistry.js': 'exports.registerAsset = (asset) => (globalThis.result = [asset.width, asset.height, asset.scales, asset.hash]).length\n',
      })
      const reads = []
      const host = { ...diskHost, readFile: (path) => (path.endsWith('.png') && reads.push(relative(join(root, 'img'), path)), diskHost.readFile(path)) }
      const bundler = devBundlerOf(root, { runtime, host })
      const hashes = new Set()
      // Whether it read an image, and the asset as registered, its hash apart.
      const built = async () => {
        reads.length = 0
        const outcome = await bundler.get(REQUEST)
        assert.equal(outcome.ok, true, JSON.stringify(outcome.errors))
        const [width, height, scales, hash] = run(outcome.js) ?? [null, null, null, null]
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

describe('a dev server', () => {
  // One of `devBundler`, closed as the test `t` ends. -> (path, init) => its response
  const serverOf = async (t, devBundler) => {
    const { server } = createDevServer({ projectRoot: process.cwd(), esbuild, devBundler, gate: () => null })
    await new Promise((done) => {
      server.listen(0, '127.0.0.1', done)
    })
    t.after(() => server.close())
    return (path, init) => fetch(`http://127.0.0.1:${server.address().port}${path}`, init)
  }

  it('of /reload, reloads the apps alone, of the bundles as the watcher\'s changes leave them, as `r` does (`b` builds them anew)', async (t) => {
    const calls = []
    const at = await serverOf(t, { changed: (...args) => calls.push(args) })
    const response = await at('/reload', { method: 'POST' })
    assert.deepEqual([response.status, await response.text(), calls], [200, 'OK', []])
  })

  it('serves the bundle and map of a module in a top-level assets/ directory, as an update names them, where an asset would be', async (t) => {
    const asked = []
    const at = await serverOf(t, {
      get: (request) => (asked.push([request.kind, request.entryFile, request.shallow]), { ok: true, js: 'module', map: '{"version":3,"sources":[],"names":[],"mappings":""}' }),
      asset: () => null,
    })
    const query = '?platform=ios&dev=true&minify=false&modulesOnly=true&runModule=false&shallow=true'
    assert.deepEqual([(await at(`/assets/icons.js.bundle${query}`)).status, (await at(`/assets/icons.js.map${query}`)).status], [200, 200])
    assert.deepEqual(asked, [['bundle', './assets/icons.js', true], ['map', './assets/icons.js', true]])
    // An asset, still.
    assert.equal(await (await at('/assets/img/logo.png?platform=ios')).text(), 'rn-serve: no such asset in a bundle served\n')
  })
})

describe('a dev server, of apps with Fast Refresh', () => {
  const label = (n) => `module.exports = 'label ${n}'\n`

  it('updates each from the build it was served, whichever had the last built and however it names the entry, or tells it the error of that', async (t) => {
    const { root, cleanup } = writeTree({ 'index.js': "require('./a')\nrequire('./b')\n", 'a.js': label(1), 'b.js': label(1) })
    const bundler = devBundlerOf(root, { runtime: RUNTIME })
    const { server, close, hotUpdate, hotError } = createDevServer({ projectRoot: root, esbuild, devBundler: bundler, gate: () => null })
    t.after(async () => {
      close()
      await bundler.dispose()
      cleanup()
    })
    await once(server.listen(0, '127.0.0.1'), 'listening')
    const url = `http://127.0.0.1:${server.address().port}`
    // An app served its bundle. -> connect() -> told(), each update since, [initial, ...labels], or its error.
    const launch = async (entry) => {
      const entryPoints = [`${url}/${entry}.bundle?platform=ios`]
      await (await fetch(entryPoints[0])).text()
      return async () => {
        const { ws, messages } = await socket(`${url}/hot`)
        ws.send(JSON.stringify({ type: 'register-entrypoints', entryPoints }))
        return async () => {
          ws.send('{"type":"heartbeat"}')
          while (messages.at(-1)?.type !== 'heartbeat') await once(ws, 'message')
          return messages.splice(0).flatMap(({ type, body }) => (type === 'update' ? [body.isInitialUpdate, ...body.modified.map(({ module: [, code] }) => /label \d/u.exec(code)[0])] : type === 'error' ? type : []))
        }
      }
    }
    const edit = (name, code) => {
      if (code === null) rmSync(join(root, name))
      else writeFileSync(join(root, name), code)
      bundler.changed(join(root, name), code === null ? 'rename' : 'change')
    }
    const refresh = async () => {
      for (const { request, before, after: built, good } of await bundler.refresh()) {
        if (built.ok) hotUpdate(request, good, built, { recovered: !before.ok })
        else hotError({}, [request])
      }
    }
    const connect = await launch('index')
    edit('a.js', label(2))
    await refresh()
    const app = await connect()
    assert.deepEqual(await app(), [true, 'label 2'])
    edit('a.js', label(3))
    const other = await (await launch('index.js'))()
    await refresh()
    assert.deepEqual([await app(), await other()], [[false, 'label 3'], []])
    edit('b.js', 'const = 1')
    await refresh()
    assert.deepEqual([await app(), await other(), await (await connect())()], [['error'], ['error'], ['error']])
    edit('b.js', label(4))
    await refresh()
    assert.deepEqual([await app(), await other()], [[false, 'label 4'], [false, 'label 4']])
    edit('index.js', null)
    await refresh()
    assert.deepEqual(await app(), ['error'])
  })
})

describe('a dev bundler, serving sources', () => {
  for (const [format, runtime] of [['bundle', null], ['module', OLD_RUNTIME]]) {
    it(`serves current sources from retained builds, including the last good build during errors, and drops evicted sources, of the ${format} format`, async () => {
      const tree = {
        'index.js': "globalThis.value = require('./dep')\n",
        'dep.js': "module.exports = 'first'\n",
        'other.js': "globalThis.value = 'other'\n",
        'private.js': "module.exports = 'unbundled'\n",
      }
      const EDITED = "module.exports = 'edited'\n"
      const { root, cleanup } = writeTree(tree)
      const bundler = devBundlerOf(root, { runtime, maxBuilds: 1 })
      const source = (file) => [bundler.sourceFile(join(root, file))?.toString() ?? null, bundler.readSource(join(root, file))]
      const edit = (file, text) => writeFileSync(join(root, file), text)
      try {
        assert.deepEqual(source('index.js'), [null, null])
        assert.equal((await bundler.get(REQUEST)).ok, true)
        assert.deepEqual(source('dep.js'), [tree['dep.js'], tree['dep.js']])
        // Source requests still read disk; only membership comes from the retained sets.
        edit('dep.js', EDITED)
        assert.deepEqual(source('dep.js'), [EDITED, EDITED])
        // Removed since: none, as of a file no build read, for a stack to be symbolicated without its code frame.
        rmSync(join(root, 'dep.js'))
        assert.deepEqual(source('dep.js'), [null, null])
        edit('dep.js', EDITED)
        bundler.files().add(join(root, 'private.js'))
        assert.deepEqual(source('private.js'), [null, null])
        // The failed build no longer reads dep.js, but the running app's last good build did.
        edit('index.js', 'const broken = (\n')
        bundler.changed()
        assert.equal((await bundler.get(REQUEST)).ok, false)
        assert.deepEqual(source('dep.js'), [EDITED, EDITED])
        if (format === 'module') assert.equal((await bundler.get({ ...REQUEST, entryFile: './dep.js', shallow: true }))?.ok, true)
        edit('index.js', 'globalThis.value = 2\n')
        bundler.changed()
        assert.equal((await bundler.get(REQUEST)).ok, true)
        assert.deepEqual(source('dep.js'), [null, null])
        assert.equal((await bundler.get({ ...REQUEST, entryFile: './other' })).ok, true)
        assert.deepEqual(source('index.js'), [null, null])
        assert.deepEqual(source('other.js'), [tree['other.js'], tree['other.js']])
        await bundler.dispose()
        assert.deepEqual(source('other.js'), [null, null])
      } finally {
        await bundler.dispose()
        cleanup()
      }
    })
  }
})

describe('a dev bundler, serving assets', () => {
  it('serves the assets of the last good build while a rebuild fails, as its app runs that', async () => {
    const { root, cleanup } = writeTree({
      'index.js': "globalThis.logo = require('./img/logo.png')\n",
      'img/logo.png': png(20, 10),
      'node_modules/react-native/package.json': { name: 'react-native' },
      'node_modules/react-native/Libraries/Image/AssetRegistry.js': 'exports.registerAsset = () => 1\n',
    })
    const bundler = devBundlerOf(root)
    const logo = () => bundler.asset('/assets/img', 'logo', 'png')?.name ?? null
    try {
      assert.equal((await bundler.get(REQUEST)).ok, true)
      assert.equal(logo(), 'logo')
      writeFileSync(join(root, 'index.js'), 'const broken = (\n')
      bundler.changed()
      assert.equal((await bundler.get(REQUEST)).ok, false)
      assert.equal(logo(), 'logo')
    } finally {
      await bundler.dispose()
      cleanup()
    }
  })

  it("names one of a watch folder as Metro's server does", async () => {
    const { root, cleanup } = writeTree({
      'app/index.js': "require('../shared/logo.png')\n",
      'shared/logo.png': png(20, 10),
      'node_modules/react-native/package.json': { name: 'react-native' },
      'node_modules/react-native/Libraries/Image/AssetRegistry.js': 'exports.registerAsset = () => 1\n',
    })
    const bundler = devBundlerOf(join(root, 'app'), { metro: { ...METRO, watchFolders: [root] } })
    try {
      await bundler.get(REQUEST)
      assert.ok(bundler.asset('/assets/[metro-watchFolders]/0/shared', 'logo', 'png'))
    } finally {
      await bundler.dispose()
      cleanup()
    }
  })
})
