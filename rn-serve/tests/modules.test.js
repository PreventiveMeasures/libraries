import assert from 'node:assert/strict'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { SourceMap, createRequire } from 'node:module'
import { join, relative } from 'node:path'
import { after, afterEach, describe, it } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { runInContext } from 'node:vm'

import esbuild from 'esbuild'

import { bundleRequest } from '../src/bundle-url.js'
import { hotUpdate, moduleName, moduleUrls } from '../src/hot.js'
import { createLoadCache } from '../src/load-cache.js'
import { createModuleBundler } from '../src/modules.js'
import { restrictionsOf } from '@preventive/rn/src/restrictions.js'
import { prelude } from '@preventive/rn/src/serializer.js'
import { ASSET_REGISTRY, OLD_RUNTIME, RUNTIME, commonJsBabel, failureOf, linked, png, run, runApp, writeTree } from './fixtures.js'

const PRELUDE = prelude('true', 'development')

// As react-native sets Fast Refresh up before the entry (setUpReactRefresh):
// react-refresh's runtime, its refreshes and full refreshes counted.
const INITIALIZE_CORE = [
  "const Refresh = require('react-refresh/runtime')",
  'const perform = Refresh.performReactRefresh',
  'Refresh.performReactRefresh = () => { globalThis.refreshes++; return perform() }',
  'Refresh.performFullRefresh = (reason) => { globalThis.fullRefreshes.push(reason) }',
  'globalThis.__ReactRefresh = Refresh',
  "globalThis.log.push('InitializeCore')",
  '',
].join('\n')

const APP = {
  'index.js': "import { Greeting } from './Greeting'\nimport { logo } from './Logo'\nlog.push('index')\nglobalThis.app = { Greeting, logo }\n",
  'Greeting.js': "import { label } from './label'\nlog.push('Greeting')\nexport function Greeting() {\n  return 'Hello ' + label\n}\n",
  'label.js': "log.push('label')\nexport const label = 'world'\n",
  // CommonJS, strict, with an optional dependency, which isn't there.
  'Logo.js': "'use strict'\nlet flash = 'none'\ntry {\n  flash = require('@shopify/flash-list')\n} catch (error) {\n  flash = error.code\n}\nlet strict = false\ntry {\n  undeclared = 1\n} catch {\n  strict = true\n}\nexports.logo = { id: require('./img/logo.png'), flash, strict }\n",
  'img/logo.png': png(20, 10),
  'polyfill.js': "globalThis.log = ['polyfill']\nglobalThis.refreshes = 0\nglobalThis.fullRefreshes = []\n",
  'node_modules/react-native/package.json': { name: 'react-native', version: '0.81.0' },
  'node_modules/react-native/Libraries/Core/InitializeCore.js': INITIALIZE_CORE,
  // Metro runs the setup before the entry only where the app's graph has it.
  'node_modules/react-native/Libraries/Image/AssetRegistry.js': `require('../Core/InitializeCore')\n${ASSET_REGISTRY}`,
  ...linked('react-refresh'),
}

const CLIENT = 'http://localhost:8081/index.bundle?platform=ios&dev=true'

// A bundler of the project in `root`, of its polyfill.js, as rn-serve makes one of a dev bundle for iOS.
const bundlerOf = (root, options = {}) => createModuleBundler({ entry: 'index.js', platform: 'ios', esbuild, projectRoot: root, runtime: RUNTIME, polyfills: [join(root, 'polyfill.js')], prelude: PRELUDE, define: { __DEV__: 'true' }, cache: new Map(), ...options })

// An app running a bundle's first build. -> { first, context, rebuild(),
// inject(update) }: the build, the app's global object, another build, and an
// update injected, its refresh done.
const running = async (root, options) => {
  const { rebuild } = bundlerOf(root, options)
  const first = await rebuild()
  const { context, inject } = runApp(first.js)
  return { first, context, rebuild, inject: async (update) => {
    inject(update)
    await sleep(60)
  } }
}
const value = (context, expression) => JSON.parse(runInContext(`JSON.stringify(${expression})`, context))
const idOf = ({ modules }, name) => [...modules.values()].find((record) => record.name === name).id
const namesOf = (updated, { modules }) => updated.map(({ module: [id] }) => modules.get(id).name)

describe('the module format, of names JSON and JavaScript read otherwise', () => {
  // A package named __proto__, which a key of JSON.stringify() in code would make the prototype of the
  // module's dependency map; and a file named with U+2028, which ends a string literal before ES2019.
  const LS = String.fromCodePoint(0x2028)
  const { root, cleanup } = writeTree({
    'index.js': `import proto from '__proto__'\nimport separated from './a${LS}b'\nglobalThis.result = [proto, separated]\n`,
    [`a${LS}b.js`]: "export default 'separated'\n",
    'node_modules/__proto__/package.json': { name: '__proto__', main: 'index.js' },
    'node_modules/__proto__/index.js': "module.exports = 'proto'\n",
  })
  after(cleanup)

  it('requires each, its name in its definition escaped', async () => {
    const { js } = await bundlerOf(root, { polyfills: [] }).rebuild()
    assert.ok(!js.includes(LS))
    assert.deepEqual(run(js), ['proto', 'separated'])
  })
})

describe("the module format, of a function's name, a module's `this` and an import of types alone", () => {
  const { root, cleanup } = writeTree({
    'index.ts': "import { A } from './types'\nconst f = (function () {\n  return function f() {}\n})()\nglobalThis.result = [f.name, this === globalThis, 1 as A]\n",
    'types.ts': 'export type A = number\n',
  })
  after(cleanup)

  it("keeps the name, has `this` the global object, as Metro's, and leaves out the import, as TypeScript does", async () => {
    const { js, modules } = await bundlerOf(root, { entry: 'index.ts', polyfills: [] }).rebuild()
    assert.deepEqual([modules.size, run(js)], [1, ['f', true, 1]])
  })

  it('keeps an import Babel left', async () => {
    const babel = () => Promise.resolve("import { A } from './index.ts'\n")
    const { modules } = await bundlerOf(root, { entry: 'index.ts', polyfills: [], babel, esm: true }).rebuild()
    assert.deepEqual(modules.values().next().value.deps, [0])
  })
})

describe('the module format, of a deep graph with shared dependencies and a cycle', () => {
  const count = 96
  const { root, cleanup } = writeTree({
    'index.js': "globalThis.result = require('./m0').value\n",
    'shared.js': 'exports.step = 1\n',
    ...Object.fromEntries(Array.from({ length: count }, (_, i) => [`m${i}.js`, i === count - 1
      ? "exports.value = require('./shared').step; exports.first = () => require('./m0')\n"
      : `exports.value = require('./m${i + 1}').value + require('./shared').step\n`])),
  })
  after(cleanup)

  it('finishes each module once, including dependencies found by cached modules on a later build', async () => {
    const modules = bundlerOf(root, { polyfills: [] })
    for (let build = 0; build < 2; build++) {
      const progress = []
      const result = await modules.rebuild((done, total) => progress.push([done, total]))
      assert.equal(result.modules.size, count + 2)
      assert.equal(run(result.js), count)
      assert.deepEqual(progress.map(([done]) => done), Array.from({ length: count + 2 }, (_, i) => i + 1))
      assert.deepEqual(progress.at(-1), [count + 2, count + 2])
    }
  })
})

describe('hotUpdate', () => {
  it('ignores reused and equivalent records, and notices dependency ids and their order changing', () => {
    const record = { id: 0, name: 'index.js', factory: 'function () {}', deps: [1, 2] }
    const update = (next) => hotUpdate({ modules: new Map([[0, record]]) }, { modules: new Map([[0, next]]), version: 1 }, CLIENT)
    assert.equal(update(record), null)
    assert.equal(update({ ...record, deps: [1, 2] }), null)
    for (const deps of [[2, 1], [1, 3], [1], []]) {
      const { added, modified, deleted } = update({ ...record, deps })
      assert.deepEqual([added, modified.map(({ module: [id] }) => id), deleted], [[], [0], []], String(deps))
    }
  })
})

describe('the module format', () => {
  const { root, cleanup } = writeTree(APP)
  after(cleanup)
  const edit = (file, contents) => writeFileSync(join(root, file), contents)
  // What a test edits, adds or keeps there, as it was.
  afterEach(() => {
    for (const file of ['index.js', 'Greeting.js', 'label.js', 'polyfill.js']) edit(file, APP[file])
    for (const added of ['extra.js', 'store']) rmSync(join(root, added), { recursive: true, force: true })
  })

  for (const [version, runtime] of [['0.88', RUNTIME], ['0.78', OLD_RUNTIME]]) {
    it(`reuses unchanged runtime scripts, rebuilding edited scripts and keeping their maps current, with react-native ${version}'s runtime`, async () => {
      const transformed = []
      const counting = { ...esbuild, transform: (code, options) => (transformed.push(options.sourcefile), esbuild.transform(code, options)) }
      const ids = new Map()
      const modules = bundlerOf(root, { runtime, ids, esbuild: counting })
      const first = await modules.rebuild()
      assert.equal(transformed.length, 2)
      transformed.length = 0
      const again = await modules.rebuild()
      assert.deepEqual([again.js, again.map], [first.js, first.map])
      assert.equal(transformed.length, 0)
      edit('polyfill.js', APP['polyfill.js'].replace("['polyfill']", "['edited polyfill']"))
      const changed = await modules.rebuild()
      assert.deepEqual(transformed, ['polyfill.js'])
      assert.equal(runApp(changed.js).context.log[0], 'edited polyfill')
      const fresh = await bundlerOf(root, { runtime, ids }).rebuild()
      assert.deepEqual([changed.js, changed.map], [fresh.js, fresh.map])
      // A failed edit must not serve the previous successful script.
      edit('polyfill.js', 'const broken = (\n')
      await assert.rejects(modules.rebuild(), /Build failed/u)
      edit('polyfill.js', APP['polyfill.js'])
      const restored = await modules.rebuild()
      assert.deepEqual([restored.js, restored.map], [first.js, first.map])
    })
  }

  it("makes the bundle, and its map, each as it is first asked for, each module's record and definition the build before's where it is the same, to the bundle built anew", async () => {
    const kept = { ids: new Map(), builds: new Map(), cache: new Map() }
    const first = await bundlerOf(root, kept).rebuild()
    assert.equal(typeof Object.getOwnPropertyDescriptor(first, 'js').get, 'function', 'made as it is asked for')
    const again = await bundlerOf(root, kept).rebuild()
    assert.ok([...again.modules].every(([id, record]) => record === first.modules.get(id)))
    edit('label.js', APP['label.js'].replace("'world'", "'edited world'"))
    const edited = await bundlerOf(root, kept).rebuild()
    assert.deepEqual([...edited.modules.values()].filter((record) => record !== first.modules.get(record.id)).map(({ name }) => name), ['label.js'])
    const anew = await bundlerOf(root, { ids: kept.ids }).rebuild()
    assert.deepEqual([edited.js === anew.js, edited.map === anew.map], [true, true])
    assert.match(edited.js, /edited world/u)
  })

  it("keeps each module's build in a store, which a run after takes, building none, to the same bundle", async () => {
    let built = 0
    const counting = { ...esbuild, build: (...args) => (built++, esbuild.build(...args)) }
    // A run of its own: its own module ids, builds and files in memory.
    // A build of it, its store's pack written as it ends.
    const runOf = async () => {
      const store = createLoadCache(join(root, 'store'), { esbuild })(null)
      store.start()
      const result = await bundlerOf(root, { esbuild: counting, store }).rebuild()
      await store.finish().written
      return result
    }
    const first = await runOf()
    const made = built
    assert.ok(made > 0)
    const second = await runOf()
    assert.equal(built, made)
    // Each module the same, by its name, though of other ids, which a
    // run gives as it reaches each.
    const shape = ({ modules }) => [...modules.values()].map(({ name, factory }) => [name, factory]).toSorted(([a], [b]) => (a < b ? -1 : 1))
    assert.deepEqual(shape(second), shape(first))
    assert.deepEqual(value(runApp(second.js).context, 'app'), value(runApp(first.js).context, 'app'))
    edit('label.js', `${APP['label.js']}// Edited.\n`)
    await runOf()
    assert.equal(built, made + 1)
  })

  it("runs as Metro's: the prelude, metro-runtime's require and the polyfills, what runs before the entry, then the entry", async () => {
    const { js, modules, entryId } = await bundlerOf(root).rebuild()
    assert.ok(js.startsWith(`${PRELUDE}\n(function (global) {\n`))
    assert.ok(js.endsWith(`__r(${entryId});\n`))
    assert.equal(modules.get(entryId).name, 'index.js')
    const { context } = runApp(js)
    assert.deepEqual(value(context, 'log'), ['polyfill', 'InitializeCore', 'label', 'Greeting', 'index'])
    assert.equal(value(context, 'app.Greeting()'), 'Hello world')
    // The optional dependency fails as Node's would, in its try block; the module stays strict.
    assert.deepEqual(value(context, '{ ...app.logo, id: typeof app.logo.id }'), { id: 'number', flash: 'MODULE_NOT_FOUND', strict: true })
    const alone = await bundlerOf(root, { entry: 'label.js' }).rebuild()
    assert.deepEqual(value(runApp(alone.js).context, 'log'), ['polyfill', 'label'])
  })

  it('keeps each module strict that was, minified too', async () => {
    const { js } = await bundlerOf(root, { minify: true }).rebuild()
    assert.equal(value(runApp(js).context, 'app.logo.strict'), true)
  })

  it('maps each line of a module to its source', async () => {
    const { js, map } = await bundlerOf(root).rebuild()
    const lines = js.split('\n')
    const line = lines.findIndex((text) => text.includes('return "Hello " + import_label.label'))
    const { originalSource, originalLine } = new SourceMap(JSON.parse(map)).findEntry(line, lines[line].indexOf('return'))
    assert.deepEqual([originalSource, originalLine + 1], ['Greeting.js', 4])
  })

  it('refreshes a module of components alone, as Fast Refresh does, where it is edited', async () => {
    const { first, context, rebuild, inject } = await running(root)
    edit('Greeting.js', APP['Greeting.js'].replace("'Hello '", "'Hi '"))
    const second = await rebuild()
    const update = hotUpdate(first, second, CLIENT)
    assert.deepEqual([update.added, update.deleted, namesOf(update.modified, second)], [[], [], ['Greeting.js']])
    await inject(update)
    // Run anew alone, its importer not; refreshed, not reloaded.
    assert.deepEqual(value(context, 'log').slice(5), ['Greeting'])
    assert.deepEqual(value(context, '[refreshes, fullRefreshes]'), [1, []])
    assert.equal(value(context, `__r(${idOf(second, 'Greeting.js')}).Greeting()`), 'Hi world')
  })

  it('runs anew the importers of a module that is no boundary, up to one that is', async () => {
    const { first, context, rebuild, inject } = await running(root)
    edit('label.js', APP['label.js'].replace("'world'", "'there'"))
    await inject(hotUpdate(first, await rebuild(), CLIENT))
    assert.deepEqual(value(context, 'log').slice(5), ['label', 'Greeting'])
    assert.deepEqual(value(context, '[refreshes, fullRefreshes]'), [1, []])
  })

  it('reloads where no module up to the entry is a boundary', async () => {
    const { first, context, rebuild, inject } = await running(root)
    edit('index.js', `${APP['index.js']}log.push('edited')\n`)
    await inject(hotUpdate(first, await rebuild(), CLIENT))
    assert.equal(value(context, 'fullRefreshes.length'), 1)
  })

  it('adds a module an edit imports, and deletes one none imports any more', async () => {
    const { first, context, rebuild, inject } = await running(root)
    edit('extra.js', "export const extra = '!'\n")
    edit('Greeting.js', `import { extra } from './extra'\n${APP['Greeting.js'].replace("'Hello ' + label", "'Hello ' + label + extra")}`)
    const second = await rebuild()
    const update = hotUpdate(first, second, CLIENT)
    assert.deepEqual(namesOf(update.added, second), ['extra.js'])
    await inject(update)
    assert.equal(value(context, `__r(${idOf(second, 'Greeting.js')}).Greeting()`), 'Hello world!')
    edit('Greeting.js', APP['Greeting.js'])
    assert.deepEqual(hotUpdate(second, await rebuild(), CLIENT).deleted, [idOf(second, 'extra.js')])
  })

  it("names each module's code and map as Metro does, for the module alone, and its importers up to the entry", async () => {
    const { rebuild } = bundlerOf(root)
    const first = await rebuild()
    edit('label.js', APP['label.js'].replace("'world'", "'there'"))
    const second = await rebuild()
    const update = hotUpdate(first, second, 'http://10.0.0.2:8081/index.bundle?platform=ios&dev=true&lazy=true&excludeSource=true')
    const [{ module: [id, code], sourceURL, sourceMappingURL }] = update.modified
    assert.equal(sourceMappingURL, 'http://10.0.0.2:8081/label.js.map?platform=ios&dev=true&lazy=true&minify=false&modulesOnly=true&runModule=false&shallow=true')
    assert.equal(sourceURL, 'http://10.0.0.2:8081/label.js.bundle//&platform=ios&dev=true&lazy=true&minify=false&modulesOnly=true&runModule=false&shallow=true')
    assert.ok(code.endsWith(`//# sourceMappingURL=${sourceMappingURL}\n//# sourceURL=${sourceURL}\n`))
    const inverse = JSON.parse(/,(\{[^}]*\})\);\n\/\/# sourceMappingURL/u.exec(code)[1])
    const [greeting, index] = [idOf(second, 'Greeting.js'), idOf(second, 'index.js')]
    assert.deepEqual(inverse, { [id]: [greeting], [greeting]: [index], [index]: [] })
    assert.equal(hotUpdate(second, second, CLIENT), null)
    // Unless the client is to know a build failed no more.
    assert.deepEqual(hotUpdate(second, { ...second, version: 3 }, CLIENT, { always: true }), { revisionId: '3', isInitialUpdate: false, added: [], modified: [], deleted: [] })
  })

  it('fails on an import that resolves to nothing but in a try block, as esbuild does, and says what it read', async () => {
    const { rebuild } = bundlerOf(root)
    const { size } = (await rebuild()).modules
    edit('label.js', "import './missing'\nexport const label = 1\n")
    const error = await failureOf(rebuild())
    assert.match(error?.errors?.[0]?.text ?? '', /Could not resolve "\.\/missing"/u)
    assert.ok(error.files.includes(join(root, 'missing.js')), String(error.files))
    edit('label.js', APP['label.js'])
    assert.equal((await rebuild()).modules.size, size)
  })
})

describe('the module format, with metro-runtime 0.81 (react-native 0.78)', () => {
  const { root, cleanup } = writeTree({
    ...APP,
    // As Babel's preset makes a module CommonJS: its exports values.
    'Greeting.js': "Object.defineProperty(exports, '__esModule', { value: true })\nlog.push('Greeting')\nexports.Greeting = function Greeting() {\n  return 'Hello'\n}\n",
    'Card.js': "log.push('Card')\nexport function Card() {\n  return 'card'\n}\n",
    'index.js': "import 'react-native/Libraries/Image/AssetRegistry'\nimport { Greeting } from './Greeting'\nimport { Card } from './Card'\nlog.push('index')\nglobalThis.app = { Greeting, Card }\n",
  })
  after(cleanup)
  // How often the app refreshed, and reloaded, of an edit.
  const edited = async (file, from, to) => {
    const { first, context, rebuild, inject } = await running(root, { runtime: OLD_RUNTIME })
    writeFileSync(join(root, file), readFileSync(join(root, file), 'utf8').replace(from, to))
    await inject(hotUpdate(first, await rebuild(), CLIENT))
    return value(context, '[refreshes, fullRefreshes.length]')
  }

  it('refreshes a module whose exports are values, as Babel makes them', async () => {
    assert.deepEqual(await edited('Greeting.js', "'Hello'", "'Hi'"), [1, 0])
  })

  it("reloads where esbuild makes one CommonJS, its exports getters, which this runtime takes for no boundary", async () => {
    assert.deepEqual(await edited('Card.js', "'card'", "'Card'"), [0, 1])
  })
})

describe("the module format, of the project's Babel output, its imports require calls", () => {
  const { root, cleanup } = writeTree({
    ...APP,
    'index.js': "import cond from 'cond'\nimport { load } from './optional'\nglobalThis.result = { cond, required: require('./required'), own: require('cond') }\nload().next().value.catch((error) => { result.optional = error.code })\n",
    // As Babel leaves `await import()`, of what isn't installed.
    'optional.js': "export function* load() {\n  try {\n    yield import('nowhere')\n  } catch {}\n}\n",
    'required.js': "module.exports = require('cond')\n",
    // As the package's exports have it, for an import and for a require call.
    'node_modules/cond/package.json': { name: 'cond', exports: { import: './esm.js', require: './cjs.js' } },
    'node_modules/cond/esm.js': "export default 'import'\n",
    'node_modules/cond/cjs.js': "module.exports = 'require'\n",
  })
  after(cleanup)

  it("resolves an import Babel makes a require call as an ESM import, the file's own require as one, and leaves an optional import() to reject, as Metro does", async () => {
    const { js } = await bundlerOf(root, { babel: commonJsBabel() }).rebuild()
    const { context } = runApp(js)
    await sleep(1)
    assert.deepEqual(value(context, 'result'), { cond: 'import', required: 'require', own: 'require', optional: 'MODULE_NOT_FOUND' })
  })
})

describe("the module format, of babel-plugin-module-resolver's aliases", () => {
  const { root, cleanup } = writeTree({
    ...APP,
    'index.js': "import { a } from '#lib/a'\nglobalThis.result = { a, b: require('#lib/b') }\n",
    'lib/a.js': "export const a = 'a'\n",
    'lib/b.js': "module.exports = 'b'\n",
  })
  after(cleanup)

  it('maps each import Babel leaves of an alias as module-resolver maps it, as it resolves it', async () => {
    const aliases = { alias: { '#lib': './lib' }, cwd: root }
    const babel = commonJsBabel([fileURLToPath(import.meta.resolve('babel-plugin-module-resolver')), aliases])
    const babelPlugins = () => Promise.resolve(new Map([['transform-modules-commonjs', {}], ['module-resolver', aliases]]))
    const { js } = await bundlerOf(root, { babel, babelPlugins }).rebuild()
    assert.deepEqual(runApp(js).result, { a: 'a', b: 'b' })
    // Its require calls of the specifiers as written: Babel left them.
    assert.match(js, /"#lib\/a":0/u)
  })
})

describe("the module format, of rn.config.json's restrictions", () => {
  const { root, cleanup } = writeTree({ 'package.json': { name: 'app' }, ...APP, 'linked.js': { link: 'private/polyfill.js' }, 'private/polyfill.js': APP['polyfill.js'] })
  after(cleanup)
  const rebuild = (config, options) => bundlerOf(root, { restrict: restrictionsOf(config, root), ...options }).rebuild()
  const errorsOf = async (config, options) => (await failureOf(rebuild(config, options)))?.errors.map(({ text, location }) => [text, location?.file ?? null]) ?? []

  it("builds what they allow, rn's own runtime not restricted", async () => {
    // metro-runtime's require.js, of rn-serve's node_modules, is of a package allowedModules lacks.
    const { js } = await rebuild({ allowedPaths: ['*.js', 'img/**', 'node_modules/**', '../**'], allowedModules: ['app', 'react-native', 'react-refresh'] })
    assert.equal(value(runApp(js).context, 'app.logo.id'), 1)
  })

  it('fails on each file of each import they forbid, in the module that imports it', async () => {
    assert.deepEqual(await errorsOf({ disallowedPaths: ['img/*.png'] }), [[`img/logo.png matches "img/*.png" of rn.config.json's disallowedPaths`, 'Logo.js']])
    const runtime = relative(root, createRequire(import.meta.url).resolve('react-refresh/runtime')).replaceAll('\\', '/')
    assert.deepEqual(await errorsOf({ disallowedModules: ['react-refresh'] }), [[`${runtime} is of react-refresh, which matches "react-refresh" of rn.config.json's disallowedModules`, 'node_modules/react-native/Libraries/Core/InitializeCore.js']])
  })

  it('fails on the entry, a module run before it, and a polyfill', async () => {
    assert.deepEqual(await errorsOf({ disallowedPaths: ['{index,polyfill}.js', '**/InitializeCore.js'] }), [
      [`node_modules/react-native/Libraries/Core/InitializeCore.js matches "**/InitializeCore.js" of rn.config.json's disallowedPaths`, 'node_modules/react-native/Libraries/Image/AssetRegistry.js'],
      [`index.js matches "{index,polyfill}.js" of rn.config.json's disallowedPaths`, null],
      [`polyfill.js matches "{index,polyfill}.js" of rn.config.json's disallowedPaths`, null],
    ])
  })

  it('checks a polyfill by its real path', async () => {
    assert.deepEqual(await errorsOf({ disallowedPaths: ['private/**'] }, { polyfills: [join(root, 'linked.js')] }), [[`private/polyfill.js matches "private/**" of rn.config.json's disallowedPaths`, null]])
  })
})

describe('moduleUrls', () => {
  it('names a module out of the project root by `[..]`, which a URL keeps, and moduleName() reads back', () => {
    const { sourceMappingURL } = moduleUrls('http://h:1/index.bundle?platform=ios', '../../ui/Component.tsx')
    assert.equal(new URL(sourceMappingURL).pathname, '/[..]/[..]/ui/Component.tsx.map')
    assert.equal(moduleName(bundleRequest(new URL(sourceMappingURL)).entryFile), '../../ui/Component.tsx')
  })

  it('puts the module in the path, encoded, its extension then that of a bundle or a map', () => {
    assert.deepEqual(moduleUrls('https://h:1/x.bundle?bundleEntry=x.bundle&platform=android', 'src/a b/App.tsx'), {
      sourceURL: 'http://h:1/src/a%20b/App.tsx.bundle//&platform=android&dev=true&minify=false&modulesOnly=true&runModule=false&shallow=true',
      sourceMappingURL: 'http://h:1/src/a%20b/App.tsx.map?platform=android&dev=true&minify=false&modulesOnly=true&runModule=false&shallow=true',
    })
  })
})

describe('the module format, of a manifest that is no JSON', () => {
  const { root, cleanup } = writeTree({ 'package.json': '{', 'index.js': 'globalThis.result = 1\n' })
  after(cleanup)

  it('fails the build, not the bundler, and says it read it, so that a watcher sees it fixed', async () => {
    const { rebuild } = bundlerOf(root, { polyfills: [] })
    const error = await failureOf(rebuild())
    assert.ok(Array.isArray(error?.errors), String(error))
    assert.ok(error.files.includes(join(root, 'package.json')), String(error.files))
    writeFileSync(join(root, 'package.json'), '{ "name": "app" }')
    assert.equal((await rebuild()).modules.size, 1)
  })
})
