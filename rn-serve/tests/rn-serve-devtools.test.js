import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { writeTree } from './fixtures.js'
import { APP, BIN, TMP, envOf, fetchRaw, linked, run, serve, socket, until } from './rn-serve-app.js'

describe('rn-serve, with @react-native/dev-middleware', () => {
  // As react-native has it: its middleware answers what rn-serve's routes don't.
  const { root, cleanup } = writeTree({
    ...APP,
    'node_modules/@react-native/dev-middleware/package.json': { name: '@react-native/dev-middleware', main: 'index.js' },
    'node_modules/@react-native/dev-middleware/index.js': "exports.createDevMiddleware = () => ({ middleware: (request, response, next) => (request.url === '/json/list' ? response.end('[]') : next()), websocketEndpoints: {} })\n",
  })
  after(cleanup)

  it('mounts the debugger, though no metro-runtime is there for Fast Refresh', async () => {
    const server = await serve(root)
    try {
      assert.equal(String((await fetchRaw(`${server.url}/json/list`)).body), '[]')
      assert.match(server.output(), /no metro-runtime/u)
    } finally {
      await server.stop()
    }
  })
})

describe("rn-serve, with @react-native/dev-middleware and rn.config.json's devtools", () => {
  // A dev-middleware of its inspector's sockets, `ws`'s as rn-serve has them,
  // and of each /open-debugger asked (GET /test/opened).
  const DEV_MIDDLEWARE = [
    "const { EventEmitter } = require('node:events')",
    `const { acceptWebSocket } = require(${JSON.stringify(fileURLToPath(new URL('../src/websocket.js', import.meta.url)))})`,
    'const endpoint = () => {',
    '  const server = new EventEmitter()',
    '  server.handleUpgrade = (request, socket, head, done) => {',
    '    const ws = new EventEmitter()',
    '    acceptWebSocket(request, socket, head, () => {',
    '      done(ws)',
    "      return { onMessage: (text) => ws.emit('message', Buffer.from(text)), onClose: () => ws.emit('close') }",
    '    })',
    '  }',
    '  return server',
    '}',
    'const opened = []',
    'exports.createDevMiddleware = () => ({',
    '  middleware: (request, response, next) => {',
    "    if (request.method === 'POST' && request.url.startsWith('/open-debugger')) opened.push(request.url)",
    "    else if (request.url === '/test/opened') return response.end(JSON.stringify(opened))",
    '    else return next()',
    '    response.end()',
    '  },',
    "  websocketEndpoints: { '/inspector/device': endpoint(), '/inspector/debug': endpoint() },",
    '})',
    '',
  ].join('\n')
  const { root, cleanup } = writeTree({
    ...APP,
    'rn.config.json': { devtools: true },
    'node_modules/@react-native/dev-middleware/package.json': { name: '@react-native/dev-middleware', main: 'index.js' },
    'node_modules/@react-native/dev-middleware/index.js': DEV_MIDDLEWARE,
  })
  after(cleanup)
  const PAGES = JSON.stringify({ event: 'getPages', payload: [{ id: '1', title: 'App (iPhone)', app: 'com.app', capabilities: { nativePageReloads: true } }] })
  const connect = async (server, path) => {
    const ws = new WebSocket(`${server.url.replace(/^http/u, 'ws')}${path}`)
    await once(ws, 'open')
    return ws
  }
  // An app's runtime connecting, and listing its page.
  const launch = async (server) => {
    const device = await connect(server, '/inspector/device?device=phone&name=iPhone&app=com.app')
    device.send(PAGES)
    return device
  }
  const opened = async (server) => JSON.parse(String((await fetchRaw(`${server.url}/test/opened`)).body))

  it('opens DevTools of each app as it connects, unless DevTools are connected to its device', async () => {
    const server = await serve(root)
    try {
      const device = await launch(server)
      assert.deepEqual(await until(async () => (await opened(server)).length > 0 && opened(server), 'DevTools opened'), ['/open-debugger?device=phone'])
      // DevTools connected, the app relaunched: none opened again.
      const debug = await connect(server, '/inspector/debug?device=phone&page=1')
      device.close()
      const again = await launch(server)
      await sleep(300)
      assert.deepEqual(await opened(server), ['/open-debugger?device=phone'])
      // Closed, the app relaunched: opened again.
      debug.close()
      again.close()
      await sleep(100)
      ;(await launch(server)).close()
      assert.equal((await until(async () => (await opened(server)).length > 1 && opened(server), 'DevTools opened again')).length, 2)
    } finally {
      await server.stop()
    }
  })

  it('opens none with --no-devtools', async () => {
    const server = await serve(root, ['--no-devtools'])
    try {
      ;(await launch(server)).close()
      await sleep(300)
      assert.deepEqual(await opened(server), [])
    } finally {
      await server.stop()
    }
  })

  it("opens DevTools with --devtools, over rn.config.json's devtools false", async () => {
    writeFileSync(join(root, 'rn.config.json'), '{ "devtools": false }')
    const server = await serve(root, ['--devtools'])
    try {
      ;(await launch(server)).close()
      assert.deepEqual(await until(async () => (await opened(server)).length > 0 && opened(server), 'DevTools opened'), ['/open-debugger?device=phone'])
    } finally {
      await server.stop()
      writeFileSync(join(root, 'rn.config.json'), '{ "devtools": true }')
    }
  })

  it('takes --dev-tools no longer: --devtools is its name', () => {
    const r = spawnSync(process.execPath, [BIN, '--dev-tools'], { cwd: root, encoding: 'utf8', env: envOf(TMP) })
    assert.equal(r.status, 1)
    assert.match(r.stderr, /Unknown option '--dev-tools'/u)
  })
})

describe('rn-serve, with @react-native/dev-middleware: its logger', () => {
  // As dev-middleware calls it: a format string and its arguments.
  const { root, cleanup } = writeTree({
    ...APP,
    'node_modules/@react-native/dev-middleware/package.json': { name: '@react-native/dev-middleware', main: 'index.js' },
    'node_modules/@react-native/dev-middleware/index.js': "exports.createDevMiddleware = (options) => {\n  options.logger.warn('a %s b %s', 'x', 'y')\n  options.logger.info(\"Connection from DevTools failed for origin '%s'\", '\\u001B]0;owned\\u0007')\n  return { middleware: (request, response, next) => next(), websocketEndpoints: {} }\n}\n",
  })
  after(cleanup)

  it('prints what it logs formatted, as console does', async () => {
    const server = await serve(root)
    try {
      // Logged after the debugger's mounted, as rn-serve starts.
      await until(() => server.output().includes('no metro-runtime'), 'rn-serve to start')
      assert.match(server.output(), /^a x b y$/mu)
      // What a device or a client names, its control characters shown escaped.
      assert.ok(server.output().includes("Connection from DevTools failed for origin '\\x1B]0;owned\\x07'\n") && !server.output().includes('\u001B]'), server.output())
    } finally {
      await server.stop()
    }
  })
})

describe('rn-serve --launch=ios, of rn.config.json\'s launch and ios', () => {
  // Xcode's commands, on PATH alone: each logs
  // its arguments, and answers as Xcode's would.
  const LIST = { devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-26-0': [{ udid: 'UDID-17', name: 'iPhone 17', state: 'Shutdown', isAvailable: true }] } }
  const fake = (name, body = '') => `#!${process.execPath}\nrequire('node:fs').appendFileSync(process.env.FAKE_LOG, JSON.stringify([${JSON.stringify(name)}, ...process.argv.slice(2)]) + '\\n')\nconst args = process.argv.slice(2)\n${body}\n`
  const FAKES = {
    'xcode/bin/xcrun': fake('xcrun', `if (args.join(' ') === '--find simctl') console.log('/xcode/simctl')\nelse if (args.join(' ') === 'simctl list devices available --json') console.log(${JSON.stringify(JSON.stringify(LIST))})`),
    'xcode/bin/xcode-select': fake('xcode-select', 'console.log(process.env.FAKE_DEVELOPER)'),
    'xcode/bin/open': fake('open'),
    // As plutil: of json, an array or a dictionary alone; of raw, a string as it is.
    'xcode/bin/plutil': fake('plutil', [
      "const value = args[1] === 'CFBundleIdentifier' ? 'com.example.app' : ['iPhoneSimulator']",
      "if (args[2] === 'json' && typeof value === 'string') {",
      "  console.error(`${args.at(-1)}: invalid object in plist for JSON format`)",
      '  process.exit(1)',
      '}',
      "console.log(args[2] === 'raw' ? value : JSON.stringify(value))",
    ].join('\n')),
    'xcode/Developer/Applications/Simulator.app/Contents/Info.plist': '',
    // Xcode 27's: DeviceHub.app in the Xcode app's Applications, and no Simulator.app.
    'xcode27/Contents/Developer/usr/bin/.keep': '',
    'xcode27/Contents/Applications/DeviceHub.app/Contents/Info.plist': '',
  }
  const { root, cleanup } = writeTree({
    ...APP,
    ...FAKES,
    'rn.config.json': { launch: 'ios', ios: { simulator: 'iPhone 17', binaryPath: 'build/App.app' } },
    'build/App.app/Info.plist': '',
  })
  for (const name of ['xcrun', 'xcode-select', 'open', 'plutil']) chmodSync(join(root, 'xcode/bin', name), 0o755)
  const log = join(root, 'commands.log')
  const env = { PATH: join(root, 'xcode/bin'), FAKE_LOG: log, FAKE_DEVELOPER: join(root, 'xcode/Developer') }
  // PATH of none of Xcode's commands.
  const bare = { ...env, PATH: join(root, 'build') }
  const commands = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [])
  const refused = (args, given = env) => {
    const r = spawnSync(process.execPath, [BIN, '--port=0', '--no-warm', ...args], { cwd: root, encoding: 'utf8', env: { ...envOf(TMP), ...given } })
    return [r.status, r.stderr]
  }
  after(cleanup)

  it("launches the app of its ios as it starts, and builds iOS's bundle ahead of it", async () => {
    rmSync(log, { force: true })
    const server = await serve(root, [], TMP, { warm: true, env })
    try {
      await until(() => server.output().includes('rn-serve: launched com.example.app on iPhone 17'), 'the app launched')
      const app = join(root, 'build/App.app')
      assert.deepEqual(commands(), [
        ['xcrun', '--find', 'simctl'],
        ['plutil', '-extract', 'CFBundleIdentifier', 'raw', '-o', '-', join(app, 'Info.plist')],
        ['plutil', '-extract', 'CFBundleSupportedPlatforms', 'json', '-o', '-', join(app, 'Info.plist')],
        ['xcrun', 'simctl', 'list', 'devices', 'available', '--json'],
        ['xcode-select', '-p'],
        ['open', join(root, 'xcode/Developer/Applications/Simulator.app'), '--args', '-CurrentDeviceUDID', 'UDID-17'],
        ['xcrun', 'simctl', 'bootstatus', 'UDID-17', '-b'],
        ['xcrun', 'simctl', 'install', 'UDID-17', app],
        ['xcrun', 'simctl', 'launch', '--terminate-running-process', 'UDID-17', 'com.example.app', '-RCT_jsLocation', new URL(server.url).host],
      ])
      // Of no run before, iOS's, of any system.
      assert.match(server.output(), /rn-serve: building \.\/index for ios\n/u)
    } finally {
      await server.stop()
    }
  })

  it("opens Xcode 27's DeviceHub on the simulator, where Xcode has no Simulator.app", async () => {
    rmSync(log, { force: true })
    const server = await serve(root, [], TMP, { env: { ...env, FAKE_DEVELOPER: join(root, 'xcode27/Contents/Developer') } })
    try {
      await until(() => server.output().includes('rn-serve: launched com.example.app'), 'the app launched')
      assert.deepEqual(commands().filter(([name]) => name === 'open'), [['open', 'devices://device/open?id=UDID-17']])
    } finally {
      await server.stop()
    }
  })

  it('launches none of --no-launch', async () => {
    rmSync(log, { force: true })
    const server = await serve(root, ['--no-launch'], TMP, { env })
    try {
      await sleep(200)
      assert.deepEqual([commands(), server.output().includes('launch')], [[], false])
    } finally {
      await server.stop()
    }
  })

  it("leaves its launch, saying so, where Xcode's simctl isn't; refuses --launch=ios there", async () => {
    const server = await serve(root, [], TMP, { env: bare })
    try {
      assert.match(server.output(), /rn-serve: no Xcode's simctl \(xcrun --find simctl\): rn\.config\.json's launch launches nothing here/u)
    } finally {
      await server.stop()
    }
    assert.deepEqual(refused(['--launch=ios'], bare), [1, "rn-serve: --launch=ios needs Xcode's simctl (xcrun --find simctl)\n"])
  })

  it("refuses a launch of a platform it doesn't launch, of no app, Android's flags, and a launch's flags with none", () => {
    assert.deepEqual(refused(['--launch=windows']), [1, 'rn-serve: --launch takes ios or android, not windows\n'])
    assert.deepEqual(refused(['--binary-path=build/None.app']), [1, 'rn-serve: --binary-path: no app at build/None.app, an .app of its Info.plist\n'])
    assert.deepEqual(refused(['--device=Pixel_8']), [1, 'rn-serve: --device is of --launch=android\n'])
    assert.deepEqual(refused(['--no-launch', '--simulator=iPhone 17']), [1, 'rn-serve: --simulator, --device, --variant and --binary-path are of --launch\n'])
  })
})

describe("rn-serve --launch=android, of rn.config.json's launch and android", () => {
  // The SDK's adb and emulator, on PATH alone (no ANDROID_HOME): each logs its arguments, and answers as
  // the SDK's would, of one emulator online.
  const fake = (name, body = '') => `#!${process.execPath}\nrequire('node:fs').appendFileSync(process.env.FAKE_LOG, JSON.stringify([${JSON.stringify(name)}, ...process.argv.slice(2)]) + '\\n')\nconst args = process.argv.slice(2)\nconst line = args.join(' ')\n${body}\n`
  const ID = 'com.example.app.debug'
  const ACTIVITY = `${ID}/com.example.app.MainActivity`
  const APK = 'android/app/build/outputs/apk/debug'
  const { root, cleanup } = writeTree({
    ...APP,
    'sdk/adb': fake('adb', [
      "if (line === 'devices') console.log('List of devices attached\\nemulator-5554\\tdevice\\n')",
      "else if (line.endsWith('getprop sys.boot_completed')) console.log('1')",
      `else if (line.includes('resolve-activity')) console.log('priority=0 preferredOrder=0 match=0x108000\\n${ACTIVITY}')`,
      `else if (line.includes(' am start ')) console.log('Starting: Intent { cmp=${ACTIVITY} }')`,
      "else if (line.includes(' install ')) console.log('Success')",
    ].join('\n')),
    'sdk/emulator': fake('emulator', "if (line === '-list-avds') console.log('Pixel_8')"),
    'rn.config.json': { launch: 'android' },
    'android/app/src/main/java/com/example/app/MainApplication.kt': 'class MainApplication {\n  override fun getJSMainModuleName(): String = "index"\n}\n',
    [`${APK}/output-metadata.json`]: { version: 3, artifactType: { type: 'APK', kind: 'Directory' }, applicationId: ID, variantName: 'debug', elements: [{ type: 'SINGLE', filters: [], outputFile: 'app-debug.apk' }] },
    [`${APK}/app-debug.apk`]: 'PK',
  })
  for (const name of ['adb', 'emulator']) chmodSync(join(root, 'sdk', name), 0o755)
  const log = join(root, 'commands.log')
  const env = { PATH: join(root, 'sdk'), FAKE_LOG: log, ANDROID_HOME: '', ANDROID_SDK_ROOT: '' }
  const commands = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((each) => JSON.parse(each)) : [])
  const refused = (args, given = env) => {
    const r = spawnSync(process.execPath, [BIN, '--port=0', '--no-warm', ...args], { cwd: root, encoding: 'utf8', env: { ...envOf(TMP), ...given } })
    return [r.status, r.stderr]
  }
  const MAIN = ['-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER']
  after(cleanup)

  it("launches the APK Gradle built of debug as it starts, on the device online, its port reversed, and builds Android's bundle ahead of it", async () => {
    rmSync(log, { force: true })
    const server = await serve(root, [], TMP, { warm: true, env })
    try {
      await until(() => server.output().includes(`rn-serve: launched ${ID} on emulator-5554`), 'the app launched')
      const { port } = new URL(server.url)
      assert.deepEqual(commands(), [
        ['adb', 'version'],
        ['adb', 'devices'],
        ['adb', '-s', 'emulator-5554', 'shell', 'getprop', 'sys.boot_completed'],
        ['adb', '-s', 'emulator-5554', 'install', '-r', '-d', join(root, APK, 'app-debug.apk')],
        ['adb', '-s', 'emulator-5554', 'reverse', `tcp:${port}`, `tcp:${port}`],
        ['adb', '-s', 'emulator-5554', 'shell', 'cmd', 'package', 'resolve-activity', '--brief', ...MAIN, ID],
        ['adb', '-s', 'emulator-5554', 'shell', 'am', 'start', '-W', '-n', ACTIVITY, ...MAIN],
      ])
      assert.match(server.output(), /rn-serve: launching com\.example\.app\.debug \(app-debug\.apk\) on emulator-5554\n/u)
      assert.match(server.output(), /rn-serve: building \.\/index for android\n/u)
    } finally {
      await server.stop()
    }
  })

  it("leaves its launch, saying so, where adb isn't; refuses --launch=android there", async () => {
    const bare = { ...env, PATH: join(root, 'android') }
    const server = await serve(root, [], TMP, { env: bare })
    try {
      assert.match(server.output(), /rn-serve: no Android's adb \(the SDK's platform-tools, in ANDROID_HOME or on PATH\): rn\.config\.json's launch launches nothing here/u)
    } finally {
      await server.stop()
    }
    assert.deepEqual(refused(['--launch=android'], bare), [1, "rn-serve: --launch=android needs Android's adb (the SDK's platform-tools, in ANDROID_HOME or on PATH)\n"])
  })

  it('refuses a variant Gradle built none of, an APK not there, both --binary-path and --variant, and --simulator', () => {
    assert.deepEqual(refused(['--variant=release']), [1, 'rn-serve: no APK of the variant release in android/app/build/outputs/apk: build one (cd android && ./gradlew assembleRelease), or give one by --binary-path\n'])
    assert.deepEqual(refused(['--binary-path=build/none.apk']), [1, 'rn-serve: --binary-path: no APK at build/none.apk\n'])
    assert.deepEqual(refused(['--binary-path=app.apk', '--variant=debug']), [1, 'rn-serve: --binary-path is the APK to install, --variant the one Gradle built of a variant: give one\n'])
    assert.deepEqual(refused(['--simulator=iPhone 17']), [1, 'rn-serve: --simulator is of --launch=ios\n'])
  })
})

describe('rn-serve, with @react-native/dev-middleware and Fast Refresh: the Network panel', () => {
  const REACT_NATIVE = APP['node_modules/react-native/package.json']
  // A dev-middleware of its options and rn-serve's handler alone, which the
  // test drives as a DevTools and its app's runtime would: GET
  // /test/<route>?m=<message>.
  const DEV_MIDDLEWARE = [
    'const sent = []',
    'const toDevice = []',
    'let options = null',
    'let handler = null',
    'exports.createDevMiddleware = (given) => {',
    '  options = given',
    '  const routes = {',
    "    '/test/options': () => ({ experiments: options.unstable_experiments, handler: typeof options.unstable_customInspectorMessageHandler }),",
    "    '/test/connect': () => {",
    "      handler = options.unstable_customInspectorMessageHandler({ page: { id: '1' }, device: { appId: 'com.app', id: 'phone', name: 'Phone', sendMessage: (message) => toDevice.push(message) }, debugger: { userAgent: null, sendMessage: (message) => sent.push(message) } })",
    '      return null',
    '    },',
    "    '/test/debugger': (message) => handler.handleDebuggerMessage(message) === true,",
    "    '/test/device': (message) => handler.handleDeviceMessage(message) === true,",
    "    '/test/sent': () => sent,",
    "    '/test/toDevice': () => toDevice,",
    '  }',
    '  const middleware = (request, response, next) => {',
    "    const url = new URL(request.url, 'http://localhost')",
    '    if (!Object.hasOwn(routes, url.pathname)) return next()',
    "    response.end(JSON.stringify(routes[url.pathname](JSON.parse(url.searchParams.get('m') ?? 'null'))))",
    '  }',
    '  return { middleware, websocketEndpoints: {} }',
    '}',
    '',
  ].join('\n')
  const { root, cleanup } = writeTree({
    ...APP,
    'node_modules/metro-runtime': linked('metro-runtime'),
    'node_modules/@react-native/dev-middleware/package.json': { name: '@react-native/dev-middleware', main: 'index.js' },
    'node_modules/@react-native/dev-middleware/index.js': DEV_MIDDLEWARE,
    // As react-native 0.88 has them: its Libraries/ exported.
    'node_modules/react-native/package.json': { ...REACT_NATIVE, exports: { ...REACT_NATIVE.exports, './Libraries/*': './Libraries/*.js' } },
    'node_modules/react-native/Libraries/Core/Devtools/getDevServer.js': "module.exports = () => {\n  ;(globalThis.order ??= []).push('reporter')\n  return globalThis.devServer\n}\n",
    'node_modules/react-native/Libraries/Core/Devtools/parseErrorStack.js': 'module.exports = () => []\n',
  })
  let server
  before(async () => {
    server = await serve(root)
  })
  after(async () => {
    await server?.stop()
    cleanup()
  })
  const bundleUrl = (query = 'platform=ios') => `${server.url}/index.bundle?${query}`
  const ask = async (route, message = null) => JSON.parse(String((await fetchRaw(`${server.url}/test/${route}?m=${encodeURIComponent(JSON.stringify(message))}`)).body))

  it("has dev-middleware show the Network panel, each DevTools' messages through rn-serve's handler", async () => {
    assert.deepEqual(await ask('options'), { experiments: { enableNetworkInspector: true }, handler: 'function' })
  })

  it("runs its reporter in each dev bundle, after setup-env, before the entry, its imports react-native's, as the entry's", async () => {
    const code = String((await fetchRaw(bundleUrl())).body)
    assert.match(code, /app\/network\.js"\);/u)
    const sockets = []
    class WebSocket {
      constructor(url) {
        sockets.push(url)
      }
      addEventListener() {}
    }
    class XMLHttpRequest {}
    const { result } = run(code, { setTimeout, WebSocket, XMLHttpRequest, devServer: { url: `${server.url}/`, bundleLoadedFromServer: true } })
    assert.deepEqual([result.order, sockets], [['polyfill', 'setup-env', 'reporter'], [`${server.url.replace('http', 'ws')}/network`]])
    assert.ok(Object.hasOwn(XMLHttpRequest.prototype, 'send'))
    // Not in a bundle of no dev.
    assert.doesNotMatch(String((await fetchRaw(bundleUrl('platform=ios&dev=false'))).body), /app\/network\.js/u)
  })

  it('shows the panel each request its app reports, where its runtime fails Network.enable', async () => {
    await ask('connect')
    assert.equal(await ask('device', { method: 'Debugger.scriptParsed', params: { scriptId: '3', url: bundleUrl() } }), false)
    assert.equal(await ask('debugger', { id: 1, method: 'Network.enable', params: {} }), false)
    assert.equal(await ask('device', { id: 1, error: { code: -32_601, message: "Unsupported method 'Network.enable'" } }), true)
    const { ws, messages } = await socket(`${server.url}/network`)
    try {
      ws.send(JSON.stringify({ type: 'hello', reporter: 'r1' }))
      // The runtime asked which reporter it has, as rn-serve serves it and as the reporter says hello.
      const asked = await until(async () => {
        const all = await ask('toDevice')
        return all.length === 2 && all
      }, 'the runtime asked')
      assert.deepEqual(asked.map(({ method, params }) => [method, params.expression]), [['Runtime.evaluate', 'globalThis.__rnServeReporter'], ['Runtime.evaluate', 'globalThis.__rnServeReporter']])
      for (const { id } of asked) assert.equal(await ask('device', { id, result: { result: { type: 'string', value: 'r1' } } }), true)
      await until(() => messages.length > 0, 'the reporter told')
      assert.deepEqual(messages, [{ type: 'enable' }])
      for (const message of [
        { type: 'request', id: 1, url: 'https://api.example/user', method: 'GET', headers: {}, time: 1, wallTime: 1_700_000_000, stack: [{ methodName: 'loadUser', file: bundleUrl(), lineNumber: 3, column: 1 }] },
        { type: 'response', id: 1, url: 'https://api.example/user', status: 200, headers: {}, mimeType: 'application/json', time: 1.1 },
        { type: 'body', id: 1, at: 0, data: '{"id":42}', base64: false, more: false },
        { type: 'finished', id: 1, time: 1.2, size: 9 },
      ]) ws.send(JSON.stringify(message))
      const sent = await until(async () => {
        const all = await ask('sent')
        return all.some(({ method }) => method === 'Network.loadingFinished') && all
      }, 'the panel sent the request')
      assert.deepEqual(sent.map(({ id, method }) => method ?? id), [1, 'Network.requestWillBeSent', 'Network.responseReceived', 'Network.loadingFinished'])
      assert.equal(sent[1].params.initiator.stack.callFrames[0].scriptId, '3')
      assert.equal(await ask('debugger', { id: 2, method: 'Network.getResponseBody', params: { requestId: sent[1].params.requestId } }), true)
      assert.deepEqual((await ask('sent')).at(-1), { id: 2, result: { body: '{"id":42}', base64Encoded: false } })
    } finally {
      ws.close()
    }
  })
})
