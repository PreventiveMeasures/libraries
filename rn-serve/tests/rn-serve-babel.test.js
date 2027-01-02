import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import { linked, run, runApp, writeTree } from './fixtures.js'
import { APP, POLYFILL, fetchRaw, fetchText, hotOf, positionOf, serve, serving, socket, symbolicated, until } from './rn-serve-app.js'

describe('rn-serve, with a Babel config', () => {
  const { root, server } = serving({
    'package.json': { name: 'app' },
    'babel.config.js': [
      "const { appendFileSync } = require('node:fs')",
      "const { basename, join } = require('node:path')",
      'module.exports = (api) => {',
      '  api.cache(true)',
      "  const logged = () => ({ pre(file) { appendFileSync(join(__dirname, 'transformed.log'), `${basename(file.opts.filename)}\\n`) } })",
      "  return { plugins: ['@babel/plugin-transform-react-jsx', logged] }",
      '}',
      '',
    ].join('\n'),
    'index.ts': "import { fail } from './lib/fail'\nimport { other } from './lib/other'\ntype T = { a: number }\nconst t: T = { a: 1 }\n;(globalThis as any).result = [t, other]\n;(globalThis as any).fail = fail\n",
    'lib/fail.ts': [
      '// A comment, and a type, which esbuild takes off before Babel.',
      'type Reason = string',
      '',
      "export function fail(reason: Reason = 'typed'): never {",
      '  throw new Error(reason)',
      '}',
      '',
    ].join('\n'),
    'lib/other.js': "export const other = 'other'\n",
    ...linked('@babel/core', '@babel/plugin-transform-react-jsx'),
  })
  const log = () => readFileSync(join(root, 'transformed.log'), 'utf8').trim().split('\n').toSorted()

  it('maps each frame through esbuild and Babel to its source', async () => {
    const code = await fetchText(`${server.url}/index.bundle?platform=ios`)
    assert.deepEqual(run(code), [{ a: 1 }, 'other'])
    const frame = { file: `${server.url}/index.bundle//&platform=ios`, ...positionOf(code, 'throw new Error(reason)') }
    const { stack } = JSON.parse(String((await symbolicated(server, [frame])).body))
    assert.deepEqual(stack, [{ file: join(root, 'lib/fail.ts'), lineNumber: 5, column: 2, collapse: false }])
  })

  it('keeps each transform in memory: a change transforms the changed file alone', async () => {
    await fetchRaw(`${server.url}/index.bundle?platform=ios`)
    assert.deepEqual(log(), ['fail.ts', 'index.ts', 'other.js'])
    writeFileSync(join(root, 'lib/other.js'), "export const other = 'changed'\n")
    await until(() => log().length === 4, 'the change built')
    assert.deepEqual(log(), ['fail.ts', 'index.ts', 'other.js', 'other.js'])
    assert.deepEqual(run(await fetchText(`${server.url}/index.bundle?platform=ios`)), [{ a: 1 }, 'changed'])
    assert.equal(log().length, 4)
    // Another target is another transform.
    await fetchRaw(`${server.url}/index.bundle?platform=android`)
    assert.equal(log().length, 7)
  })
})

describe('rn-serve, of a Babel config that reads NODE_ENV and BABEL_ENV', () => {
  // What the config reads of them as it is loaded (and Babel's env), and its plugin as it runs, each file's.
  const seeing = writeTree({
    'package.json': { name: 'app' },
    'babel.config.js': [
      'module.exports = (api) => {',
      // As a config that reads them keys Babel's cache by them.
      '  api.cache.using(() => `${process.env.NODE_ENV} ${process.env.BABEL_ENV}`)',
      '  const config = [process.env.NODE_ENV, process.env.BABEL_ENV, api.env()]',
      "  const seen = ({ types: t }) => ({ visitor: { Program(path) { path.unshiftContainer('body', t.expressionStatement(t.assignmentExpression('=', t.memberExpression(t.identifier('globalThis'), t.identifier('seen')), t.valueToNode({ config, plugin: [process.env.NODE_ENV, process.env.BABEL_ENV] })))) } } })",
      '  return { plugins: [seen] }',
      '}',
      '',
    ].join('\n'),
    // And the bundle's code, as its process.env.NODE_ENV is defined.
    'index.js': 'globalThis.result = { ...globalThis.seen, code: process.env.NODE_ENV }\n',
    ...linked('@babel/core'),
  })
  // module-resolver's aliases of NODE_ENV, the config's only plugin: of a TS entry, which esbuild makes JS
  // before Babel, they're mapped outside Babel (module-resolver.js's resolverOf()), of the plugins as the
  // main thread reads them.
  const aliasing = writeTree({
    'package.json': { name: 'app' },
    'babel.config.js': [
      'module.exports = (api) => {',
      '  api.cache.using(() => process.env.NODE_ENV)',
      "  return { plugins: [['module-resolver', { alias: { '@which': process.env.NODE_ENV === 'production' ? './lib/prod.js' : './lib/dev.js' } }]] }",
      '}',
      '',
    ].join('\n'),
    'index.ts': "import { which } from '@which'\nconst picked: string = which\n;(globalThis as any).result = picked\n",
    'lib/dev.js': "export const which = 'dev'\n",
    'lib/prod.js': "export const which = 'prod'\n",
    ...linked('@babel/core', 'babel-plugin-module-resolver'),
  })
  after(() => {
    seeing.cleanup()
    aliasing.cleanup()
  })
  // The shell's, which a dev bundle's are over.
  const SHELL = { NODE_ENV: 'production', BABEL_ENV: 'staging' }
  const resultOf = async (server, query) => run(await fetchText(`${server.url}/index.bundle?platform=ios${query}`))

  it("has them as each bundle's Babel needs them, none set by hand: a dev one's development, a release one's production, BABEL_ENV the shell's", async () => {
    const server = await serve(seeing.root, [], { env: SHELL })
    try {
      assert.deepEqual(await resultOf(server, ''), { config: ['development', 'development', 'development'], plugin: ['development', 'development'], code: 'development' })
      assert.deepEqual(await resultOf(server, '&dev=false'), { config: ['production', 'staging', 'staging'], plugin: ['production', 'staging'], code: 'production' })
    } finally {
      await server.stop()
    }
    // Without the shell's BABEL_ENV, a release one's production, not the dev one's this process has.
    const unset = await serve(seeing.root, [], { env: { ...SHELL, BABEL_ENV: undefined } })
    try {
      assert.deepEqual(await resultOf(unset, '&dev=false'), { config: ['production', 'production', 'production'], plugin: ['production', 'production'], code: 'production' })
    } finally {
      await unset.stop()
    }
  })

  it("maps module-resolver's aliases as the config has them of each bundle's: a release one's production", async () => {
    const server = await serve(aliasing.root, [], { env: SHELL })
    try {
      assert.deepEqual([await resultOf(server, ''), await resultOf(server, '&dev=false')], ['dev', 'prod'])
    } finally {
      await server.stop()
    }
  })
})

describe('rn-serve, with Fast Refresh', () => {
  const { root, server } = serving({
    ...APP,
    ...linked('metro-runtime', 'react-refresh', '@babel/core'),
    'babel.config.js': 'module.exports = {}\n',
    'Greeting.js': "export function Greeting() {\n  return 'hi'\n}\n",
    'greeting.js': "import { Greeting } from './Greeting'\nglobalThis.result = Greeting()\n",
  })
  const bundleUrl = (query = 'platform=ios') => `${server.url}/index.bundle?${query}`

  it("serves a dev bundle in Metro's module format, which runs as the other did", async () => {
    // No debugger is there to mount, and none is tried.
    assert.doesNotMatch(server.output(), /dev-middleware fails/u)
    const code = await fetchText(bundleUrl())
    assert.match(code, /^__d\(function \(global, _\$\$_REQUIRE/mu)
    const { where, dev, order, logo } = runApp(code).result
    assert.deepEqual([where, dev, order, logo.name], ['ios', true, ['polyfill', 'setup-env'], 'logo'])
    // A release bundle, as rn-bundle builds it.
    assert.doesNotMatch(await fetchText(bundleUrl('platform=ios&dev=false')), /__d\(function/u)
  })

  it('symbolicates a frame of the bundle, and of a module as an update names it', async () => {
    const code = await fetchText(bundleUrl())
    const frame = { file: `${server.url}/index.bundle//&platform=ios`, ...positionOf(code, 'throw new Error("boom")') }
    const moduleUrl = `${server.url}/lib/where.ios.js.bundle//&platform=ios&dev=true&minify=false&modulesOnly=true&runModule=false&shallow=true`
    const where = { file: moduleUrl, ...positionOf(await fetchText(moduleUrl), 'var where') }
    const { stack, codeFrame } = JSON.parse(String((await symbolicated(server, [frame, where])).body))
    assert.deepEqual(stack.map(({ file, lineNumber }) => [file, lineNumber]), [[join(root, 'index.js'), 6], [join(root, 'lib/where.ios.js'), 1]])
    assert.equal(codeFrame.fileName, join(root, 'index.js'))
  })

  it('sends each app what changed, in place of a reload: the module, at its own URL, with its map', async () => {
    const { inject, context } = runApp(await fetchText(bundleUrl()))
    await fetchRaw(bundleUrl('platform=ios&dev=false'))
    const message = await socket(`${server.url}/message`)
    const hot = await hotOf(server, bundleUrl('platform=ios&dev=true&lazy=true'))
    const received = (type) => hot.messages.filter((each) => each.type === type)
    const where = join(root, 'lib/where.ios.js')
    try {
      writeFileSync(where, "export const where = 'ios, changed'\n")
      await until(() => hot.messages.length === 6, 'an update')
      const [start, { type, body }, done] = hot.messages.slice(3)
      assert.deepEqual([start, type, done], [{ type: 'update-start', body: { isInitialUpdate: false } }, 'update', { type: 'update-done', body: {} }])
      assert.deepEqual([body.isInitialUpdate, body.added, body.deleted, body.modified.length], [false, [], [], 1])
      const [{ sourceURL, sourceMappingURL }] = body.modified
      assert.equal(sourceURL, `${server.url}/lib/where.ios.js.bundle//&platform=ios&dev=true&lazy=true&minify=false&modulesOnly=true&runModule=false&shallow=true`)
      inject(body)
      // The entry is no boundary, and nothing set React Refresh up: metro-runtime can't refresh.
      assert.deepEqual(context.warnings, ['Could not reload the application after an edit.'])
      const moduleCode = await fetchText(sourceURL)
      assert.match(moduleCode, /^__d\(function .*"ios, changed"/su)
      const map = JSON.parse(await fetchText(sourceMappingURL))
      assert.deepEqual(map.sources, [join(root, 'lib/where.ios.js')])
      // The release bundle's app reloads, as before.
      await until(() => message.messages.length > 0, "the release bundle's reload")
      assert.equal(context.result.where, 'ios')
      // A build error, then what changed from the build the app has.
      writeFileSync(where, "export const where = 'ios\n")
      await until(() => received('error').length > 0, 'a build error')
      writeFileSync(where, "export const where = 'ios, fixed'\n")
      await until(() => received('update').length === 2, 'an update once fixed')
      assert.match(received('update').at(-1).body.modified[0].module[1], /"ios, fixed"/u)
      // Fixed as it was: an update of nothing, which takes the error off the app.
      writeFileSync(where, "export const where = 'ios\n")
      await until(() => received('error').length === 2, 'a second build error')
      writeFileSync(where, "export const where = 'ios, fixed'\n")
      await until(() => received('update').length === 3, 'an update of nothing once fixed as it was')
      const { added, modified, deleted } = received('update').at(-1).body
      assert.deepEqual([added, modified, deleted, hot.messages.at(-1)], [[], [], [], { type: 'update-done', body: {} }])
    } finally {
      writeFileSync(where, APP['lib/where.ios.js'])
      message.ws.close()
      hot.ws.close()
    }
  })

  it('reloads the apps where a polyfill changes, which no update defines anew', async () => {
    const alone = await serve(root)
    const polyfill = join(root, POLYFILL)
    try {
      await fetchRaw(`${alone.url}/index.bundle?platform=ios`)
      const message = await socket(`${alone.url}/message`)
      const hot = await hotOf(alone, `${alone.url}/index.bundle?platform=ios`)
      writeFileSync(polyfill, `${APP[POLYFILL]};(global.order ??= []).push('again')\n`)
      await until(() => message.messages.length > 0, 'a reload')
      assert.deepEqual([message.messages, hot.messages.length], [[{ version: 2, method: 'reload' }], 3])
      message.ws.close()
      hot.ws.close()
    } finally {
      writeFileSync(polyfill, APP[POLYFILL])
      await alone.stop()
    }
  })

  it('with a Babel config, has each component of the project register for Fast Refresh, as react-refresh\'s plugin does', async () => {
    const code = await fetchText(`${server.url}/greeting.bundle?platform=ios`)
    const greeting = code.split('\n__d(').find((text) => text.includes('"Greeting.js"'))
    assert.match(greeting, /\$RefreshReg\$\(_c, "Greeting"\)/u)
    assert.equal(runApp(code).result, 'hi')
  })
})
