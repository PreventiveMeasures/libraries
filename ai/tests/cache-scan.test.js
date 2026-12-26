/* eslint-disable max-lines-per-function */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'

import { getCached, getFallback, setCache, setCacheDir, setFallback, setPartial } from '../src/cache.js'
import { listCacheEntries, rehashCache } from '../src/cache-scan.js'

// Somewhere of this run's own: the layer has no default, and a scan that
// walked a real cache would count whatever it found there.
const CACHE_DIR = join(tmpdir(), `ai-cache-scan-test-${process.pid}`)
after(() => rmSync(CACHE_DIR, { recursive: true, force: true }))

// The cache root is one global for the whole process, and `--test-isolation=none`
// gives every test file the same process: all of their top levels run before
// any suite does, so a module-scope setCacheDir would leave whichever file
// was imported LAST holding the directory for everyone. Claiming it per
// suite is what keeps these tests reading their own.
const suite = (name, body) => describe(name, () => {
  before(() => setCacheDir(CACHE_DIR))
  body()
})

// Per-test isolation: every test computes a unique `userContent` so its
// hashed cache key doesn't collide with a neighbouring test's.
function uniqueCacheOpts(extra = {}) {
  return {
    type: `_test-${randomBytes(8).toString('hex')}`,
    model: 'test/model-1.0',
    systemPrompt: 'test prompt',
    think: false,
    effort: undefined,
    ...extra,
  }
}

suite('listCacheEntries', () => {
  const model = 'test/model-1.0'
  const systemPrompt = 'list test prompt'
  const req = (userContent) => [{ request: { messages: [{ role: 'user', content: userContent }] }, response: {} }]

  it('returns [] when the analyzer config has no cache directory', async () => {
    const type = `_test-empty-${randomBytes(8).toString('hex')}`
    assert.deepEqual(await listCacheEntries(type, model, systemPrompt, { think: false }), [])
  })

  it('returns config-matching entries with their recovered userContent', async () => {
    const type = `_test-list-${randomBytes(8).toString('hex')}`
    const opts = { type, model, systemPrompt, think: false, effort: undefined }
    const uc = 'the analyzer user content body'
    await setCache(uc, 'result md', req(uc), opts)
    const entries = await listCacheEntries(type, model, systemPrompt, { think: false, effort: undefined })
    assert.equal(entries.length, 1)
    assert.equal(entries[0].userContent, uc)
  })

  it('recovers userContent from a chrome request, which names neither messages nor input', async () => {
    const type = `_test-chrome-${randomBytes(8).toString('hex')}`
    const opts = { type, model, systemPrompt, think: false, effort: undefined }
    const uc = 'what a chrome turn asked'
    const chromeReq = [{
      request: { model: 'chrome/gemini-nano-v3', language: 'en', initialPrompts: [{ role: 'system', content: systemPrompt }], prompt: uc },
      response: {},
    }]
    await setCache(uc, 'result md', chromeReq, opts)
    const entries = await listCacheEntries(type, model, systemPrompt, { think: false, effort: undefined })
    assert.equal(entries.length, 1)
    assert.equal(entries[0].userContent, uc)
  })

  it('recovers userContent from json[0] of a multi-turn entry, even though request[1..] are nulled', async () => {
    // serializeHistory keeps only the first turn's request; the key-recovery
    // reader must still recover userContent from json[0] across a real
    // multi-turn history (where slimming actually nulls the later requests).
    const type = `_test-multi-${randomBytes(8).toString('hex')}`
    const opts = { type, model, systemPrompt, think: false, effort: undefined }
    const uc = 'multi-turn analyzer content'
    const turn = (extra) => ({ request: { messages: [{ role: 'user', content: uc }, ...extra] }, response: {} })
    await setCache(uc, 'r', [turn([]), turn([{ role: 'assistant', content: 'a' }]), turn([])], opts)
    const entries = await listCacheEntries(type, model, systemPrompt, { think: false, effort: undefined })
    assert.equal(entries.length, 1)
    assert.equal(entries[0].userContent, uc) // from json[0].request, despite [1..] nulled
  })

  it('returns every config-matching entry under the parallel scan (order-independent)', async () => {
    const type = `_test-many-${randomBytes(8).toString('hex')}`
    const opts = { type, model, systemPrompt, think: false, effort: undefined }
    const ucs = Array.from({ length: 12 }, (_, i) => `entry number ${i} content`)
    for (const uc of ucs) await setCache(uc, 'r', req(uc), opts)
    const entries = await listCacheEntries(type, model, systemPrompt, { think: false, effort: undefined, concurrency: 4 })
    assert.deepEqual(entries.map((e) => e.userContent).toSorted(), ucs.toSorted())
  })

  it('filters out entries whose stored key folds in a bundleId or a different think/effort', async () => {
    const type = `_test-gate-${randomBytes(8).toString('hex')}`
    const base = { type, model, systemPrompt }
    const ucBundle = 'bundle-shaped content'
    const ucThink = 'thinking content'
    // A terminal-style entry keys its filename with a bundleId the
    // recompute below omits → excluded.
    await setCache(ucBundle, 'r', req(ucBundle), { ...base, think: false, effort: undefined, bundleId: 'abc' })
    // A think:true entry recomputes to a different key under think:false → excluded.
    await setCache(ucThink, 'r', req(ucThink), { ...base, think: true, effort: undefined })
    const entries = await listCacheEntries(type, model, systemPrompt, { think: false, effort: undefined })
    assert.equal(entries.length, 0)
  })
})

suite('rehashCache: skipType', () => {
  // Entries whose key folds in a bundleId can't be recomputed from the
  // stored request alone, so the caller names the types that do it and the
  // scan leaves them alone. What it is handed is the TYPE, not the
  // `<type>-<promptHash>` directory the entry sits in: a caller matching on
  // its own type names would otherwise never match one at all.
  const TURN = [{ request: { messages: [{ role: 'user', content: 'hi' }] }, response: { content: [] }, toolCalls: [], results: [] }]
  // A model of its own per test, not just a unique type: rehashCache counts
  // every entry under the MODEL, and entries left in the repo's real cache
  // by earlier runs would otherwise be counted alongside this one's.
  const uniqueModel = () => `test/rehash-skip-${randomBytes(8).toString('hex')}`

  it('hands the caller the bare type, and skips the types it names', async () => {
    const opts = uniqueCacheOpts({ model: uniqueModel() })
    await setCache('skip-me', 'result', TURN, opts)

    const seen = []
    const skipped = await rehashCache(opts.model, { skipType: (type) => { seen.push(type); return true } })
    assert.deepEqual(seen, [opts.type], 'the type, without the prompt-hash suffix')
    assert.equal(skipped.scanned, 0, 'a skipped type is not even opened')

    // Same cache, no skip rule: the entry is there and gets scanned.
    const scanned = await rehashCache(opts.model)
    assert.equal(scanned.scanned, 1)
  })

  it('scans everything when the caller names nothing', async () => {
    const opts = uniqueCacheOpts({ model: uniqueModel() })
    await setCache('keep-me', 'result', TURN, opts)
    assert.equal((await rehashCache(opts.model)).scanned, 1)
    assert.equal((await rehashCache(opts.model, {})).scanned, 1)
  })
})

suite('rehashCache: a fallback record', () => {
  it('moves with the entry it is beside', async () => {
    const opts = uniqueCacheOpts({ model: `test/rehash-fallback-${randomBytes(8).toString('hex')}` })
    // Stored under a key its own request no longer hashes to, as a stale key is.
    const request = { system: [{ type: 'text', text: opts.systemPrompt }], messages: [{ role: 'user', content: 'current' }] }
    await setPartial('stale', [{ request, response: { content: [] }, toolCalls: [], results: [] }], opts)
    await setFallback('stale', opts, { retries: 5, reason: 'Empty response' })
    assert.equal((await rehashCache(opts.model)).renamed, 1)
    assert.deepEqual(await getFallback('current', opts), { retries: 5, reason: 'Empty response' })
    assert.equal(await getFallback('stale', opts), null)
  })
})

suite('rehashCache: a key already taken', () => {
  const history = (opts, text) => [{
    request: { system: [{ type: 'text', text: opts.systemPrompt }], messages: [{ role: 'user', content: 'asked' }] },
    response: { content: [{ type: 'text', text }] }, toolCalls: [], results: [],
  }]

  it('keeps the answer that is there, and the entry that would have replaced it', async () => {
    const opts = uniqueCacheOpts({ model: `test/rehash-taken-${randomBytes(8).toString('hex')}` })
    // The same request, asked again once its first answer's key had gone stale.
    await setCache('stale', 'old answer', history(opts, 'old answer'), opts)
    await setCache('asked', 'new answer', history(opts, 'new answer'), opts)
    assert.deepEqual(await rehashCache(opts.model), { scanned: 2, renamed: 0, unchanged: 1, skipped: 1, errors: 0 })
    assert.equal((await getCached('asked', opts)).text, 'new answer')
    assert.equal((await getCached('stale', opts)).text, 'old answer')
  })

  it('moves only one of two entries bound for the same key', async () => {
    const opts = uniqueCacheOpts({ model: `test/rehash-pair-${randomBytes(8).toString('hex')}` })
    for (const uc of ['stale 1', 'stale 2']) await setCache(uc, uc, history(opts, uc), opts)
    assert.deepEqual(await rehashCache(opts.model), { scanned: 2, renamed: 1, unchanged: 0, skipped: 1, errors: 0 })
    const { text } = await getCached('asked', opts)
    const other = text === 'stale 1' ? 'stale 2' : 'stale 1'
    assert.equal((await getCached(other, opts)).text, other)
  })
})

suite('rehashCache: an explicit no-think', () => {
  const uniqueModel = () => `test/rehash-off-${randomBytes(8).toString('hex')}`

  for (const type of ['disabled', 'between_tools']) {
    it(`reads thinking: { type: '${type}' } as think=false, so the entry keeps its key`, async () => {
      const opts = uniqueCacheOpts({ model: uniqueModel() })
      const request = { system: [{ type: 'text', text: opts.systemPrompt }], messages: [{ role: 'user', content: 'off' }], thinking: { type } }
      await setCache('off', 'result', [{ request, response: { content: [] }, toolCalls: [], results: [] }], opts)
      assert.deepEqual(await rehashCache(opts.model), { scanned: 1, renamed: 0, unchanged: 1, skipped: 0, errors: 0 })
    })
  }
})
