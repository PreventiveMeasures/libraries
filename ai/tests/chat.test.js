import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { ask, isResumableHistory, normalizeUsage } from '../src/chat.js'
import { calculateCost } from '../src/models.js'

describe('isResumableHistory', () => {
  const TURN = { request: {}, response: { content: [] }, messages: [{ role: 'user', content: 'hi' }], toolCalls: [], results: [] }
  const CALL = { id: 't1', name: 'terminal', args: { command: 'ls' } }

  for (const [name, history, provider] of [
    // A run that finished cleanly but lost the .md write would land here: the
    // partial has the final turn cached, no tool calls. Resume is supposed to
    // short-circuit on this shape.
    ['a response and messages on every entry, the last without tool calls', [TURN, TURN]],
    ['a tail entry with a result per tool call', [{ ...TURN, toolCalls: [CALL], results: ['{}'] }]],
    ['entries the asked-for provider stamped', [{ ...TURN, provider: 'anthropic' }], 'anthropic'],
  ]) {
    it(`accepts ${name}`, () => {
      assert.equal(isResumableHistory(history, { provider }), true)
    })
  }

  for (const [name, history, provider] of [
    ['an empty history', []],
    ['null', null],
    ['an object', {}],
    ['a string', 'history'],
    ['an entry without a response', [TURN, { ...TURN, response: undefined }]],
    ['an entry whose messages are no array', [TURN, { ...TURN, messages: 'not-an-array' }]],
    // Legacy or corrupted partials.
    ['a null entry', [null]],
    ['a missing entry after a good one', [TURN, undefined]],
    ['an entry that is no object', [42]],
    // Original chat persisted this shape on a malformed-args tool call before
    // bailing. Replaying it would feed an appendToolResults with results=[],
    // producing tool_results with undefined content — better to clear the
    // partial and start over.
    ['a tail entry with tool calls but no results (errored mid-run)', [{ ...TURN, toolCalls: [CALL] }]],
    // chat stamps `error` on entries persisted because of a checkResponse
    // failure or a malformed tool-args turn. Without this guard, resume would
    // either re-surface the same failure or (for the toolCalls=[]
    // short-circuit) silently return empty text and mask the error.
    ['a tail entry flagged with `error` (provider failure / truncation)', [{ ...TURN, error: 'API error: rate limited' }]],
    // Cross-provider replay would feed adapter-shaped `messages` to a
    // mismatched provider (e.g. Anthropic tool_use blocks fed to an OpenAI
    // request).
    ['entries another provider stamped', [{ ...TURN, provider: 'anthropic' }], 'openrouter'],
    // Partials older than the stamp; safer to clear and re-run than to risk
    // shape mismatch.
    ['entries with no provider stamp when one is required', [TURN], 'anthropic'],
  ]) {
    it(`rejects ${name}`, () => {
      assert.equal(isResumableHistory(history, { provider }), false)
    })
  }

  it('goes by shape alone when no provider is asked for', () => {
    assert.equal(isResumableHistory([TURN]), true)
  })
})

describe('ask: options that no longer exist', () => {
  it('refuses userContentSuffix rather than silently dropping the tail', async () => {
    await assert.rejects(
      () => ask({ model: 'anthropic/claude-opus-4.5', maxTokens: 10, systemPrompt: 's', userContent: 'u', userContentSuffix: 'tail' }),
      /userContentSuffix is gone/u,
    )
  })
})

describe('normalizeUsage: pricing a stored history', () => {
  // Two OpenAI Responses turns, each 200k of prompt: under gpt-5.5's 272K
  // line on its own, past it added together.
  const MODEL = 'openai/gpt-5.5'
  const turn = (inputTokens) => ({ response: { usage: { input_tokens: inputTokens, output_tokens: 1000 } } })
  const history = [turn(200_000), turn(200_000)]

  it('prices each turn on its own prompt, so two short requests are not billed as one long one', () => {
    const usage = normalizeUsage(history, MODEL)
    assert.equal(usage.input, 400_000)
    const oneTurn = calculateCost(MODEL, normalizeUsage(history[0].response))
    assert.equal(usage.cost, oneTurn + oneTurn)
    // What pricing the sum would have charged: every token at the tier.
    assert.ok(calculateCost(MODEL, usage) > usage.cost * 1.9)
  })

  it('bills a turn that is past the line at the tier, next to one that is not', () => {
    const usage = normalizeUsage([turn(200_000), turn(300_000)], MODEL)
    const short = (200_000 * 5 + 1000 * 30) / 1_000_000
    const long = (300_000 * 5 * 2 + 1000 * 30 * 1.5) / 1_000_000
    assert.equal(usage.cost.toFixed(6), (short + long).toFixed(6))
  })

  it('keeps a cost the provider reported over the price table', () => {
    const reported = { response: { usage: { prompt_tokens: 200_000, completion_tokens: 1000, cost: 0.42 } } }
    assert.equal(normalizeUsage([reported], MODEL).cost, 0.42)
  })

  it('leaves an unpriced model, and a call without the model, at zero for the caller to look up', () => {
    assert.equal(normalizeUsage(history, 'made/up-model').cost, 0)
    assert.equal(normalizeUsage(history).cost, 0)
    assert.equal(normalizeUsage(history[0].response).cost, 0)
  })

  it('prices a single stored response too', () => {
    assert.equal(normalizeUsage(history[0].response, MODEL).cost, calculateCost(MODEL, normalizeUsage(history[0].response)))
  })
})
