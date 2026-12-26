import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'

import { png, writeTree } from './fixtures.js'
import { APP, BIN, TMP, fetchRaw, linked, positionOf, refusedAt, run, runApp, serve, socket, under, until, upgradeStatus } from './rn-serve-app.js'

describe('rn-serve', () => {
  const { root, cleanup } = writeTree({ ...under('app', APP), 'outside.js': "globalThis.result = 'outside'\n" })
  const app = join(root, 'app')
  let server
  before(async () => {
    server = await serve(app)
  })
  after(async () => {
    await server?.stop()
    cleanup()
  })
  const bundleUrl = (query = 'platform=ios') => `${server.url}/index.bundle?${query}`

  it('answers /status as Metro does, its project root named', async () => {
    const r = await fetchRaw(`${server.url}/status`)
    assert.deepEqual([r.status, String(r.body), r.headers['x-react-native-project-root']], [200, 'packager-status:running', realpathSync(app)])
    assert.deepEqual([r.headers['cross-origin-resource-policy'], r.headers['x-content-type-options']], ['same-origin', 'nosniff'])
  })

  it('builds the bundle a URL names: for its platform, dev unless told, polyfills and setup-env before the entry', async () => {
    const ios = await fetchRaw(bundleUrl())
    assert.equal(ios.status, 200)
    assert.match(ios.headers['content-type'], /^application\/javascript/u)
    const code = String(ios.body)
    assert.ok(code.startsWith("var __BUNDLE_START_TIME__=globalThis.nativePerformanceNow?nativePerformanceNow():Date.now(),__DEV__=true,process=globalThis.process||{},__METRO_GLOBAL_PREFIX__='';"))
    assert.ok(code.endsWith(`//# sourceMappingURL=${server.url}/index.map?platform=ios\n//# sourceURL=${server.url}/index.bundle//&platform=ios\n`))
    const { result } = run(code)
    assert.deepEqual({ ...result, logo: result.logo.httpServerLocation }, { where: 'ios', dev: true, env: 'development', order: ['polyfill', 'setup-env'], logo: '/assets/img', started: 'number' })
    const android = run(String((await fetchRaw(bundleUrl('platform=android&dev=false'))).body)).result
    assert.deepEqual([android.where, android.dev, android.env], ['android', false, 'production'])
    const minified = String((await fetchRaw(bundleUrl('platform=ios&minify=true'))).body)
    assert.ok(minified.length < code.length)
    assert.match(server.output(), /built \.\/index for ios in \d+\.\d s/u)
  })

  it('streams a bundle to a client that takes multipart/mixed (the app), as Metro does: its progress, then it, or its error and status', async () => {
    const BOUNDARY = '3beqjf3apnqeu3h5jqorms4i'
    const parts = async (url) => {
      const { status, headers, body } = await fetchRaw(url, { headers: { Accept: 'multipart/mixed' } })
      assert.deepEqual([status, headers['content-type']], [200, `multipart/mixed; boundary="${BOUNDARY}"`])
      const text = String(body)
      assert.ok(text.endsWith(`\r\n--${BOUNDARY}--\r\n`))
      return text.slice(0, -`\r\n--${BOUNDARY}--\r\n`.length).split(`\r\n--${BOUNDARY}\r\n`).slice(1).map((part) => {
        const at = part.indexOf('\r\n\r\n')
        return { headers: Object.fromEntries(part.slice(0, at).split('\r\n').map((line) => line.split(': '))), body: part.slice(at + 4) }
      })
    }
    // Bundles not built yet: in the module format, and minified, by esbuild.
    for (const query of ['platform=android', 'platform=android&minify=true']) {
      const built = await parts(bundleUrl(query))
      const progress = built.slice(0, -1).map(({ headers, body }) => [headers['Content-Type'], JSON.parse(body)])
      assert.ok(progress.length > 0, query)
      for (const [type, { done, total, percent }] of progress) assert.ok(type === 'application/json' && done <= total && percent >= 0 && percent < 100, query)
      const { headers, body } = built.at(-1)
      assert.deepEqual([headers['Content-Type'], Number(headers['Content-Length']), headers['X-Http-Status']], ['application/javascript; charset=UTF-8', Buffer.byteLength(body), undefined])
      assert.equal(run(body).result.where, 'android')
    }
    const [missing] = await parts(`${server.url}/missing.bundle?platform=ios`)
    assert.deepEqual([missing.headers['X-Http-Status'], JSON.parse(missing.body).type], ['404', 'NotFoundError'])
  })

  it('serves its source map, each source named as Metro names it: by its absolute path', async () => {
    const r = await fetchRaw(`${server.url}/index.map?platform=ios`)
    assert.equal(r.status, 200)
    assert.equal(r.headers['access-control-allow-origin'], 'devtools://devtools')
    const { sources, sourcesContent } = JSON.parse(String(r.body))
    assert.ok(sources.includes(join(realpathSync(app), 'index.js')) && sourcesContent.length === sources.length, String(sources))
  })

  it('with sourcePaths=url-server and excludeSource, as the app asks where RN DevTools are on: each source at a path it serves it at, as Metro does, no contents', async () => {
    const query = 'platform=ios&dev=true&excludeSource=true&sourcePaths=url-server'
    await fetchRaw(bundleUrl(query))
    const map = JSON.parse(String((await fetchRaw(`${server.url}/index.map?${query}`)).body))
    // Each segment encoded, as Metro's RootUrlMap has it: an @ too.
    const polyfill = '/[metro-project]/node_modules/%40react-native/metro-config/node_modules/%40react-native/js-polyfills/polyfill.js'
    assert.ok(['/[metro-project]/index.js', polyfill].every((source) => map.sources.includes(source)) && !('sourcesContent' in map), String(map.sources))
    assert.ok(map.x_google_ignoreList.includes(map.sources.indexOf(polyfill)) && !map.x_google_ignoreList.includes(map.sources.indexOf('/[metro-project]/index.js')))
    const source = await fetchRaw(`${server.url}/[metro-project]/index.js`)
    assert.deepEqual([source.status, source.headers['content-type'], source.headers['access-control-allow-origin'], String(source.body)], [200, 'text/plain; charset=UTF-8', 'devtools://devtools', APP['index.js']])
    assert.equal(String((await fetchRaw(`${server.url}${polyfill}`)).body), APP['node_modules/@react-native/metro-config/node_modules/@react-native/js-polyfills/polyfill.js'])
  })

  it("serves an asset of a bundle it built: the scale asked for, the next up, else the largest; and a range", async () => {
    await fetchRaw(bundleUrl())
    const asset = (path, headers) => fetchRaw(`${server.url}/assets/${path}?platform=ios&hash=x`, { headers })
    const one = await asset('img/logo.png')
    assert.deepEqual([one.status, one.headers['content-type'], one.body], [200, 'image/png', Buffer.from(APP['img/logo.png'])])
    assert.deepEqual((await asset('img/logo@2x.png')).body, Buffer.from(APP['img/logo@2x.png']))
    assert.deepEqual((await asset('img/logo@3x.png')).body, Buffer.from(APP['img/logo@2x.png']))
    const range = await asset('img/logo.png', { Range: 'bytes=0-7' })
    assert.deepEqual([range.status, range.headers['content-range'], range.body], [206, 'bytes 0-7/33', Buffer.from(APP['img/logo.png']).subarray(0, 8)])
  })

  it('serves no other file: no asset of no bundle, nothing out of the project', async () => {
    for (const path of ['/assets/secret.yml', '/assets/package.json', '/assets/../package.json', '/assets/img/../../outside.js', '/package.json', '/index.js', '/assets/%2e%2e/outside.js', '/[metro-project]/secret.yml', '/[metro-project]/linked.js', '/[metro-project]/../outside.js', '/[metro-project]/..%2Foutside.js', '/[metro-watchFolders]/0/secret.yml', '/[metro-watchFolders]/1/outside.js']) {
      assert.equal((await fetchRaw(`${server.url}${path}?platform=ios`)).status, 404, path)
    }
    // A request for another origin's URL is no request of ours.
    assert.equal((await fetchRaw(server.url, { path: 'http://evil.example/index.bundle?platform=ios' })).status, 400)
    for (const entry of ['/..%2Foutside.bundle', '/linked.bundle', '/nowhere.bundle', '/index.bundle?bundleEntry=../outside.bundle']) {
      const r = await fetchRaw(`${server.url}${entry}${entry.includes('?') ? '&' : '?'}platform=ios`)
      assert.equal(r.status, 404, entry)
      assert.equal(JSON.parse(String(r.body)).type, 'NotFoundError')
    }
  })

  it('symbolicates a frame of a bundle it built, with a code frame', async () => {
    const code = String((await fetchRaw(bundleUrl())).body)
    const frame = { file: `${server.url}/index.bundle//&platform=ios`, methodName: 'boom', ...positionOf(code, 'throw new Error("boom")') }
    const r = await fetchRaw(`${server.url}/symbolicate`, { method: 'POST', body: JSON.stringify({ stack: [frame, { file: 'http://elsewhere/x.bundle', lineNumber: 1, column: 1 }] }) })
    assert.equal(r.status, 200)
    const { stack, codeFrame } = JSON.parse(String(r.body))
    assert.deepEqual(stack[0], { file: join(realpathSync(app), 'index.js'), lineNumber: 6, column: 2, methodName: 'boom', collapse: false })
    assert.deepEqual(stack[1], { file: 'http://elsewhere/x.bundle', lineNumber: 1, column: 1, collapse: false })
    assert.deepEqual(codeFrame.location, { row: 6, column: 2 })
    assert.match(codeFrame.content, /^> 6 \| {3}throw new Error\('boom'\)\n {4}\| {3}\^$/mu)
    const bad = await fetchRaw(`${server.url}/symbolicate`, { method: 'POST', body: '{"stack":[1]}' })
    assert.deepEqual([bad.status, JSON.parse(String(bad.body)).error], [400, 'Bad frame at line 0: Expected frame to be a JSON object'])
    assert.equal((await fetchRaw(`${server.url}/symbolicate`, { method: 'POST', body: 'x'.repeat(2 * 1024 * 1024) }).catch(() => ({ status: 413 }))).status, 413)
  })

  it('refuses webpages: another site, another origin, a rebound name, over HTTP and WebSocket', async () => {
    const port = new URL(server.url).port
    // Of IP addresses too (webpack-dev-server's CVE-2025-30360), and a page
    // reaching it at 0.0.0.0, as browsers once let one.
    for (const headers of [{ 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'same-site' }, { Origin: 'https://evil.example' }, { Origin: `http://localhost:${Number(port) + 1}` }, { Origin: 'http://192.168.1.5' }, { Origin: `http://10.0.2.2:${port}` }, { Origin: 'null' }, { Host: `attacker.example:${port}` }, { Host: `0.0.0.0:${port}`, Origin: 'https://evil.example' }, { Host: `0.0.0.0:${port}` }, { Host: `localhost:${port}`, Origin: `http://127.0.0.2:${port}` }]) {
      const r = await fetchRaw(bundleUrl(), { headers })
      assert.deepEqual([r.status, r.headers['content-type']], [403, 'text/plain; charset=UTF-8'], JSON.stringify(headers))
      assert.equal((await fetchRaw(`${server.url}/reload`, { method: 'POST', headers })).status, 403)
      for (const path of ['/message', '/hot', '/network']) assert.equal(await upgradeStatus(`${server.url}${path}`, headers), 403, `${path} ${JSON.stringify(headers)}`)
    }
    assert.equal((await fetchRaw(bundleUrl(), { headers: { Origin: server.url, 'Sec-Fetch-Site': 'same-origin' } })).status, 200)
    assert.equal(await upgradeStatus(`${server.url}/message`, { Origin: server.url }), 101)
    // As Argent's debugger connects: localhost as Host, the address it reached as Origin.
    assert.equal(await upgradeStatus(`${server.url}/message`, { Host: `localhost:${port}`, Origin: server.url }), 101)
  })

  // The Metro of @react-native-community/cli before 20.0.0 listened on every
  // interface, its /open-url running a command a request named (CVE-2025-11953).
  it("listens on loopback alone, of no name of the machine's as a Host there, and runs no command a request names", async () => {
    const { hostname: address, port } = new URL(server.url)
    assert.equal(address, '127.0.0.1')
    const outside = Object.values(networkInterfaces()).flat().filter((nic) => nic !== undefined && !nic.internal && nic.family === 'IPv4')
    for (const { address: at } of outside) assert.equal(await refusedAt(at, Number(port)), true, at)
    assert.doesNotMatch(server.output(), /anyone on the network/u)
    const machine = hostname().toLowerCase()
    for (const name of [machine, `${machine.replace(/\.local$/u, '')}.local`]) assert.equal((await fetchRaw(`${server.url}/status`, { headers: { Host: `${name}:${port}` } })).status, 403, name)
    for (const path of ['/open-url', '/open-stack-frame', '/open-debugger']) {
      const r = await fetchRaw(`${server.url}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: 'file:///etc/hostname', file: '/etc/hostname', lineNumber: 1 }) })
      assert.equal(r.status, 404, path)
    }
  })

  // As esbuild's serve before 0.25 (GHSA-67mh-4wv8-2f99) and Vite's before
  // 6.0.9 (CVE-2025-24010) answered: Access-Control-Allow-Origin: *. As a
  // page's <script> of a bundle reads it (webpack-dev-server's
  // CVE-2025-30359), with no Sec-Fetch-Site or Origin where the browser
  // sends none, to a LAN address (its CVE-2026-6402): the browser keeps it
  // from the page by Cross-Origin-Resource-Policy.
  it('lets no other origin read, load or frame what it serves: no CORS of one, no preflight; each response of CORP same-origin, nosniff, frames of its own', async () => {
    const preflight = await fetchRaw(bundleUrl(), { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Private-Network': 'true' } })
    assert.equal(preflight.status, 403)
    assert.deepEqual([preflight.headers['access-control-allow-origin'], preflight.headers['access-control-allow-private-network']], [undefined, undefined])
    await fetchRaw(bundleUrl('platform=ios&sourcePaths=url-server'))
    const asked = [
      [bundleUrl(), {}],
      [bundleUrl(), { Accept: 'multipart/mixed' }],
      [`${server.url}/index.map?platform=ios`, {}],
      [`${server.url}/[metro-project]/index.js`, {}],
      [`${server.url}/assets/img/logo.png?platform=ios`, {}],
      [`${server.url}/missing.bundle?platform=ios`, {}],
      [`${server.url}/status`, {}],
      [`${server.url}/nowhere`, {}],
      [`${server.url}/reload`, {}],
      [bundleUrl(), { Origin: 'https://evil.example' }],
    ]
    for (const [url, headers] of asked) {
      const r = await fetchRaw(url, { headers: { 'Sec-Fetch-Dest': 'script', ...headers } })
      const what = `${url} ${JSON.stringify(headers)}`
      assert.deepEqual([r.headers['cross-origin-resource-policy'], r.headers['x-content-type-options'], r.headers['x-frame-options']], ['same-origin', 'nosniff', 'SAMEORIGIN'], what)
      assert.ok([undefined, 'devtools://devtools'].includes(r.headers['access-control-allow-origin']), what)
    }
    const symbolicated = await fetchRaw(`${server.url}/symbolicate`, { method: 'POST', body: '{"stack":[]}' })
    assert.deepEqual([symbolicated.status, symbolicated.headers['cross-origin-resource-policy'], symbolicated.headers['access-control-allow-origin']], [200, 'same-origin', undefined])
  })

  // As Vite's server.fs.deny was got past: by a query (CVE-2025-30208,
  // CVE-2025-31125), a # in the path (CVE-2025-32395), /. (CVE-2025-46565),
  // // (CVE-2023-34092), another case (CVE-2024-23331); and as Metro once drew
  // a code frame of any file a frame named.
  it('serves no file of no bundle by a path that got past another server, nor a code frame of one', async () => {
    await fetchRaw(bundleUrl())
    for (const path of ['/[metro-project]/secret.yml?raw??', '/[metro-project]/secret.yml?import&raw??', '/[metro-project]/secret.yml?inline&import', '/[metro-project]/./secret.yml', '/[metro-project]//secret.yml', '/[metro-project]/SECRET.YML', '/[metro-project]/index.js/../secret.yml', '/[metro-project]/index.js%00/../secret.yml', '/[metro-project]/..%5Coutside.js', '/[metro-project]/secret.yml#/index.js', '/[metro-project]/img/logo.png/..%2F..%2Fsecret.yml', '/assets/secret.yml#/img/logo.png', '/assets/img/..%2F..%2Foutside.js']) {
      const r = await fetchRaw(server.url, { path })
      assert.ok([400, 404].includes(r.status), `${path}: ${r.status}`)
      assert.ok(!String(r.body).includes('token: 1') && !String(r.body).includes("'outside'"), path)
    }
    const frames = ['/etc/hostname', join(app, 'secret.yml'), 'secret.yml', join(root, 'outside.js'), join(app, 'linked.js'), `${app}/../outside.js`].map((file) => ({ file, lineNumber: 1, column: 0 }))
    const r = await fetchRaw(`${server.url}/symbolicate`, { method: 'POST', body: JSON.stringify({ stack: frames }) })
    assert.deepEqual([r.status, JSON.parse(String(r.body)).codeFrame], [200, null])
  })

  it('reloads the apps on a change, and shows them a build error', async () => {
    await fetchRaw(bundleUrl())
    const message = await socket(`${server.url}/message?device=d&app=a`)
    const hot = await socket(`${server.url}/hot?bundleEntry=index.bundle&platform=ios`)
    hot.ws.send(JSON.stringify({ type: 'register-entrypoints', entryPoints: [bundleUrl()] }))
    await until(() => hot.messages.length === 3, 'bundle-registered')
    // An Android app, which an error of iOS's alone is none of.
    const android = await socket(`${server.url}/hot?bundleEntry=index.bundle&platform=android`)
    android.ws.send(JSON.stringify({ type: 'register-entrypoints', entryPoints: [bundleUrl('platform=android')] }))
    await until(() => android.messages.length === 3, "Android's bundle-registered")
    assert.deepEqual(hot.messages, [{ type: 'update-start', body: { isInitialUpdate: true } }, { type: 'update-done', body: {} }, { type: 'bundle-registered' }])
    const where = join(app, 'lib/where.ios.js')
    writeFileSync(where, "export const where = 'ios, changed'\n")
    await until(() => message.messages.length > 0, 'a reload')
    assert.deepEqual(message.messages, [{ version: 2, method: 'reload' }])
    assert.equal(run(String((await fetchRaw(bundleUrl())).body)).result.where, 'ios, changed')
    writeFileSync(where, "export const where = 'ios\n")
    await until(() => hot.messages.length > 3, 'a build error')
    await sleep(200)
    // One, though two bundles (dev, and minified) fail; none to Android.
    assert.equal(hot.messages.length, 4)
    assert.equal(android.messages.length, 3)
    const { type, body } = hot.messages[3]
    assert.deepEqual([type, body.type, body.filename, body.lineNumber], ['error', 'TransformError', where, 1])
    assert.match(body.message, /lib\/where\.ios\.js: Unexpected token/u)
    const failed = await fetchRaw(bundleUrl())
    assert.deepEqual([failed.status, JSON.parse(String(failed.body)).filename], [500, where])
    writeFileSync(where, APP['lib/where.ios.js'])
    await until(() => message.messages.length > 1, 'a reload once fixed')
    message.ws.close()
    hot.ws.close()
    android.ws.close()
  })

  it('reloads each app on a POST to /reload, as the CLI does, building nothing anew; on no GET, which a page can have a browser send', async () => {
    const builds = () => server.output().match(/rn-serve: built /gu)?.length ?? 0
    await fetchRaw(bundleUrl())
    const built = builds()
    const message = await socket(`${server.url}/message`)
    for (const method of ['GET', 'HEAD', 'PUT']) {
      const r = await fetchRaw(`${server.url}/reload`, { method })
      assert.deepEqual([r.status, r.headers.allow], [405, 'POST'], method)
    }
    assert.equal(String((await fetchRaw(`${server.url}/reload`, { method: 'POST' })).body), 'OK')
    await until(() => message.messages.length === 1, 'a reload')
    message.ws.close()
    assert.equal((await fetchRaw(bundleUrl())).status, 200)
    assert.equal(builds(), built)
  })

  it("prints each app's console as Metro's terminal does, by default: each line labelled by its level, of its mode where not the bridge", async () => {
    const hot = await socket(`${server.url}/hot?bundleEntry=index.bundle&platform=ios`)
    try {
      const send = (level, mode, ...data) => hot.ws.send(JSON.stringify({ type: 'log', level, mode, data }))
      send('warn', 'BRIDGE', 'careful', '1')
      send('log', 'NOBRIDGE', 'hello  ')
      // Of what would write the clipboard, retitle the window, clear the screen: none.
      send('log', 'BRIDGE', '\u001B]52;c;ZWNobw==\u0007\u001B]0;owned\u0007\u001B[2Jdone')
      const printed = () => stripVTControlCharacters(server.output())
      await until(() => /^ \(NOBRIDGE\) LOG {2}hello$/mu.test(printed()) && printed().includes('done'), "the app's console")
      assert.match(printed(), /^ WARN {2}careful 1$/mu)
      assert.ok(server.output().includes(' LOG  \\x1B]52;c;ZWNobw==\\x07\\x1B]0;owned\\x07\\x1B[2Jdone\n'), server.output())
      assert.ok(!server.output().includes('\u001B]') && !server.output().includes('\u001B[2J'))
    } finally {
      hot.ws.close()
    }
  })

  it('stops at once as it quits: each app told the server is going away, nothing more printed', async () => {
    const alone = await serve(app)
    const hot = await socket(`${alone.url}/hot?bundleEntry=index.bundle&platform=ios`)
    const message = await socket(`${alone.url}/message`)
    const closed = Promise.all([once(hot.ws, 'close'), once(message.ws, 'close')])
    hot.ws.send(JSON.stringify({ type: 'log', level: 'log', mode: 'BRIDGE', data: ['before'] }))
    await until(() => alone.output().includes(' before\n'), "the app's console")
    await alone.stop()
    // A close frame of the server's, not a connection that just died with it (1006).
    assert.deepEqual((await closed).map(([event]) => event.code), [1001, 1001])
    assert.ok(alone.output().endsWith(' before\n'), alone.output())
  })

  it('leaves a port another dev server has, as RN does', () => {
    const port = new URL(server.url).port
    const same = spawnSync(process.execPath, [BIN, `--port=${port}`], { cwd: app, encoding: 'utf8' })
    assert.deepEqual([same.status, same.stdout.trim()], [0, `rn-serve: a dev server for this project is running on port ${port} already`])
    const other = spawnSync(process.execPath, [BIN, `--port=${port}`], { cwd: root, encoding: 'utf8' })
    assert.equal(other.status, 1)
    assert.match(other.stderr, /a dev server for .*app is running on port/u)
  })
})

describe('rn-serve, of a manifest edited', () => {
  const { root, cleanup } = writeTree({
    'package.json': { name: 'app' },
    'index.js': "globalThis.result = require('dep')\n",
    'node_modules/dep/package.json': { name: 'dep', main: 'a.js' },
    'node_modules/dep/a.js': "module.exports = 'a'\n",
    'node_modules/dep/b.js': "module.exports = 'b'\n",
    // An import of a module not there yet, beside a file no build reads.
    'later.js': "globalThis.result = require('./src/later')\n",
    'src/other.txt': '',
  })
  let server
  before(async () => {
    server = await serve(root)
  })
  after(async () => {
    await server?.stop()
    cleanup()
  })

  it('builds anew and reloads the apps where a package.json the resolver read is edited in place', async () => {
    const bundleUrl = `${server.url}/index.bundle?platform=ios`
    assert.equal(run(String((await fetchRaw(bundleUrl)).body)).result, 'a')
    const message = await socket(`${server.url}/message`)
    writeFileSync(join(root, 'node_modules/dep/package.json'), JSON.stringify({ name: 'dep', main: 'b.js' }))
    await until(() => message.messages.length > 0, 'a reload')
    assert.equal(run(String((await fetchRaw(bundleUrl)).body)).result, 'b')
    message.ws.close()
  })

  it('builds the entry the URL names now, and reloads the apps, where a platform file is added or removed beside it', async () => {
    const bundleUrl = `${server.url}/index.bundle?platform=ios`
    await fetchRaw(bundleUrl)
    const message = await socket(`${server.url}/message`)
    writeFileSync(join(root, 'index.ios.js'), "globalThis.result = 'ios'\n")
    await until(() => message.messages.length > 0, 'a reload for index.ios.js')
    assert.equal(run(String((await fetchRaw(bundleUrl)).body)).result, 'ios')
    rmSync(join(root, 'index.ios.js'))
    await until(() => message.messages.length > 1, 'a reload for index.js again')
    assert.equal(run(String((await fetchRaw(bundleUrl)).body)).result, 'b')
    message.ws.close()
  })

  it('builds anew and reloads the apps where a module an import names is made', async () => {
    const bundleUrl = `${server.url}/later.bundle?platform=ios`
    assert.equal((await fetchRaw(bundleUrl)).status, 500)
    const message = await socket(`${server.url}/message`)
    writeFileSync(join(root, 'src/later.js'), "module.exports = 'later'\n")
    await until(() => message.messages.length > 0, 'a reload for src/later.js')
    assert.equal(run(String((await fetchRaw(bundleUrl)).body)).result, 'later')
    message.ws.close()
  })
})

describe('rn-serve, of an app in a workspace', () => {
  // node_modules hoisted to the workspace's root, and an asset of a package
  // beside the app, out of its root: at /assets/../shared, but in a watch folder.
  const { root, cleanup } = writeTree({
    'node_modules/react-native/package.json': APP['node_modules/react-native/package.json'],
    'node_modules/react-native/src/asset-registry.js': APP['node_modules/react-native/src/asset-registry.js'],
    'node_modules/react-native/src/setup-env.js': '',
    'node_modules/metro-config': linked('metro-config'),
    'shared/logo.png': png(20, 10),
    'app/watched.config.js': "module.exports = { watchFolders: [require('path').resolve(__dirname, '..')] }\n",
    'app/package.json': { name: 'app' },
    'app/index.js': "const { getAssetByID } = require('react-native/asset-registry')\nglobalThis.result = getAssetByID(require('../shared/logo.png')).httpServerLocation\n",
  })
  let server
  before(async () => {
    server = await serve(join(root, 'app'))
  })
  after(async () => {
    await server?.stop()
    cleanup()
  })

  it('serves an asset out of the project root that a bundle has, at the path the bundle names', async () => {
    assert.equal(run(String((await fetchRaw(`${server.url}/index.bundle?platform=ios`)).body)).result, '/assets/../shared')
    const r = await fetchRaw(server.url, { path: '/assets/../shared/logo.png?platform=ios&hash=x' })
    assert.deepEqual([r.status, r.body], [200, Buffer.from(png(20, 10))])
    assert.equal((await fetchRaw(server.url, { path: '/assets/../shared/other.png?platform=ios' })).status, 404)
  })

  it("serves one of a watch folder at Metro's path of it, which a client that resolves a URL's `..` can ask for", async () => {
    const watched = await serve(join(root, 'app'), ['--metro-config=watched.config.js'])
    try {
      const location = run(String((await fetchRaw(`${watched.url}/index.bundle?platform=ios`)).body)).result
      assert.equal(location, '/assets/[metro-watchFolders]/1/shared')
      for (const path of [`${location}/logo.png`, `${location.replace('[', '%5B').replace(']', '%5D')}/logo.png`]) {
        const r = await fetchRaw(`${watched.url}${path}?platform=ios`)
        assert.deepEqual([r.status, r.body], [200, Buffer.from(png(20, 10))], path)
      }
    } finally {
      await watched.stop()
    }
  })
})

describe("rn-serve, of rn.config.json's assetExts and sourceExts", () => {
  const { root, cleanup } = writeTree({
    ...APP,
    'rn.config.json': { assetExts: ['riv'], sourceExts: ['mjs'] },
    'lists.js': "import { getAssetByID } from 'react-native/asset-registry'\nglobalThis.result = { later: require('./later').later, spin: getAssetByID(require('./anim/spin.riv')).type }\n",
    'later.mjs': "export const later = 'mjs'\n",
    'anim/spin.riv': 'RIVE',
  })
  let server
  before(async () => {
    server = await serve(root)
  })
  after(async () => {
    await server?.stop()
    cleanup()
  })

  it('builds each bundle of them, as rn-bundle does, and serves the assets', async () => {
    assert.deepEqual(run(String((await fetchRaw(`${server.url}/lists.bundle?platform=ios`)).body)).result, { later: 'mjs', spin: 'riv' })
    const asset = await fetchRaw(`${server.url}/assets/anim/spin.riv?platform=ios&hash=x`)
    assert.deepEqual([asset.status, String(asset.body)], [200, 'RIVE'])
  })
})

describe("rn-serve, of rn.config.json's restrictions at the top level and in development and production", () => {
  const { root, cleanup } = writeTree({
    ...APP,
    'rn.config.json': { disallowedPaths: ['lib/both.js'], development: { disallowedPaths: ['lib/dev.js'] }, production: { disallowedPaths: ['lib/release.js'] } },
    'both.js': "globalThis.result = require('./lib/both')\n",
    'dev.js': "globalThis.result = require('./lib/dev')\n",
    'release.js': "globalThis.result = require('./lib/release')\n",
    'lib/both.js': 'module.exports = 1\n',
    'lib/dev.js': 'module.exports = 2\n',
    'lib/release.js': 'module.exports = 3\n',
  })
  let server
  before(async () => {
    server = await serve(root)
  })
  after(async () => {
    await server?.stop()
    cleanup()
  })

  it("fails a dev bundle on what development's forbid, a release bundle on what production's do, each on what the top level's do", async () => {
    const built = async (entry, dev) => {
      const r = await fetchRaw(`${server.url}/${entry}.bundle?platform=ios&dev=${dev}`)
      return r.status === 200 ? 'built' : JSON.parse(String(r.body)).errors.map(({ description }) => description)
    }
    assert.deepEqual(await built('both', true), [`lib/both.js matches "lib/both.js" of rn.config.json's disallowedPaths`])
    assert.deepEqual(await built('both', false), [`lib/both.js matches "lib/both.js" of rn.config.json's disallowedPaths`])
    assert.deepEqual(await built('dev', true), [`lib/dev.js matches "lib/dev.js" of rn.config.json's development.disallowedPaths`])
    assert.deepEqual(await built('dev', false), 'built')
    assert.deepEqual(await built('release', true), 'built')
    assert.deepEqual(await built('release', false), [`lib/release.js matches "lib/release.js" of rn.config.json's production.disallowedPaths`])
  })
})

describe("rn-serve, of rn.config.json's development and production", () => {
  // A plugin that adds `name` to the string 'MARKS', on the program's exit.
  const marking = (name) => `module.exports = () => ({ name: ${JSON.stringify(name)}, visitor: { Program: { exit(path) { path.traverse({ StringLiteral(literal) { if (literal.node.value === 'MARKS') literal.node.value += ${JSON.stringify(name)} } }) } } } })\n`
  const { root, cleanup } = writeTree({
    ...APP,
    'node_modules/metro-runtime': linked('metro-runtime'),
    'babel.config.js': "module.exports = { plugins: ['@babel/plugin-transform-modules-commonjs'] }\n",
    'rn.config.json': { development: { babel: { './mark-a.js': true } }, production: { babel: { './mark-b.js': true }, esm: true } },
    'mark-a.js': marking('a'),
    'mark-b.js': marking('b'),
    'modes.js': "import { used } from './lib/named'\nglobalThis.result = { marks: 'MARKS', used }\n",
    'lib/named.js': "export const used = 'used'\nexport const unused = 'UNUSED-EXPORT'\n",
    'node_modules/@babel/core': linked('@babel/core'),
    'node_modules/@babel/plugin-transform-modules-commonjs': linked('@babel/plugin-transform-modules-commonjs'),
  })
  let server
  before(async () => {
    server = await serve(root)
  })
  after(async () => {
    await server?.stop()
    cleanup()
  })

  it("builds a dev bundle of development's options, a release bundle of production's", async () => {
    const dev = String((await fetchRaw(`${server.url}/modes.bundle?platform=ios`)).body)
    assert.deepEqual(JSON.parse(JSON.stringify(runApp(dev).context.result)), { marks: 'MARKSa', used: 'used' })
    // Not of --esm: Babel's CommonJS, of each export.
    assert.ok(dev.includes('UNUSED-EXPORT'))
    const release = String((await fetchRaw(`${server.url}/modes.bundle?platform=ios&dev=false`)).body)
    assert.deepEqual(run(release).result, { marks: 'MARKSb', used: 'used' })
    // Of production's esm: esbuild links the modules, dropping what is unused.
    assert.ok(!release.includes('UNUSED-EXPORT'))
  })
})

describe('rn-serve --esm', () => {
  const { root, cleanup } = writeTree({
    ...APP,
    'node_modules/metro-runtime': linked('metro-runtime'),
    'babel.config.js': "module.exports = { plugins: ['@babel/plugin-transform-modules-commonjs'] }\n",
    'esm.js': "import make, { named } from './lib/cjs'\nimport { used } from './lib/named'\nconst esm = require('./lib/esm')\nglobalThis.result = { made: make(), named, used, esm: [esm.default, esm.value] }\n",
    'lib/cjs.js': "module.exports = () => 'made'\nmodule.exports.named = 'named'\n",
    'lib/named.js': "export const used = 'used'\nexport const unused = 'UNUSED-EXPORT'\n",
    'lib/esm.js': "export default 'default'\nexport const value = 'value'\n",
    'node_modules/@babel/core': linked('@babel/core'),
    'node_modules/@babel/plugin-transform-modules-commonjs': linked('@babel/plugin-transform-modules-commonjs'),
  })
  let server
  before(async () => {
    server = await serve(root, ['--esm'])
  })
  after(async () => {
    await server?.stop()
    cleanup()
  })
  const OUT = { made: 'made', named: 'named', used: 'used', esm: ['default', 'value'] }

  it('leaves import and export to esbuild: which makes each module of a dev bundle CommonJS, and links those of one of no dev, dropping what is unused', async () => {
    const dev = String((await fetchRaw(`${server.url}/esm.bundle?platform=ios`)).body)
    const named = dev.split('\n__d(').find((text) => text.includes('"lib/named.js"'))
    // esbuild's exports, not Babel's CommonJS plugin's.
    assert.ok(named.includes('__export(') && !named.includes('exports.used ='), named)
    assert.deepEqual(JSON.parse(JSON.stringify(runApp(dev).context.result)), OUT)
    const release = String((await fetchRaw(`${server.url}/esm.bundle?platform=ios&dev=false`)).body)
    assert.ok(!release.includes('UNUSED-EXPORT'))
    assert.deepEqual(run(release).result, OUT)
  })

  it('takes --esm only where Babel runs', () => {
    const plain = writeTree({ 'package.json': { name: 'plain' } })
    try {
      const r = spawnSync(process.execPath, [BIN, '--esm'], { cwd: plain.root, encoding: 'utf8' })
      assert.deepEqual([r.status, r.stderr], [1, "rn-serve: --esm keeps ES modules through the project's Babel config, and it has none\n"])
    } finally {
      plain.cleanup()
    }
  })
})

describe("rn-serve, with rn.config.json's inlineRequires", () => {
  const { root, cleanup } = writeTree({
    ...APP,
    'node_modules/metro-runtime': linked('metro-runtime'),
    'babel.config.js': "module.exports = { plugins: ['@babel/plugin-transform-modules-commonjs'] }\n",
    'rn.config.json': { inlineRequires: true },
    // An import of what lib/b.js doesn't export.
    'lazy.js': "import { run } from './lib/a'\nimport { nope } from './lib/b'\nconst log = (globalThis.log ??= [])\nlog.push('index')\nrun(nope)\nglobalThis.result = log\n",
    'lib/a.js': "import { b } from './b'\n;(globalThis.log ??= []).push('a')\nexport const run = (x) => globalThis.log.push(b + ' ' + x)\n",
    'lib/b.js': "(globalThis.log ??= []).push('b')\nexport const b = 'b'\n",
    'node_modules/@babel/core': linked('@babel/core'),
    'node_modules/@babel/plugin-transform-modules-commonjs': linked('@babel/plugin-transform-modules-commonjs'),
  })
  let server
  before(async () => {
    server = await serve(root)
  })
  after(async () => {
    await server?.stop()
    cleanup()
  })

  it('builds a dev bundle as a release bundle: each module run where first used, an import of what its ES module lacks warned of once', async () => {
    const OUT = ['index', 'a', 'b', 'b undefined']
    const dev = String((await fetchRaw(`${server.url}/lazy.bundle?platform=ios`)).body)
    assert.deepEqual(JSON.parse(JSON.stringify(runApp(dev).context.result)), OUT)
    const release = String((await fetchRaw(`${server.url}/lazy.bundle?platform=ios&dev=false`)).body)
    assert.deepEqual(run(release).result, OUT)
    const warned = () => stripVTControlCharacters(server.output()).match(/No matching export in "lib\/b\.js" for import "nope": the import is undefined, as in Metro/gu)?.length ?? 0
    await until(() => (warned() === 2 ? true : null), "each bundle's warning")
    assert.match(stripVTControlCharacters(server.output()), /lazy\.js:2:21:/u)
    // Not again of the bundles built again of an edit.
    const builds = () => server.output().match(/rn-serve: built \.\/lazy/gu).length
    const built = builds()
    writeFileSync(join(root, 'lib/a.js'), `${readFileSync(join(root, 'lib/a.js'), 'utf8')}// edited\n`)
    await until(() => (builds() >= built + 2 ? true : null), 'the bundles built again')
    assert.equal(warned(), 2)
  })

  it('refuses each bundle of --esm, which esbuild links each ES module of as it is imported', async () => {
    const linking = await serve(root, ['--esm'])
    try {
      const { status, body } = await fetchRaw(`${linking.url}/lazy.bundle?platform=ios`)
      assert.equal(status, 500)
      assert.match(String(body), /--esm links ES modules, each run as it is imported, and rn\.config\.json's inlineRequires inlines requires/u)
    } finally {
      await linking.stop()
    }
  })
})

describe('rn-serve, of a bundle a URL names', () => {
  const { root, cleanup } = writeTree(APP)
  after(cleanup)

  it("logs it with the URL's control characters escaped", async () => {
    const server = await serve(root)
    try {
      await fetchRaw(`${server.url}/a%1B%5D0%3Bowned%07%2F..%2Findex.bundle?platform=ios`)
      await until(() => server.output().includes('rn-serve: built ./a\\x1B]0;owned\\x07/../index for ios in '), 'the build logged')
      assert.ok(!server.output().includes('\u001B'), server.output())
    } finally {
      await server.stop()
    }
  })
})

describe("rn-serve, of rn.config.json's port", () => {
  const { root, cleanup } = writeTree({ ...APP })
  after(cleanup)
  // A port none listens on, as the system has it.
  const freePort = () => new Promise((done) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => done(port))
    })
  })

  it('listens on it, of no --port; --port over it', async () => {
    const port = await freePort()
    writeFileSync(join(root, 'rn.config.json'), JSON.stringify({ port }))
    const server = await serve(root, [], TMP, { port: null })
    try {
      assert.equal(new URL(server.url).port, String(port))
    } finally {
      await server.stop()
    }
    const over = await serve(root)
    try {
      assert.notEqual(new URL(over.url).port, String(port))
    } finally {
      await over.stop()
    }
  })
})

describe('rn-serve, of a project whose path has a %', () => {
  const { root, cleanup } = writeTree(Object.fromEntries(['100%app', 'my app', 'my%20app'].flatMap((dir) => [[`${dir}/package.json`, { name: 'app' }], [`${dir}/index.js`, 'globalThis.result = 1\n']])))
  after(cleanup)

  it('leaves the port its own dev server has, as of any other path, not failing to read its header', async () => {
    const app = join(root, '100%app')
    const server = await serve(app)
    try {
      const port = new URL(server.url).port
      const same = spawnSync(process.execPath, [BIN, `--port=${port}`], { cwd: app, encoding: 'utf8' })
      assert.deepEqual([same.status, same.stdout.trim(), same.stderr], [0, `rn-serve: a dev server for this project is running on port ${port} already`, ''])
      const other = spawnSync(process.execPath, [BIN, `--port=${port}`], { cwd: root, encoding: 'utf8' })
      assert.equal(other.status, 1)
      assert.match(other.stderr, /a dev server for .*100%app is running on port/u)
    } finally {
      await server.stop()
    }
  })

  it("leaves no port to another project whose root's header React Native's would make the same", async () => {
    const server = await serve(join(root, 'my app'))
    try {
      const port = new URL(server.url).port
      const same = spawnSync(process.execPath, [BIN, `--port=${port}`], { cwd: join(root, 'my app'), encoding: 'utf8' })
      assert.equal(same.status, 0, same.stderr)
      const other = spawnSync(process.execPath, [BIN, `--port=${port}`], { cwd: join(root, 'my%20app'), encoding: 'utf8' })
      assert.equal(other.status, 1)
      assert.match(other.stderr, /a dev server for .*\/my app is running on port/u)
    } finally {
      await server.stop()
    }
  })
})

describe('rn-serve, with a Metro config of a minifier and transform options of its own', () => {
  const { root, cleanup } = writeTree({
    ...APP,
    'metro.config.js': "module.exports = { transformer: { minifierConfig: { mangle: false }, getTransformOptions: async (entries, { platform }) => ({ transform: { experimentalImportSupport: platform === 'android' } }) } }\n",
    'node_modules/metro-config': linked('metro-config'),
  })
  let server
  before(async () => {
    server = await serve(root)
  })
  after(async () => {
    await server?.stop()
    cleanup()
  })

  it("serves a bundle, but no minified one, which esbuild would minify as the config doesn't have it", async () => {
    assert.equal((await fetchRaw(`${server.url}/index.bundle?platform=ios`)).status, 200)
    const minified = await fetchRaw(`${server.url}/index.bundle?platform=ios&minify=true`)
    assert.equal(minified.status, 500)
    assert.match(JSON.parse(String(minified.body)).message, /transformer\.minifierConfig is \{"mangle":false\}: rn-serve does it as Metro's default alone/u)
  })

  it('asks getTransformOptions of each bundle, as Metro does, failing one whose transform options it does not do', async () => {
    const android = await fetchRaw(`${server.url}/index.bundle?platform=android`)
    assert.equal(android.status, 500)
    assert.match(JSON.parse(String(android.body)).message, /transformer\.getTransformOptions gives experimentalImportSupport true, Metro's own transform of import and export: rn-serve does it as Metro's default alone/u)
  })
})

describe('rn-serve --host beyond loopback', () => {
  const { root, cleanup } = writeTree(APP)
  after(cleanup)

  it("warns that anyone on the network can fetch the app, and takes the machine's own names as a Host", async () => {
    const server = await serve(root, ['--host=0.0.0.0'])
    try {
      const { port } = new URL(server.url)
      // Logged right after the URL, which serve() waits for: it may not be in yet.
      await until(() => /^rn-serve: on every network interface: anyone on the network can fetch the app and its source$/mu.test(server.output()), 'the warning')
      const machine = hostname().toLowerCase()
      for (const name of [machine, `${machine.replace(/\.local$/u, '')}.local`]) assert.equal((await fetchRaw(`${server.url}/status`, { headers: { Host: `${name}:${port}` } })).status, 200, name)
      assert.equal((await fetchRaw(`${server.url}/status`, { headers: { Host: `attacker.example:${port}` } })).status, 403)
      assert.equal((await fetchRaw(`${server.url}/status`, { headers: { Origin: 'http://192.168.1.5' } })).status, 403)
    } finally {
      await server.stop()
    }
  })
})

describe('rn-serve flags', () => {
  const { root, cleanup } = writeTree({ 'package.json': { name: 'app' }, 'aliases.json': {}, 'babel.config.js': 'module.exports = {}\n', 'node_modules/@babel/core': linked('@babel/core') })
  after(cleanup)
  const fails = (args) => spawnSync(process.execPath, [BIN, ...args], { cwd: root, encoding: 'utf8' })
  // Of one run: its status and what it printed.
  const failure = (args) => {
    const r = fails(args)
    return [r.status, r.stderr]
  }

  it('fails on what it cannot take', () => {
    assert.deepEqual(failure(['--port=x']), [1, 'rn-serve: --port takes a port, not x\n'])
    assert.deepEqual(failure(['--max-workers=x']), [1, 'rn-serve: --max-workers takes a number of workers, not x\n'])
    assert.match(fails(['--babel-aliases=aliases.json']).stderr, /--babel-aliases maps the imports where no Babel runs/u)
    assert.match(fails(['--define=x']).stderr, /--define takes K=V, not x/u)
    // Babel runs where the project has a config, as Metro's transformer runs it.
    assert.match(fails(['--babel']).stderr, /Unknown option '--babel'/u)
  })
})
