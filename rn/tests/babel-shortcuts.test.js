import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { memoizeHelpers, quietPaths, resolvedTransform } from '../src/babel-shortcuts.js'
import { writeTree } from './fixtures.js'

const CORE = fileURLToPath(import.meta.resolve('@babel/core'))
const core = createRequire(import.meta.url)('@babel/core')

describe('resolvedTransform', () => {
  const own = { babelrc: false, configFile: false, compact: false, ast: true, filename: '/app/a.js' }
  // A plugin that names a file its output is of, and notes the file it is run on.
  const renaming = (api) => {
    api.cache.never()
    api.addExternalDependency('/app/names.json')
    return {
      name: 'renaming',
      visitor: {
        Identifier({ node }, { file }) {
          if (node.name === 'a') node.name = 'b'
          file.metadata.seen = file.opts.filename
        },
      },
    }
  }
  const outputOf = ({ code, map, metadata, sourceType, externalDependencies, ast }) => ({ code, map: map && { ...map }, metadata, sourceType, externalDependencies: [...externalDependencies], ast: ast?.type })

  it('gives of loaded options what transformSync() gives of them', () => {
    const transform = resolvedTransform(CORE)
    assert.equal(typeof transform, 'function')
    const source = 'export const a = 1\na()\n'
    for (const given of [{ plugins: [renaming] }, { sourceMaps: true, plugins: [[renaming, {}]], sourceType: 'unambiguous' }, { plugins: [] }]) {
      const options = () => core.loadOptionsSync({ ...own, ...given })
      assert.deepEqual(outputOf(transform(source, options())), outputOf(core.transformSync(source, options())))
    }
    const { code, externalDependencies } = transform('a()', core.loadOptionsSync({ ...own, plugins: [renaming] }))
    assert.deepEqual([code, [...externalDependencies]], ['b();', ['/app/names.json']])
  })

  it('fails as transformSync() does, naming the file', () => {
    const failure = (transform) => {
      try {
        return transform('const = 1', core.loadOptionsSync(own))
      } catch ({ message, code, loc }) {
        return { message, code, loc: { ...loc } }
      }
    }
    const failed = failure(resolvedTransform(CORE))
    assert.match(failed.message, /^\/app\/a\.js: Unexpected token/u)
    assert.deepEqual(failed, failure(core.transformSync))
  })

  it('leaves options with presets, which are passes of their own, to transformSync()', () => {
    const { root, cleanup } = writeTree({
      'lib/index.js': "exports.transformSync = () => 'transformSync'\n",
      'lib/transformation/index.js': 'exports.run = function* () { return "run" }\n',
      'node_modules/gensync/index.js': 'module.exports = (run) => ({ sync: (...args) => run(...args).next().value })\n',
    })
    try {
      const transform = resolvedTransform(join(root, 'lib/index.js'))
      assert.deepEqual([[], [[]], undefined].map((presets) => transform('a()', { presets, plugins: [] })), ['run', 'transformSync', 'transformSync'])
    } finally {
      cleanup()
    }
  })

  it('is null of a Babel without the module it runs, or whose run() is no generator', () => {
    const { root, cleanup } = writeTree({
      'none/lib/index.js': 'exports.transformSync = () => null\n',
      'other/lib/index.js': 'exports.transformSync = () => null\n',
      'other/lib/transformation/index.js': 'exports.run = () => null\n',
    })
    try {
      assert.deepEqual(['none', 'other'].map((name) => resolvedTransform(join(root, name, 'lib/index.js'))), [null, null])
    } finally {
      cleanup()
    }
  })
})

describe('quietPaths', () => {
  it('leaves NodePath#debug() as it is where DEBUG is set, else empties it', () => {
    const { NodePath } = createRequire(CORE)('@babel/traverse')
    const { debug } = NodePath.prototype
    const before = process.env.DEBUG
    try {
      process.env.DEBUG = 'babel'
      quietPaths(CORE)
      assert.equal(NodePath.prototype.debug, debug)
      delete process.env.DEBUG
      quietPaths(CORE)
      assert.notEqual(NodePath.prototype.debug, debug)
      assert.equal(core.transformSync('a()', { babelrc: false, configFile: false }).code, 'a();')
    } finally {
      NodePath.prototype.debug = debug
      if (before === undefined) delete process.env.DEBUG
      else process.env.DEBUG = before
    }
  })

  it('leaves a Babel with no @babel/traverse to find', () => {
    const { root, cleanup } = writeTree({ 'index.js': '' })
    try {
      assert.doesNotThrow(() => quietPaths(join(root, 'index.js')))
    } finally {
      cleanup()
    }
  })
})

describe('memoizeHelpers', () => {
  it("answers File#availableHelper once of each helper and version range, as it would, and wraps it once", () => {
    const asked = []
    const fake = { File: class { availableHelper(name, versionRange) { asked.push([name, versionRange]); return name === 'extends' && versionRange !== '^6.0.0' } } }
    memoizeHelpers(fake)
    memoizeHelpers(fake)
    const file = new fake.File()
    const answers = [['extends', '^7.0.0'], ['extends', '^7.0.0'], ['extends', '^6.0.0'], ['jsx', undefined], ['jsx', undefined], ['extends', '^7.0.0']].map(([name, range]) => file.availableHelper(name, range))
    assert.deepEqual(answers, [true, true, false, false, false, true])
    assert.deepEqual(asked, [['extends', '^7.0.0'], ['extends', '^6.0.0'], ['jsx', undefined]])
    // A range of another kind, as Babel's own has it, asked each time.
    file.availableHelper('extends', 7)
    file.availableHelper('extends', 7)
    assert.equal(asked.length, 5)
  })

  it("leaves a @babel/core of no File#availableHelper as it is", () => {
    assert.doesNotThrow(() => memoizeHelpers({}))
    assert.doesNotThrow(() => memoizeHelpers({ File: class {} }))
  })
})
