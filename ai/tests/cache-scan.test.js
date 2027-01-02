import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { it } from 'node:test'

import { getCached, getFallback, setCache, setFallback, setPartial } from '../src/cache.js'
import { listCacheEntries, rehashCache } from '../src/cache-scan.js'
import { ownCacheDir, uniqueCacheOpts } from './helpers.js'

const { suite } = ownCacheDir('cache-scan')

suite('listCacheEntries', () => {
  const list = (opts, extra) => listCacheEntries(opts.type, opts.model, opts.systemPrompt, { think: false, effort: undefined, ...extra })
  const turn = (userContent, ...later) => ({ request: { messages: [{ role: 'user', content: userContent }, ...later] }, response: {} })

  it('returns [] when the analyzer config has no cache directory', async () => {
    assert.deepEqual(await list(uniqueCacheOpts()), [])
  })

  it('returns config-matching entries with their recovered userContent', async () => {
    const opts = uniqueCacheOpts()
    const userContent = 'the analyzer user content body'
    const key = await setCache(userContent, 'result md', [turn(userContent)], opts)
    assert.deepEqual(await list(opts), [{ key, userContent }])
  })

  it('recovers userContent from a chrome request, which names neither messages nor input', async () => {
    const opts = uniqueCacheOpts()
    const userContent = 'what a chrome turn asked'
    const request = { model: 'chrome/gemini-nano-v3', language: 'en', initialPrompts: [{ role: 'system', content: opts.systemPrompt }], prompt: userContent }
    const key = await setCache(userContent, 'result md', [{ request, response: {} }], opts)
    assert.deepEqual(await list(opts), [{ key, userContent }])
  })

  it('recovers userContent from json[0] of a multi-turn entry, even though request[1..] are nulled', async () => {
    // serializeHistory keeps only the first turn's request; the key-recovery
    // reader must still recover userContent from json[0] across a real
    // multi-turn history (where slimming actually nulls the later requests).
    const opts = uniqueCacheOpts()
    const userContent = 'multi-turn analyzer content'
    const key = await setCache(userContent, 'r', [turn(userContent), turn(userContent, { role: 'assistant', content: 'a' }), turn(userContent)], opts)
    assert.deepEqual(await list(opts), [{ key, userContent }])
  })

  it('returns every config-matching entry under the parallel scan (order-independent)', async () => {
    const opts = uniqueCacheOpts()
    const contents = Array.from({ length: 12 }, (_, i) => `entry number ${i} content`)
    for (const userContent of contents) await setCache(userContent, 'r', [turn(userContent)], opts)
    const entries = await list(opts, { concurrency: 4 })
    assert.deepEqual(entries.map((e) => e.userContent).toSorted(), contents.toSorted())
  })

  it('filters out entries whose stored key folds in a bundleId or a different think/effort', async () => {
    const opts = uniqueCacheOpts()
    // A terminal-style entry keys its filename with a bundleId the
    // recompute omits → excluded.
    await setCache('bundle-shaped content', 'r', [turn('bundle-shaped content')], { ...opts, bundleId: 'abc' })
    // A think:true entry recomputes to a different key under think:false → excluded.
    await setCache('thinking content', 'r', [turn('thinking content')], { ...opts, think: true })
    assert.deepEqual(await list(opts), [])
  })
})

// A model of its own per test, not just a unique type: rehashCache counts
// every entry under the MODEL, whichever test left it.
const ownModelOpts = () => uniqueCacheOpts({ model: `test/rehash-${randomBytes(8).toString('hex')}` })

suite('rehashCache: skipType', () => {
  // Entries whose key folds in a bundleId can't be recomputed from the
  // stored request alone, so the caller names the types that do it and the
  // scan leaves them alone. What it is handed is the TYPE, not the
  // `<type>-<promptHash>` directory the entry sits in: a caller matching on
  // its own type names would otherwise never match one at all.
  const TURN = [{ request: { messages: [{ role: 'user', content: 'hi' }] }, response: { content: [] }, toolCalls: [], results: [] }]
  // Scanned, and left as it is: this request names no system prompt to hash.
  const SCANNED = { scanned: 1, renamed: 0, unchanged: 0, skipped: 1, errors: 0 }

  it('hands the caller the bare type, and skips the types it names', async () => {
    const opts = ownModelOpts()
    await setCache('skip-me', 'result', TURN, opts)

    const seen = []
    const skipped = await rehashCache(opts.model, { skipType: (type) => { seen.push(type); return true } })
    assert.deepEqual(seen, [opts.type], 'the type, without the prompt-hash suffix')
    assert.deepEqual(skipped, { scanned: 0, renamed: 0, unchanged: 0, skipped: 0, errors: 0 }, 'a skipped type is not even opened')

    // Same cache, no skip rule: the entry is there and gets scanned.
    assert.deepEqual(await rehashCache(opts.model), SCANNED)
  })

  it('scans everything when the caller names nothing', async () => {
    const opts = ownModelOpts()
    await setCache('keep-me', 'result', TURN, opts)
    assert.deepEqual(await rehashCache(opts.model, {}), SCANNED)
  })
})

suite('rehashCache: a fallback record', () => {
  it('moves with the entry it is beside', async (t) => {
    t.mock.method(console, 'log', () => {})
    const opts = ownModelOpts()
    // Stored under a key its own request no longer hashes to, as a stale key is.
    const request = { system: [{ type: 'text', text: opts.systemPrompt }], messages: [{ role: 'user', content: 'current' }] }
    await setPartial('stale', [{ request, response: { content: [] }, toolCalls: [], results: [] }], opts)
    await setFallback('stale', opts, { retries: 5, reason: 'Empty response' })
    assert.deepEqual(await rehashCache(opts.model), { scanned: 1, renamed: 1, unchanged: 0, skipped: 0, errors: 0 })
    assert.deepEqual(await getFallback('current', opts), { retries: 5, reason: 'Empty response' })
    assert.equal(await getFallback('stale', opts), null)
  })
})

suite('rehashCache: a key already taken', () => {
  it('keeps the answer that is there, or the first to move there', async (t) => {
    t.mock.method(console, 'log', () => {})
    const opts = ownModelOpts()
    for (const [stored, asked] of [['asked', 'asked'], ['stale', 'asked'], ['stale 1', 'moved'], ['stale 2', 'moved']]) {
      const request = { system: [{ type: 'text', text: opts.systemPrompt }], messages: [{ role: 'user', content: asked }] }
      await setCache(stored, `answer of ${stored}`, [{ request, response: { content: [] }, toolCalls: [], results: [] }], opts)
    }
    assert.deepEqual(await rehashCache(opts.model), { scanned: 4, renamed: 1, unchanged: 1, skipped: 2, errors: 0 })
    assert.equal((await getCached('asked', opts)).text, 'answer of asked')
    assert.equal((await getCached('stale', opts)).text, 'answer of stale')
  })
})

suite('rehashCache: an explicit no-think', () => {
  for (const type of ['disabled', 'between_tools']) {
    it(`reads thinking: { type: '${type}' } as think=false, so the entry keeps its key`, async () => {
      const opts = ownModelOpts()
      const request = { system: [{ type: 'text', text: opts.systemPrompt }], messages: [{ role: 'user', content: 'off' }], thinking: { type } }
      await setCache('off', 'result', [{ request, response: { content: [] }, toolCalls: [], results: [] }], opts)
      assert.deepEqual(await rehashCache(opts.model), { scanned: 1, renamed: 0, unchanged: 1, skipped: 0, errors: 0 })
    })
  }
})
