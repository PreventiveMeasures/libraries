import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'

// Drives the real loop against a local chat-completions server: a turn that
// calls a tool, then one that answers. Everything below the request — the
// adapter, the transport, the cache — is the real thing, which is the point:
// `partial` is a read and a write ask() makes on its own now, and a version
// that quietly ignored the option would look exactly like a passing suite if
// the loop were stubbed out.
//
// The adapter's URL is read once, when providers.js is evaluated, so the
// imports here are dynamic and come after the server is up. The cache root
// is set through the layer once it is loaded.
const CACHE_DIR = join(tmpdir(), `ai-chat-loop-test-${process.pid}`)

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

const requests = []
// Each request's headers, at the same index.
const requestHeaders = []
let queued = []
const server = createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => { body += chunk })
  req.on('end', () => {
    requests.push(JSON.parse(body))
    requestHeaders.push(req.headers)
    const next = queued.shift() ?? ANSWER
    if (next === DOWN) { res.writeHead(503); res.end('down'); return }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(next))
  })
})
await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve) })

const URL_BASE = `http://127.0.0.1:${server.address().port}`
process.env.OPENROUTER_API_URL = URL_BASE
process.env.OPENROUTER_API_KEY = 'test-key'
// The gateway's Responses route, for compaction: OpenAI's, and served from the same server.
process.env.AI_GATEWAY_API_URL = URL_BASE
process.env.AI_GATEWAY_API_KEY = 'test-key'
const { ask } = await import('../src/chat.js')
const { buildCacheOpts, getPartial, setCacheDir, setPartial } = await import('../src/cache.js')
const { getProvider, providerStamp, setProvider } = await import('../src/providers.js')
const { calculateCost } = await import('../src/models.js')

after(async () => {
  server.close()
  await rm(CACHE_DIR, { recursive: true, force: true })
})

// The cache root and the selected provider are both process-wide, and
// `--test-isolation=none` puts every test file in one process: all of their
// top levels run before any suite does, so setting either at module scope
// would leave whichever file was imported LAST holding it. Each suite
// claims both for itself instead.
//
// The assertion is the important half. providers.js reads OPENROUTER_API_URL
// once, when it is evaluated — the dynamic imports above are why that
// happens after the server has a port — and a file that pulled providers.js
// in EARLIER would leave this suite pointed at the real openrouter.ai with
// nothing but a network error to say so. Checked rather than assumed,
// because the failure mode is a test posting to a live API.
const suite = (name, body) => describe(name, () => {
  before(() => {
    setCacheDir(CACHE_DIR)
    setProvider('openrouter')
    assert.ok(
      getProvider().url.startsWith(URL_BASE),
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
  return ask({
    model: MODEL, maxTokens: 1024, systemPrompt: 'sys', userContent,
    tools: [{ name: 'probe', description: 'probe', input_schema: { type: 'object' } }],
    handleToolCall: (call) => `probed ${call.args.path}`,
    label: 'test', ...extra,
  })
}

suite('chat: the tool loop', () => {
  it('runs a turn per response until the model stops calling tools', async () => {
    const sentBefore = requests.length
    const result = await run('loop-A')
    assert.equal(result.text, 'done')
    assert.equal(result.error, undefined)
    assert.equal(result.history.length, 2)
    assert.equal(requests.length - sentBefore, 2)
    // The tool's answer is threaded into the second request, so the model
    // sees what it asked for.
    assert.equal(result.history[0].results[0], 'probed /')
    assert.ok(JSON.stringify(requests.at(-1).messages).includes('probed /'))
    // Both turns' tokens are counted, not just the last.
    assert.equal(result.usage.input, 30)
    assert.equal(result.usage.output, 6)
  })
})

describe('chat: compaction', () => {
  before(() => {
    setCacheDir(CACHE_DIR)
    setProvider('gateway')
    assert.ok(getProvider().url.startsWith(URL_BASE), `gateway points at ${getProvider().url}, not this suite's server`)
  })

  it('logs every compaction, and the next turn starts at its item', async (t) => {
    const warns = []
    t.mock.method(console, 'warn', (...args) => warns.push(args.join(' ')))
    const call = { id: 'fc_1', type: 'function_call', call_id: 'c1', name: 'probe', arguments: '{"path":"/"}', status: 'completed' }
    const compacted = { status: 'completed', output: [{ id: 'cmp_1', type: 'compaction', encrypted_content: 'k' }, call], usage: { input_tokens: 830_000, output_tokens: 10 } }
    const answer = { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'done' }] }], usage: { input_tokens: 1000, output_tokens: 5 } }
    const sentBefore = requests.length
    queued = [compacted, answer]
    const result = await ask({
      model: 'openai/gpt-6-astra', maxTokens: 128_000, systemPrompt: 'sys', userContent: 'compact-A', think: true,
      tools: [{ name: 'probe', description: 'probe', input_schema: { type: 'object' } }],
      handleToolCall: (tc) => `probed ${tc.args.path}`,
      label: 'test',
    })
    assert.equal(result.text, 'done')
    const [first, second] = requests.slice(sentBefore)
    assert.deepEqual(first.context_management, [{ type: 'compaction', compact_threshold: 794_000 }])
    assert.deepEqual(second.context_management, first.context_management)
    // What came before the compaction item is in it.
    assert.deepEqual(second.input.map((item) => item.type), ['compaction', 'function_call', 'function_call_output'])
    // Not under debug: every run says so.
    assert.deepEqual(warns, ['[chat] test (turn 0): the provider compacted the conversation (this turn\'s prompt: 830000 tokens)'])
  })

  // What a run past the threshold showed with no line at all: the session
  // went on, so it was compacted, but under a name or in a way that the item
  // check alone does not see.
  const session = (userContent, responses) => {
    queued = responses
    return ask({
      model: 'openai/gpt-6-astra', maxTokens: 1024, systemPrompt: 'sys', userContent, think: true,
      tools: [{ name: 'probe', description: 'probe', input_schema: { type: 'object' } }],
      handleToolCall: (tc) => `probed ${tc.args.path}`,
      label: 'test',
    })
  }
  const toolTurn = (n, inputTokens, extra = []) => ({
    status: 'completed',
    output: [...extra, { id: `fc_${n}`, type: 'function_call', call_id: `c${n}`, name: 'probe', arguments: '{"path":"/"}', status: 'completed' }],
    usage: { input_tokens: inputTokens, output_tokens: 10 },
  })
  const done = { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'done' }] }], usage: { input_tokens: 31_000, output_tokens: 5 } }

  it('logs a compaction the response names compaction_summary, and starts the next turn there', async (t) => {
    const warns = []
    t.mock.method(console, 'warn', (...args) => warns.push(args.join(' ')))
    const sentBefore = requests.length
    await session('compact-B', [toolTurn(1, 830_000, [{ id: 'cmp_1', type: 'compaction_summary', encrypted_content: 'k' }]), done])
    assert.equal(requests.slice(sentBefore)[1].input[0].type, 'compaction_summary')
    assert.deepEqual(warns, ['[chat] test (turn 0): the provider compacted the conversation (this turn\'s prompt: 830000 tokens)'])
  })

  it('logs a prompt halved from one turn to the next, item or none', async (t) => {
    const warns = []
    t.mock.method(console, 'warn', (...args) => warns.push(args.join(' ')))
    // Growing, then cut to a fraction, then growing again from there.
    await session('compact-C', [toolTurn(1, 800_000), toolTurn(2, 830_000), toolTurn(3, 30_000), done])
    assert.deepEqual(warns, ['[chat] test (turn 2): the prompt went from 830000 to 30000 tokens with no compaction item in the response: the provider compacted or truncated it'])
  })

  // The gateway's Messages route: Anthropic's form of the same thing. The
  // documented usage, whose top-level counts leave the summary out.
  it('compacts an Anthropic session, and bills the summary as a request of its own', async (t) => {
    const warns = []
    t.mock.method(console, 'warn', (...args) => warns.push(args.join(' ')))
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
    const sentBefore = requests.length
    queued = [compacted, answer]
    const result = await ask({
      model: HAIKU, maxTokens: 128_000, systemPrompt: 'sys', userContent: 'compact-E',
      tools: [{ name: 'probe', description: 'probe', input_schema: { type: 'object' } }],
      handleToolCall: (tc) => `probed ${tc.args.path}`,
      label: 'test',
    })
    assert.equal(result.text, 'done')
    const [first, second] = requests.slice(sentBefore)
    assert.deepEqual(first.context_management, { edits: [{ type: 'compact_20260112', trigger: { type: 'input_tokens', value: 872_000 } }] })
    assert.deepEqual(second.context_management, first.context_management)
    for (const headers of requestHeaders.slice(sentBefore)) assert.equal(headers['anthropic-beta'], 'compact-2026-01-12')
    // The summary goes back with the rest of the turn, for the API to continue from.
    assert.deepEqual(second.messages.at(-2), { role: 'assistant', content: [summary, use] })
    // The prompt the reply was written from, not the one the summary read.
    assert.deepEqual(warns, ['[chat] test (turn 0): the provider compacted the conversation (this turn\'s prompt: 20000 tokens)'])
    assert.equal(result.usage.input, 880_000 + 20_000 + 21_000)
    assert.equal(result.usage.output, 3000 + 10 + 5)
    // Each step priced on its own prompt: the summary past Haiku's 100K tier, the replies under it.
    const bill = (input, output) => calculateCost(HAIKU, { input, output, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 })
    assert.equal(result.usage.cost, bill(880_000, 3000) + bill(20_000, 10) + bill(21_000, 5))
    assert.ok(result.usage.cost < bill(900_000, 3010) + bill(21_000, 5))
  })

  it('names output items of a type nothing here reads', async (t) => {
    const warns = []
    t.mock.method(console, 'warn', (...args) => warns.push(args.join(' ')))
    await session('compact-D', [toolTurn(1, 1000, [{ id: 'x_1', type: 'context_window_summary', encrypted_content: 'k' }]), done])
    assert.deepEqual(warns, ['[chat] test (turn 0): the response carries output items this client does not read: context_window_summary'])
  })
})

// The vendor's filter ending a reply partway, in each wire format the gateway speaks. An HTTP 200
// that carries text, and a tool call written whole: neither is to be used.
describe('chat: a refusal', () => {
  before(() => {
    setCacheDir(CACHE_DIR)
    setProvider('gateway')
    assert.ok(getProvider().url.startsWith(URL_BASE), `gateway points at ${getProvider().url}, not this suite's server`)
  })

  const use = { type: 'tool_use', id: 'tu_1', name: 'probe', input: { path: '/' } }
  const message = (content, stopReason) => ({ type: 'message', role: 'assistant', content, stop_reason: stopReason, usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 0 } })
  const call = { id: 'fc_1', type: 'function_call', call_id: 'c1', name: 'probe', arguments: '{"path":"/"}' }
  const output = (text) => [{ type: 'message', content: [{ type: 'output_text', text }] }, call]
  const usage = { input_tokens: 10, output_tokens: 2 }
  const choice = (content, finishReason) => ({ choices: [{ message: { ...TOOL_CALL.choices[0].message, content }, finish_reason: finishReason }], usage: TOOL_CALL.usage })
  const CASES = [
    ['anthropic/claude-opus-5.6', message([{ type: 'text', text: 'looking' }, use], 'tool_use'), message([{ type: 'text', text: 'half' }, use], 'refusal')],
    ['openai/gpt-6-sol', { status: 'completed', output: output('looking'), usage }, { status: 'incomplete', incomplete_details: { reason: 'content_filter' }, output: output('half'), usage }],
    [MODEL, choice('looking', 'tool_calls'), choice('half', 'content_filter')],
  ]

  for (const [model, toolTurn, refused] of CASES) {
    it(`answers with no text, and runs none of its tool calls: ${model}`, async () => {
      let ran = 0
      const handleToolCall = () => { ran++; return 'probed' }
      const first = await run('refusal-A', { model, handleToolCall }, [refused])
      assert.equal(first.text, '')
      assert.equal(first.error, undefined)
      assert.equal(ran, 0)
      assert.equal(first.usage.output, 2)
      // Partway through a session, what the earlier turns said is no answer either.
      const later = await run('refusal-B', { model, handleToolCall }, [toolTurn, refused])
      assert.equal(later.text, '')
      assert.equal(ran, 1)
      assert.deepEqual(later.history.map((e) => e.toolCalls.length), [1, 0])
    })
  }
})

suite('chat: the `partial` option', () => {
  it('writes the running history after every turn, under the caller\'s cache options', async () => {
    const cacheOpts = opts('_test-chat-partial')
    const result = await run('loop-B', { partial: cacheOpts })
    // Written, and written whole: a process killed after the tool turn
    // resumes at turn 2 instead of paying for turn 1 again.
    const saved = await getPartial('loop-B', cacheOpts)
    assert.equal(saved.length, 2)
    assert.deepEqual(saved.at(-1).toolCalls, result.history.at(-1).toolCalls)
    assert.deepEqual(saved[0].results, ['probed /'])
  })

  it('keys the partial on the whole user message, every block joined', async () => {
    // A request that splits its message into a cached prefix and a
    // per-request tail is still cached under the blocks joined, so the
    // partial has to land on the same key the final result will.
    const cacheOpts = opts('_test-chat-partial-split')
    const sentBefore = requests.length
    await run(['pre', 'fix-', 'suffix'], { partial: cacheOpts })
    assert.equal(await getPartial('pre', cacheOpts), null)
    assert.equal(await getPartial('prefix-', cacheOpts), null)
    assert.equal((await getPartial('prefix-suffix', cacheOpts)).length, 2)
    // And the model was asked the joined message: this route reads no cache
    // marker, so the blocks concatenate rather than going out split. The key
    // above and the content here are the same string either way, which is the
    // property that lets a split request resume under an unsplit one's entry.
    assert.equal(requests[sentBefore].messages.at(-1).content, 'prefix-suffix')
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
const toolTurn = (content) => ({
  request: { model: MODEL, messages: [{ role: 'user', content }] },
  response: TOOL_CALL,
  messages: [{ role: 'user', content }],
  toolCalls: [{ id: 'call-1', name: 'probe', args: { path: '/' } }],
  results: ['probed /'],
  provider: providerStamp(MODEL),
})
const answerTurn = (content) => ({
  request: null,
  response: ANSWER,
  messages: [{ role: 'user', content }],
  toolCalls: [],
  results: [],
  provider: providerStamp(MODEL),
})

suite('chat: resuming a partial', () => {
  it('picks up at the turn an interrupted run stopped on', async () => {
    const cacheOpts = opts('_test-chat-resume')
    await setPartial('resume-A', [toolTurn('resume-A')], cacheOpts)
    const sentBefore = requests.length
    const result = await run('resume-A', { partial: cacheOpts }, [])
    // One request, not two: the tool turn was paid for by the run that died.
    assert.equal(requests.length - sentBefore, 1)
    assert.equal(result.text, 'done')
    assert.equal(result.history.length, 2)
    // Its result is threaded into the turn that did go out, so the model
    // sees the answer to the call it made last time.
    assert.ok(JSON.stringify(requests.at(-1).messages).includes('probed /'))
    // And the resumed turn's tokens are not re-counted — this run pays for
    // what it sent, which is what the caller's cost line reports.
    assert.equal(result.usage.input, 20)
  })

  it('returns the answer of a run killed after its last turn, without asking again', async () => {
    const cacheOpts = opts('_test-chat-resume-finished')
    await setPartial('resume-B', [toolTurn('resume-B'), answerTurn('resume-B')], cacheOpts)
    const sentBefore = requests.length
    const result = await run('resume-B', { partial: cacheOpts }, [])
    assert.equal(requests.length, sentBefore)
    assert.equal(result.text, 'done')
    assert.equal(result.usage.input, 0)
  })

  it('resumes a partial once, so a retry is not handed the answer it rejected', async () => {
    // The run that resumes goes on to overwrite the partial turn by turn, so
    // a caller asking again — a format-retry over the same content — would
    // otherwise short-circuit onto the answer it just threw away, forever.
    const cacheOpts = opts('_test-chat-resume-twice')
    await setPartial('resume-C', [toolTurn('resume-C'), answerTurn('resume-C')], cacheOpts)
    await run('resume-C', { partial: cacheOpts }, [])
    const sentBefore = requests.length
    const retry = await run('resume-C', { partial: cacheOpts })
    assert.equal(requests.length - sentBefore, 2)
    assert.equal(retry.history.length, 2)
  })

  it('starts over after a run that stopped at the cap, rather than stop there again', async () => {
    const cacheOpts = opts('_test-chat-resume-capped')
    const capped = await run('resume-G', { partial: cacheOpts, maxToolTurns: 2 }, [TOOL_CALL, TOOL_CALL])
    assert.equal(capped.error, 'Max tool call turns reached')
    // The next process, as one resumes a partial once: the same turns, under a key it has not taken.
    const saved = await getPartial('resume-G', cacheOpts)
    assert.equal(saved.length, 2)
    await setPartial('resume-H', saved, cacheOpts)
    const sentBefore = requests.length
    const result = await run('resume-H', { partial: cacheOpts, maxToolTurns: 2 })
    assert.equal(requests.length - sentBefore, 2)
    assert.equal(result.text, 'done')
    assert.equal(result.history.length, 2)
  })

  it('goes on from a run that stopped at the cap where the cap is higher now', async () => {
    const cacheOpts = opts('_test-chat-resume-cap-raised')
    await setPartial('resume-I', [toolTurn('resume-I'), toolTurn('resume-I')], cacheOpts)
    const sentBefore = requests.length
    const result = await run('resume-I', { partial: cacheOpts, maxToolTurns: 3 }, [])
    assert.equal(requests.length - sentBefore, 1)
    assert.equal(result.text, 'done')
    assert.equal(result.history.length, 3)
  })

  it('drops a partial another provider wrote instead of replaying its shapes', async () => {
    const cacheOpts = opts('_test-chat-resume-alien')
    await setPartial('resume-D', [{ ...toolTurn('resume-D'), provider: 'anthropic' }], cacheOpts)
    const sentBefore = requests.length
    const result = await run('resume-D', { partial: cacheOpts })
    // A whole conversation from the top, and nothing of the alien one left
    // on disk for the next process to try again.
    assert.equal(requests.length - sentBefore, 2)
    assert.equal(result.history.length, 2)
    const saved = await getPartial('resume-D', cacheOpts)
    assert.deepEqual(saved.map((e) => e.provider), [providerStamp(MODEL), providerStamp(MODEL)])
  })

  it('does not look at all without the option, whatever is on disk', async () => {
    // `partial` is the whole opt-in. Reading a key the caller never named would hand this run
    // turns from some other run over the same content, and charge nothing to say so.
    const cacheOpts = opts('_test-chat-no-partial-read')
    await setPartial('resume-F', [toolTurn('resume-F')], cacheOpts)
    const sentBefore = requests.length
    const result = await run('resume-F')
    assert.equal(requests.length - sentBefore, 2)
    assert.equal(result.history.length, 2)
  })

  it('takes the one it rejected out of service, not leaving it for the next process', async () => {
    // maxToolTurns: 0 so this run writes no partial of its own, and what is
    // left on disk is whatever the rejection did with the alien one. The run
    // above overwrites it either way, which is why that case cannot say.
    const cacheOpts = opts('_test-chat-resume-alien-cleared')
    await setPartial('resume-E', [{ ...toolTurn('resume-E'), provider: 'anthropic' }], cacheOpts)
    await run('resume-E', { partial: cacheOpts, maxToolTurns: 0 })
    assert.equal(await getPartial('resume-E', cacheOpts), null)
  })
})

suite('chat: the `onStart` option', () => {
  it('hands over the resumed turns before the first request goes out', async () => {
    const cacheOpts = opts('_test-chat-onstart')
    await setPartial('start-A', [toolTurn('start-A')], cacheOpts)
    const sentBefore = requests.length
    let atStart = null
    await run('start-A', {
      partial: cacheOpts,
      // Slow on purpose: a caller that spins a tool's state back up takes
      // its time, and ask() has to wait rather than race the first turn
      // against it. Unawaited, the request below would already have landed.
      onStart: async (history) => {
        await new Promise((resolve) => { setTimeout(resolve, 25) })
        atStart = { results: history.map((e) => e.results), sent: requests.length - sentBefore }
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

suite('chat: the `retries` option', () => {
  it('reaches the transport: zero means the first failure is the answer', async () => {
    // The 503 is followed by a good response, so a budget left at its
    // default — one this option failed to reach — would retry into it and
    // resolve instead.
    const sentBefore = requests.length
    await assert.rejects(run('retry-A', { retries: 0 }, [DOWN, TOOL_CALL]), /API 503: down/u)
    assert.equal(requests.length - sentBefore, 1)
  })

  it('refuses a budget that is not a count before anything is sent', async () => {
    // NaN or -1 would compare false against every attempt: no retries, for a
    // caller who asked for something else entirely.
    const sentBefore = requests.length
    for (const retries of [null, -1, 1.5, Number.NaN, '3']) {
      await assert.rejects(run('retry-B', { retries }), /retries must be a non-negative integer/u, `${retries}`)
    }
    assert.equal(requests.length, sentBefore)
  })
})

suite('chat: what a conversation cost', () => {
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
