import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { describe, it } from 'node:test'

import { ollamaEquivalents, ollamaModels, ollamaTagFor } from '../src/models.js'
import { forgetInstalledTags, installedTags, preferredTag, resolveOllamaTag } from '../src/ollama.js'
import { buildRequestBody, sendRequest, setProvider } from '../src/providers.js'
import { listen, setEnv } from './helpers.js'

const PLAIN = 'qwen3.6:35b-a3b-bf16'
const TWIN = 'qwen3.6:35b-a3b-mtp-bf16'

// Points the probe and the adapter at `origin` for the length of the test, with
// a cleared cache, since the probe is remembered per origin for the life of the
// process.
function useOrigin(t, origin) {
  const restore = setEnv({ OLLAMA_API_URL: origin })
  forgetInstalledTags()
  t.after(() => {
    restore()
    forgetInstalledTags()
  })
}

// A stand-in Ollama, listing whatever the case wants installed. A real socket
// rather than a stubbed fetch: the thing under test is that we speak to a
// server correctly, which a stub would assume rather than check.
//
// Returns what it was asked: the url of each request, and the body where it has one.
async function serving(t, names, { status = 200, body } = {}) {
  const seen = []
  const server = createServer(async (req, res) => {
    const sent = Buffer.concat(await req.toArray()).toString()
    seen.push(sent ? { url: req.url, body: JSON.parse(sent) } : { url: req.url })
    const reply = (code, text) => {
      res.writeHead(code, { 'Content-Type': 'application/json' })
      res.end(text)
    }
    if (req.url === '/api/tags') reply(typeof status === 'function' ? status(req) : status, body ?? JSON.stringify({ models: names.map((name) => ({ name, model: name })) }))
    else if (req.url === '/v1/chat/completions') reply(200, JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }))
    else reply(404, '')
  })
  useOrigin(t, await listen(server))
  t.after(() => server.close())
  return seen
}

describe('ollama alternatives — the same model under another tag', () => {
  // Every name a row lists after its own is a claim that the two answer
  // alike, since a substitution shares the caller's id and cache entry.
  const rows = () => ollamaModels().map((id) => ollamaEquivalents(ollamaTagFor(id)))

  it('lists only names that are the same build under another name', () => {
    const own = new Set(ollamaModels().map((id) => ollamaTagFor(id)))
    for (const [tag, ...others] of rows()) {
      for (const other of others) {
        assert.ok(!own.has(other), `${other} is both an alias and some row's own tag`)
        assert.equal(other.split(':')[0], tag.split(':')[0], `${other} is not in ${tag}'s library`)
        // Re-pointed across model sizes, so trusting it would eventually
        // serve something else entirely.
        assert.notEqual(other.split(':')[1], 'latest', other)
        // Only two shapes earn it: the speculative-decoding twin, or a
        // shorter name for the same manifest.
        const twin = tag.replace(/-((?:bf16|q8_0|q4_K_M))$/u, '-mtp-$1')
        assert.ok(other === twin || tag.startsWith(other), `${other} is neither ${tag}'s twin nor a shorter name for it`)
      }
    }
  })

  it('has rows with more than one name, or the mechanism is untested', () => {
    assert.ok(rows().filter((names) => names.length > 1).length > 5, 'expected several rows with aliases')
  })

  it('never offers gemma-4 26B\'s -mtp- build as a substitute', () => {
    // It has 8-bit attention where the plain build has 4-bit, so it answers
    // differently and holds an id — and a cache entry — of its own.
    assert.deepEqual(ollamaEquivalents('gemma4:26b-a4b-it-q4_K_M'), ['gemma4:26b-a4b-it-q4_K_M'])
    assert.ok(ollamaModels().includes('google/gemma-4-26b-a4b-it-mtp-q4_k_m'))
    for (const [tag, ...others] of rows()) {
      assert.ok(!others.includes('gemma4:26b-a4b-it-mtp-q4_K_M'), tag)
    }
  })

  it('takes the alternative only when it is installed', () => {
    assert.equal(preferredTag(PLAIN, new Set([PLAIN, TWIN])), TWIN)
    assert.equal(preferredTag(PLAIN, new Set([PLAIN])), PLAIN)
    assert.equal(preferredTag(PLAIN, new Set()), PLAIN)
    // A tag with no alternative is returned whatever the server has.
    assert.equal(preferredTag('gemma4:31b-it-bf16', new Set(['gemma4:31b-it-bf16'])), 'gemma4:31b-it-bf16')
  })

  it('tries every alternative, not just the first', () => {
    // The list exists because a build can be installed under more than one
    // name: qwen's twin, and the short tag most people actually pull. Only
    // checking the head would leave whoever ran `ollama pull qwen3.6:27b`
    // being told the server has no such model.
    const CANON = 'qwen3.6:27b-q4_K_M'
    const [, twin, short] = ollamaEquivalents(CANON)
    assert.ok(twin && short, `expected two aliases, got ${ollamaEquivalents(CANON).join(', ')}`)
    assert.equal(preferredTag(CANON, new Set([short])), short)
    assert.equal(preferredTag(CANON, new Set([twin])), twin)
    // Order decides when both are there.
    assert.equal(preferredTag(CANON, new Set([twin, short])), twin)
  })

  it('reads what the server reports installed', async (t) => {
    await serving(t, [PLAIN, TWIN, 'llama3:latest'])
    assert.deepEqual(await installedTags(), new Set([PLAIN, TWIN, 'llama3:latest']))
  })

  it('swaps in the twin when the server has it', async (t) => {
    await serving(t, [PLAIN, TWIN])
    assert.equal(await resolveOllamaTag(PLAIN), TWIN)
  })

  it('keeps the asked-for tag when the server has only that', async (t) => {
    await serving(t, [PLAIN])
    assert.equal(await resolveOllamaTag(PLAIN), PLAIN)
  })

  // Neither is this function's problem to report.
  for (const [what, reply] of [['with a 500', { status: 500 }], ['with a 200 of another shape', { body: '{"unexpected":true}' }]]) {
    it(`keeps the asked-for tag when the server answers badly, ${what}`, async (t) => {
      const seen = await serving(t, [], reply)
      assert.equal(await resolveOllamaTag(PLAIN), PLAIN)
      assert.deepEqual(seen, [{ url: '/api/tags' }])
    })
  }

  it('keeps the asked-for tag when there is no server at all', async (t) => {
    // The turn that follows will fail with the server's own error, which says
    // far more than a probe timing out could. Port 1 is restricted, so this
    // refuses rather than hanging.
    useOrigin(t, 'http://127.0.0.1:1')
    assert.equal(await resolveOllamaTag(PLAIN), PLAIN)
    assert.deepEqual(await installedTags(), new Set())
  })

  it('asks again after a probe that failed, as a server still coming up fails one', async (t) => {
    let status = 503
    await serving(t, [PLAIN, TWIN], { status: () => status })
    assert.equal(await resolveOllamaTag(PLAIN), PLAIN)
    status = 200
    assert.equal(await resolveOllamaTag(PLAIN), TWIN)
  })

  it('sends OLLAMA_API_KEY, which a proxy wants for the probe too', async (t) => {
    t.after(setEnv({ OLLAMA_API_KEY: 'k' }))
    await serving(t, [PLAIN, TWIN], { status: (req) => (req.headers.authorization === 'Bearer k' ? 200 : 401) })
    assert.equal(await resolveOllamaTag(PLAIN), TWIN)
  })

  it('asks once per origin, not once per turn', async (t) => {
    const seen = await serving(t, [TWIN])
    // Concurrent, because the cache holds the promise rather than the
    // answer — three turns starting together must still make one request.
    await Promise.all([resolveOllamaTag(PLAIN), resolveOllamaTag(PLAIN), resolveOllamaTag(PLAIN)])
    await resolveOllamaTag(PLAIN)
    assert.deepEqual(seen, [{ url: '/api/tags' }])
  })
})

describe('ollama adapter — the swap reaches the wire', () => {
  // The body built for the model, and the one the server was sent.
  async function posting(t, installed) {
    const seen = await serving(t, installed)
    setProvider('ollama')
    const model = 'qwen/qwen3.6-35b-a3b-bf16'
    const built = buildRequestBody(model, 100, 'sys', [{ role: 'user', content: 'hi' }])
    await sendRequest(model, built)
    return { built, sent: seen.at(-1).body }
  }

  it('posts the twin when the server has it', async (t) => {
    const { sent, built } = await posting(t, [PLAIN, TWIN])
    // The body the caller built is untouched — it is what the cache and any
    // retry see, and it names the model that was asked for.
    assert.equal(built.model, PLAIN)
    assert.deepEqual(sent, { ...built, model: TWIN })
  })

  it('posts what it built when the server has no twin', async (t) => {
    const { sent, built } = await posting(t, [PLAIN])
    assert.equal(built.model, PLAIN)
    assert.deepEqual(sent, built)
  })
})
