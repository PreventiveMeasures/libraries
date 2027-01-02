import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { after, before, it } from 'node:test'

import { buildCacheOpts, getPartial, setPartial } from '../src/cache.js'
import { calculateCost, emptyUsage } from '../src/models.js'
import { listen, ownCacheDir, setEnv, warnings } from './helpers.js'

// Drives the real loop against a local chat-completions server: a turn that
// calls a tool, then one that answers. Everything below the request — the
// adapter, the transport, the cache — is the real thing, which is the point:
// `partial` is a read and a write ask() makes on its own now, and a version
// that quietly ignored the option would look exactly like a passing suite if
// the loop were stubbed out.

const TOOL_CALL = {
  choices: [{
    message: { role: 'assistant', content: '', tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'probe', arguments: '{"path":"/"}' } }] },
    finish_reason: 'tool_calls',
  }],
  usage: { prompt_tokens: 10, completion_tokens: 2, cost: 0 },
}
const ANSWER = {
  choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 20, completion_tokens: 4, cost: 0 },
}

// Queued in place of a response: the upstream is down for this request.
const DOWN = Symbol('503')

// What the last run() sent, a { headers, body } a request.
const requests = []
let queued = []
const server = createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => { body += chunk })
  req.on('end', () => {
    requests.push({ headers: req.headers, body: JSON.parse(body) })
    const next = queued.shift() ?? ANSWER
    if (next === DOWN) { res.writeHead(503); res.end('down'); return }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(next))
  })
})
const ORIGIN = await listen(server)
after(() => server.close())

// The adapters' URLs are read once, when providers.js is evaluated, so what
// imports it is imported here, with the server up.
after(setEnv({
  OPENROUTER_API_URL: ORIGIN,
  OPENROUTER_API_KEY: 'test-key',
  // The gateway's Responses and Messages routes, for compaction.
  AI_GATEWAY_API_URL: ORIGIN,
  AI_GATEWAY_API_KEY: 'test-key',
}))
const { ask, logTurnCost } = await import('../src/chat.js')
const { getProvider, providerStamp, setProvider } = await import('../src/providers.js')

const { suite: cacheSuite } = ownCacheDir('chat-loop')

// The selected provider is process-wide like the cache root, so each suite
// claims both for itself.
//
// The assertion is the important half. A file that pulled providers.js in
// before the server had a port would leave this suite pointed at the real
// openrouter.ai with nothing but a network error to say so. Checked rather
// than assumed, because the failure mode is a test posting to a live API.
const suite = (name, provider, body) => cacheSuite(name, () => {
  before(() => {
    setProvider(provider)
    assert.ok(
      getProvider().url.startsWith(ORIGIN),
      `adapter points at ${getProvider().url}, not this suite's server — providers.js was evaluated before it was listening`,
    )
  })
  body()
})

const MODEL = 'test/chat-loop-1.0'
const opts = (type) => buildCacheOpts(type, { model: MODEL, systemPrompt: 'sys', useThink: false, useEffort: undefined })

// `responses` is what the server hands back, in order, before it falls back
// to ANSWER: a run that resumes a completed tool turn wants the answer
// first, not another tool call.
function run(userContent, extra = {}, responses = [TOOL_CALL]) {
  queued = responses
  requests.length = 0
  return ask({
    model: MODEL, maxTokens: 1024, systemPrompt: 'sys', userContent,
    tools: [{ name: 'probe', description: 'probe', input_schema: { type: 'object' } }],
    handleToolCall: (call) => `probed ${call.args.path}`,
    label: 'test', ...extra,
  })
}

suite('chat: the tool loop', 'openrouter', () => {
  it('runs a turn per response until the model stops calling tools', async () => {
    const result = await run('loop-A')
    assert.equal(result.text, 'done')
    assert.equal(result.error, undefined)
    assert.equal(result.history.length, 2)
    assert.equal(requests.length, 2)
    // The tool's answer is threaded into the second request, so the model
    // sees what it asked for.
    assert.deepEqual(result.history[0].results, ['probed /'])
    assert.deepEqual(requests[1].body.messages.at(-1), { role: 'tool', tool_call_id: 'call-1', content: 'probed /' })
    // Both turns' tokens are counted, not just the last.
    assert.deepEqual(result.usage, { ...emptyUsage(), input: 30, output: 6 })
  })
})

suite('chat: compaction', 'gateway', () => {
  const session = (userContent, responses, extra) => run(userContent, { model: 'openai/gpt-6-astra', think: true, ...extra }, responses)
  const callTurn = (n, inputTokens, extra = []) => ({
    status: 'completed',
    output: [...extra, { id: `fc_${n}`, type: 'function_call', call_id: `c${n}`, name: 'probe', arguments: '{"path":"/"}', status: 'completed' }],
    usage: { input_tokens: inputTokens, output_tokens: 10 },
  })
  const done = { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'done' }] }], usage: { input_tokens: 31_000, output_tokens: 5 } }

  // `compaction_summary` too: what a run past the threshold showed with no line
  // at all. The session went on, so it was compacted, but under another name.
  for (const type of ['compaction', 'compaction_summary']) {
    it(`logs every compaction the response names ${type}, and the next turn starts at its item`, async (t) => {
      const warns = warnings(t)
      const result = await session(`compact-${type}`, [callTurn(1, 830_000, [{ id: 'cmp_1', type, encrypted_content: 'k' }]), done], { maxTokens: 128_000 })
      assert.equal(result.text, 'done')
      assert.equal(requests.length, 2)
      for (const { body } of requests) assert.deepEqual(body.context_management, [{ type: 'compaction', compact_threshold: 794_000 }])
      // What came before the compaction item is in it.
      assert.deepEqual(requests[1].body.input.map((item) => item.type), [type, 'function_call', 'function_call_output'])
      // Not under debug: every run says so.
      assert.deepEqual(warns, ['[chat] test (turn 0): the provider compacted the conversation (this turn\'s prompt: 830000 tokens)'])
    })
  }

  // Compacted in a way that the item check alone does not see.
  it('logs a prompt halved from one turn to the next, item or none', async (t) => {
    const warns = warnings(t)
    // Growing, then cut to a fraction, then growing again from there.
    await session('compact-C', [callTurn(1, 800_000), callTurn(2, 830_000), callTurn(3, 30_000), done])
    assert.deepEqual(warns, ['[chat] test (turn 2): the prompt went from 830000 to 30000 tokens with no compaction item in the response: the provider compacted or truncated it'])
  })

  it('names output items of a type nothing here reads', async (t) => {
    const warns = warnings(t)
    await session('compact-D', [callTurn(1, 1000, [{ id: 'x_1', type: 'context_window_summary', encrypted_content: 'k' }]), done])
    assert.deepEqual(warns, ['[chat] test (turn 0): the response carries output items this client does not read: context_window_summary'])
  })

  // The gateway's Messages route: Anthropic's form of the same thing. The
  // documented usage, whose top-level counts leave the summary out.
  it('compacts an Anthropic session, and bills the summary as a request of its own', async (t) => {
    const warns = warnings(t)
    const HAIKU = 'anthropic/claude-haiku-5.5'
    const summary = { type: 'compaction', content: 'Summary of the conversation so far' }
    const use = { type: 'tool_use', id: 'tu_1', name: 'probe', input: { path: '/' } }
    const usage = (steps) => ({ ...steps.at(-1), cache_read_input_tokens: 0, cache_creation_input_tokens: 0, iterations: steps })
    const compacted = {
      type: 'message', role: 'assistant', stop_reason: 'tool_use', content: [summary, use],
      usage: usage([{ type: 'compaction', input_tokens: 880_000, output_tokens: 3000 }, { type: 'message', input_tokens: 20_000, output_tokens: 10 }]),
    }
    const answer = {
      type: 'message', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }],
      usage: usage([{ type: 'message', input_tokens: 21_000, output_tokens: 5 }]),
    }
    const result = await run('compact-E', { model: HAIKU, maxTokens: 128_000 }, [compacted, answer])
    assert.equal(result.text, 'done')
    assert.equal(requests.length, 2)
    for (const { headers, body } of requests) {
      assert.deepEqual(body.context_management, { edits: [{ type: 'compact_20260112', trigger: { type: 'input_tokens', value: 872_000 } }] })
      assert.equal(headers['anthropic-beta'], 'compact-2026-01-12')
    }
    // The summary goes back with the rest of the turn, for the API to continue from.
    assert.deepEqual(requests[1].body.messages.at(-2), { role: 'assistant', content: [summary, use] })
    // The prompt the reply was written from, not the one the summary read.
    assert.deepEqual(warns, ['[chat] test (turn 0): the provider compacted the conversation (this turn\'s prompt: 20000 tokens)'])
    assert.equal(result.usage.input, 880_000 + 20_000 + 21_000)
    assert.equal(result.usage.output, 3000 + 10 + 5)
    // Each step priced on its own prompt: the summary past Haiku's 100K tier, the replies under it.
    const bill = (input, output) => calculateCost(HAIKU, { input, output, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 })
    assert.equal(result.usage.cost, bill(880_000, 3000) + bill(20_000, 10) + bill(21_000, 5))
    assert.ok(result.usage.cost < bill(900_000, 3010) + bill(21_000, 5))
  })
})

suite('chat: a refusal', 'gateway', () => {
  const usage = { input_tokens: 10, output_tokens: 2 }
  // A turn with text and a whole tool call, in each wire format, which the vendor's filter ends when `refused`.
  for (const [model, turn] of [
    ['anthropic/claude-opus-5.6', (text, refused) => ({
      content: [{ type: 'text', text }, { type: 'tool_use', id: 'tu_1', name: 'probe', input: {} }],
      stop_reason: refused ? 'refusal' : 'tool_use', usage,
    })],
    ['openai/gpt-6-sol', (text, refused) => ({
      output: [{ type: 'message', content: [{ type: 'output_text', text }] }, { type: 'function_call', call_id: 'c1', name: 'probe', arguments: '{}' }],
      ...(refused ? { status: 'incomplete', incomplete_details: { reason: 'content_filter' } } : { status: 'completed' }), usage,
    })],
    [MODEL, (text, refused) => ({
      choices: [{ message: { ...TOOL_CALL.choices[0].message, content: text }, finish_reason: refused ? 'content_filter' : 'tool_calls' }],
      usage: TOOL_CALL.usage,
    })],
  ]) {
    it(`answers with no text, and runs none of its tool calls: ${model}`, async () => {
      let ran = 0
      const handleToolCall = () => { ran++; return 'probed' }
      const result = await run('refusal', { model, handleToolCall }, [turn('looking', false), turn('half', true)])
      assert.equal(result.text, '')
      assert.equal(result.error, undefined)
      assert.equal(ran, 1)
    })
  }
})

suite('chat: the `partial` option', 'openrouter', () => {
  it('writes the running history after every turn, under the caller\'s cache options', async () => {
    const cacheOpts = opts('_test-chat-partial')
    const result = await run('loop-B', { partial: cacheOpts })
    // Written, and written whole: a process killed after the tool turn
    // resumes at turn 2 instead of paying for turn 1 again.
    const saved = await getPartial('loop-B', cacheOpts)
    assert.deepEqual(saved, [result.history[0], { ...result.history[1], request: null }])
    assert.deepEqual(saved[0].results, ['probed /'])
  })

  it('keys the partial on the whole user message, every block joined', async () => {
    // A request that splits its message into a cached prefix and a
    // per-request tail is still cached under the blocks joined, so the
    // partial has to land on the same key the final result will.
    const cacheOpts = opts('_test-chat-partial-split')
    await run(['pre', 'fix-', 'suffix'], { partial: cacheOpts })
    assert.equal(await getPartial('pre', cacheOpts), null)
    assert.equal(await getPartial('prefix-', cacheOpts), null)
    assert.equal((await getPartial('prefix-suffix', cacheOpts)).length, 2)
    // And the model was asked the joined message: this route reads no cache
    // marker, so the blocks concatenate rather than going out split. The key
    // above and the content here are the same string either way, which is the
    // property that lets a split request resume under an unsplit one's entry.
    assert.equal(requests[0].body.messages.at(-1).content, 'prefix-suffix')
  })

  it('writes nothing when the caller passes no cache options', async () => {
    const cacheOpts = opts('_test-chat-no-partial')
    await run('loop-C')
    assert.equal(await getPartial('loop-C', cacheOpts), null)
  })
})

// A partial as an interrupted run leaves one: turns already paid for, each
// stamped with the wire format that wrote it. Built here rather than by
// running a conversation and killing it, so a case can say exactly what
// state it is picking up from.
const savedToolTurn = (content) => ({
  request: { model: MODEL, messages: [{ role: 'user', content }] },
  response: TOOL_CALL,
  messages: [{ role: 'user', content }],
  toolCalls: [{ id: 'call-1', name: 'probe', args: { path: '/' } }],
  results: ['probed /'],
  provider: providerStamp(MODEL),
})
const savedAnswer = (content) => ({
  request: null,
  response: ANSWER,
  messages: [{ role: 'user', content }],
  toolCalls: [],
  results: [],
  provider: providerStamp(MODEL),
})

suite('chat: resuming a partial', 'openrouter', () => {
  it('picks up at the turn an interrupted run stopped on', async () => {
    const cacheOpts = opts('_test-chat-resume')
    await setPartial('resume-A', [savedToolTurn('resume-A')], cacheOpts)
    const result = await run('resume-A', { partial: cacheOpts }, [])
    // One request, not two: the tool turn was paid for by the run that died.
    assert.equal(requests.length, 1)
    assert.equal(result.text, 'done')
    assert.equal(result.history.length, 2)
    // Its result is threaded into the turn that did go out, so the model
    // sees the answer to the call it made last time.
    assert.deepEqual(requests[0].body.messages.at(-1), { role: 'tool', tool_call_id: 'call-1', content: 'probed /' })
    // And the resumed turn's tokens are not re-counted — this run pays for
    // what it sent, which is what the caller's cost line reports.
    assert.equal(result.usage.input, 20)
  })

  it('returns the answer of a run killed after its last turn, without asking again', async () => {
    const cacheOpts = opts('_test-chat-resume-finished')
    await setPartial('resume-B', [savedToolTurn('resume-B'), savedAnswer('resume-B')], cacheOpts)
    const result = await run('resume-B', { partial: cacheOpts }, [])
    assert.deepEqual(requests, [])
    assert.equal(result.text, 'done')
    assert.equal(result.usage.input, 0)
  })

  it('resumes a partial once, so a retry is not handed the answer it rejected', async () => {
    // The run that resumes goes on to overwrite the partial turn by turn, so
    // a caller asking again — a format-retry over the same content — would
    // otherwise short-circuit onto the answer it just threw away, forever.
    const cacheOpts = opts('_test-chat-resume-twice')
    await setPartial('resume-C', [savedToolTurn('resume-C'), savedAnswer('resume-C')], cacheOpts)
    await run('resume-C', { partial: cacheOpts }, [])
    const retry = await run('resume-C', { partial: cacheOpts })
    assert.equal(requests.length, 2)
    assert.equal(retry.history.length, 2)
  })

  it('starts over after a run that stopped at the cap, unless the cap is higher now', async () => {
    const cacheOpts = opts('_test-chat-resume-capped')
    for (const [asked, maxToolTurns, turns] of [['resume-G', 2, 1], ['resume-H', 3, 3]]) {
      await setPartial(asked, [savedToolTurn(asked), savedToolTurn(asked)], cacheOpts)
      const result = await run(asked, { partial: cacheOpts, maxToolTurns }, [])
      assert.equal(result.text, 'done')
      assert.equal(result.history.length, turns)
    }
  })

  it('drops a partial another provider wrote instead of replaying its shapes', async () => {
    const cacheOpts = opts('_test-chat-resume-alien')
    await setPartial('resume-D', [{ ...savedToolTurn('resume-D'), provider: 'anthropic' }], cacheOpts)
    const result = await run('resume-D', { partial: cacheOpts })
    // A whole conversation from the top, and nothing of the alien one left
    // on disk for the next process to try again.
    assert.equal(requests.length, 2)
    assert.equal(result.history.length, 2)
    const saved = await getPartial('resume-D', cacheOpts)
    assert.deepEqual(saved.map((e) => e.provider), [providerStamp(MODEL), providerStamp(MODEL)])
  })

  it('does not look at all without the option, whatever is on disk', async () => {
    // `partial` is the whole opt-in. Reading a key the caller never named would hand this run
    // turns from some other run over the same content, and charge nothing to say so.
    const cacheOpts = opts('_test-chat-no-partial-read')
    await setPartial('resume-F', [savedToolTurn('resume-F')], cacheOpts)
    const result = await run('resume-F')
    assert.equal(requests.length, 2)
    assert.equal(result.history.length, 2)
  })

  it('takes the one it rejected out of service, not leaving it for the next process', async () => {
    // maxToolTurns: 0 so this run writes no partial of its own, and what is
    // left on disk is whatever the rejection did with the alien one. The run
    // above overwrites it either way, which is why that case cannot say.
    const cacheOpts = opts('_test-chat-resume-alien-cleared')
    await setPartial('resume-E', [{ ...savedToolTurn('resume-E'), provider: 'anthropic' }], cacheOpts)
    await run('resume-E', { partial: cacheOpts, maxToolTurns: 0 })
    assert.equal(await getPartial('resume-E', cacheOpts), null)
  })
})

suite('chat: the `onStart` option', 'openrouter', () => {
  it('hands over the resumed turns before the first request goes out', async () => {
    const cacheOpts = opts('_test-chat-onstart')
    await setPartial('start-A', [savedToolTurn('start-A')], cacheOpts)
    let atStart = null
    await run('start-A', {
      partial: cacheOpts,
      // Slow on purpose: a caller that spins a tool's state back up takes
      // its time, and ask() has to wait rather than race the first turn
      // against it. Unawaited, the request below would already have landed.
      onStart: async (history) => {
        await new Promise((resolve) => { setTimeout(resolve, 25) })
        atStart = { results: history.map((e) => e.results), sent: requests.length }
      },
    }, [])
    assert.deepEqual(atStart, { results: [['probed /']], sent: 0 })
  })

  it('is called with no turns on a fresh run', async () => {
    const seen = []
    await run('start-B', { onStart: (history) => seen.push(history) })
    assert.deepEqual(seen, [[]])
  })
})

suite('chat: the `retries` option', 'openrouter', () => {
  it('reaches the transport: zero means the first failure is the answer', async () => {
    // The 503 is followed by a good response, so a budget left at its
    // default — one this option failed to reach — would retry into it and
    // resolve instead.
    await assert.rejects(run('retry-A', { retries: 0 }, [DOWN, TOOL_CALL]), { message: 'API 503: down' })
    assert.equal(requests.length, 1)
  })

  it('refuses a budget that is not a count before anything is sent', async () => {
    // NaN or -1 would compare false against every attempt: no retries, for a
    // caller who asked for something else entirely.
    for (const retries of [null, -1, 1.5, Number.NaN, '3']) {
      await assert.rejects(run('retry-B', { retries }), /retries must be a non-negative integer/u, `${retries}`)
      assert.deepEqual(requests, [], `${retries}`)
    }
  })
})

suite('chat: what a conversation cost', 'openrouter', () => {
  it('prices each request on its own prompt, not the conversation\'s sum of them', async () => {
    // gpt-5.5 bills past 272K of prompt at a higher tier. The first turn is
    // under that line and the second past it — and the two together would
    // be past it too, which is the sum a caller would otherwise be pricing.
    const sized = (response, promptTokens) => ({ ...response, usage: { prompt_tokens: promptTokens, completion_tokens: 1000, cost: 0 } })
    const result = await run('cost-A', { model: 'openai/gpt-5.5' }, [sized(TOOL_CALL, 200_000), sized(ANSWER, 300_000)])
    assert.equal(result.text, 'done')
    const turn = (promptTokens) => calculateCost('openai/gpt-5.5', { input: promptTokens, output: 1000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, cost: 0 })
    assert.equal(result.usage.cost, turn(200_000) + turn(300_000))
    assert.ok(calculateCost('openai/gpt-5.5', result.usage) > result.usage.cost)
  })

  it('keeps the provider\'s own number where it sends one', async () => {
    const reported = { ...ANSWER, usage: { prompt_tokens: 200_000, completion_tokens: 1000, cost: 0.42 } }
    const result = await run('cost-B', { model: 'openai/gpt-5.5' }, [reported])
    assert.equal(result.usage.cost, 0.42)
  })
})

// A gateway passes on whatever its upstream, or the gateway itself, calls usage.
suite('chat: a usage out of shape', 'gateway', () => {
  const PRICED = 'moonshotai/kimi-k3'
  const answer = (usage) => ({ ...ANSWER, usage })

  it('keeps the answer where usage is no object, and counts nothing', async () => {
    for (const usage of ['none', 1, true]) {
      const result = await run(`shape-A-${usage}`, { model: PRICED }, [answer(usage)])
      assert.equal(result.text, 'done')
      assert.equal(result.error, undefined)
      assert.deepEqual(result.usage, emptyUsage())
    }
  })

  it('counts the turns that did report, next to one that did not', async () => {
    const result = await run('shape-B', {}, [{ ...TOOL_CALL, usage: 'none' }, ANSWER])
    assert.equal(requests.length, 2)
    assert.deepEqual(result.usage, { ...emptyUsage(), input: 20, output: 4 })
  })

  it('sums numeric strings over the turns as numbers, and logs the cost', async (t) => {
    const reported = { prompt_tokens: '10', completion_tokens: '2', cost: '0.5' }
    const result = await run('shape-C', { model: PRICED }, [{ ...TOOL_CALL, usage: reported }, answer(reported)])
    assert.deepEqual(result.usage, { ...emptyUsage(), input: 20, output: 4, cost: 1 })
    const debug = t.mock.method(console, 'debug', () => {})
    logTurnCost('test', PRICED, result.usage)
    assert.deepEqual(debug.mock.calls.map((call) => call.arguments), [
      ['[debug] Tokens for test: input=20 output=4 cacheRead=0 cacheWrite5m=0 cacheWrite1h=0 cost=$1.0000'],
    ])
  })

  it('prices the tokens from the table where the cost is no amount', async () => {
    const result = await run('shape-D', { model: PRICED }, [answer({ prompt_tokens: '1000', completion_tokens: '10', cost: 'n/a' })])
    const usage = { ...emptyUsage(), input: 1000, output: 10 }
    const cost = calculateCost(PRICED, usage)
    assert.ok(cost > 0)
    assert.deepEqual(result.usage, { ...usage, cost })
  })
})
