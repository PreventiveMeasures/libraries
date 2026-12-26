import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { sep } from 'node:path'
import { describe, it } from 'node:test'

import { CHROME_ADAPTER } from '#chrome'
import { env } from '#env'
import { fetch } from '#fetch'

import { CHROME_ADAPTER as BROWSER_CHROME } from '../src/chrome/browser.js'
import { CHROME_ADAPTER as NODE_CHROME } from '../src/chrome/index.js'
import { env as browserEnv } from '../src/env.browser.js'
import { env as nodeEnv } from '../src/env.js'
import { fetch as browserFetch } from '../src/fetch.browser.js'
import { fetch as nodeFetch } from '../src/fetch.js'
import { setEnv } from './helpers.js'

// The modules that exist twice, once for Node and once for a page. What makes that work is the
// agreement between the halves — same names exported, both shipped — and a mismatch is invisible until
// a bundle is loaded in a browser, which is not where these tests run. So this checks the seam rather
// than the implementations.
const AI_DIR = new URL('../', import.meta.url)
const read = (name) => readFileSync(new URL(name, AI_DIR), 'utf8')
const manifest = JSON.parse(read('package.json'))

const specifiers = Object.keys(manifest.imports)
// `imports` spells a path `./src/env.js`, and everything here `src/env.js`, as `files` does.
const pathOf = (target) => target.replace(/^\.\//u, '')
const browserHalves = specifiers.map((spec) => pathOf(manifest.imports[spec].browser))

// Every module in the layer, plus the front door: where a `#` specifier can be imported from.
const sourceFiles = [
  'index.js',
  ...readdirSync(new URL('src/', AI_DIR), { recursive: true })
    .filter((name) => name.endsWith('.js'))
    .map((name) => `src/${name.split(sep).join('/')}`),
]

// `import { a, b } from '#spec'` — the names a build has to find on whichever half it resolved.
const IMPORTED_RE = /import\s*\{(?<names>[^}]*)\}\s*from\s*'(?<spec>#[^']+)'/gu

function importedNames() {
  const wanted = new Map(specifiers.map((spec) => [spec, new Set()]))
  for (const file of sourceFiles) {
    for (const m of read(file).matchAll(IMPORTED_RE)) {
      const names = wanted.get(m.groups.spec)
      assert.ok(names, `${file} imports ${m.groups.spec}, which package.json declares no target for`)
      for (const name of m.groups.names.split(',')) {
        const bare = name.trim().split(/\s+as\s+/u)[0].trim()
        if (bare) names.add(bare)
      }
    }
  }
  return wanted
}

describe('the browser/Node module pairs are declared and shipped', () => {
  it('declares a pair for each swapped module', () => {
    assert.deepEqual(specifiers.toSorted(), ['#assert', '#chrome', '#env', '#fetch', '#fs'])
  })

  for (const spec of specifiers) {
    const targets = manifest.imports[spec]

    it(`${spec} names a browser half and a default half`, () => {
      assert.deepEqual(Object.keys(targets).toSorted(), ['browser', 'default'])
    })

    for (const [condition, target] of Object.entries(targets)) {
      it(`${spec} (${condition}) -> ${target} exists and is shipped`, () => {
        // Readable, so a typo'd target is caught here rather than at a bundler.
        assert.ok(read(target).length > 0, `${target} is empty`)
        assert.ok(manifest.files.includes(pathOf(target)), `${target} is an import target but not in package.json files`)
      })
    }
  }
})

describe('both halves export what callers import through the specifier', () => {
  for (const [spec, names] of importedNames()) {
    it(`${spec} is imported for ${[...names].join(', ') || 'nothing'}`, () => {
      // A specifier nothing imports is dead wiring.
      assert.ok(names.size > 0, `${spec} is declared but imported nowhere`)
    })

    for (const [condition, target] of Object.entries(manifest.imports[spec])) {
      it(`${spec} (${condition}) exports every name`, async () => {
        const mod = await import(new URL(target, AI_DIR).href)
        for (const name of names) {
          assert.ok(name in mod, `${target} does not export ${name}, which a caller imports from ${spec}`)
        }
      })
    }
  }
})

// Comments stripped first, so a file may still discuss `process` in prose.
const withoutComments = (source) => source.replaceAll(/^\s*\/\/.*$/gmu, '')

const NODE_ONLY = /\b(?:process|Buffer|__dirname|__filename|require)\b/u

describe('the browser halves reach for nothing a page lacks', () => {
  for (const half of browserHalves) {
    const source = withoutComments(read(half))

    it(`${half} imports no node: builtin`, () => {
      assert.doesNotMatch(source, /from\s*'node:/u, `${half} imports a node: builtin`)
    })

    it(`${half} names no Node-only global`, () => {
      assert.doesNotMatch(source, NODE_ONLY, `${half} names a Node-only global`)
    })
  }
})

// The invariant the pairs exist to produce, over the whole graph rather than per module: a `node:`
// import three modules down a chain of relative ones breaks a bundle just as thoroughly as one in a
// browser half, and the module that adds it will look reasonable on its own.
const ANY_SPECIFIER = /(?:\bfrom|\bimport)\s*\(?\s*['"](?<spec>[^'"]+)['"]/gu

function browserGraph() {
  const seen = new Set()
  const bare = new Map()
  const queue = ['index.js']
  while (queue.length > 0) {
    const name = queue.pop()
    if (seen.has(name)) continue
    seen.add(name)
    for (const m of read(name).matchAll(ANY_SPECIFIER)) {
      const spec = m.groups.spec
      if (spec.startsWith('#')) {
        queue.push(pathOf(manifest.imports[spec].browser))
      } else if (spec.startsWith('.')) {
        queue.push(new URL(spec, new URL(name, AI_DIR)).href.slice(AI_DIR.href.length))
      } else {
        if (!bare.has(spec)) bare.set(spec, new Set())
        bare.get(spec).add(name)
      }
    }
  }
  return { seen, bare }
}

describe('what a browser build loads needs nothing from Node', () => {
  const { seen, bare } = browserGraph()

  it('reaches the layer through the front door, browser halves included', () => {
    assert.ok(seen.size > 10, `expected the layer's module graph, walked ${seen.size}`)
    for (const half of browserHalves) assert.ok(seen.has(half), `${half} is a browser half but the walk never reached it`)
  })

  it('imports no node: builtin anywhere in that graph', () => {
    const builtins = [...bare.keys()].filter((spec) => spec.startsWith('node:'))
    const where = builtins.map((spec) => `${spec} (${[...bare.get(spec)].join(', ')})`)
    assert.deepEqual(builtins, [], `a browser build cannot load these: ${where.join('; ')}`)
  })

  it('names no Node-only global anywhere in that graph', () => {
    const offenders = [...seen].filter((name) => NODE_ONLY.test(withoutComments(read(name))))
    assert.deepEqual(offenders, [], `these name a Node-only global: ${offenders.join(', ')}`)
  })

  it('depends only on packages that are themselves portable', () => {
    // Every remaining bare specifier is an npm package a bundler has to resolve. @chalker/queue is
    // portable ESM with no dependencies; a new name here is a claim that needs checking, not a detail.
    assert.deepEqual([...bare.keys()].toSorted(), ['@chalker/queue'])
  })
})

describe('#env', () => {
  it('reads the environment under Node', (t) => {
    t.after(setEnv({ AI_ENV_SEAM_PROBE: 'set' }))
    assert.equal(env('AI_ENV_SEAM_PROBE'), 'set')
  })

  it('resolves to the Node half here, not the browser one', () => {
    assert.equal(env, nodeEnv)
  })

  it('reads as unset for everything in a browser', (t) => {
    t.after(setEnv({ AI_ENV_SEAM_PROBE: 'set' }))
    assert.equal(browserEnv('AI_ENV_SEAM_PROBE'), undefined)
    assert.equal(browserEnv('PATH'), undefined)
    assert.equal(browserEnv(), undefined)
  })
})

describe('#fetch', () => {
  it('resolves to the undici transport here', () => {
    assert.equal(fetch, nodeFetch)
  })

  it('the browser transport passes the call to the page fetch, options and all', (t) => {
    const pageFetch = t.mock.method(globalThis, 'fetch', () => 'response')
    // No dispatcher of its own, unlike the Node half — whatever the caller passed and nothing else.
    assert.equal(browserFetch('https://example.invalid/v1', { method: 'POST' }), 'response')
    assert.deepEqual(pageFetch.mock.calls.map((call) => call.arguments), [['https://example.invalid/v1', { method: 'POST' }]])
  })
})

describe('#chrome', () => {
  it('resolves to the real provider here', () => {
    assert.equal(CHROME_ADAPTER, NODE_CHROME)
    // The wire format the browser half does without, which is how the two are told apart.
    assert.equal(typeof CHROME_ADAPTER.buildRequestBody, 'function')
  })

  it('refuses at selection in a browser, naming the reason', () => {
    // Prices a turn at zero either way: whatever answers in a page, it is not billed per token.
    assert.equal(BROWSER_CHROME.runsLocally, true)
    for (const method of ['preflight', 'send']) {
      assert.throws(() => BROWSER_CHROME[method](), /not available in a browser build/u, method)
      assert.throws(() => BROWSER_CHROME[method](), /hosted provider, or ollama/u, method)
    }
  })

  it('closes quietly in a browser, holding nothing open', async () => {
    // closeProvider() closes EVERY adapter rather than the selected one, so this is reached on a page
    // that never touched chrome. A throw here would turn an unconditional cleanup call into a crash.
    await assert.doesNotReject(async () => await BROWSER_CHROME.close())
  })
})
