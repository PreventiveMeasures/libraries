import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, it } from 'node:test'

import { calculateCost, emptyUsage } from '../src/models.js'
import {
  appendToolResults,
  buildInitialUserMessage,
  buildRequestBody,
  buildRequestHeaders,
  buildRequestUrl,
  checkResponse,
  countCompactions,
  extractResponseText,
  extractToolCalls,
  normalizeOneUsage,
  refusalOf,
  setProvider,
  turnCost,
  unhandledOutputTypes,
  usageSteps,
} from '../src/providers.js'
import { setEnv } from './helpers.js'

// setProvider() asserts that a hosted provider's key is non-empty, and nothing
// here sends a request, so any value does. Ollama's stays unset: a local server
// has no auth, and it has to select with no key.
after(setEnv({
  ANTHROPIC_API_KEY: 'test-key',
  OPENAI_API_KEY: 'test-key',
  OPENROUTER_API_KEY: 'test-key',
  MOONSHOT_API_KEY: 'test-key',
  OLLAMA_API_KEY: undefined,
  OLLAMA_API_URL: undefined,
}))

const MESSAGES = [{ role: 'user', content: 'hi' }]
const TOOLS = [{ name: 'fn', description: 'd', input_schema: { type: 'object' } }]

// What `provider` sends for `model`: MESSAGES under the system prompt 'sys'.
function bodyFor(provider, model, opts, maxTokens = 1000) {
  setProvider(provider)
  return buildRequestBody(model, maxTokens, 'sys', MESSAGES, opts)
}

describe('extractToolCalls — anthropic', () => {
  it('returns the parsed-input tool_use blocks verbatim (no JSON.parse — Anthropic gives objects)', () => {
    setProvider('anthropic')
    const json = {
      content: [
        { type: 'text', text: 'thinking...' },
        { type: 'tool_use', id: 'tu_1', name: 'get_source', input: { hash: 'abc' } },
      ],
    }
    assert.deepEqual(extractToolCalls(json), [{ id: 'tu_1', name: 'get_source', args: { hash: 'abc' } }])
  })

  it('returns an empty list when there are no tool_use blocks', () => {
    setProvider('anthropic')
    assert.deepEqual(extractToolCalls({ content: [{ type: 'text', text: 'no tools' }] }), [])
    assert.deepEqual(extractToolCalls({}), [])
  })
})

describe('extractToolCalls — openai (Responses)', () => {
  it('parses well-formed JSON args', () => {
    setProvider('openai')
    const json = {
      output: [
        { type: 'reasoning', summary: 'thinking' },
        { type: 'function_call', call_id: 'c1', name: 'get_source', arguments: '{"hash":"abc"}' },
      ],
    }
    assert.deepEqual(extractToolCalls(json), [{ id: 'c1', name: 'get_source', args: { hash: 'abc' } }])
  })

  it('surfaces argsError on malformed JSON args instead of throwing, per call — well-formed siblings still parse', () => {
    // Pre-fix this would crash the entire run. The argsError field lets
    // ask() convert it into the standard `error` channel.
    setProvider('openai')
    const calls = extractToolCalls({
      output: [
        { type: 'function_call', call_id: 'c1', name: 'a', arguments: '{}' },
        { type: 'function_call', call_id: 'c2', name: 'b', arguments: '{"hash":' },
        { type: 'function_call', call_id: 'c3', name: 'c', arguments: '{"x":1}' },
      ],
    })
    assert.deepEqual(calls, [
      { id: 'c1', name: 'a', args: {} },
      { id: 'c2', name: 'b', argsError: calls[1].argsError },
      { id: 'c3', name: 'c', args: { x: 1 } },
    ])
    assert.match(calls[1].argsError, /^Tool call b: malformed JSON args/u)
  })
})

describe('extractToolCalls — openrouter / chat-completions', () => {
  const reply = (args) => ({ choices: [{ message: { tool_calls: [{ id: 'tc_1', function: { name: 'get_source', arguments: args } }] } }] })

  it('parses well-formed JSON args', () => {
    setProvider('openrouter')
    assert.deepEqual(extractToolCalls(reply('{"hash":"abc"}')), [{ id: 'tc_1', name: 'get_source', args: { hash: 'abc' } }])
  })

  it('surfaces argsError on malformed JSON args without throwing', () => {
    setProvider('openrouter')
    const calls = extractToolCalls(reply('<not json>'))
    assert.deepEqual(calls, [{ id: 'tc_1', name: 'get_source', argsError: calls[0].argsError }])
    assert.match(calls[0].argsError, /^Tool call get_source: malformed JSON args/u)
  })

  it('returns an empty list when the response has no tool_calls', () => {
    setProvider('openrouter')
    assert.deepEqual(extractToolCalls({ choices: [{ message: { content: 'plain reply' } }] }), [])
    assert.deepEqual(extractToolCalls({}), [])
  })
})

describe('countCompactions', () => {
  it('openai (Responses): counts the compaction items in the output', () => {
    setProvider('openai')
    const compaction = { id: 'cmp_1', type: 'compaction', encrypted_content: 'k' }
    const call = { id: 'fc_1', type: 'function_call', call_id: 'c1', name: 'fn', arguments: '{}' }
    assert.equal(countCompactions({ status: 'completed', output: [compaction, call] }), 1)
    assert.equal(countCompactions({ status: 'completed', output: [call] }), 0)
    assert.equal(countCompactions({ error: { message: 'boom' } }), 0)
    // The name OpenAI's own Codex client also reads the item under.
    assert.equal(countCompactions({ status: 'completed', output: [{ ...compaction, type: 'compaction_summary' }, call] }), 1)
  })

  it('anthropic (Messages): counts the compaction blocks in the content', () => {
    setProvider('anthropic')
    const compaction = { type: 'compaction', content: 'Summary of the conversation so far' }
    const call = { type: 'tool_use', id: 'tu_1', name: 'fn', input: {} }
    assert.equal(countCompactions({ type: 'message', content: [compaction, { type: 'text', text: 'next' }, call] }), 1)
    assert.equal(countCompactions({ type: 'message', content: [call] }), 0)
    assert.equal(countCompactions({ type: 'error', error: { message: 'boom' } }), 0)
  })

  it('is zero on an adapter that never compacts', () => {
    setProvider('openrouter')
    assert.equal(countCompactions({ choices: [{ message: { content: 'hi' } }] }), 0)
  })
})

describe('unhandledOutputTypes', () => {
  it('openai (Responses): names the output item types nothing here reads, once each', () => {
    setProvider('openai')
    const known = ['message', 'reasoning', 'function_call', 'compaction', 'compaction_summary'].map((type) => ({ type }))
    assert.deepEqual(unhandledOutputTypes({ status: 'completed', output: known }), [])
    assert.deepEqual(unhandledOutputTypes({ status: 'completed', output: [...known, { type: 'novel' }, { type: 'novel' }] }), ['novel'])
  })

  it('names none on the other formats', () => {
    setProvider('openrouter')
    assert.deepEqual(unhandledOutputTypes({ choices: [{ message: { content: 'hi' } }] }), [])
  })
})

describe('extractResponseText', () => {
  it('anthropic: concatenates text blocks, ignores tool_use', () => {
    setProvider('anthropic')
    const json = { content: [
      { type: 'text', text: 'Hello ' },
      { type: 'tool_use', id: 't1', name: 'fn', input: {} },
      { type: 'text', text: 'world' },
    ] }
    assert.equal(extractResponseText(json), 'Hello world')
  })

  it('openai (Responses): joins output_text blocks across message items', () => {
    setProvider('openai')
    const json = { output: [
      { type: 'reasoning', summary: 'thinking...' },
      { type: 'message', content: [
        { type: 'output_text', text: 'Hello ' },
        { type: 'output_text', text: 'world' },
      ] },
    ] }
    assert.equal(extractResponseText(json), 'Hello world')
  })

  it('openrouter: reads choices[0].message.content', () => {
    setProvider('openrouter')
    assert.equal(extractResponseText({ choices: [{ message: { content: 'Plain reply' } }] }), 'Plain reply')
  })

  it('returns empty string when there is no text on any provider', () => {
    for (const provider of ['anthropic', 'openai', 'openrouter']) {
      setProvider(provider)
      assert.equal(extractResponseText({}), '', provider)
    }
  })
})

describe('refusalOf', () => {
  const chat = (choice) => ({ choices: [{ message: { role: 'assistant', content: 'text' }, ...choice }] })
  const responses = (content, rest) => ({ status: 'completed', output: [{ type: 'reasoning' }, { type: 'message', content }], ...rest })
  const text = { type: 'output_text', text: 'text' }

  const refused = {
    'Messages, with its category': [
      { content: [], stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber', explanation: 'why' } },
      { category: 'cyber', message: 'why' },
    ],
    'Messages, with no details, after some text': [
      { content: [{ type: 'text', text: 'text' }], stop_reason: 'refusal', stop_details: null },
      { category: null, message: null },
    ],
    'chat completions, as OpenRouter documents one': [
      chat({ finish_reason: 'content_filter', message: { role: 'assistant', content: null, refusal: 'why' } }),
      { category: null, message: 'why' },
    ],
    'chat completions, filtered with no `refusal`, after some text': [chat({ finish_reason: 'content_filter' }), { category: null, message: null }],
    'chat completions, `refusal` alone': [
      chat({ finish_reason: 'stop', message: { role: 'assistant', content: null, refusal: 'why' } }),
      { category: null, message: 'why' },
    ],
    'chat completions, by the upstream\'s own stop reason': [chat({ finish_reason: 'stop', native_finish_reason: 'refusal' }), { category: null, message: null }],
    'chat completions, an error partway that is a refusal': [
      chat({ finish_reason: 'error', error: { code: 403, message: 'why', metadata: { error_type: 'refusal' } } }),
      { category: null, message: 'why' },
    ],
    'Responses, by a refusal block': [responses([text, { type: 'refusal', refusal: 'why' }]), { category: null, message: 'why' }],
    'Responses, by a content filter': [
      responses([text], { status: 'incomplete', incomplete_details: { reason: 'content_filter' } }),
      { category: null, message: null },
    ],
  }
  for (const [name, [response, expected]] of Object.entries(refused)) {
    it(`reads ${name}`, () => { assert.deepEqual(refusalOf(response), expected) })
  }

  const others = {
    'a Messages answer': { content: [{ type: 'text', text: 'text' }], stop_reason: 'end_turn', stop_details: null },
    'a chat completions answer': chat({ finish_reason: 'stop', native_finish_reason: 'end_turn', message: { role: 'assistant', content: 'text', refusal: null } }),
    'an empty chat completions answer': chat({ finish_reason: 'stop', message: { role: 'assistant', content: '', refusal: '' } }),
    'a tool call': chat({ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, refusal: null, tool_calls: [] } }),
    'a truncated answer': chat({ finish_reason: 'length' }),
    'an upstream that dropped partway': chat({ finish_reason: 'error', error: { code: 502, message: 'gone', metadata: { error_type: 'provider_unavailable' } } }),
    'a Responses answer': responses([text]),
    'a truncated Responses answer': responses([text], { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }),
    'an empty body': {},
    'no body': null,
  }
  for (const [name, response] of Object.entries(others)) {
    it(`is null for ${name}`, () => { assert.equal(refusalOf(response), null) })
  }
})

describe('checkResponse', () => {
  for (const [provider, healthy, failed, truncated, capField] of [
    ['anthropic', { content: [{ type: 'text', text: 'x' }], stop_reason: 'end_turn' }, { type: 'error', error: { message: 'boom' } }, { stop_reason: 'max_tokens' }, 'max_tokens'],
    ['openai', { output: [], status: 'completed' }, { error: { message: 'boom' } }, { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }, 'max_output_tokens'],
    // Both name the field they cap output with. task-budget.js gates its retry
    // on the shape of the message, not on its exact wording.
    ['openrouter', { choices: [{ finish_reason: 'stop' }] }, { error: { message: 'boom' } }, { choices: [{ finish_reason: 'length' }] }, 'max_completion_tokens'],
    ['moonshot', { choices: [{ finish_reason: 'stop' }] }, { error: { message: 'boom' } }, { choices: [{ finish_reason: 'length' }] }, 'max_completion_tokens'],
  ]) {
    it(`${provider}: null on a healthy response, and names an API error and a ${capField} truncation`, () => {
      setProvider(provider)
      assert.equal(checkResponse(healthy), null)
      assert.equal(checkResponse(failed), 'API error: boom')
      assert.equal(checkResponse(truncated), `Response truncated: hit ${capField} limit`)
    })
  }
})

describe('appendToolResults', () => {
  it('anthropic: appends an assistant message with the original content + a user message of tool_result blocks', () => {
    setProvider('anthropic')
    const thread = [{ role: 'user', content: 'go' }]
    const content = [{ type: 'tool_use', id: 't1', name: 'fn', input: {} }]
    appendToolResults(thread, { content }, [{ id: 't1', name: 'fn', args: {} }], ['result-1'])
    assert.deepEqual(thread, [
      { role: 'user', content: 'go' },
      { role: 'assistant', content },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'result-1' }] },
    ])
  })

  it('openai (Responses): replays every output item, then pairs each function_call with its result', () => {
    setProvider('openai')
    const thread = []
    const output = [
      { type: 'reasoning', summary: 's' },
      { type: 'function_call', call_id: 'c1', name: 'fn', arguments: '{}' },
    ]
    appendToolResults(thread, { output }, [{ id: 'c1', name: 'fn', args: {} }], ['result-1'])
    assert.deepEqual(thread, [...output, { type: 'function_call_output', call_id: 'c1', output: 'result-1' }])
  })

  it('openrouter: appends the assistant message + one tool message per call', () => {
    setProvider('openrouter')
    const thread = []
    const message = { role: 'assistant', tool_calls: [{ id: 'tc1', function: { name: 'fn', arguments: '{}' } }] }
    appendToolResults(thread, { choices: [{ message }] }, [{ id: 'tc1', name: 'fn', args: {} }], ['result-1'])
    assert.deepEqual(thread, [message, { role: 'tool', tool_call_id: 'tc1', content: 'result-1' }])
    assert.equal(thread[0], message)
  })
})

describe('buildRequestBody — provider-specific shapes', () => {
  // The Messages body, less its model and thinking: system nested as a content
  // array, a `max_tokens`, and no `instructions`.
  const MESSAGES_BODY = {
    max_tokens: 1000,
    system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral', ttl: '1h' } }],
    messages: MESSAGES,
  }

  it('openai (Responses): instructions + input + max_output_tokens, strips the openai/ prefix', () => {
    assert.deepEqual(bodyFor('openai', 'openai/gpt-5.5'), {
      model: 'gpt-5.5',
      instructions: 'sys',
      input: MESSAGES,
      max_output_tokens: 1000,
      store: false,
      include: ['reasoning.encrypted_content'],
      reasoning: { effort: 'none' },
    })
  })

  it('openrouter: prepends a system message and caps with max_completion_tokens', () => {
    assert.deepEqual(bodyFor('openrouter', 'openai/gpt-5.5'), {
      model: 'openai/gpt-5.5', // namespace preserved for OpenRouter
      max_completion_tokens: 1000, // `max_tokens` is deprecated in OpenRouter's schema
      messages: [{ role: 'system', content: 'sys' }, ...MESSAGES],
      reasoning: { enabled: false },
    })
  })

  // Pro is a mode on astra, not a model of its own, and `reasoning.mode`
  // exists only on Responses — so the two routes ask for it in the two
  // different ways the APIs actually offer.
  it('openai (Responses): astra pro sends the BASE model plus reasoning.mode', () => {
    const pro = bodyFor('openai', 'openai/gpt-6-astra-pro', { think: true, effort: 'xhigh' })
    assert.equal(pro.model, 'gpt-6-astra')
    // Independent knobs: mode picks the execution path, effort how much
    // reasoning happens within it.
    assert.deepEqual(pro.reasoning, { effort: 'xhigh', mode: 'pro' })
    // Base astra is untouched — no mode, and it names itself.
    const base = bodyFor('openai', 'openai/gpt-6-astra', { think: true, effort: 'xhigh' })
    assert.equal(base.model, 'gpt-6-astra')
    assert.deepEqual(base.reasoning, { effort: 'xhigh' })
  })

  it('openrouter: astra pro goes on the wire as its own slug, no mode field', () => {
    // Chat Completions has no `reasoning.mode` at all, so the slug is the
    // only way to ask for pro on this route.
    const pro = bodyFor('openrouter', 'openai/gpt-6-astra-pro', { think: true, effort: 'xhigh' })
    assert.equal(pro.model, 'openai/gpt-6-astra-pro')
    assert.equal(pro.reasoning_effort, 'xhigh')
    assert.equal(pro.reasoning, undefined)
  })

  it('openai (Responses): a session with tools is compacted its output short of the row\'s input cap', () => {
    const compaction = (threshold) => [{ type: 'compaction', compact_threshold: threshold }]
    const editFor = (model, maxTokens) => bodyFor('openai', model, { think: true, tools: TOOLS }, maxTokens).context_management
    // 922K of input on the GPT-6 and gpt-5.6 rows, aliases and pro rows
    // included; 272K on gpt-5.3-codex. Less the request's own
    // max_output_tokens, so the threshold follows the session's budget.
    for (const model of ['openai/gpt-6-astra', 'openai/gpt-6-astra-pro', 'openai/gpt-5.6']) {
      assert.deepEqual(editFor(model, 128_000), compaction(794_000), model)
    }
    assert.deepEqual(editFor('openai/gpt-6-astra', 32_000), compaction(890_000))
    assert.deepEqual(editFor('openai/gpt-5.3-codex', 128_000), compaction(144_000))
    // From the first turn, so no request of the session differs from the
    // one before it in anything but the items it adds.
    assert.ok('context_management' in bodyFor('openai', 'openai/gpt-5.6-sol', { tools: TOOLS, turn: 0 }))
    // Without tools a request is one-shot: one that comes near the cap should
    // fail visibly, not have its prompt summarised away.
    assert.equal('context_management' in bodyFor('openai', 'openai/gpt-5.6-sol'), false)
    // Rows with no documented compaction never see the field.
    for (const model of ['openai/gpt-5.5', 'openai/gpt-4o-mini']) {
      assert.equal('context_management' in bodyFor('openai', model, { tools: TOOLS }), false, model)
    }
    // Nor does chat completions, which has no such field.
    assert.equal('context_management' in bodyFor('openrouter', 'openai/gpt-5.6-sol', { tools: TOOLS }), false)
  })

  it('openai (Responses): after a compaction, the next request starts at its item', () => {
    setProvider('openai')
    const turn = (thread, n, output) => {
      const call = { id: `fc_${n}`, type: 'function_call', call_id: `c${n}`, name: 'fn', arguments: '{}', status: 'completed' }
      const json = { status: 'completed', output: [...output, call] }
      appendToolResults(thread, json, extractToolCalls(json), [`result-${n}`])
      return buildRequestBody('openai/gpt-5.6-sol', 1000, 'sys', thread, { think: true, tools: TOOLS }).input
    }
    const reasoning = (n) => ({ id: `rs_${n}`, type: 'reasoning', summary: [], encrypted_content: `r${n}` })
    const compacted = (n) => ({ id: `cmp_${n}`, type: 'compaction', encrypted_content: `k${n}` })
    const thread = [...MESSAGES]
    const first = turn(thread, 1, [reasoning(1)])
    assert.equal(first.length, 4) // nothing compacted yet: the whole history
    // The item carries what came before it, and the guide lets a stateless
    // caller drop the rest.
    const second = turn(thread, 2, [compacted(2), reasoning(2)])
    assert.deepEqual(second.map((item) => item.id ?? item.call_id), ['cmp_2', 'rs_2', 'fc_2', 'c2'])
    // Until the next one, each request extends the last.
    const third = turn(thread, 3, [reasoning(3)])
    assert.deepEqual(third.slice(0, second.length), second)
    assert.equal(turn(thread, 4, [compacted(4)])[0].id, 'cmp_4')
    assert.equal(turn(thread, 5, [{ ...compacted(5), type: 'compaction_summary' }])[0].id, 'cmp_5')
    // The thread keeps everything: it is what each turn's entry records.
    assert.equal(thread[0], MESSAGES[0])
  })

  // The Responses default retains every request and response on OpenAI's
  // servers; this tool uploads someone else's source code, so the opt-out is
  // deliberate and worth pinning. Tool results are replayed into the next
  // `input`, so nothing reads that state back — provided a reasoning item
  // carries its own reasoning, which the next case pins.
  it('openai (Responses): opts out of server-side retention', () => {
    assert.equal(bodyFor('openai', 'openai/gpt-6-astra').store, false)
    // Chat-completions backends have no such field, and must not grow one.
    assert.equal('store' in bodyFor('openrouter', 'openai/gpt-6-astra'), false)
  })

  // With `store: false` a reasoning item is only an id the server never kept,
  // so replaying it on the next tool turn 400s ("Item with id 'rs_…' not
  // found") unless the encrypted reasoning travels in the item itself.
  it('openai (Responses): asks for encrypted reasoning on every row that reasons', () => {
    const ENCRYPTED = ['reasoning.encrypted_content']
    assert.deepEqual(bodyFor('openai', 'openai/gpt-5.5', { think: true }).include, ENCRYPTED)
    // Keyed on the row, not the request: astra reasons with thinking off,
    // and a pro row is a mode on a model that reasons. The alias resolves to
    // the row it names.
    for (const model of ['openai/gpt-6-astra', 'openai/gpt-6-astra-pro', 'openai/gpt-6-sol', 'openai/gpt-5.6']) {
      assert.deepEqual(bodyFor('openai', model).include, ENCRYPTED, model)
    }
    // A model that cannot reason rejects the field outright ("Encrypted
    // content is not supported with this model"), on the first turn.
    for (const model of ['openai/gpt-4o-mini', 'openai/gpt-4.1-mini']) {
      assert.equal('include' in bodyFor('openai', model), false, model)
    }
    // Chat-completions backends have no such field either.
    assert.equal('include' in bodyFor('openrouter', 'openai/gpt-5.5', { think: true }), false)
  })

  it('openai (Responses): the next tool turn carries the encrypted reasoning back verbatim', () => {
    setProvider('openai')
    const reasoning = { id: 'rs_1', type: 'reasoning', summary: [], encrypted_content: 'gAAAA-opaque' }
    const call = { id: 'fc_1', type: 'function_call', call_id: 'c1', name: 'fn', arguments: '{}', status: 'completed' }
    const json = { status: 'completed', output: [reasoning, call] }
    const thread = [...MESSAGES]
    appendToolResults(thread, json, extractToolCalls(json), ['result-1'])
    const next = buildRequestBody('openai/gpt-5.5', 1000, 'sys', thread, { think: true, tools: TOOLS })
    assert.equal(next.store, false)
    assert.deepEqual(next.include, ['reasoning.encrypted_content'])
    assert.deepEqual(next.input, [
      MESSAGES[0],
      reasoning,
      call,
      { type: 'function_call_output', call_id: 'c1', output: 'result-1' },
    ])
  })

  // The gateway is not asked to translate one provider's cache marker into
  // another's: each route gets the shape its own provider documents, which is
  // what keeps this adapter usable against any OpenAI-compatible gateway.
  it('openrouter: marks a cache breakpoint only on routes whose provider requires one', () => {
    const systemOf = (model) => bodyFor('openrouter', model).messages[0].content

    // Anthropic: explicit breakpoint required, with the extended TTL.
    // OpenRouter normalizes Anthropic onto chat-completions, so the system
    // prompt is still the first message here — unlike a plain gateway.
    assert.deepEqual(systemOf('anthropic/claude-opus-4.7'), [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral', ttl: '1h' } }])

    // Qwen: explicit breakpoint required, but the bare ephemeral block —
    // ttl is Anthropic's knob.
    assert.deepEqual(systemOf('qwen/qwen3-coder:free'), [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }])

    // gpt-5.6: its own dialect. Implicit mode would put the only breakpoint
    // on the latest message, so each file writes an entry ending in its own
    // content and the next file matches none of it; marking the system
    // prompt gives the run one entry every request reads.
    for (const model of ['openai/gpt-5.6-sol', 'openai/gpt-5.6']) {
      assert.deepEqual(systemOf(model), [{ type: 'text', text: 'sys', prompt_cache_breakpoint: { mode: 'explicit' } }], model)
    }

    // Everyone else caches automatically upstream: plain string, no marker
    // for a gateway to rewrite. gpt-5.5 and older would 400 on the 5.6 field
    // rather than ignore it, so it must not reach them.
    for (const model of ['openai/gpt-5.5', 'google/gemini-3.1-pro-preview', 'moonshotai/kimi-k3', 'x-ai/grok-5']) {
      assert.equal(systemOf(model), 'sys', model)
    }
  })

  it('openai (Responses): no breakpoint reaches the request, even on gpt-5.6', () => {
    // Breakpoints attach to content blocks, and Responses carries the system
    // prompt as top-level `instructions` — there is nowhere to hang one. Moving
    // it into `input` to gain a block would change how the model weighs it,
    // which is not a trade worth making for a cache entry. Asserted over the
    // whole serialized body rather than on `instructions` alone: this adapter
    // does not call chatCompletionsSystemMessage today, so a narrower check
    // would still pass if someone wired the marker in here.
    const body = bodyFor('openai', 'openai/gpt-5.6-sol')
    assert.equal(body.instructions, 'sys')
    assert.equal(JSON.stringify(body).includes('prompt_cache_breakpoint'), false)
  })

  // Dots go out as hyphens, a dotless name as it stands. The last column is what
  // think=false adds to the body, with no effort alongside: `disabled` and
  // `between_tools` both 400 at xhigh / max.
  for (const [model, wire, off] of [
    // These think anyway, but reject the disabled form, so omitting the field is
    // their only legal request.
    ['anthropic/claude-opus-5.6', 'claude-opus-5-6', {}],
    ['anthropic/claude-fable-5.2', 'claude-fable-5-2', {}],
    ['anthropic/claude-mythos-5.2', 'claude-mythos-5-2', {}],
    ['anthropic/claude-sonnet-5.6', 'claude-sonnet-5-6', {}], // between_tools 400s here too
    ['anthropic/claude-opus-5.5', 'claude-opus-5-5', {}],
    ['anthropic/claude-fable-5.1', 'claude-fable-5-1', {}],
    ['anthropic/claude-mythos-5.1', 'claude-mythos-5-1', {}],
    ['anthropic/claude-fable-5', 'claude-fable-5', {}],
    ['anthropic/claude-mythos-5', 'claude-mythos-5', {}],
    // Disabled 400s on this one.
    ['anthropic/claude-sonnet-5.5', 'claude-sonnet-5-5', { thinking: { type: 'between_tools' } }],
    // These think by default otherwise.
    ['anthropic/claude-haiku-5.5', 'claude-haiku-5-5', { thinking: { type: 'disabled' } }],
    ['anthropic/claude-opus-5', 'claude-opus-5', { thinking: { type: 'disabled' } }],
    ['anthropic/claude-sonnet-5', 'claude-sonnet-5', { thinking: { type: 'disabled' } }],
    // On these an absent field already means "off".
    ['anthropic/claude-opus-4.8', 'claude-opus-4-8', {}],
    ['anthropic/claude-opus-4.7', 'claude-opus-4-7', {}],
  ]) {
    it(`anthropic: ${wire} thinks adaptively at an effort, and think=false sends ${off.thinking?.type ?? 'no thinking field'}`, () => {
      assert.deepEqual(bodyFor('anthropic', model, { think: true, effort: 'max' }), {
        model: wire,
        ...MESSAGES_BODY,
        thinking: { type: 'adaptive' },
        output_config: { effort: 'max' },
      })
      assert.deepEqual(bodyFor('anthropic', model), { model: wire, ...MESSAGES_BODY, ...off })
    })
  }

  it('think with no effort named leaves an adaptive Anthropic model on its own default', () => {
    assert.deepEqual(bodyFor('anthropic', 'anthropic/claude-opus-5', { think: true }), {
      model: 'claude-opus-5',
      ...MESSAGES_BODY,
      thinking: { type: 'adaptive' },
    })
  })

  it('think + non-adaptive Anthropic emits {thinking: {type: "enabled", budget_tokens}}; explicit effort throws', () => {
    const MODEL = 'anthropic/claude-sonnet-4.5'
    assert.deepEqual(bodyFor('anthropic', MODEL, { think: true }).thinking, { type: 'enabled', budget_tokens: 750 })
    assert.throws(() => bodyFor('anthropic', MODEL, { think: true, effort: 'high' }), { message: 'Model does not support effort' })
    assert.equal('thinking' in bodyFor('anthropic', MODEL), false)
  })

  it('think on openai (Responses) emits reasoning.effort, defaulting to high', () => {
    assert.deepEqual(bodyFor('openai', 'openai/gpt-5.5', { think: true }).reasoning, { effort: 'high' })
    assert.deepEqual(bodyFor('openai', 'openai/gpt-5.5', { think: true, effort: 'low' }).reasoning, { effort: 'low' })
  })

  it('think on openrouter emits the flat reasoning_effort string, defaulting to high', () => {
    const body = bodyFor('openrouter', 'openai/gpt-5.5', { think: true })
    assert.equal(body.reasoning_effort, 'high')
    // The OpenAI-compatible flat string, not OpenRouter's own `reasoning: { effort }` object.
    assert.equal(body.reasoning, undefined)
    assert.equal(bodyFor('openrouter', 'openai/gpt-5.5', { think: true, effort: 'low' }).reasoning_effort, 'low')
  })

  it('think on openrouter sends no effort to a model that thinks with no knob, and refuses one', () => {
    const MODEL = 'nvidia/nemotron-3.5-super-vl'
    const on = bodyFor('openrouter', MODEL, { think: true })
    assert.equal(on.reasoning_effort, undefined)
    assert.equal(on.reasoning, undefined)
    assert.throws(() => bodyFor('openrouter', MODEL, { think: true, effort: 'high' }), { message: 'Model does not support effort' })
  })

  it('think=false on openrouter switches off a model that reasons by default, and sends nothing to any other', () => {
    for (const model of ['deepseek/deepseek-v4.1-flash', 'nvidia/nemotron-3.5-super-vl', 'anthropic/claude-opus-5', 'openai/gpt-6-sol']) {
      const body = bodyFor('openrouter', model)
      assert.deepEqual(body.reasoning, { enabled: false }, model)
      assert.equal(body.reasoning_effort, undefined, model)
    }
    for (const model of [
      'openai/gpt-5.4', // off by default
      'moonshotai/kimi-k3', // no off switch
      'anthropic/claude-sonnet-5.5', // between_tools is the Messages API's alone
    ]) {
      const body = bodyFor('openrouter', model)
      assert.equal(body.reasoning, undefined, model)
      assert.equal(body.reasoning_effort, undefined, model)
    }
  })

  for (const [model, wire, reasoning] of [
    // These reason by default.
    ['openai/gpt-6-sol', 'gpt-6-sol', { effort: 'none' }],
    ['openai/gpt-6.1-terra', 'gpt-6.1-terra', { effort: 'none' }],
    ['openai/gpt-6-cyber', 'gpt-6-cyber', { effort: 'none' }],
    ['openai/gpt-5.6-cyber', 'gpt-5.6-cyber', { effort: 'none' }],
    ['openai/gpt-5.6-luna', 'gpt-5.6-luna', { effort: 'none' }],
    // Off by default.
    ['openai/gpt-5.4', 'gpt-5.4', undefined],
    // No off switch, and no pro mode on 6.3 Astra, so nothing to send at all.
    ['openai/gpt-6.3-astra', 'gpt-6.3-astra', undefined],
    ['openai/gpt-6.2-astra', 'gpt-6.2-astra', undefined],
    ['openai/gpt-6.2-sol', 'gpt-6.2-sol', undefined],
    ['openai/gpt-6.2-cyber', 'gpt-6.2-cyber', undefined],
    ['openai/gpt-6.1-sol', 'gpt-6.1-sol', undefined],
    ['openai/gpt-6-astra', 'gpt-6-astra', undefined],
    // Still pro with thinking off, rather than silently serving the base
    // model under the pro row's cache dir and price.
    ['openai/gpt-6.2-astra-pro', 'gpt-6.2-astra', { mode: 'pro' }],
    ['openai/gpt-6.2-sol-pro', 'gpt-6.2-sol', { mode: 'pro' }],
    ['openai/gpt-6.1-terra-pro', 'gpt-6.1-terra', { mode: 'pro' }],
    ['openai/gpt-6-astra-pro', 'gpt-6-astra', { mode: 'pro' }],
    ['openai/gpt-6-sol-pro', 'gpt-6-sol', { mode: 'pro' }],
  ]) {
    it(`think=false on openai (Responses) sends ${model} as ${wire} with reasoning ${JSON.stringify(reasoning)}`, () => {
      const body = bodyFor('openai', model)
      assert.equal(body.model, wire)
      assert.deepEqual(body.reasoning, reasoning)
    })
  }

  it('effort without think throws on every provider', () => {
    for (const provider of ['anthropic', 'openai', 'openrouter', 'moonshot']) {
      assert.throws(() => bodyFor(provider, 'anthropic/claude-opus-4.7', { effort: 'high' }), { message: 'Thinking not enabled' }, provider)
    }
  })
})

describe('buildInitialUserMessage', () => {
  const CLAUDE = 'anthropic/claude-opus-4.7'
  const QWEN = 'qwen/qwen3-coder:free'
  const KIMI = 'moonshotai/kimi-k3'
  const GPT = 'openai/gpt-5.5'
  const GPT56 = 'openai/gpt-5.6-sol'
  const messageFor = (provider, model, userContent) => {
    setProvider(provider)
    return buildInitialUserMessage(model, userContent)
  }

  it('nothing to split → role:user with plain string content', () => {
    // An empty block is no boundary — and Anthropic 400s on one.
    for (const userContent of ['hello', ['hello'], ['hello', ''], ['', 'hello']]) {
      for (const [provider, model] of [['anthropic', CLAUDE], ['openrouter', CLAUDE], ['openai', GPT56]]) {
        assert.deepEqual(messageFor(provider, model, userContent), { role: 'user', content: 'hello' }, `${provider} ${JSON.stringify(userContent)}`)
      }
    }
  })

  // Lets isolate-mode share a single cache entry for the prefix across multiple
  // per-export variants. The mark goes at the end of the SHARED part, which is
  // not where the API's own placement would put it: this is the breakpoint a
  // rolling window evicts on turn 2 of a tool loop.
  for (const [provider, model, type, marker] of [
    ['anthropic', CLAUDE, 'text', { cache_control: { type: 'ephemeral' } }],
    ['openrouter', CLAUDE, 'text', { cache_control: { type: 'ephemeral' } }],
    ['openrouter', QWEN, 'text', { cache_control: { type: 'ephemeral' } }],
    // 5.6 anchors cache reads to breakpoints rather than the 128-token strides
    // earlier models use, so an unmarked isolate prefix would never be read
    // back. Responses names the block input_text, chat-completions text.
    ['openai', GPT56, 'input_text', { prompt_cache_breakpoint: { mode: 'explicit' } }],
    ['openrouter', GPT56, 'text', { prompt_cache_breakpoint: { mode: 'explicit' } }],
    // The bare alias resolves to a 5.6 row, so it is marked too.
    ['openrouter', 'openai/gpt-5.6', 'text', { prompt_cache_breakpoint: { mode: 'explicit' } }],
  ]) {
    it(`${provider}: two blocks for ${model} → the first gets ${Object.keys(marker)[0]}`, () => {
      assert.deepEqual(messageFor(provider, model, ['PREFIX', 'SUFFIX']), {
        role: 'user',
        content: [{ type, text: 'PREFIX', ...marker }, { type, text: 'SUFFIX' }],
      })
    })
  }

  it('more than two blocks → ONE marker, immediately before the last', () => {
    // The last block is the part that varies, so the shared part ends on the
    // one before it. Earlier blocks stay separate but unmarked: a second
    // breakpoint would write a second entry for a prefix the first already
    // covers, at a write premium each.
    assert.deepEqual(messageFor('anthropic', CLAUDE, ['A', 'B', 'C', 'D']).content, [
      { type: 'text', text: 'A' },
      { type: 'text', text: 'B' },
      { type: 'text', text: 'C', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'D' },
    ])
  })

  it('concats for a model that reads no marker, which caches on its own side', () => {
    // Every OpenAI model before 5.6 rejects prompt_cache_breakpoint outright
    // rather than ignoring it, so the field must not reach them.
    for (const [provider, models] of [
      ['openai', [GPT, 'openai/gpt-5.4', 'openai/gpt-5.4-pro', 'openai/gpt-5.3-codex', 'openai/gpt-4o-mini']],
      ['openrouter', [GPT, 'openai/gpt-5.4', 'openai/gpt-5.4-pro', 'openai/gpt-5.3-codex', 'openai/gpt-4o-mini', KIMI]],
      ['moonshot', [KIMI]],
    ]) {
      for (const model of models) {
        assert.deepEqual(messageFor(provider, model, ['A', 'B', 'C']), { role: 'user', content: 'ABC' }, `${provider} ${model}`)
      }
    }
  })

  it('splitting never changes what the model reads, on any route', () => {
    // cache-scan.js turns a stored request back into its cache key by flattening
    // block content (`content.map((b) => b.text).join('')`), so a marked split
    // has to concatenate back to exactly the string the key was hashed over —
    // otherwise a cached entry stops matching the request that produced it.
    for (const [provider, model] of [['anthropic', CLAUDE], ['openai', GPT56], ['openrouter', GPT56], ['openrouter', CLAUDE], ['openrouter', QWEN]]) {
      assert.equal(messageFor(provider, model, ['A', 'B', 'C']).content.map((b) => b.text).join(''), 'ABC', `${provider} ${model}`)
    }
  })
})

describe('conversation caching — one rule, both ways to reach the model', () => {
  const CLAUDE = 'anthropic/claude-opus-4.7'

  it('caches the thread once there is one, on both routes', () => {
    for (const provider of ['anthropic', 'openrouter']) {
      for (const opts of [{ turn: 1 }, { turn: 3 }, { turn: 3, tools: TOOLS }]) {
        assert.deepEqual(bodyFor(provider, CLAUDE, opts).cache_control, { type: 'ephemeral' }, `${provider} ${JSON.stringify(opts)}`)
      }
    }
  })

  it('withholds it on the head turn, on both routes, tools declared or not', () => {
    // A turn-0 request has no reader yet and mostly never gets one: only 13.3%
    // of tool-carrying requests measured ever called a tool, against a 27.8%
    // break-even. Declaring a tool is not a second turn.
    for (const provider of ['anthropic', 'openrouter']) {
      for (const opts of [{}, { turn: 0 }, { tools: TOOLS }, { turn: 0, tools: TOOLS }]) {
        assert.equal(bodyFor(provider, CLAUDE, opts).cache_control, undefined, `${provider} ${JSON.stringify(opts)}`)
      }
    }
  })

  it('is the model\'s rule, not the provider\'s — no other route reads the field', () => {
    for (const model of ['openai/gpt-5.5', 'qwen/qwen3-coder:free', 'moonshotai/kimi-k3']) {
      assert.equal(bodyFor('openrouter', model, { turn: 3, tools: TOOLS }).cache_control, undefined, model)
    }
  })

  it('leaves the message list untouched — the API advances the breakpoint itself', () => {
    const thread = [{ role: 'user', content: 'hi' }, { role: 'tool', tool_call_id: 't1', content: 'r' }]
    const original = structuredClone(thread)
    for (const provider of ['anthropic', 'openrouter']) {
      setProvider(provider)
      buildRequestBody(CLAUDE, 1000, 'sys', thread, { turn: 3, tools: TOOLS })
      assert.deepEqual(thread, original, provider)
    }
  })

  it('keeps the explicit breakpoint on the system prompt, whose TTL the request-level field cannot express', () => {
    const system = [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral', ttl: '1h' } }]
    assert.deepEqual(bodyFor('anthropic', CLAUDE, { turn: 3 }).system, system)
    assert.deepEqual(bodyFor('openrouter', CLAUDE, { turn: 3 }).messages[0].content, system)
  })
})

describe('compaction — Messages body and header (anthropic)', () => {
  const OPUS = 'anthropic/claude-opus-5.6'
  const edits = (value) => ({ edits: [{ type: 'compact_20260112', trigger: { type: 'input_tokens', value } }] })

  it('asks a session with tools to compact at the 1M window less its output, from the first turn', () => {
    for (const turn of [0, 1, 7]) {
      assert.deepEqual(bodyFor('anthropic', OPUS, { tools: TOOLS, turn }, 128_000).context_management, edits(872_000), `turn ${turn}`)
    }
    assert.deepEqual(bodyFor('anthropic', 'anthropic/claude-sonnet-4.6', { tools: TOOLS }, 32_000).context_management, edits(968_000))
  })

  it('leaves a request whose max_tokens cannot hold a summary to fail at the cap, with no beta header', () => {
    const small = bodyFor('anthropic', OPUS, { tools: TOOLS }, 8000)
    assert.equal('context_management' in small, false)
    assert.equal(buildRequestHeaders({ body: small })['anthropic-beta'], undefined)
    const at = (effort, maxTokens) => bodyFor('anthropic', OPUS, { tools: TOOLS, think: true, effort }, maxTokens)
    assert.equal('context_management' in at('xhigh', 32_000), false)
    assert.deepEqual(at('xhigh', 64_000).context_management, edits(936_000))
    assert.deepEqual(at('high', 32_000).context_management, edits(968_000))
  })

  it('leaves a request without tools to fail at the cap, and the 4.5 rows, which 400 the edit, alone', () => {
    assert.equal('context_management' in bodyFor('anthropic', OPUS, {}, 128_000), false)
    for (const model of ['anthropic/claude-opus-4.5', 'anthropic/claude-sonnet-4.5', 'anthropic/claude-haiku-4.5']) {
      assert.equal('context_management' in bodyFor('anthropic', model, { tools: TOOLS }, 32_000), false, model)
    }
  })

  it('sends the beta header with the body that asks for compaction, comma-joined with the task budget\'s', () => {
    const MODEL = 'anthropic/claude-opus-4.7'
    const body = bodyFor('anthropic', MODEL, { tools: TOOLS, taskBudget: true }, 128_000)
    assert.equal(buildRequestHeaders({ body })['anthropic-beta'], 'compact-2026-01-12')
    assert.equal(buildRequestHeaders({ body, taskBudget: true })['anthropic-beta'], 'task-budgets-2026-03-13,compact-2026-01-12')
    assert.equal(buildRequestHeaders({ body: bodyFor('anthropic', MODEL, {}, 128_000) })['anthropic-beta'], undefined)
  })

  it('replays a compaction block with the rest of the assistant content', () => {
    setProvider('anthropic')
    const content = [
      { type: 'compaction', content: 'Summary of the conversation so far' },
      { type: 'tool_use', id: 'tu_1', name: 'fn', input: { path: '/' } },
    ]
    const thread = [...MESSAGES]
    appendToolResults(thread, { type: 'message', content }, extractToolCalls({ content }), ['ok'])
    assert.deepEqual(thread.at(-2), { role: 'assistant', content })
  })
})

describe('task_budget — body shape and headers (anthropic only)', () => {
  it('off by default: no output_config.task_budget and no anthropic-beta header', () => {
    assert.equal(bodyFor('anthropic', 'anthropic/claude-opus-4.7').output_config, undefined)
    const headers = { 'Content-Type': 'application/json', 'x-api-key': 'test-key', 'anthropic-version': '2023-06-01' }
    assert.deepEqual(buildRequestHeaders({}), headers)
    assert.deepEqual(buildRequestHeaders({ taskBudget: false }), headers)
    assert.deepEqual(buildRequestHeaders({ taskBudget: true }), { ...headers, 'anthropic-beta': 'task-budgets-2026-03-13' })
  })

  it('opus 4.7 + taskBudget: emits output_config.task_budget keyed by maxTokens', () => {
    const body = bodyFor('anthropic', 'anthropic/claude-opus-4.7', { taskBudget: true }, 12345)
    assert.deepEqual(body.output_config, { task_budget: { type: 'tokens', total: 12345 } })
  })

  it('opus 5 + think=false + taskBudget: task_budget lands without an effort that would reject the disabled form', () => {
    const body = bodyFor('anthropic', 'anthropic/claude-opus-5', { taskBudget: true }, 2000)
    assert.deepEqual(body.thinking, { type: 'disabled' })
    assert.deepEqual(body.output_config, { task_budget: { type: 'tokens', total: 2000 } })
  })

  it('opus 4.7 + taskBudget + think+effort: merges task_budget alongside the adaptive-thinking effort field', () => {
    const body = bodyFor('anthropic', 'anthropic/claude-opus-4.7', { think: true, effort: 'high', taskBudget: true })
    assert.deepEqual(body.thinking, { type: 'adaptive' })
    assert.deepEqual(body.output_config, { effort: 'high', task_budget: { type: 'tokens', total: 1000 } })
  })

  it('taskBudget against an anthropic model off the beta throws', () => {
    assert.throws(
      () => bodyFor('anthropic', 'anthropic/claude-sonnet-4.6', { taskBudget: true }),
      { message: 'Model anthropic/claude-sonnet-4.6 does not support task_budget' },
    )
  })

  it('the beta header follows the route, not the provider', () => {
    // Headers are built per request, because a gateway authenticates an
    // Anthropic route the Messages way and everything else the Bearer way.
    // OpenRouter translates Anthropic onto chat-completions, so every route
    // it serves authenticates the same Bearer way and none takes the beta.
    for (const [provider, model] of [['openai', 'openai/gpt-5.5'], ['openrouter', 'openai/gpt-5.5'], ['openrouter', 'anthropic/claude-opus-5'], ['moonshot', 'moonshotai/kimi-k3']]) {
      setProvider(provider)
      const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer test-key' }
      assert.deepEqual(buildRequestHeaders({ taskBudget: true, model }), headers, `${provider} ${model}`)
    }
  })
})

describe('moonshot adapter — Kimi K3 on Moonshot direct', () => {
  const MODEL = 'moonshotai/kimi-k3'

  // Each row under its bare id, capped by `max_completion_tokens` alone, as
  // `max_tokens` is deprecated on Moonshot; the system prompt as a plain string
  // message, not a cache_control block array.
  for (const [model, wire, effort] of [
    [MODEL, 'kimi-k3', 'max'],
    ['moonshotai/kimi-k3.1-pro', 'kimi-k3.1-pro', 'low'],
    ['moonshotai/kimi-k3.2-flash', 'kimi-k3.2-flash', 'medium'], // a level K3 does not have
  ]) {
    it(`sends ${model} as ${wire}, its effort a flat reasoning_effort string, and nothing on think=false`, () => {
      // No off switch to send.
      const off = { model: wire, max_completion_tokens: 1000, messages: [{ role: 'system', content: 'sys' }, ...MESSAGES] }
      assert.deepEqual(bodyFor('moonshot', model), off)
      assert.deepEqual(bodyFor('moonshot', model, { think: true, effort }), { ...off, reasoning_effort: effort })
      assert.deepEqual(bodyFor('moonshot', model, { think: true }), { ...off, reasoning_effort: 'high' })
    })
  }

  it('tools take the nested chat-completions function shape', () => {
    assert.deepEqual(bodyFor('moonshot', MODEL, { think: true, tools: TOOLS }).tools, [{
      type: 'function',
      function: { name: 'fn', description: 'd', parameters: { type: 'object' } },
    }])
  })

  it('shares the chat-completions response side with openrouter', () => {
    setProvider('moonshot')
    const message = {
      role: 'assistant',
      content: 'text out',
      tool_calls: [{ id: 'c1', function: { name: 'read', arguments: '{"path":"a.js"}' } }],
    }
    const json = { choices: [{ message }] }
    assert.equal(extractResponseText(json), 'text out')
    assert.deepEqual(extractToolCalls(json), [{ id: 'c1', name: 'read', args: { path: 'a.js' } }])

    const thread = [...MESSAGES]
    appendToolResults(thread, json, extractToolCalls(json), ['result'])
    assert.deepEqual(thread, [...MESSAGES, message, { role: 'tool', tool_call_id: 'c1', content: 'result' }])
  })

  it('never marks a cache breakpoint: Moonshot caches server-side', () => {
    const body = bodyFor('moonshot', MODEL, { turn: 3, tools: TOOLS })
    assert.equal(body.cache_control, undefined)
    assert.equal(body.messages[0].content, 'sys')
  })
})

describe('usage of a request that compacted (anthropic)', () => {
  // The documented shape: the top-level counts are the reply's alone.
  const compacted = {
    type: 'message',
    content: [{ type: 'compaction', content: 'Summary' }, { type: 'text', text: 'next' }],
    usage: {
      input_tokens: 23_000, output_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
      iterations: [
        { type: 'compaction', input_tokens: 180_000, output_tokens: 3500 },
        { type: 'message', input_tokens: 23_000, output_tokens: 1000 },
      ],
    },
  }

  it('lists the compaction step ahead of the reply, the reply from the top-level counts', () => {
    assert.deepEqual(usageSteps(compacted), [
      { input: 180_000, output: 3500, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, cost: 0 },
      { input: 23_000, output: 1000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, cost: 0 },
    ])
  })

  it('bills both steps', () => {
    assert.deepEqual(normalizeOneUsage(compacted), { input: 203_000, output: 4500, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, cost: 0 })
  })

  it('counts the reply alone when the beta lists only its own step, as on every other request', () => {
    const plain = { ...compacted, usage: { ...compacted.usage, iterations: [compacted.usage.iterations[1]] } }
    assert.deepEqual(usageSteps(plain), [usageSteps(compacted)[1]])
    assert.deepEqual(normalizeOneUsage(plain), usageSteps(compacted)[1])
  })

  it('lists nothing for a response without usage', () => {
    assert.deepEqual(usageSteps({ type: 'error', error: { message: 'boom' } }), [])
    assert.equal(normalizeOneUsage({ type: 'error', error: { message: 'boom' } }), null)
  })
})

describe('normalizeOneUsage — cached tokens, as each format reports them', () => {
  // [what it does, the usage a response reports, the legs it fills]
  for (const [name, usage, legs] of [
    // Moonshot reports no cost, so these tokens get priced from the local table.
    ['chat completions: splits Moonshot cache hits out of prompt_tokens so they price at 0.1x',
      { prompt_tokens: 1_000_000, completion_tokens: 1000, cached_tokens: 200_000 },
      { input: 800_000, output: 1000, cacheRead: 200_000 }],
    ['chat completions: reads the OpenAI-compatible prompt_tokens_details spelling too',
      { prompt_tokens: 500, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 100 } },
      { input: 400, output: 10, cacheRead: 100 }],
    ['chat completions: reports all input as fresh when no cache hits are reported, and keeps a provider-supplied cost',
      { prompt_tokens: 500, completion_tokens: 10, cost: 0.42 },
      { input: 500, output: 10, cost: 0.42 }],
    // Neither field may exceed prompt_tokens, and input must not go negative.
    ['chat completions: caps cache reads at the prompt if a backend reports the two counts as disjoint',
      { prompt_tokens: 100, completion_tokens: 10, cached_tokens: 400 },
      { output: 10, cacheRead: 100 }],
    ['chat completions: carves OpenAI cache writes out of prompt_tokens too, into the 5m write leg',
      { prompt_tokens: 1000, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 200, cache_write_tokens: 300 } },
      { input: 500, output: 10, cacheRead: 200, cacheWrite5m: 300 }],
    ['chat completions: caps cache writes at what the reads left of the prompt',
      { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 60, cache_write_tokens: 400 } },
      { output: 10, cacheRead: 60, cacheWrite5m: 40 }],
    // Pre-fix this returned input: 2000 alongside cacheRead: 1920, billing
    // 2000 at full price plus another 1920 at 0.1x. OpenAI supplies no
    // `cost` field, so the inflated number was the one the user saw.
    ['OpenAI Responses: cached_tokens is a SUBSET of input_tokens, so it is not charged twice',
      { input_tokens: 2000, input_tokens_details: { cached_tokens: 1920 }, output_tokens: 100 },
      { input: 80, output: 100, cacheRead: 1920 }],
    ['OpenAI Responses: cache_write_tokens is a subset of input_tokens as well, so it leaves input too',
      { input_tokens: 2000, input_tokens_details: { cached_tokens: 500, cache_write_tokens: 1200 }, output_tokens: 100 },
      { input: 300, output: 100, cacheRead: 500, cacheWrite5m: 1200 }],
    ['OpenAI Responses: a zero write count, as every model before GPT-5.6 reports, leaves input whole',
      { input_tokens: 500, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, output_tokens: 10 },
      { input: 500, output: 10 }],
    ['OpenAI Responses: caps cache writes at what the reads left of input_tokens',
      { input_tokens: 1000, input_tokens_details: { cached_tokens: 800, cache_write_tokens: 500 }, output_tokens: 10 },
      { output: 10, cacheRead: 800, cacheWrite5m: 200 }],
    // Left whole — the buckets are already disjoint here.
    ['Anthropic: input_tokens EXCLUDES cache reads, so nothing is subtracted',
      { input_tokens: 80, cache_read_input_tokens: 1920, cache_creation_input_tokens: 300, output_tokens: 100 },
      { input: 80, output: 100, cacheRead: 1920, cacheWrite5m: 300 }],
    ['Anthropic: a zero cache-read count stays zero and never falls through to the OpenAI key',
      { input_tokens: 500, cache_read_input_tokens: 0, output_tokens: 10 },
      { input: 500, output: 10 }],
  ]) {
    it(name, () => {
      assert.deepEqual(normalizeOneUsage({ usage }), { ...emptyUsage(), ...legs })
    })
  }

  it('prices a Moonshot reply, its cache hits at 0.1x', () => {
    // 0.8 Mtok × $3 + 0.2 Mtok × $0.30 + 1k × $15/Mtok = 2.40 + 0.06 + 0.015.
    const usage = normalizeOneUsage({ usage: { prompt_tokens: 1_000_000, completion_tokens: 1000, cached_tokens: 200_000 } })
    assert.equal(calculateCost('moonshotai/kimi-k3', usage), 2.475)
  })
})

describe('normalizeOneUsage: a reply that reports its usage out of shape', () => {
  it('reads a usage that is no object as none given', () => {
    for (const usage of ['none', '', 1, 0, true, false, null, undefined]) {
      assert.deepEqual(usageSteps({ usage }), [], `${usage}`)
      assert.equal(normalizeOneUsage({ usage }), null, `${usage}`)
    }
  })

  // Each leg of each format, given as text: [what reports it, the usage, the legs it fills]
  for (const [name, usage, legs] of [
    ['chat completions',
      { prompt_tokens: '1000', completion_tokens: '10', prompt_tokens_details: { cached_tokens: '200', cache_write_tokens: '300' }, cost: '0.5' },
      { input: 500, output: 10, cacheRead: 200, cacheWrite5m: 300, cost: 0.5 }],
    ['Moonshot',
      { prompt_tokens: '1000', completion_tokens: '10', cached_tokens: '200' },
      { input: 800, output: 10, cacheRead: 200 }],
    ['OpenAI Responses',
      { input_tokens: '1000', output_tokens: '10', input_tokens_details: { cached_tokens: '200', cache_write_tokens: '300' } },
      { input: 500, output: 10, cacheRead: 200, cacheWrite5m: 300 }],
    ['Anthropic',
      { input_tokens: '80', output_tokens: '10', cache_read_input_tokens: '200', cache_creation_input_tokens: '300' },
      { input: 80, output: 10, cacheRead: 200, cacheWrite5m: 300 }],
    ['Anthropic, its cache writes by lifetime',
      { input_tokens: '80', output_tokens: '10', cache_read_input_tokens: '200', cache_creation: { ephemeral_5m_input_tokens: '300', ephemeral_1h_input_tokens: '400' } },
      { input: 80, output: 10, cacheRead: 200, cacheWrite5m: 300, cacheWrite1h: 400 }],
    ['Anthropic, a compaction ahead of the reply',
      { input_tokens: '80', output_tokens: '10', cache_read_input_tokens: '0', iterations: [{ type: 'compaction', input_tokens: '900', output_tokens: '30', cache_read_input_tokens: '5', cache_creation_input_tokens: '6' }] },
      { input: 980, output: 40, cacheRead: 5, cacheWrite5m: 6 }],
  ]) {
    it(`${name}: takes numeric strings as their numbers`, () => {
      assert.deepEqual(normalizeOneUsage({ usage }), { ...emptyUsage(), ...legs })
    })
  }

  it('takes a cost in exponent form, as a small one is written', () => {
    assert.equal(normalizeOneUsage({ usage: { prompt_tokens: 1, completion_tokens: 1, cost: String(0.000_000_5) } }).cost, 5e-7)
  })

  it('passes over what is no amount, in a count and a cost alike', () => {
    for (const value of ['', ' ', 'n/a', '0.5 USD', 'NaN', 'Infinity', '-1', -1, true, null, undefined, {}, [5]]) {
      const label = JSON.stringify(value)
      assert.deepEqual(normalizeOneUsage({ usage: { prompt_tokens: 7, completion_tokens: value, cost: value } }), { ...emptyUsage(), input: 7 }, label)
      assert.deepEqual(normalizeOneUsage({ usage: { prompt_tokens: value, completion_tokens: 7, cached_tokens: 5 } }), { ...emptyUsage(), output: 7 }, label)
      assert.deepEqual(normalizeOneUsage({ usage: { input_tokens: value, output_tokens: 7 } }), { ...emptyUsage(), output: 7 }, label)
    }
  })

  it('reads the other spelling of the cached tokens where the first is no amount', () => {
    const usage = { prompt_tokens: 500, completion_tokens: 10, cached_tokens: 'n/a', prompt_tokens_details: { cached_tokens: 100 } }
    assert.deepEqual(normalizeOneUsage({ usage }), { ...emptyUsage(), input: 400, output: 10, cacheRead: 100 })
  })
})

describe('OpenAI cache writes, priced', () => {
  // 250k of prompt, 200k of it written to the cache — under the 272K
  // long-context line, so these are base rates.
  const responses = { usage: { input_tokens: 250_000, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 200_000 }, output_tokens: 0 } }
  const chatCompletions = { usage: { prompt_tokens: 250_000, completion_tokens: 0, prompt_tokens_details: { cache_write_tokens: 200_000 } } }

  it('bills a gpt-5.6-sol write at the published $6.25 per Mtok — 1.25x its $5 input, not 1x', () => {
    // 50k fresh at $5 plus 200k written at $6.25.
    for (const data of [responses, chatCompletions]) {
      assert.equal(calculateCost('openai/gpt-5.6-sol', normalizeOneUsage(data)), 0.25 + 1.25)
    }
  })

  it('bills a write on a model before GPT-5.6 as ordinary input, which is all OpenAI charges there', () => {
    assert.equal(calculateCost('openai/gpt-5.5', normalizeOneUsage(responses)), 1.25) // 250k at $5
    assert.equal(calculateCost('openai/gpt-4o-mini', normalizeOneUsage(chatCompletions)), 0.0375) // 250k at $0.15
  })
})

describe('effort narrowing follows the model, not the provider', () => {
  it('narrows K3 on every route that can reach it, Moonshot direct or gateway', () => {
    for (const provider of ['moonshot', 'openrouter']) {
      // Rejected rather than rounded to a level it does take.
      for (const effort of ['medium', 'xhigh']) {
        assert.throws(
          () => bodyFor(provider, 'moonshotai/kimi-k3', { think: true, effort }),
          { message: `Effort "${effort}" is not supported by this model. Use: low, high, max` },
          `${provider} ${effort}`,
        )
      }
      // The levels it does take still go out.
      for (const effort of ['low', 'max']) assert.equal(bodyFor(provider, 'moonshotai/kimi-k3', { think: true, effort }).reasoning_effort, effort, provider)
    }
  })

  it('refuses manual, Anthropic\'s fixed-budget marker, in the wording every non-Anthropic adapter shares', () => {
    for (const [provider, model] of [['moonshot', 'moonshotai/kimi-k3'], ['openai', 'openai/gpt-5.5']]) {
      assert.throws(() => bodyFor(provider, model, { think: true, effort: 'manual' }), { message: 'Manual effort unsupported on non-Anthropic providers' }, provider)
    }
  })

  it('leaves models that take the CLI\'s full set alone', () => {
    assert.equal(bodyFor('openrouter', 'openai/gpt-5.5', { think: true, effort: 'medium' }).reasoning_effort, 'medium')
    assert.deepEqual(bodyFor('openai', 'openai/gpt-5.5', { think: true, effort: 'xhigh' }).reasoning, { effort: 'xhigh' })
  })
})

describe('gateway — Anthropic and OpenAI natively, everything else like openrouter', () => {
  // What is left on chat completions once Anthropic and OpenAI take their own
  // APIs: the namespaces no upstream of ours documents another shape for.
  const CHAT_ROUTES = ['qwen/qwen3-coder:free', 'moonshotai/kimi-k3']
  const CLAUDE = 'anthropic/claude-opus-5'
  const ASTRA = 'openai/gpt-6-astra'

  // providers.js reads its URLs once, when the module is evaluated, so these
  // tests share an instance of their own. OPENROUTER_API_URL is cleared too: the
  // assertions below name openrouter's default origin, and a developer running
  // a gateway may well have it set.
  let gw
  let restore
  before(async () => {
    restore = setEnv({ AI_GATEWAY_API_URL: 'https://gw.example', AI_GATEWAY_API_KEY: 'k', OPENROUTER_API_URL: undefined })
    gw = await import('../src/providers.js?gateway')
  })
  after(() => restore())
  beforeEach(() => gw.setProvider('gateway'))

  const gatewayBody = (model, opts, maxTokens = 1000) => gw.buildRequestBody(model, maxTokens, 'sys', MESSAGES, opts)

  it('sends an Anthropic model to /v1/messages, in the Messages format', () => {
    // Serving anthropic/* over chat-completions is a translation layer, and
    // Cloudflare AI Gateway and LiteLLM both expose Anthropic natively only.
    assert.equal(gw.buildRequestUrl(CLAUDE), 'https://gw.example/v1/messages')
    assert.deepEqual(gatewayBody(CLAUDE, { turn: 1 }), {
      // The id stays namespaced: on a gateway it is the routing key the
      // operator configured, not a name the upstream API resolves. The direct
      // adapter is the one that strips it (see toAnthropicModel).
      model: CLAUDE,
      max_tokens: 1000,
      system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral', ttl: '1h' } }],
      messages: MESSAGES,
      cache_control: { type: 'ephemeral' },
      thinking: { type: 'disabled' },
    })
    // Both auth schemes: a pass-through forwards x-api-key to Anthropic,
    // while LiteLLM/Portkey-style proxies check their own key on Bearer.
    assert.deepEqual(gw.buildRequestHeaders({ model: CLAUDE }), {
      'Content-Type': 'application/json',
      Authorization: 'Bearer k',
      'x-api-key': 'k',
      'anthropic-version': '2023-06-01',
    })
  })

  it('carries task_budget and its beta header on the native route only', () => {
    // This route is the first non-anthropic provider the beta can reach, and
    // the body field and the header have to travel together or the API rejects
    // the request — which is why the beta id lives in one place.
    assert.deepEqual(gatewayBody(CLAUDE, { taskBudget: true }).output_config, { task_budget: { type: 'tokens', total: 1000 } })
    assert.equal(gw.buildRequestHeaders({ model: CLAUDE, taskBudget: true })['anthropic-beta'], 'task-budgets-2026-03-13')
    // No other route gets either half.
    assert.equal(gw.buildRequestHeaders({ model: 'openai/gpt-5.5', taskBudget: true })['anthropic-beta'], undefined)
  })

  it('carries compaction and its beta header on the Messages route, beside the task budget\'s', () => {
    const body = gatewayBody(CLAUDE, { tools: TOOLS }, 128_000)
    assert.deepEqual(body.context_management, { edits: [{ type: 'compact_20260112', trigger: { type: 'input_tokens', value: 872_000 } }] })
    assert.equal(gw.buildRequestHeaders({ model: CLAUDE, body })['anthropic-beta'], 'compact-2026-01-12')
    assert.equal(gw.buildRequestHeaders({ model: CLAUDE, body, taskBudget: true })['anthropic-beta'], 'task-budgets-2026-03-13,compact-2026-01-12')
    // A Responses body has its own `context_management`, and no beta header goes with it.
    const responses = gatewayBody(ASTRA, { tools: TOOLS }, 128_000)
    assert.deepEqual(responses.context_management, [{ type: 'compaction', compact_threshold: 794_000 }])
    assert.equal(gw.buildRequestHeaders({ model: ASTRA, body: responses })['anthropic-beta'], undefined)
    // The chat routes have none.
    for (const model of CHAT_ROUTES) {
      assert.equal('context_management' in gatewayBody(model, { tools: TOOLS }), false, model)
    }
  })

  it('never throws when a caller builds headers or a url without a model', () => {
    // buildRequestHeaders is public and its model is optional; a caller that
    // omits it should fall to the chat route, not crash the run.
    assert.equal(gw.buildRequestHeaders({ taskBudget: true }).Authorization, 'Bearer k')
    assert.equal(gw.buildRequestHeaders().Authorization, 'Bearer k')
    assert.equal(gw.buildRequestUrl(undefined), 'https://gw.example/v1/chat/completions')
  })

  it('stamps the wire route so a partial cannot resume into another shape', () => {
    // One provider name covers three formats here, so the name alone cannot
    // tell a chat-completions partial apart from a Messages or Responses one.
    assert.equal(gw.providerStamp(CLAUDE), 'gateway:messages')
    assert.equal(gw.providerStamp('openai/gpt-5.5'), 'gateway:responses')
    assert.equal(gw.providerStamp('moonshotai/kimi-k3'), 'gateway:chat')
    // A single-format provider stays its bare name.
    gw.setProvider('openrouter')
    assert.equal(gw.providerStamp(CLAUDE), 'openrouter')
  })

  it('parses each format\'s reply on the one provider', () => {
    // The formats are self-identifying, so the response side dispatches on the
    // reply rather than on a model threaded back through it.
    for (const [format, text, call] of [
      ['messages',
        { content: [{ type: 'text', text: 'hello' }] },
        { content: [{ type: 'tool_use', id: 'c1', name: 'fn', input: { a: 1 } }] }],
      ['responses',
        { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'hello' }] }] },
        { output: [{ type: 'function_call', call_id: 'c1', name: 'fn', arguments: '{"a":1}' }] }],
      ['chat',
        { choices: [{ message: { content: 'hello' } }] },
        { choices: [{ message: { tool_calls: [{ id: 'c1', function: { name: 'fn', arguments: '{"a":1}' } }] } }] }],
    ]) {
      assert.equal(gw.extractResponseText(text), 'hello', format)
      assert.deepEqual(gw.extractToolCalls(call), [{ id: 'c1', name: 'fn', args: { a: 1 } }], format)
    }
    assert.equal(gw.checkResponse({ type: 'error', error: { message: 'nope' } }), 'API error: nope')
    assert.equal(gw.checkResponse({ error: { message: 'nope' } }), 'API error: nope')
    assert.equal(gw.checkResponse({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }), 'Response truncated: hit max_output_tokens limit')
  })

  it('is identical to openrouter on every route openrouter does not translate', () => {
    const snapshot = (provider) => {
      gw.setProvider(provider)
      return CHAT_ROUTES.map((model) => JSON.stringify([
        gatewayBody(model, { turn: 1, think: true }),
        gw.buildInitialUserMessage(model, ['PRE', 'SUF']),
        gw.buildRequestUrl(model).replace('https://gw.example', '').replace('https://openrouter.ai/api', ''),
      ]))
    }
    assert.deepEqual(snapshot('gateway'), snapshot('openrouter'))
  })

  // Chat completions caps reasoning_effort below `max` and has no
  // reasoning.mode at all, so routing an openai/ model through it silently
  // costs capabilities the model has.
  it('routes openai natively to /v1/responses, with the effort ladder intact', () => {
    assert.equal(gw.buildRequestUrl(ASTRA), 'https://gw.example/v1/responses')
    const responses = {
      // The id stays namespaced: on a gateway it is the operator's routing
      // key, exactly as on the Messages route.
      model: ASTRA,
      instructions: 'sys',
      input: MESSAGES,
      max_output_tokens: 1000,
      // Stateless on the gateway route too, and so replayable only with the
      // reasoning carried in the item.
      store: false,
      include: ['reasoning.encrypted_content'],
    }
    assert.deepEqual(gatewayBody(ASTRA, { think: true, effort: 'max' }), { ...responses, reasoning: { effort: 'max' } })
    // The pro row normalizes to the base model plus the mode. The `-pro`
    // id is OpenRouter's way of asking for a mode on chat completions,
    // which has no field for one; Responses does, so sending the slug here
    // would name a model this API has never heard of.
    assert.deepEqual(gatewayBody('openai/gpt-6-astra-pro', { think: true, effort: 'max' }), { ...responses, reasoning: { effort: 'max', mode: 'pro' } })
    assert.equal('include' in gatewayBody('openai/gpt-4o-mini'), false)
  })

  it('turns thinking off on the Responses and Messages routes, in each API\'s own form', () => {
    assert.deepEqual(gatewayBody('openai/gpt-6-sol').reasoning, { effort: 'none' })
    assert.deepEqual(gatewayBody(CLAUDE).thinking, { type: 'disabled' })
    assert.deepEqual(gatewayBody('anthropic/claude-sonnet-5.5').thinking, { type: 'between_tools' })
  })

  it('sends no off switch on the chat route, where only OpenRouter has one', () => {
    assert.deepEqual(gatewayBody('deepseek/deepseek-v4.1-flash'), {
      model: 'deepseek/deepseek-v4.1-flash',
      max_completion_tokens: 1000,
      messages: [{ role: 'system', content: 'sys' }, ...MESSAGES],
    })
  })

  it('leaves openrouter translating Anthropic, which has no /v1/messages', () => {
    // OpenRouter normalizes every model onto chat-completions and exposes no
    // Messages endpoint, so routing natively there would 404 every request.
    gw.setProvider('openrouter')
    assert.equal(gw.buildRequestUrl(CLAUDE), 'https://openrouter.ai/api/v1/chat/completions')
    const body = gatewayBody(CLAUDE, { turn: 1 })
    assert.equal(body.max_completion_tokens, 1000)
    assert.equal(body.system, undefined)
  })
})

describe('ollama adapter — local builds, addressed by tag', () => {
  it('selects with no key, and sends no Authorization header', () => {
    setProvider('ollama')
    assert.deepEqual(buildRequestHeaders({ model: 'google/gemma-4-26b-a4b-it' }), { 'Content-Type': 'application/json' })
  })

  it('sends a Bearer only when one is configured, for an Ollama behind a proxy', (t) => {
    t.after(setEnv({ OLLAMA_API_KEY: 'proxy-token' }))
    setProvider('ollama')
    assert.equal(buildRequestHeaders({ model: 'google/gemma-4-31b-it' }).Authorization, 'Bearer proxy-token')
  })

  it('puts the local tag on the wire, not the registry id', () => {
    // The whole point of the mapping: the id names the model, the tag names
    // the build, and only the server needs the second.
    for (const [model, tag] of [
      ['google/gemma-4-26b-a4b-it', 'gemma4:26b-a4b-it-bf16'],
      ['google/gemma-4-26b-a4b-it-mtp-q4_k_m', 'gemma4:26b-a4b-it-mtp-q4_K_M'],
      ['google/gemma-4-31b-it', 'gemma4:31b-it-bf16'],
    ]) assert.equal(bodyFor('ollama', model).model, tag)
  })

  it('keeps the rest of the chat-completions body it shares with openrouter, the system message plain', () => {
    // readsExplicitBreakpoint keys on the `qwen/` namespace, which the local
    // builds share with the hosted rows — so the shared chat-completions
    // shape would post Anthropic's cache_control blocks to a server that has
    // no prompt cache and does not know the dialect.
    for (const [model, tag] of [['google/gemma-4-31b-it', 'gemma4:31b-it-bf16'], ['qwen/qwen3.6-27b-q4_k_m', 'qwen3.6:27b-q4_K_M']]) {
      assert.deepEqual(bodyFor('ollama', model, { think: true }), {
        model: tag,
        max_completion_tokens: 1000,
        messages: [{ role: 'system', content: 'sys' }, ...MESSAGES],
        reasoning_effort: 'high',
      })
    }
  })

  it('refuses a model it has no local build for, naming the ones it has', () => {
    // Rather than posting a registry id no Ollama server has ever heard of
    // and reporting whatever 404 comes back.
    assert.throws(
      () => bodyFor('ollama', 'anthropic/claude-opus-5'),
      /no local build for anthropic\/claude-opus-5\. Use one of: .*google\/gemma-4-12b-it/u,
    )
  })

  it('charges nothing, including for the rows that are sold hosted', () => {
    const million = { ...emptyUsage(), input: 1_000_000, output: 1_000_000 }
    // The table prices the first and not the second, a build nobody sells.
    for (const [model, hosted] of [['google/gemma-4-26b-a4b-it', 0.15 + 0.6], ['google/gemma-4-31b-it-q8_0', null]]) {
      // The weights never left the machine, so the hosted rate is the wrong
      // answer however the table prices it, and an unpriced build reads as
      // nothing rather than unknown.
      setProvider('ollama')
      assert.equal(turnCost(model, million), 0, model)
      // Unknown stays unknown off a local provider — not silently free.
      setProvider('openrouter')
      assert.equal(turnCost(model, million), hosted, model)
    }
  })

  it('defaults to a local server, and follows OLLAMA_API_URL elsewhere', (t) => {
    setProvider('ollama')
    assert.equal(buildRequestUrl('google/gemma-4-31b-it'), 'http://127.0.0.1:11434/v1/chat/completions')
    // Resolved per request, so the turn and the tag probe agree. The other
    // adapters read their origin once, at module load. This one cannot:
    // src/ollama.js reads OLLAMA_API_URL when it probes, so a URL frozen at
    // import would have the probe asking one server what it has and the turn
    // posting the answer to another.
    t.after(setEnv({ OLLAMA_API_URL: 'http://box.local:11434' }))
    assert.equal(buildRequestUrl('google/gemma-4-31b-it'), 'http://box.local:11434/v1/chat/completions')
  })
})

describe('base URL overrides — pointing an adapter at a gateway', () => {
  // The URL `provider` posts to under `vars`. They are read when the module is
  // evaluated, so each call imports an instance of its own.
  async function urlFor(provider, vars) {
    const restore = setEnv(vars)
    try {
      const mod = await import(`../src/providers.js?${crypto.randomUUID()}`)
      mod.setProvider(provider)
      return mod.getProvider().url
    } finally {
      restore()
    }
  }

  // Each variable holds everything before `/v1`, so one gateway origin serves
  // every adapter, which keeps the endpoint path it needs.
  for (const [provider, vars, url] of [
    ['openai', { OPENAI_API_URL: undefined }, 'https://api.openai.com/v1/responses'],
    ['openai', { OPENAI_API_URL: 'http://localhost:4000' }, 'http://localhost:4000/v1/responses'],
    ['openrouter', { OPENROUTER_API_URL: undefined }, 'https://openrouter.ai/api/v1/chat/completions'],
    ['openrouter', { OPENROUTER_API_URL: 'http://localhost:4000' }, 'http://localhost:4000/v1/chat/completions'],
    ['gateway', { AI_GATEWAY_API_KEY: 'k', AI_GATEWAY_API_URL: 'http://localhost:4000' }, 'http://localhost:4000/v1/chat/completions'],
    // These have no override.
    ['anthropic', {}, 'https://api.anthropic.com/v1/messages'],
    ['moonshot', {}, 'https://api.moonshot.ai/v1/chat/completions'],
  ]) {
    it(`${provider}: posts to ${url}`, async () => {
      assert.equal(await urlFor(provider, vars), url)
    })
  }

  it('gateway: refuses by name when no origin is configured', async () => {
    // It has no default to fall back on, so an unset origin must fail at
    // setProvider rather than posting to "undefined/v1/chat/completions".
    await assert.rejects(
      () => urlFor('gateway', { AI_GATEWAY_API_KEY: 'k', AI_GATEWAY_API_URL: undefined }),
      { message: 'Missing API URL for gateway. Set AI_GATEWAY_API_URL.' },
    )
  })
})
