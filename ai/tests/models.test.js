import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import * as ai from '../index.js'

import { DEFAULT_MODEL, EFFORT_LEVELS, KNOWN_MODELS, TASK_BUDGET_MODELS, TASK_BUDGET_MODES, calculateCost, canAdaptive, canDisableThink, canEffort, canTaskBudget, canThink, compactThresholdFor, effortsFor, emptyUsage, getMaxTokens, isRecognizedModel, needsBetweenToolsNoThink, needsExplicitNoThink, normalizeThinkEffort, ollamaModels, ollamaTagFor, readsCacheBreakpoint, reasoningModeFor, resolveModel, resolveThinkEffort, supportedModels, unknownModelMessage, validateModel, wireModelFor } from '../src/models.js'

// What the named usage legs cost per Mtok at a model's BASE rate. A
// million-token prompt is past the 272K long-context line on every OpenAI
// row that has one, so the rate is read off a quarter-million tokens a leg
// and scaled up — by a power of two, which keeps it bit-exact against the
// published figure. Keep the prompt legs named together under the line.
function baseRate(model, ...legs) {
  const usage = emptyUsage()
  for (const leg of legs) usage[leg] = 250_000
  return calculateCost(model, usage) * 4
}

describe('canThink / canEffort', () => {
  it('canThink: false on a model without a thinking capability', () => {
    assert.equal(canThink('openai/gpt-4o-mini'), false)
  })

  it('canThink: true on a row that does not say otherwise', () => {
    assert.equal(canThink('anthropic/claude-sonnet-4.5'), true)
  })

  it('canThink: false on an id the registry does not carry', () => {
    assert.equal(canThink('nobody/nothing'), false)
    assert.equal(canThink(undefined), false)
  })

  it('canThink: true on an adaptive-thinking model', () => {
    assert.equal(canThink('anthropic/claude-opus-4.7'), true)
    assert.equal(canThink('anthropic/claude-fable-5'), true)
  })

  it('canEffort: false for non-adaptive Anthropic — that branch takes a fixed budget_tokens', () => {
    assert.equal(canEffort('anthropic/claude-sonnet-4.5'), false)
  })

  it('canEffort: true for adaptive Anthropic', () => {
    assert.equal(canEffort('anthropic/claude-opus-4.7'), true)
    assert.equal(canEffort('anthropic/claude-fable-5'), true)
  })

  it('canEffort: true for non-Anthropic thinking models (OpenAI, Google, …)', () => {
    assert.equal(canEffort('openai/gpt-5.5'), true)
  })

  it('canEffort: false on any model without a thinking capability', () => {
    assert.equal(canEffort('openai/gpt-4o-mini'), false)
  })
})

describe('canEffort on the package entry', () => {
  it('is re-exported from index.js, the one door into the layer', () => {
    assert.equal(ai.canEffort, canEffort)
  })

  it('answers for an id of any type, as the `unknown` in its declared type says', () => {
    assert.equal(ai.canEffort(undefined), false)
    assert.equal(ai.canEffort(123), false)
  })
})

describe('getMaxTokens', () => {
  it('is the cap Anthropic and OpenAI publish: 64K and 128K there are thousands, not powers of two', () => {
    // Anthropic refuses a request over it, even by one token: "max_tokens: 64001 > 64000", a 400.
    for (const model of ['anthropic/claude-opus-4.5', 'anthropic/claude-sonnet-4.5', 'anthropic/claude-haiku-4.5']) assert.equal(getMaxTokens(model), 64_000, model)
    for (const model of ['gpt-5.5', 'gpt-5.5-pro', 'gpt-5.4', 'gpt-5.4-pro', 'gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-5.3-codex']) assert.equal(getMaxTokens(`openai/${model}`), 128_000, model)
  })
})

describe('normalizeThinkEffort', () => {
  it('think=false on any model: no think, no effort', () => {
    assert.deepEqual(normalizeThinkEffort('anthropic/claude-opus-4.7', false), { useThink: false, useEffort: undefined })
    assert.deepEqual(normalizeThinkEffort('openai/gpt-5.5', false, 'high'), { useThink: false, useEffort: undefined })
  })

  it('think=true on a non-thinking model: silently downgrades to think=false', () => {
    // Callers like ai.js layer their own assertion on top
    // (`useThink !== Boolean(think) ? throw`); this helper just resolves
    // the values that will actually hit the wire.
    assert.deepEqual(normalizeThinkEffort('openai/gpt-4o-mini', true), { useThink: false, useEffort: undefined })
  })

  it('think=true on non-adaptive Anthropic: think=true, effort=undefined (no effort knob)', () => {
    assert.deepEqual(normalizeThinkEffort('anthropic/claude-sonnet-4.5', true, 'high'), { useThink: true, useEffort: undefined })
  })

  it('think=true on adaptive Anthropic: think=true, effort defaults to "high"', () => {
    assert.deepEqual(normalizeThinkEffort('anthropic/claude-opus-4.7', true), { useThink: true, useEffort: 'high' })
  })

  it('think=true on adaptive Anthropic with explicit effort: passthrough', () => {
    assert.deepEqual(normalizeThinkEffort('anthropic/claude-opus-4.7', true, 'low'), { useThink: true, useEffort: 'low' })
  })

  it('think=true with an effort the model does not take: the default, not a level ask() would throw on', () => {
    for (const [model, effort] of [['moonshotai/kimi-k3', 'medium'], ['anthropic/claude-opus-4.6', 'xhigh'], ['openai/gpt-5.5-pro', 'low'], ['anthropic/claude-opus-4.7', 'manual']]) {
      assert.deepEqual(normalizeThinkEffort(model, true, effort), { useThink: true, useEffort: 'high' }, model)
    }
    // Whatever it gives is on the ladder.
    for (const model of KNOWN_MODELS.filter(canEffort)) {
      for (const effort of [undefined, ...EFFORT_LEVELS]) assert.ok(effortsFor(model).includes(normalizeThinkEffort(model, true, effort).useEffort), `${model} ${effort}`)
    }
  })

  it('think=true on a non-Anthropic thinking model: think=true, effort defaults to "high"', () => {
    assert.deepEqual(normalizeThinkEffort('openai/gpt-5.5', true), { useThink: true, useEffort: 'high' })
  })

  it('truthy non-boolean `think` is coerced to true', () => {
    // CLI flags arrive as booleans, but be defensive.
    assert.deepEqual(normalizeThinkEffort('openai/gpt-5.5', 1), { useThink: true, useEffort: 'high' })
    assert.deepEqual(normalizeThinkEffort('openai/gpt-5.5', 'yes'), { useThink: true, useEffort: 'high' })
  })

  it('falsy `think` (undefined / null / 0) is treated as false', () => {
    assert.deepEqual(normalizeThinkEffort('openai/gpt-5.5'), { useThink: false, useEffort: undefined })
    assert.deepEqual(normalizeThinkEffort('openai/gpt-5.5', null), { useThink: false, useEffort: undefined })
    assert.deepEqual(normalizeThinkEffort('openai/gpt-5.5', 0), { useThink: false, useEffort: undefined })
  })
})

describe('isRecognizedModel', () => {
  it('true for every row the price table carries', () => {
    for (const model of KNOWN_MODELS) assert.equal(isRecognizedModel(model), true, model)
  })

  it('resolves aliases first, so a bare alias is recognized too', () => {
    // Neither alias is a row of its own, so an unresolved lookup would miss.
    assert.equal(KNOWN_MODELS.includes('kimi-k3'), false)
    assert.equal(isRecognizedModel('kimi-k3'), true)
    assert.equal(isRecognizedModel('openai/gpt-5.6'), true)
  })

  it('false for an id the registry does not carry, junk included', () => {
    assert.equal(isRecognizedModel('foo/bar'), false)
    // A near-miss on a real id — the case the explicit message exists for.
    assert.equal(isRecognizedModel('anthropic/claude-opus5'), false)
    assert.equal(isRecognizedModel(undefined), false)
    assert.equal(isRecognizedModel(123), false)
  })

  it('recognizes a blocked id, leaving validateModel to turn it away by name', () => {
    // Wider than KNOWN_MODELS here: a blocked id has no row, but it is not a
    // typo, and reporting it as unrecognized would bury the message that
    // actually helps.
    assert.equal(KNOWN_MODELS.includes('anthropic/claude-opus-4'), false)
    assert.equal(isRecognizedModel('anthropic/claude-opus-4'), true)
    assert.throws(() => validateModel('anthropic/claude-opus-4'), /is not supported\. Use claude-opus-4\.5 or newer/u)
  })
})

describe('resolveThinkEffort', () => {
  it('returns what normalizeThinkEffort resolved when the model can honour it', () => {
    for (const args of [['anthropic/claude-opus-4.7', true, 'low'], ['openai/gpt-5.5', true, undefined], ['openai/gpt-4o-mini', false, undefined]]) {
      assert.deepEqual(resolveThinkEffort(...args), normalizeThinkEffort(...args), args.join(' '))
    }
  })

  it('names the model as unknown when there is no row for it', () => {
    // An id with no row drops think and effort exactly as a registered
    // non-reasoning model does, so without this branch a typo comes back
    // as a sentence about the model's capabilities.
    assert.throws(() => resolveThinkEffort('foo/bar', false, 'high'), /^Error: Unknown model foo\/bar — .* --effort cannot be applied/u)
    assert.throws(() => resolveThinkEffort('foo/bar', true), /^Error: Unknown model foo\/bar — .* --think cannot be applied/u)
  })

  it('keeps the capability wording for a model that is known but cannot do it', () => {
    // gpt-4o-mini has a row and no thinking; sonnet-4.5 thinks on a fixed
    // budget and has no effort knob. Neither is an unknown-model case.
    assert.throws(() => resolveThinkEffort('openai/gpt-4o-mini', true), /^Error: --think is not supported by model$/u)
    assert.throws(() => resolveThinkEffort('openai/gpt-4o-mini', false, 'high'), /^Error: --effort is not supported by model or --think is not enabled$/u)
    assert.throws(() => resolveThinkEffort('anthropic/claude-sonnet-4.5', true, 'high'), /^Error: --effort is not supported by model or --think is not enabled$/u)
  })

  it('refuses an effort the model does not take, naming the ones it does', () => {
    assert.throws(() => resolveThinkEffort('anthropic/claude-opus-4.7', true, 'manual'), /^Error: --effort manual is not supported by model\. Use: low, medium, high, xhigh, max$/u)
    assert.throws(() => resolveThinkEffort('anthropic/claude-opus-4.6', true, 'xhigh'), /^Error: --effort xhigh is not supported by model\./u)
    assert.throws(() => resolveThinkEffort('openai/gpt-5.5-pro', true, 'low'), /^Error: --effort low is not supported by model\./u)
    assert.deepEqual(resolveThinkEffort('anthropic/claude-opus-4.6', true, 'manual'), { useThink: true, useEffort: 'manual' })
  })

  it('lets an unknown model through when nothing was asked of it', () => {
    // Unregistered ids still route through OpenRouter / a gateway; only a
    // think or effort request they cannot carry is an error.
    assert.deepEqual(resolveThinkEffort('foo/bar', false), { useThink: false, useEffort: undefined })
    assert.deepEqual(resolveThinkEffort('foo/bar'), { useThink: false, useEffort: undefined })
  })

  it('names the flag that was refused, and where the id would be added', () => {
    assert.match(unknownModelMessage('foo/bar', '--effort high'), /Unknown model foo\/bar/u)
    assert.match(unknownModelMessage('foo/bar', '--effort high'), /--effort high cannot be applied/u)
    assert.match(unknownModelMessage('foo/bar', '--effort high'), /model table in `ai\/src\/model-table\.js`/u)
  })
})

describe('canTaskBudget', () => {
  it('true for the models on the task-budgets-2026-03-13 beta', () => {
    assert.equal(canTaskBudget('anthropic/claude-fable-5.2'), true)
    assert.equal(canTaskBudget('anthropic/claude-fable-5.1'), true)
    assert.equal(canTaskBudget('anthropic/claude-mythos-5.2'), true)
    assert.equal(canTaskBudget('anthropic/claude-mythos-5.1'), true)
    assert.equal(canTaskBudget('anthropic/claude-mythos-5'), true)
    assert.equal(canTaskBudget('anthropic/claude-sonnet-5.5'), true)
    assert.equal(canTaskBudget('anthropic/claude-haiku-5.5'), true)
    assert.equal(canTaskBudget('anthropic/claude-fable-5'), true)
    assert.equal(canTaskBudget('anthropic/claude-opus-5'), true)
    assert.equal(canTaskBudget('anthropic/claude-opus-4.7'), true)
    assert.equal(canTaskBudget('anthropic/claude-opus-4.8'), true)
  })

  it('false for every other Anthropic model', () => {
    // Sonnet 5 sits between Sonnet 5.5 and Opus 4.7, both on the beta, but
    // the task-budgets page lists it as not supported.
    assert.equal(canTaskBudget('anthropic/claude-sonnet-5'), false)
    assert.equal(canTaskBudget('anthropic/claude-opus-4.6'), false)
    assert.equal(canTaskBudget('anthropic/claude-opus-4.5'), false)
    assert.equal(canTaskBudget('anthropic/claude-sonnet-4.6'), false)
    assert.equal(canTaskBudget('anthropic/claude-haiku-4.5'), false)
  })

  it('false for non-Anthropic models', () => {
    assert.equal(canTaskBudget('openai/gpt-5.5'), false)
    assert.equal(canTaskBudget('google/gemini-3.1-pro-preview'), false)
  })

  it('false for an unknown model id', () => {
    assert.equal(canTaskBudget('made/up-model'), false)
  })
})

describe('TASK_BUDGET_MODES', () => {
  it('exposes the three CLI-accepted values', () => {
    assert.deepEqual(TASK_BUDGET_MODES, ['never', 'always', 'error'])
  })
})

describe('claude opus 5', () => {
  const OPUS5 = 'anthropic/claude-opus-5'

  it('registers a 128,000 max_tokens', () => {
    assert.equal(getMaxTokens(OPUS5), 128_000)
  })

  it('prices at the published $5 / $25 per Mtok', () => {
    const usage = { ...emptyUsage(), input: 1_000_000, output: 1_000_000 }
    assert.equal(calculateCost(OPUS5, usage), 5 + 25)
  })

  it('is adaptive-thinking capable and reads an effort knob', () => {
    assert.equal(canThink(OPUS5), true)
    assert.equal(canAdaptive(OPUS5), true)
    assert.equal(canEffort(OPUS5), true)
    assert.deepEqual(normalizeThinkEffort(OPUS5, true), { useThink: true, useEffort: 'high' })
    assert.deepEqual(normalizeThinkEffort(OPUS5, true, 'max'), { useThink: true, useEffort: 'max' })
  })

  it('think=false still resolves to no thinking (the wire-level opt-out lives in the adapter)', () => {
    assert.deepEqual(normalizeThinkEffort(OPUS5, false), { useThink: false, useEffort: undefined })
  })
})

describe('DEFAULT_MODEL', () => {
  it('is opus 5.6, which Anthropic points new work at', () => {
    assert.equal(DEFAULT_MODEL, 'anthropic/claude-opus-5.6')
  })

  it('is a row of the table, so a caller that names no model is priced and capped', () => {
    // The whole point of defaulting to a registered id: an unlisted one
    // costs nothing the table can price and takes the fallback output cap.
    assert.ok(KNOWN_MODELS.includes(DEFAULT_MODEL))
    assert.equal(isRecognizedModel(DEFAULT_MODEL), true)
    assert.ok(calculateCost(DEFAULT_MODEL, { ...emptyUsage(), input: 1_000_000 }) > 0)
    assert.equal(getMaxTokens(DEFAULT_MODEL), 128_000)
  })
})

describe('claude opus 5.6', () => {
  const OPUS56 = 'anthropic/claude-opus-5.6'

  it('prices at the published $4 / $20 per Mtok, the same as opus 5.5', () => {
    assert.equal(baseRate(OPUS56, 'input'), 4)
    assert.equal(baseRate(OPUS56, 'output'), 20)
  })

  it('bills cache reads at the row\'s flat $0.20 per Mtok, 0.05x input, and writes at the usual 1.25x and 2x', () => {
    assert.equal(baseRate(OPUS56, 'cacheRead'), 0.2)
    assert.equal(baseRate(OPUS56, 'cacheWrite5m'), 5)
    assert.equal(baseRate(OPUS56, 'cacheWrite1h'), 8)
  })

  it('registers a 128,000 max_tokens', () => {
    assert.equal(getMaxTokens(OPUS56), 128_000)
  })

  it('is adaptive-thinking capable and takes every effort level except manual', () => {
    assert.equal(canAdaptive(OPUS56), true)
    assert.deepEqual(normalizeThinkEffort(OPUS56, true, 'max'), { useThink: true, useEffort: 'max' })
    assert.deepEqual(effortsFor(OPUS56), ['low', 'medium', 'high', 'xhigh', 'max'])
  })

  it('accepts the Anthropic task-budgets beta', () => {
    assert.equal(canTaskBudget(OPUS56), true)
  })
})

describe('claude opus 5.5', () => {
  const OPUS55 = 'anthropic/claude-opus-5.5'
  const bill = (field) => calculateCost(OPUS55, { ...emptyUsage(), [field]: 1_000_000 })

  it('prices at the published $4 / $20 per Mtok, under opus 5', () => {
    assert.equal(bill('input'), 4)
    assert.equal(bill('output'), 20)
    assert.equal(calculateCost('anthropic/claude-opus-5', { ...emptyUsage(), input: 1_000_000 }), 5)
  })

  it('bills cache reads at the row\'s flat $0.20 per Mtok — 0.05x input, not the usual 0.10x', () => {
    assert.equal(bill('cacheRead'), 0.2)
    // The default multiplier would have charged twice that.
    assert.equal(calculateCost(OPUS55, { ...emptyUsage(), cacheRead: 1_000_000 }) * 2, 0.4)
  })

  it('still takes both cache-WRITE legs as multiples of base input', () => {
    assert.equal(bill('cacheWrite5m'), 4 * 1.25)
    assert.equal(bill('cacheWrite1h'), 4 * 2)
  })

  it('registers a 128,000 max_tokens', () => {
    assert.equal(getMaxTokens(OPUS55), 128_000)
  })

  it('is adaptive-thinking capable and reads an effort knob', () => {
    assert.equal(canThink(OPUS55), true)
    assert.equal(canAdaptive(OPUS55), true)
    assert.equal(canEffort(OPUS55), true)
    assert.deepEqual(normalizeThinkEffort(OPUS55, true), { useThink: true, useEffort: 'high' })
    assert.deepEqual(normalizeThinkEffort(OPUS55, true, 'max'), { useThink: true, useEffort: 'max' })
  })

  it('offers every effort level except manual, which it has no wire form for', () => {
    // `manual` means a fixed budget_tokens, and that request 400s here as
    // surely as `thinking: disabled` does.
    assert.deepEqual(effortsFor(OPUS55), ['low', 'medium', 'high', 'xhigh', 'max'])
    assert.equal(effortsFor(OPUS55).includes('manual'), false)
  })

  it('accepts the Anthropic task-budgets beta', () => {
    assert.equal(canTaskBudget(OPUS55), true)
  })
})

describe('claude haiku 5.5', () => {
  const HAIKU55 = 'anthropic/claude-haiku-5.5'
  const bill = (legs) => calculateCost(HAIKU55, { ...emptyUsage(), ...legs })

  it('prices a prompt of 100K or less at the published $0.10 / $0.50 per Mtok, cache legs at the usual multiples', () => {
    // Read off 100K tokens a leg: baseRate's quarter million is already past this row's line.
    assert.equal(bill({ input: 100_000 }) * 10, 0.1)
    assert.equal(bill({ output: 100_000 }) * 10, 0.5)
    assert.equal(bill({ cacheRead: 100_000 }) * 10, 0.01)
    assert.equal(bill({ cacheWrite5m: 100_000 }) * 10, 0.125)
    assert.equal(bill({ cacheWrite1h: 100_000 }) * 10, 0.2)
  })

  it('bills the whole request at 5x on every leg once the prompt is past 100K', () => {
    assert.equal(bill({ input: 1_000_000, output: 1_000_000 }), 0.5 + 2.5)
    assert.equal(bill({ cacheRead: 1_000_000 }), 0.05)
    assert.equal(bill({ cacheWrite5m: 1_000_000 }), 0.625)
    assert.equal(bill({ cacheWrite1h: 1_000_000 }), 1)
  })

  it('draws the line after 100,000 prompt tokens, counting the cache legs toward it', () => {
    assert.equal(bill({ input: 100_000 }), 0.01)
    assert.equal(bill({ input: 100_001 }), 0.0500005)
    // 60K fresh and 50K cached: neither leg is past the line on its own.
    assert.equal(bill({ input: 60_000, cacheRead: 50_000 }), 0.0325)
    // A long answer to a short prompt stays on the base card.
    assert.equal(bill({ input: 1000, output: 1_000_000 }), 0.5001)
  })

  it('registers a 128,000 max_tokens', () => {
    assert.equal(getMaxTokens(HAIKU55), 128_000)
  })

  it('thinks adaptively by default, takes every effort level but manual, and turns off with the disabled form', () => {
    assert.equal(canAdaptive(HAIKU55), true)
    assert.deepEqual(effortsFor(HAIKU55), ['low', 'medium', 'high', 'xhigh', 'max'])
    assert.equal(canDisableThink(HAIKU55), true)
    assert.equal(needsExplicitNoThink(HAIKU55), true)
    assert.equal(needsBetweenToolsNoThink(HAIKU55), false)
  })

  it('accepts the Anthropic task-budgets beta', () => {
    assert.equal(canTaskBudget(HAIKU55), true)
  })
})

describe('claude sonnet 5.6', () => {
  const SONNET56 = 'anthropic/claude-sonnet-5.6'

  it('prices at the published $2 / $10 per Mtok, the same as sonnet 5.5', () => {
    assert.equal(baseRate(SONNET56, 'input'), 2)
    assert.equal(baseRate(SONNET56, 'output'), 10)
  })

  it('bills cache reads at the row\'s flat $0.10 per Mtok, 0.05x input, and writes at the usual 1.25x and 2x', () => {
    assert.equal(baseRate(SONNET56, 'cacheRead'), 0.1)
    assert.equal(baseRate(SONNET56, 'cacheWrite5m'), 2.5)
    assert.equal(baseRate(SONNET56, 'cacheWrite1h'), 4)
  })

  it('registers a 128,000 max_tokens', () => {
    assert.equal(getMaxTokens(SONNET56), 128_000)
  })

  it('is adaptive-thinking capable and takes every effort level except manual', () => {
    assert.equal(canAdaptive(SONNET56), true)
    assert.deepEqual(normalizeThinkEffort(SONNET56, true, 'max'), { useThink: true, useEffort: 'max' })
    assert.deepEqual(effortsFor(SONNET56), ['low', 'medium', 'high', 'xhigh', 'max'])
  })

  it('has no off switch: between_tools, sonnet 5.5\'s, 400s here', () => {
    assert.equal(canDisableThink(SONNET56), false)
    assert.equal(needsBetweenToolsNoThink(SONNET56), false)
  })

  it('accepts the Anthropic task-budgets beta', () => {
    assert.equal(canTaskBudget(SONNET56), true)
  })
})

describe('claude sonnet 5.5', () => {
  const SONNET55 = 'anthropic/claude-sonnet-5.5'

  it('prices at the published $2 / $10 per Mtok, the same as sonnet 5', () => {
    assert.equal(baseRate(SONNET55, 'input'), 2)
    assert.equal(baseRate(SONNET55, 'output'), 10)
  })

  it('bills cache reads at the row\'s flat $0.10 per Mtok, 0.05x input like opus 5.5, and writes at the usual 1.25x and 2x', () => {
    assert.equal(baseRate(SONNET55, 'cacheRead'), 0.1)
    assert.equal(baseRate(SONNET55, 'cacheWrite5m'), 2.5)
    assert.equal(baseRate(SONNET55, 'cacheWrite1h'), 4)
  })

  it('registers a 128,000 max_tokens', () => {
    assert.equal(getMaxTokens(SONNET55), 128_000)
  })

  it('is adaptive-thinking capable and takes every effort level except manual', () => {
    assert.equal(canAdaptive(SONNET55), true)
    assert.deepEqual(normalizeThinkEffort(SONNET55, true), { useThink: true, useEffort: 'high' })
    assert.deepEqual(effortsFor(SONNET55), ['low', 'medium', 'high', 'xhigh', 'max'])
  })

  it('turns thinking off with between_tools, which only the Messages API spells', () => {
    assert.equal(canDisableThink(SONNET55), true)
    assert.equal(needsBetweenToolsNoThink(SONNET55), true)
    assert.equal(needsExplicitNoThink(SONNET55), false)
    assert.equal(needsBetweenToolsNoThink('anthropic/claude-sonnet-5'), false)
  })

  it('accepts the Anthropic task-budgets beta', () => {
    assert.equal(canTaskBudget(SONNET55), true)
  })
})

describe('no-think wire form', () => {
  // Fable 5 is the row worth reading twice: it thinks by default like opus
  // 5, yet needs no explicit opt-out because it accepts none — the disabled
  // form 400s at any effort, so omitting is its only legal request.
  for (const [model, needsExplicit, canDisable] of [
    ['anthropic/claude-opus-5', true, true],
    // Opus 5.5 is opus 5 with the opt-out gone: `disabled` and a manual
    // budget both 400, so omitting is the only legal request.
    ['anthropic/claude-opus-5.5', false, false],
    ['anthropic/claude-opus-5.6', false, false],
    ['anthropic/claude-fable-5', false, false],
    ['anthropic/claude-fable-5.1', false, false],
    ['anthropic/claude-fable-5.2', false, false],
    ['anthropic/claude-mythos-5.2', false, false],
    ['anthropic/claude-mythos-5.1', false, false],
    ['anthropic/claude-mythos-5', false, false],
    // Sonnet 5.5's off switch is between_tools, on the Messages API alone:
    // OpenRouter marks its reasoning mandatory.
    ['anthropic/claude-sonnet-5.5', false, true],
    ['anthropic/claude-sonnet-5.6', false, false],
    ['anthropic/claude-sonnet-5', true, true],
    ['anthropic/claude-haiku-5.5', true, true],
    ['anthropic/claude-opus-4.8', false, true],
    ['anthropic/claude-sonnet-4.6', false, true],
    ['openai/gpt-6-sol', true, true],
    ['openai/gpt-6-luna', true, true],
    ['openai/gpt-5.6-sol', true, true],
    ['openai/gpt-5.6-terra', true, true],
    ['openai/gpt-5.6-luna', true, true],
    ['openai/gpt-5.5', true, true],
    ['openai/gpt-5.4', false, true],
    ['openai/gpt-5.5-pro', false, false],
    ['openai/gpt-5.4-pro', false, false],
    ['openai/gpt-5.3-codex', false, false],
    // Google's lowest level is minimal, near-off rather than off.
    ['google/gemini-3.5-flash-lite', false, false],
    ['google/gemini-3.1-flash-lite-preview', true, true],
    ['google/gemini-4-carbon', false, false],
    ['google/gemini-4-neon', false, false],
    ['google/gemini-helium', false, false],
    ['google/gemini-4-argon', false, false],
    ['google/gemini-4-hydrogen', false, false],
    ['google/gemini-3.8-flash', false, false],
    ['google/gemini-3.1-pro-preview', false, false],
    ['google/gemma-4-31b-it', false, true],
    ['nvidia/nemotron-3-super-120b-a12b', true, true],
    ['nvidia/nemotron-3-super-120b-a12b:free', true, true],
    ['nvidia/nemotron-3.5-super-vl', true, true],
    ['nvidia/nemotron-3.5-super-vl:free', true, true],
    ['nvidia/nemotron-3-ultra-550b-a55b', true, true],
    ['nvidia/nemotron-3-ultra-550b-a55b:free', true, true],
    ['qwen/qwen3.6-27b', true, true],
    ['qwen/qwen3.6-35b-a3b', true, true],
    ['qwen/qwen3.8-27b', true, true],
    ['qwen/qwen3.8-2.4t-a95b', false, false],
    ['qwen/qwen4-max', true, true],
    ['qwen/qwen4-35b-a3b', true, true],
    ['qwen/qwen3.8-max', false, false],
    ['qwen/qwen3.8-flash', true, true],
    ['deepseek/deepseek-v4-pro', true, true],
    ['xiaomi/mimo-v2.6-pro', true, true],
    ['xiaomi/mimo-v2.6-flash', true, true],
    ['mistralai/mistral-5-flash', false, false],
    ['mistralai/mistral-5-nano', false, false],
    ['mistralai/mistral-large-4-0', false, false],
    // Meta's API 400s on reasoning_effort "none".
    ['meta/muse-wonder', false, false],
    ['meta/muse-ember', false, false],
    // Always reasons, at a fixed effort.
    ['amazon/ergo-1.0', false, false],
    ['deepseek/deepseek-v4.1-flash', true, true],
    ['x-ai/grok-4.7', false, false],
    ['x-ai/grok-4.6', false, false],
    ['x-ai/grok-4.5', false, false],
    ['z-ai/glm-5.4', false, false],
    ['z-ai/glm-5.3', false, false],
    ['z-ai/glm-5.3-flash', false, false],
    // Same shape as fable 5, arrived at from the other direction: K3 has no
    // opt-out on either route, so omitting the effort field is all we can do.
    ['moonshotai/kimi-k3', false, false],
    ['moonshotai/kimi-k3.1-pro', false, false],
    ['moonshotai/kimi-k3.2-flash', false, false],
    // Astra, 6.1 Sol, both 6.2 models and 6.3 Astra reject `reasoning_effort: 'none'`
    // and floor at `low`, so thinking cannot be turned off on any of these
    // rows — pro least of all, since pro IS a reasoning mode.
    ['openai/gpt-6.3-astra', false, false],
    ['openai/gpt-6.2-astra', false, false],
    ['openai/gpt-6.2-astra-pro', false, false],
    ['openai/gpt-6.2-sol', false, false],
    ['openai/gpt-6.2-sol-pro', false, false],
    ['openai/gpt-6-astra', false, false],
    ['openai/gpt-6-astra-pro', false, false],
    ['openai/gpt-6.1-sol', false, false],
    ['openai/gpt-6.1-sol-pro', false, false],
    ['openai/gpt-6.1-terra', true, true],
    ['openai/gpt-6.1-terra-pro', false, false],
    // OpenAI's pages list no effort levels for the cyber models. `none` is on
    // Bedrock's list for gpt-6-cyber and OpenRouter's for gpt-5.6-cyber.
    ['openai/gpt-6-cyber', true, true],
    ['openai/gpt-5.6-cyber', true, true],
    // Bedrock's card lists low through max for this one, and no `none`.
    ['openai/gpt-6.2-cyber', false, false],
    ['made/up-model', false, true],
  ]) {
    it(model, () => {
      assert.equal(needsExplicitNoThink(model), needsExplicit)
      assert.equal(canDisableThink(model), canDisable)
    })
  }

  it('fable 5 is adaptive-capable — only the opt-out sets it apart from opus 5', () => {
    assert.equal(canAdaptive('anthropic/claude-fable-5'), true)
    assert.equal(canAdaptive('anthropic/claude-fable-5.1'), true)
    assert.equal(canAdaptive('anthropic/claude-fable-5.2'), true)
  })
})

describe('claude fable 5.2', () => {
  const FABLE52 = 'anthropic/claude-fable-5.2'

  it('registers 5.2\'s published $8 / $40 per Mtok, under 5.1\'s $10 / $50, and a 128,000 max_tokens', () => {
    const usage = { ...emptyUsage(), input: 1_000_000, output: 1_000_000 }
    assert.equal(calculateCost(FABLE52, usage), 8 + 40)
    assert.equal(calculateCost('anthropic/claude-fable-5.1', usage), 10 + 50)
    assert.equal(getMaxTokens(FABLE52), 128_000)
  })

  it('bills cache reads at the published $0.20 per Mtok, the 0.025x of input that 5.1 takes', () => {
    const usage = { ...emptyUsage(), cacheRead: 1_000_000 }
    assert.equal(calculateCost(FABLE52, usage), 0.2)
  })

  it('takes the published $10 5-minute and $16 1-hour cache writes as multiples of base input', () => {
    assert.equal(calculateCost(FABLE52, { ...emptyUsage(), cacheWrite5m: 1_000_000 }), 10)
    assert.equal(calculateCost(FABLE52, { ...emptyUsage(), cacheWrite1h: 1_000_000 }), 16)
  })

  it('thinks always, on all five effort levels, and accepts the task-budgets beta', () => {
    assert.equal(canDisableThink(FABLE52), false)
    assert.deepEqual(effortsFor(FABLE52), ['low', 'medium', 'high', 'xhigh', 'max'])
    assert.equal(canTaskBudget(FABLE52), true)
  })
})

// Each Mythos row is its Fable twin, served only to organizations Anthropic
// has verified: the same model, priced the same on every leg, with the same
// limits and thinking rules.
describe('claude mythos', () => {
  for (const [mythos, fable, input, output, cacheRead] of [
    ['anthropic/claude-mythos-5.2', 'anthropic/claude-fable-5.2', 8, 40, 0.2],
    ['anthropic/claude-mythos-5.1', 'anthropic/claude-fable-5.1', 10, 50, 0.25],
    ['anthropic/claude-mythos-5', 'anthropic/claude-fable-5', 10, 50, 1],
  ]) {
    it(`${mythos}: bills the published $${input} / $${output}, $${cacheRead} cache reads and both cache writes, as ${fable} does`, () => {
      const leg = (name) => ({ ...emptyUsage(), [name]: 1_000_000 })
      assert.equal(calculateCost(mythos, leg('input')), input)
      assert.equal(calculateCost(mythos, leg('output')), output)
      assert.equal(calculateCost(mythos, leg('cacheRead')), cacheRead)
      assert.equal(calculateCost(mythos, leg('cacheWrite5m')), input * 1.25)
      assert.equal(calculateCost(mythos, leg('cacheWrite1h')), input * 2)
      for (const name of ['input', 'output', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h']) {
        assert.equal(calculateCost(mythos, leg(name)), calculateCost(fable, leg(name)), name)
      }
    })

    it(`${mythos}: thinks always, on all five effort levels, with a 128,000 cap and the task-budgets beta`, () => {
      assert.equal(getMaxTokens(mythos), 128_000)
      assert.equal(canAdaptive(mythos), true)
      assert.equal(canDisableThink(mythos), false)
      assert.deepEqual(effortsFor(mythos), ['low', 'medium', 'high', 'xhigh', 'max'])
      assert.equal(canTaskBudget(mythos), true)
    })
  }
})

describe('claude fable 5.1', () => {
  const FABLE51 = 'anthropic/claude-fable-5.1'

  it('registers 5.1\'s published $10 / $50 per Mtok and a 128,000 max_tokens', () => {
    const usage = { ...emptyUsage(), input: 1_000_000, output: 1_000_000 }
    assert.equal(calculateCost(FABLE51, usage), 10 + 50)
    assert.equal(getMaxTokens(FABLE51), 128_000)
  })

  it('bills cache reads at the row\'s flat $0.25 per Mtok, not 0.10x of input', () => {
    const usage = { ...emptyUsage(), cacheRead: 1_000_000 }
    assert.equal(calculateCost(FABLE51, usage), 0.25)
    // The multiplier the rest of the table uses would have charged 4x this.
    assert.equal(calculateCost('anthropic/claude-fable-5', usage), 1)
  })

  it('still takes both cache-WRITE legs as multiples of base input', () => {
    const write5m = { ...emptyUsage(), cacheWrite5m: 1_000_000 }
    const write1h = { ...emptyUsage(), cacheWrite1h: 1_000_000 }
    assert.equal(calculateCost(FABLE51, write5m), 10 * 1.25)
    assert.equal(calculateCost(FABLE51, write1h), 10 * 2)
  })

  it('leaves a row without an override on the 0.10x multiplier', () => {
    const usage = { ...emptyUsage(), cacheRead: 1_000_000 }
    assert.equal(calculateCost('anthropic/claude-opus-5', usage), 0.5)
  })
})

// Both nemotron pairs are the same shape: a paid route and a free one that
// may log what it is sent, thinking on both, and no effort ladder of their own
// for either — OpenRouter reports reasoning_effort on neither, and a row that
// names none takes every level through max rather than rejecting a level the
// model may well take.
describe('nemotron paid/free pairs', () => {
  const LADDER = ['low', 'medium', 'high', 'xhigh', 'max']
  const PAIRS = [
    ['nvidia/nemotron-3-ultra-550b-a55b', 0.5, 2.15, LADDER],
    ['nvidia/nemotron-3.5-lightning', 0.06, 0.16, LADDER],
    ['nvidia/nemotron-3-super-120b-a12b', 0.075, 0.4, LADDER],
    // OpenRouter takes no reasoning_effort for Super VL on either route.
    ['nvidia/nemotron-3.5-super-vl', 0.15, 0.47, []],
  ]

  for (const [paid, input, output, ladder] of PAIRS) {
    const free = `${paid}:free`

    it(`${paid}: registers the paid rate, and the free route at nothing`, () => {
      const million = { ...emptyUsage(), input: 1_000_000, output: 1_000_000 }
      assert.equal(calculateCost(paid, million), input + output)
      assert.equal(calculateCost(free, million), 0)
      assert.equal(getMaxTokens(paid), 128 * 1024)
      for (const model of [paid, free]) assert.ok(KNOWN_MODELS.includes(model), model)
    })

    it(`${paid}: thinks on both routes, ${ladder.length ? 'on the default effort ladder' : 'with no effort to set'}`, () => {
      for (const model of [paid, free]) {
        assert.equal(canThink(model), true, model)
        assert.deepEqual(effortsFor(model), ladder, model)
        assert.deepEqual(normalizeThinkEffort(model, true), { useThink: true, useEffort: ladder.length ? 'high' : undefined }, model)
      }
    })

    it(`${paid}: gates the free route behind --free, and the paid one against it`, () => {
      assert.doesNotThrow(() => validateModel(paid))
      assert.throws(() => validateModel(paid, { free: true }), /is not free/u)
      assert.doesNotThrow(() => validateModel(free, { free: true }))
      assert.throws(() => validateModel(free), /requires --free/u)
    })
  }
})

describe('nemotron 3.5 super vl', () => {
  // NVIDIA sells it nowhere on OpenRouter, so the row takes OpenRouter's
  // listed price, which CoreWeave charges.
  it('bills cache reads at the listed $0.02 rather than 0.10x of input', () => {
    assert.equal(baseRate('nvidia/nemotron-3.5-super-vl', 'cacheRead'), 0.02)
  })

  it('thinks with no effort knob, so an effort is refused up front and none is advertised', () => {
    for (const model of ['nvidia/nemotron-3.5-super-vl', 'nvidia/nemotron-3.5-super-vl:free']) {
      assert.equal(canEffort(model), false, model)
      assert.deepEqual(resolveThinkEffort(model, true), { useThink: true, useEffort: undefined }, model)
      for (const effort of ['low', 'high', 'max']) assert.throws(() => resolveThinkEffort(model, true, effort), /--effort is not supported/u, `${model} ${effort}`)
    }
    assert.deepEqual(supportedModels({ provider: 'openrouter' }).find((m) => m.id === 'nvidia/nemotron-3.5-super-vl').efforts, [])
    assert.deepEqual(supportedModels({ free: true }).find((m) => m.id === 'nvidia/nemotron-3.5-super-vl:free').efforts, [])
  })
})

describe('gemini flash', () => {
  // $0.75 / $3.75 is Google's promotional price for 3.8 Flash, through
  // 2026-12-31. From 2027-01-01 it is $1.50 / $7.50: reprice the row then.
  it('registers 3.8 flash, and lets all three gemini rows think', () => {
    const million = { ...emptyUsage(), input: 1_000_000, output: 1_000_000 }
    assert.equal(calculateCost('google/gemini-3.8-flash', million), 0.75 + 3.75)
    for (const m of ['google/gemini-3.8-flash', 'google/gemini-3.1-flash-lite-preview', 'google/gemini-3.1-pro-preview']) {
      assert.equal(canThink(m), true, m)
    }
  })
})

describe('gemini 3.5 flash-lite', () => {
  // Google's levels run minimal to high, defaulting to minimal, which is
  // near-off rather than off. The table has no rung for minimal, so the row
  // offers low to high and sends no off switch: leaving the level out keeps
  // it at minimal.
  const LITE = 'google/gemini-3.5-flash-lite'
  const bill = (field) => calculateCost(LITE, { ...emptyUsage(), [field]: 1_000_000 })

  it("prices at Google's $0.30 / $2.50 per Mtok, with cached input at the usual $0.03", () => {
    assert.equal(bill('input'), 0.3)
    assert.equal(bill('output'), 2.5)
    assert.equal(bill('cacheRead'), 0.03)
  })

  it('registers its 65,536-token output limit', () => {
    assert.equal(getMaxTokens(LITE), 64 * 1024)
  })

  it('thinks with no off switch, at low, medium or high', () => {
    assert.equal(canThink(LITE), true)
    assert.equal(canDisableThink(LITE), false)
    assert.deepEqual(effortsFor(LITE), ['low', 'medium', 'high'])
  })
})

describe('gemini 4 carbon and argon', () => {
  // Carbon and Argon share one rate card: $4 / $20 with $0.20 cached since
  // 2026-12-01, when the introductory $2 / $10 and $0.10 ended. Argon is
  // deprecated: from 2026-12-15 Google routes it to Carbon, at Carbon's rate.
  for (const model of ['google/gemini-4-carbon', 'google/gemini-4-argon']) {
    it(`${model}: prices at $4 / $20 per Mtok, with cached input at $0.20, 0.05x of input`, () => {
      assert.equal(baseRate(model, 'input'), 4)
      assert.equal(baseRate(model, 'output'), 20)
      assert.equal(baseRate(model, 'cacheRead'), 0.2)
    })

    it(`${model}: registers the default 65,536 output cap, not the 1M that needs long decode`, () => {
      // Google documents 65,536 as the default synchronous cap for both;
      // past it, up to 1,048,576, takes long decode (background mode or
      // client-side continuation), which no route here drives.
      assert.equal(getMaxTokens(model), 64 * 1024)
    })

    it(`${model}: thinks with no off switch, at low, medium or high`, () => {
      assert.equal(canThink(model), true)
      assert.equal(canDisableThink(model), false)
      assert.deepEqual(effortsFor(model), ['low', 'medium', 'high'])
    })
  }
})

describe('gemini 4 neon', () => {
  // Neon launched at its standard price, with no introductory rate.
  const NEON = 'google/gemini-4-neon'

  it('prices at Google\'s $3 / $15 per Mtok, with cached input at $0.15, 0.05x of input', () => {
    assert.equal(baseRate(NEON, 'input'), 3)
    assert.equal(baseRate(NEON, 'output'), 15)
    assert.equal(baseRate(NEON, 'cacheRead'), 0.15)
  })

  it('registers the 65,536 default synchronous cap Google documents for every gemini 4', () => {
    assert.equal(getMaxTokens(NEON), 64 * 1024)
  })

  it('thinks with no off switch, at low through xhigh, defaulting to high', () => {
    assert.equal(canThink(NEON), true)
    assert.equal(canDisableThink(NEON), false)
    assert.deepEqual(effortsFor(NEON), ['low', 'medium', 'high', 'xhigh'])
    for (const model of ['google/gemini-4-carbon', 'google/gemini-4-argon']) {
      assert.equal(effortsFor(model).includes('xhigh'), false, model)
    }
  })

  it('sits where Google\'s models page lists it: after Carbon, above the outdated Hydrogen and the deprecated Argon', () => {
    const gemini4 = KNOWN_MODELS.filter((id) => id.startsWith('google/gemini-4-'))
    assert.deepEqual(gemini4, ['google/gemini-4-carbon', 'google/gemini-4-neon', 'google/gemini-4-hydrogen', 'google/gemini-4-argon'])
  })
})

describe('gemini helium', () => {
  // Google's successor to Hydrogen, on Hydrogen's rate card. Google adds a
  // `minimal` level, near-off rather than off. The table has no rung for
  // it, so the row offers low through xhigh, as Hydrogen does.
  const HELIUM = 'google/gemini-helium'

  it('prices at Google\'s $1.50 / $7.50 per Mtok, with cached input at $0.075, 0.05x of input', () => {
    assert.equal(baseRate(HELIUM, 'input'), 1.5)
    assert.equal(baseRate(HELIUM, 'output'), 7.5)
    assert.equal(baseRate(HELIUM, 'cacheRead'), 0.075)
  })

  it('registers the 65,536 default output cap, the most any of its OpenRouter endpoints allows', () => {
    assert.equal(getMaxTokens(HELIUM), 64 * 1024)
  })

  it('thinks with no off switch, at low through xhigh', () => {
    assert.equal(canThink(HELIUM), true)
    assert.equal(canDisableThink(HELIUM), false)
    assert.deepEqual(effortsFor(HELIUM), ['low', 'medium', 'high', 'xhigh'])
  })

  it('sits where Google\'s featured models list it: Carbon, Neon, Helium, ahead of Hydrogen', () => {
    const lineup = ['google/gemini-4-carbon', 'google/gemini-4-neon', HELIUM, 'google/gemini-4-hydrogen']
    assert.deepEqual(KNOWN_MODELS.filter((id) => lineup.includes(id)), lineup)
  })
})

describe('gemini 4 hydrogen', () => {
  // Hydrogen launched at its standard price, with no introductory rate.
  const HYDROGEN = 'google/gemini-4-hydrogen'

  it('prices at Google\'s $1.50 / $7.50 per Mtok, with cached input at $0.075, 0.05x of input', () => {
    assert.equal(baseRate(HYDROGEN, 'input'), 1.5)
    assert.equal(baseRate(HYDROGEN, 'output'), 7.5)
    assert.equal(baseRate(HYDROGEN, 'cacheRead'), 0.075)
  })

  it('registers the 65,536 default synchronous cap Google documents for every gemini 4', () => {
    assert.equal(getMaxTokens(HYDROGEN), 64 * 1024)
  })

  it('thinks with no off switch, and, as Neon does, reaches xhigh', () => {
    assert.equal(canThink(HYDROGEN), true)
    assert.equal(canDisableThink(HYDROGEN), false)
    assert.deepEqual(effortsFor(HYDROGEN), ['low', 'medium', 'high', 'xhigh'])
    for (const model of ['google/gemini-4-carbon', 'google/gemini-4-argon']) {
      assert.equal(effortsFor(model).includes('xhigh'), false, model)
    }
  })
})

describe('gemini 3.1 pro preview', () => {
  const PRO = 'google/gemini-3.1-pro-preview'
  const bill = (fields) => calculateCost(PRO, { ...emptyUsage(), ...fields })

  it("bills Google's long-context rate past 200,000 prompt tokens: 2x input and cache, 1.5x output", () => {
    // $4 / $18 and $0.40 cached for prompts over 200K, against $2 / $12 and $0.20.
    assert.equal(bill({ input: 200_000 }), 0.4)
    assert.equal(bill({ input: 200_001 }), (200_001 * 2 * 2) / 1_000_000)
    assert.equal(bill({ input: 1_000_000, output: 1_000_000 }), 4 + 18)
    assert.equal(bill({ cacheRead: 1_000_000 }), 0.4)
  })
})

describe('rows priced at OpenRouter\'s listed rate', () => {
  // No endpoint run by these models' makers is on OpenRouter, so each row
  // takes the price OpenRouter lists for the model: Google's for gpt-oss,
  // DeepInfra's for Gemma 4 31B, PrimeIntellect's for Qwen3.6 35B, and
  // CoreWeave's, DeepInfra's and DeepInfra's for the three Nemotron rows.
  const bill = (model, field) => calculateCost(model, { ...emptyUsage(), [field]: 1_000_000 })

  for (const [model, input, output, cacheRead] of [
    ['openai/gpt-oss-120b', 0.09, 0.36, undefined],
    ['google/gemma-4-31b-it', 0.2, 0.4, undefined],
    ['qwen/qwen3.6-35b-a3b', 0.109, 0.815, 0.098],
    ['nvidia/nemotron-3-ultra-550b-a55b', 0.5, 2.15, 0.1],
    ['nvidia/nemotron-3.5-lightning', 0.06, 0.16, 0.03],
    ['nvidia/nemotron-3-super-120b-a12b', 0.075, 0.4, undefined],
  ]) {
    it(`${model}: $${input} / $${output}${cacheRead === undefined ? '' : `, cache reads $${cacheRead}`}`, () => {
      assert.equal(bill(model, 'input'), input)
      assert.equal(bill(model, 'output'), output)
      if (cacheRead !== undefined) assert.equal(bill(model, 'cacheRead'), cacheRead)
    })
  }
})

describe('cache-read overrides (rows that are not 0.10x of input)', () => {
  const read = (model) => baseRate(model, 'cacheRead')

  it('bills gpt-4.1-mini and gpt-4o-mini at their published cached-input rates', () => {
    // OpenAI prices cached input per model, not as one multiple of input:
    // 0.25x on gpt-4.1-mini, 0.5x on gpt-4o-mini. The 0.10x default would
    // bill a cache-heavy run at a fraction of what OpenAI charges.
    assert.equal(read('openai/gpt-4.1-mini'), 0.1)
    assert.equal(read('openai/gpt-4o-mini'), 0.075)
  })

  it('leaves the families that really are 0.10x on the multiplier', () => {
    assert.equal(read('openai/gpt-5.6-luna'), 0.02)
    assert.equal(read('openai/gpt-5.5'), 0.5)
    assert.equal(read('anthropic/claude-sonnet-5'), 0.2)
  })
})

describe('cache-write rates', () => {
  // OpenAI's pricing page lists a cache-write column only from GPT-5.6 on,
  // at 1.25x input; before that, a write is billed as the input it is.
  for (const [model, write] of [
    ['openai/gpt-6-astra', 12.5],
    ['openai/gpt-6.1-sol', 2.5],
    ['openai/gpt-6.1-terra', 1.25],
    ['openai/gpt-5.6-sol', 6.25],
    ['openai/gpt-5.6-terra', 2.5],
    ['openai/gpt-5.6-luna', 0.25],
  ]) {
    it(`${model}: bills a write at the published 1.25x of input`, () => {
      assert.equal(baseRate(model, 'cacheWrite5m'), write)
    })
  }

  for (const model of ['openai/gpt-5.5', 'openai/gpt-5.5-pro', 'openai/gpt-5.4', 'openai/gpt-5.4-nano', 'openai/gpt-5.4-mini', 'openai/gpt-5.4-pro', 'openai/gpt-5.3-codex', 'openai/gpt-4.1-mini', 'openai/gpt-4o-mini']) {
    it(`${model}: bills a write as ordinary input, with nothing on top`, () => {
      assert.equal(baseRate(model, 'cacheWrite5m'), baseRate(model, 'input'))
    })
  }

  it('leaves Anthropic on its own 1.25x and 2x legs', () => {
    assert.equal(baseRate('anthropic/claude-opus-5', 'cacheWrite5m'), 5 * 1.25)
    assert.equal(baseRate('anthropic/claude-opus-5', 'cacheWrite1h'), 5 * 2)
  })
})

describe('long-context tier', () => {
  const MTOK = 1_000_000
  const bill = (model, fields) => calculateCost(model, { ...emptyUsage(), ...fields })

  // The long-context columns of OpenAI's pricing page, per Mtok: input,
  // cached input, cache writes (null where the page lists none), output. A
  // million tokens on any prompt leg is already past the 272K line.
  for (const [model, input, cached, write, output] of [
    ['openai/gpt-6.3-astra', 16, 0.8, 20, 60],
    ['openai/gpt-6.2-astra', 16, 0.8, 20, 60],
    ['openai/gpt-6.2-sol', 4, 0.2, 5, 15],
    ['openai/gpt-6-astra', 20, 2, 25, 75],
    ['openai/gpt-6.1-sol', 4, 0.2, 5, 15],
    ['openai/gpt-6.1-terra', 2, 0.1, 2.5, 7.5],
    ['openai/gpt-6-sol', 4, 0.4, 5, 15],
    ['openai/gpt-6-luna', 0.2, 0.02, 0.25, 0.75],
    ['openai/gpt-5.6-sol', 10, 1, 12.5, 45],
    ['openai/gpt-5.6-terra', 4, 0.4, 5, 18],
    ['openai/gpt-5.6-luna', 0.4, 0.04, 0.5, 1.8],
    ['openai/gpt-5.5', 10, 1, null, 45],
    ['openai/gpt-5.5-pro', 60, null, null, 270],
    ['openai/gpt-5.4', 5, 0.5, null, 22.5],
    ['openai/gpt-5.4-pro', 60, null, null, 270],
  ]) {
    it(`${model}: bills the published long-context rates past 272K`, () => {
      assert.equal(bill(model, { input: MTOK, output: MTOK }), input + output)
      if (cached !== null) assert.equal(bill(model, { cacheRead: MTOK }), cached)
      if (write !== null) assert.equal(bill(model, { cacheWrite5m: MTOK }), write)
    })
  }

  it('draws the line after 272,000 prompt tokens, and then prices the whole request at the tier', () => {
    const base = (tokens) => (tokens * 5) / MTOK
    assert.equal(bill('openai/gpt-5.5', { input: 272_000 }), base(272_000))
    // One token over doubles every input token, not just the one past the line.
    assert.equal(bill('openai/gpt-5.5', { input: 272_001 }), 2 * base(272_001))
  })

  it('counts cached tokens toward the line, as OpenAI does', () => {
    // 100k fresh at $10 and 200k cached at $1: 300k of prompt is past the
    // line though neither leg is on its own.
    assert.equal(bill('openai/gpt-5.5', { input: 100_000, cacheRead: 200_000 }), 1 + 0.2)
  })

  it('draws it on the prompt alone — a long answer to a short prompt stays at the base rate', () => {
    assert.equal(bill('openai/gpt-5.5', { input: 1000, output: MTOK }), (1000 * 5) / MTOK + 30)
  })

  it('gives each openrouter pro alias its base model\'s tier, the way it shares its base rate', () => {
    const long = { input: MTOK, output: MTOK, cacheRead: MTOK }
    for (const base of ['openai/gpt-6.2-astra', 'openai/gpt-6.2-sol', 'openai/gpt-6-astra', 'openai/gpt-6.1-sol', 'openai/gpt-6.1-terra', 'openai/gpt-5.6-sol', 'openai/gpt-5.6-terra', 'openai/gpt-5.6-luna']) {
      assert.equal(bill(`${base}-pro`, long), bill(base, long), base)
    }
  })

  it('leaves the OpenAI rows without a long-context column on their base rate', () => {
    assert.equal(bill('openai/gpt-5.4-mini', { input: MTOK, output: MTOK }), 0.75 + 4.5)
    assert.equal(bill('openai/gpt-5.3-codex', { input: MTOK, output: MTOK }), 1.75 + 14)
  })

  // Anthropic publishes no tier: 4.6 and later bill the whole 1M window at
  // the standard rate, which a million-token prompt pins for every one of
  // them — the same request that bills an OpenAI row at twice its input rate.
  for (const [model, input, output] of [
    ['anthropic/claude-fable-5.2', 8, 40],
    ['anthropic/claude-fable-5.1', 10, 50],
    ['anthropic/claude-fable-5', 10, 50],
    ['anthropic/claude-opus-5.6', 4, 20],
    // The row a review asked to price higher past 200k: Anthropic bills
    // it at $4 / $20 across the whole window like the rest.
    ['anthropic/claude-opus-5.5', 4, 20],
    ['anthropic/claude-opus-5', 5, 25],
    ['anthropic/claude-opus-4.8', 5, 25],
    ['anthropic/claude-opus-4.7', 5, 25],
    ['anthropic/claude-opus-4.6', 5, 25],
    ['anthropic/claude-sonnet-5.6', 2, 10],
    ['anthropic/claude-sonnet-5.5', 2, 10],
    ['anthropic/claude-sonnet-5', 2, 10],
    ['anthropic/claude-sonnet-4.6', 3, 15],
  ]) {
    it(`${model}: bills a 1M-token prompt at the standard rate`, () => {
      assert.equal(bill(model, { input: MTOK, output: MTOK }), input + output)
      assert.equal(bill(model, { cacheWrite1h: MTOK }), input * 2)
    })
  }
})

describe('satellite tables name real registry rows', () => {
  // TASK_BUDGET_MODELS is keyed by model id and maintained by hand beside
  // the registry, so a typo — the hyphenated wire form, say — is silent:
  // the beta just stops applying, with every other test still green.
  // (EMPTY_RESPONSE_FALLBACKS gets the same check against KNOWN_MODELS in
  // tests/fallback.test.js, where that table lives.)
  for (const id of TASK_BUDGET_MODELS) {
    it(`TASK_BUDGET_MODELS: ${id}`, () => assert.ok(KNOWN_MODELS.includes(id), id))
  }

  // Same hazard, and worse: an id here that no row answers to would send the
  // adapter looking up a tag it can never find, so the provider refuses a
  // model the table says it serves.
  for (const id of ollamaModels()) {
    it(`OLLAMA_TAGS: ${id}`, () => assert.ok(KNOWN_MODELS.includes(id), id))
  }
})

describe('ollama tags — one local build per row', () => {
  const entries = ollamaModels().map((id) => [id, ollamaTagFor(id)])

  it('has entries to check', () => {
    assert.ok(entries.length > 5, `expected a mapping, found ${entries.length}`)
  })

  it('names a distinct tag per row', () => {
    // Two rows on one tag would be two ids for one set of weights, which is
    // the confusion the per-precision ids exist to end.
    const tags = entries.map(([, tag]) => tag)
    assert.equal(new Set(tags).size, tags.length, tags.join(', '))
  })

  // Ascending, so `.indexOf` ranks them, and an `mtp-` build sits just under
  // the plain one it shadows. Each pair is listed longest first, so the
  // `.find` below never reads `-mtp-q8_0` as `-q8_0`.
  const PRECISION = ['qat', 'mtp-q4_K_M', 'q4_K_M', 'mtp-q8_0', 'q8_0', 'mtp-bf16', 'bf16']

  // A tag is a family and one build of it — `qwen3.6:35b-a3b` and `mtp-q8_0`.
  function partsOf(tag) {
    const quant = PRECISION.find((build) => tag.endsWith(`-${build}`))
    return { family: quant ? tag.slice(0, -(quant.length + 1)) : tag, quant }
  }

  // Which build an id claims, if it claims one. Nothing here is keyed to a
  // family's own spelling: gemma names its sizes `12b-it` and qwen `35b-a3b`,
  // and the rule is the same for both.
  const buildIn = (id) => PRECISION.find((build) => id.endsWith(`-${build.toLowerCase()}`))

  for (const [id, tag] of entries) {
    it(`${id} -> ${tag}`, () => {
      const { quant } = partsOf(tag)
      assert.ok(quant, `unranked build in ${tag} — add it to PRECISION`)
      // An id that names a build must name the one the tag actually serves.
      // One that names none is its family's bare id, pinned just below.
      const named = buildIn(id)
      if (named) assert.equal(named, quant, `${id} vs ${tag}`)
    })
  }

  // A bare id stands in for a hosted route, and none of the routes mapped
  // here runs below 8 bits — so whichever build a family's bare id takes, it
  // is never a 4-bit one, and never the `-mtp-` repackaging of anything.
  // Which of the top builds it takes is what the family is served at: bf16
  // for gemma-4, q8_0 for qwen, whose endpoints are fp8.
  const FLOOR = 'q8_0'
  for (const family of new Set(entries.map(([, tag]) => partsOf(tag).family))) {
    it(`${family}: exactly one bare id, and never a 4-bit build`, () => {
      const mine = entries.filter(([, tag]) => partsOf(tag).family === family)
      const bare = mine.filter(([id]) => !buildIn(id))
      assert.equal(bare.length, 1, `expected one bare id for ${family}, found ${bare.map(([id]) => id).join(', ') || 'none'}`)
      const { quant } = partsOf(bare[0][1])
      assert.ok(PRECISION.indexOf(quant) >= PRECISION.indexOf(FLOOR), `${bare[0][0]} takes ${quant}, below ${FLOOR}`)
    })
  }

  it('leaves the local-only builds unpriced, rather than calling them free', () => {
    // Nobody sells these, so the table has no rate to give — and a zero would
    // be a claim that goes wrong the day one is listed. What a local run
    // costs is the provider's answer, not the table's.
    const million = { ...emptyUsage(), input: 1_000_000, output: 1_000_000 }
    for (const [local] of entries.filter(([id]) => buildIn(id))) {
      assert.equal(calculateCost(local, million), null, local)
    }
    // And the bare ids keep the hosted rate they are sold at.
    assert.ok(calculateCost('google/gemma-4-26b-a4b-it', million) > 0)
  })
})

describe('gpt-6 astra', () => {
  const ASTRA = 'openai/gpt-6-astra'

  it('registers the published $10 / $50 per Mtok and a 128,000 max_tokens', () => {
    assert.equal(baseRate(ASTRA, 'input', 'output'), 10 + 50)
    assert.equal(getMaxTokens(ASTRA), 128_000)
  })

  it('needs no cache-read override — $1.00 per Mtok is already 0.10x of input', () => {
    assert.equal(baseRate(ASTRA, 'cacheRead'), 1)
  })

  it('is thinking-capable and reads an effort knob', () => {
    assert.equal(canThink(ASTRA), true)
    assert.equal(canEffort(ASTRA), true)
    assert.deepEqual(normalizeThinkEffort(ASTRA, true), { useThink: true, useEffort: 'high' })
  })

  it('does not accept the Anthropic task-budgets beta', () => {
    assert.equal(canTaskBudget(ASTRA), false)
  })
})

describe('gpt-6 sol and luna', () => {
  const SOL = 'openai/gpt-6-sol'
  const LUNA = 'openai/gpt-6-luna'

  it('registers the published rates and a 128,000 max_tokens', () => {
    assert.equal(baseRate(SOL, 'input', 'output'), 2 + 10)
    assert.equal(baseRate(LUNA, 'input', 'output'), 0.1 + 0.5)
    for (const model of [SOL, LUNA]) assert.equal(getMaxTokens(model), 128_000)
  })

  it('needs no cache override — reads are 0.10x of input and writes 1.25x', () => {
    assert.equal(baseRate(SOL, 'cacheRead'), 0.2)
    assert.equal(baseRate(LUNA, 'cacheRead'), 0.01)
    assert.equal(baseRate(SOL, 'cacheWrite5m'), 2.5)
    assert.equal(baseRate(LUNA, 'cacheWrite5m'), 0.125)
  })

  it('can turn thinking off, where astra above them cannot', () => {
    // Both take `reasoning_effort: 'none'`; astra floors at `low`.
    for (const model of [SOL, LUNA]) {
      assert.equal(canDisableThink(model), true, model)
      assert.equal(needsExplicitNoThink(model), true, model)
    }
    assert.equal(canDisableThink('openai/gpt-6-astra'), false)
    // Nor on their own -pro rows: pro IS a reasoning mode, so a request
    // that asks for pro and no thinking asks for two opposite things.
    for (const pro of [`${SOL}-pro`, `${LUNA}-pro`]) assert.equal(canDisableThink(pro), false, pro)
  })

  it('is thinking-capable, reads an effort knob, and takes the ladder through max', () => {
    for (const model of [SOL, LUNA]) {
      assert.equal(canThink(model), true, model)
      assert.equal(canEffort(model), true, model)
      assert.deepEqual(effortsFor(model), ['low', 'medium', 'high', 'xhigh', 'max'], model)
      assert.deepEqual(normalizeThinkEffort(model, true), { useThink: true, useEffort: 'high' })
    }
  })

  it('reads the explicit cache breakpoint, as every gpt-5.6-and-later row does', () => {
    for (const model of [SOL, LUNA]) assert.equal(readsCacheBreakpoint(model), true, model)
  })

  it('does not accept the Anthropic task-budgets beta', () => {
    for (const model of [SOL, LUNA]) assert.equal(canTaskBudget(model), false, model)
  })
})

describe('gpt-6.3 astra', () => {
  // OpenAI's flagship from 2026-12-11, at 6.2 Astra's rates and limits.
  const ASTRA = 'openai/gpt-6.3-astra'

  it('registers the published $8 / $40 per Mtok and a 128,000 max_tokens', () => {
    assert.equal(baseRate(ASTRA, 'input', 'output'), 8 + 40)
    assert.equal(getMaxTokens(ASTRA), 128_000)
  })

  it('bills cache reads at the published $0.40, 0.05x of input, and 30-minute writes at $10, 1.25x', () => {
    assert.equal(baseRate(ASTRA, 'cacheRead'), 0.4)
    assert.equal(baseRate(ASTRA, 'cacheWrite5m'), 10)
  })

  it('takes low through max with no off switch, and compacts and reads cache breakpoints as the other GPT-6 rows do', () => {
    assert.deepEqual(effortsFor(ASTRA), ['low', 'medium', 'high', 'xhigh', 'max'])
    assert.equal(canDisableThink(ASTRA), false)
    assert.equal(readsCacheBreakpoint(ASTRA), true)
    assert.equal(compactThresholdFor(ASTRA, 128_000), 794_000)
  })

  it('has no pro row: OpenAI says 6.3 Astra does not support pro mode, and OpenRouter lists no alias', () => {
    assert.equal(reasoningModeFor(ASTRA), undefined)
    assert.equal(KNOWN_MODELS.includes(`${ASTRA}-pro`), false)
  })

  it('leads the OpenAI rows, as it leads OpenAI\'s flagship lineup', () => {
    assert.equal(KNOWN_MODELS.find((id) => id.startsWith('openai/')), ASTRA)
  })
})

describe('gpt-6.2 astra and sol', () => {
  // Astra comes in under GPT-6 Astra's $10 / $50, and Sol at GPT-6.1 Sol's
  // $2 / $10. Both read cache at 0.05x of input, and OpenAI's pages say
  // both reject reasoning effort `none`.
  const ASTRA = 'openai/gpt-6.2-astra'
  const SOL = 'openai/gpt-6.2-sol'

  it('registers the published $8 / $40 and $2 / $10 per Mtok and a 128,000 max_tokens', () => {
    assert.equal(baseRate(ASTRA, 'input', 'output'), 8 + 40)
    assert.equal(baseRate(SOL, 'input', 'output'), 2 + 10)
    for (const model of [ASTRA, SOL]) assert.equal(getMaxTokens(model), 128_000, model)
  })

  it('bills cache reads at 0.05x of input and 30-minute writes at 1.25x', () => {
    assert.equal(baseRate(ASTRA, 'cacheRead'), 0.4)
    assert.equal(baseRate(ASTRA, 'cacheWrite5m'), 10)
    assert.equal(baseRate(SOL, 'cacheRead'), 0.1)
    assert.equal(baseRate(SOL, 'cacheWrite5m'), 2.5)
  })

  it('takes the ladder through max with no off switch, and compacts and reads cache breakpoints as the other GPT-6 rows do', () => {
    for (const model of [ASTRA, SOL, `${ASTRA}-pro`, `${SOL}-pro`]) {
      assert.deepEqual(effortsFor(model), ['low', 'medium', 'high', 'xhigh', 'max'], model)
      assert.equal(canDisableThink(model), false, model)
      assert.equal(readsCacheBreakpoint(model), true, model)
      assert.equal(compactThresholdFor(model, 128_000), 794_000, model)
    }
  })
})

describe('gpt-6.1 sol', () => {
  const SOL61 = 'openai/gpt-6.1-sol'

  it('registers the published $2 / $10 per Mtok and a 128,000 max_tokens', () => {
    assert.equal(baseRate(SOL61, 'input', 'output'), 2 + 10)
    assert.equal(getMaxTokens(SOL61), 128_000)
  })

  it('bills cache reads at the published $0.10, 0.05x of input rather than 0.10x, and writes at 1.25x', () => {
    assert.equal(baseRate(SOL61, 'cacheRead'), 0.1)
    assert.equal(baseRate(SOL61, 'cacheWrite5m'), 2.5)
  })

  it('takes the ladder through max, but cannot turn thinking off as gpt-6 sol can', () => {
    assert.deepEqual(effortsFor(SOL61), ['low', 'medium', 'high', 'xhigh', 'max'])
    assert.equal(canDisableThink(SOL61), false)
    assert.equal(canDisableThink('openai/gpt-6-sol'), true)
  })

  it('reads the explicit cache breakpoint, as every gpt-5.6-and-later row does', () => {
    for (const model of [SOL61, `${SOL61}-pro`]) assert.equal(readsCacheBreakpoint(model), true, model)
  })
})

describe('gpt-6.1 terra', () => {
  const TERRA61 = 'openai/gpt-6.1-terra'

  it('registers the published $1 / $5 per Mtok and a 128,000 max_tokens', () => {
    assert.equal(baseRate(TERRA61, 'input', 'output'), 1 + 5)
    assert.equal(getMaxTokens(TERRA61), 128_000)
  })

  it('bills cache reads at the published $0.05, 0.05x of input as on 6.1 sol, and writes at 1.25x', () => {
    assert.equal(baseRate(TERRA61, 'cacheRead'), 0.05)
    assert.equal(baseRate(TERRA61, 'cacheWrite5m'), 1.25)
  })

  it('takes the ladder through max, and turns thinking off with effort none, as 6.1 sol cannot', () => {
    assert.deepEqual(effortsFor(TERRA61), ['low', 'medium', 'high', 'xhigh', 'max'])
    assert.equal(canDisableThink(TERRA61), true)
    assert.equal(needsExplicitNoThink(TERRA61), true)
    assert.equal(canDisableThink(`${TERRA61}-pro`), false)
  })

  it('reads the explicit cache breakpoint, as every gpt-5.6-and-later row does', () => {
    for (const model of [TERRA61, `${TERRA61}-pro`]) assert.equal(readsCacheBreakpoint(model), true, model)
  })
})

// Two different things are called "pro" here. One is a MODE on another
// model — same weights and same rate, just more tokens spent thinking — so
// the row names its base as the wire model and 'pro' as the mode. The other
// is a model of its own at its own rate, and is simply a row.
describe('openai pro rows', () => {
  const MODES = [
    ['openai/gpt-6.2-astra-pro', 'openai/gpt-6.2-astra'],
    ['openai/gpt-6.2-sol-pro', 'openai/gpt-6.2-sol'],
    ['openai/gpt-6-astra-pro', 'openai/gpt-6-astra'],
    ['openai/gpt-6.1-sol-pro', 'openai/gpt-6.1-sol'],
    ['openai/gpt-6.1-terra-pro', 'openai/gpt-6.1-terra'],
    ['openai/gpt-6-sol-pro', 'openai/gpt-6-sol'],
    ['openai/gpt-6-luna-pro', 'openai/gpt-6-luna'],
    ['openai/gpt-5.6-sol-pro', 'openai/gpt-5.6-sol'],
    ['openai/gpt-5.6-terra-pro', 'openai/gpt-5.6-terra'],
    ['openai/gpt-5.6-luna-pro', 'openai/gpt-5.6-luna'],
  ]
  const OWN_MODEL = ['openai/gpt-5.5-pro', 'openai/gpt-5.4-pro']
  const million = () => ({ ...emptyUsage(), input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000 })

  for (const [pro, base] of MODES) {
    it(`${pro}: priced like ${base} — pro spends more tokens, not more per token`, () => {
      assert.equal(calculateCost(pro, million()), calculateCost(base, million()))
      assert.equal(getMaxTokens(pro), getMaxTokens(base))
      // A row of its own, not an alias: the two answer differently, so they
      // must not share a cache dir.
      assert.equal(resolveModel(pro), pro)
      assert.ok(KNOWN_MODELS.includes(pro))
    })

    it(`${pro}: refuses --no-think, since pro mode has no off switch`, () => {
      // providers.js emits reasoning.mode whenever the row names one, think
      // or not. Without this the flag is waved through and the caller is
      // billed pro-mode reasoning on a run they asked to be non-thinking.
      assert.equal(canDisableThink(pro), false)
    })

    it(`${pro}: names ${base} as its wire model and pro as its mode`, () => {
      assert.equal(wireModelFor(pro), base)
      assert.equal(reasoningModeFor(pro), 'pro')
      // And the base is not itself a mode of anything.
      assert.equal(wireModelFor(base), base)
      assert.equal(reasoningModeFor(base), undefined)
    })
  }

  for (const pro of OWN_MODEL) {
    it(`${pro}: a model of its own rather than a mode`, () => {
      assert.equal(wireModelFor(pro), pro)
      assert.equal(reasoningModeFor(pro), undefined)
      // Priced far above the row it is named after, which is the thing that
      // says it is a different model rather than the same one thinking harder.
      assert.ok(calculateCost(pro, million()) > calculateCost(pro.replace('-pro', ''), million()), pro)
    })
  }

  it('leaves every other row its own wire model, with no mode', () => {
    for (const model of ['anthropic/claude-opus-5', 'openai/gpt-4.1-mini', 'nobody/nothing']) {
      assert.equal(wireModelFor(model), model, model)
      assert.equal(reasoningModeFor(model), undefined, model)
    }
  })
})

describe('newer OpenAI models (gpt-5.6 Sol / Terra / Luna)', () => {
  const FAMILY = ['openai/gpt-5.6-sol', 'openai/gpt-5.6-terra', 'openai/gpt-5.6-luna']

  it('registers each with a 128,000 max_tokens', () => {
    for (const model of FAMILY) assert.equal(getMaxTokens(model), 128_000)
  })

  it('is thinking-capable and reads an effort knob (non-Anthropic thinking model)', () => {
    for (const model of FAMILY) {
      assert.equal(canThink(model), true, model)
      assert.equal(canEffort(model), true, model)
      // think=true defaults effort to "high", same as gpt-5.5.
      assert.deepEqual(normalizeThinkEffort(model, true), { useThink: true, useEffort: 'high' })
    }
  })

  it('does not accept the Anthropic task-budgets beta', () => {
    for (const model of FAMILY) assert.equal(canTaskBudget(model), false, model)
  })

  it('prices each tier per the published rates (per Mtok in + out)', () => {
    // Sol's promotional $4 / $20 ended on 2026-11-30.
    assert.equal(baseRate('openai/gpt-5.6-sol', 'input', 'output'), 5 + 30)
    assert.equal(baseRate('openai/gpt-5.6-terra', 'input', 'output'), 2 + 12)
    assert.equal(baseRate('openai/gpt-5.6-luna', 'input', 'output'), 0.2 + 1.2)
  })
})

describe('gpt cyber', () => {
  // All need OpenAI's Daybreak Red access, and 6.2 a separate approval on
  // top. OpenRouter serves none (it lists 6.2, with no endpoint behind it),
  // so the rows are vendorOnly. With no `access_programs` sent, OpenAI
  // selects daybreak_red for its Red models. Their pages list no effort
  // levels, but Bedrock's cards and OpenRouter do: low through max, and
  // `none` on all but 6.2. None is documented for compaction.
  const CYBER62 = 'openai/gpt-6.2-cyber'
  const CYBER6 = 'openai/gpt-6-cyber'
  const CYBER56 = 'openai/gpt-5.6-cyber'
  const bill = (model, fields) => calculateCost(model, { ...emptyUsage(), ...fields })

  it('prices at OpenAI\'s $20 / $100 and $12.50 / $75 per Mtok, reads at 0.10x and 30-minute writes at 1.25x', () => {
    assert.equal(bill(CYBER6, { input: 100_000, output: 100_000 }), 2 + 10)
    assert.equal(bill(CYBER6, { cacheRead: 100_000 }), 0.2)
    assert.equal(bill(CYBER6, { cacheWrite5m: 100_000 }), 2.5)
    assert.equal(bill(CYBER56, { input: 100_000, output: 100_000 }), 1.25 + 7.5)
    assert.equal(bill(CYBER56, { cacheRead: 100_000 }), 0.125)
    assert.equal(bill(CYBER56, { cacheWrite5m: 100_000 }), 1.5625)
  })

  it('prices gpt-6.2-cyber at $40 / $200 per Mtok, reads at $2, 0.05x input, and 30-minute writes at $50', () => {
    assert.equal(baseRate(CYBER62, 'input'), 40)
    assert.equal(baseRate(CYBER62, 'output'), 200)
    assert.equal(baseRate(CYBER62, 'cacheRead'), 2)
    assert.equal(baseRate(CYBER62, 'cacheWrite5m'), 50)
  })

  it('bills gpt-6.2-cyber past 272K at $80 input, $300 output, $4 cached and $100 writes', () => {
    assert.equal(bill(CYBER62, { input: 1_000_000 }), 80)
    assert.equal(bill(CYBER62, { input: 1_000_000, output: 1_000_000 }), 80 + 300)
    assert.equal(bill(CYBER62, { cacheRead: 1_000_000 }), 4)
    assert.equal(bill(CYBER62, { cacheWrite5m: 1_000_000 }), 100)
  })

  it('bills gpt-6-cyber past 272K at 2x input and cache and 1.5x output, on the whole request', () => {
    assert.equal(bill(CYBER6, { input: 300_000, output: 100_000 }), 12 + 15)
    assert.equal(bill(CYBER6, { input: 200_000, cacheRead: 125_000 }), 8 + 0.5)
  })

  it('bills gpt-5.6-cyber flat, its input stopping at 272K', () => {
    assert.equal(bill(CYBER56, { input: 1_000_000 }), 12.5)
  })

  it('takes 128K of output and explicit cache breakpoints, and no compaction', () => {
    for (const model of [CYBER62, CYBER6, CYBER56]) {
      assert.equal(getMaxTokens(model), 128_000, model)
      assert.equal(readsCacheBreakpoint(model), true, model)
      assert.equal(compactThresholdFor(model), undefined, model)
    }
  })

  it('takes the default ladder, with an off switch on all but gpt-6.2-cyber', () => {
    for (const model of [CYBER62, CYBER6, CYBER56]) {
      assert.equal(canDisableThink(model), model !== CYBER62, model)
      assert.deepEqual(effortsFor(model), ['low', 'medium', 'high', 'xhigh', 'max'], model)
    }
  })
})

describe('resolveModel (alias canonicalization)', () => {
  it('maps the gpt-5.6 alias to the concrete Sol tier', () => {
    assert.equal(resolveModel('openai/gpt-5.6'), 'openai/gpt-5.6-sol')
  })

  it('maps bare kimi-k3 — the id Moonshot\'s own docs use — to the registry row', () => {
    assert.equal(resolveModel('kimi-k3'), 'moonshotai/kimi-k3')
    // Why the alias earns its place: unresolved, every lookup takes a wrong
    // default, and the worst is canThink — thinking would switch OFF on a
    // model that always reasons and bills for it.
    assert.equal(canThink('kimi-k3'), false)
    assert.equal(getMaxTokens('kimi-k3'), 64 * 1024) // DEFAULT_MAX_TOKENS
    assert.equal(calculateCost('kimi-k3', { ...emptyUsage(), input: 1_000_000 }), null)
    assert.equal(canThink(resolveModel('kimi-k3')), true)
    assert.equal(getMaxTokens(resolveModel('kimi-k3')), 131_072)
    assert.equal(calculateCost(resolveModel('kimi-k3'), { ...emptyUsage(), input: 1_000_000 }), 3)
  })

  it('passes a non-alias model through unchanged', () => {
    assert.equal(resolveModel('openai/gpt-5.6-terra'), 'openai/gpt-5.6-terra')
    assert.equal(resolveModel('anthropic/claude-opus-4.8'), 'anthropic/claude-opus-4.8')
    assert.equal(resolveModel('made/up-model'), 'made/up-model')
  })

  it('the alias is not itself a registry row — resolving is what makes it usable', () => {
    // Unresolved, the alias falls back to defaults (no price, default max
    // tokens); the resolved id is the registered, priced tier.
    assert.equal(getMaxTokens('openai/gpt-5.6'), 64 * 1024) // DEFAULT_MAX_TOKENS
    const usage = { ...emptyUsage(), input: 1_000_000, output: 1_000_000 }
    assert.equal(calculateCost('openai/gpt-5.6', usage), null)
    assert.equal(getMaxTokens(resolveModel('openai/gpt-5.6')), 128_000)
    assert.equal(baseRate(resolveModel('openai/gpt-5.6'), 'input', 'output'), 5 + 30)
  })
})

describe('Kimi K3.1 Pro (moonshotai/kimi-k3.1-pro)', () => {
  const MODEL = 'moonshotai/kimi-k3.1-pro'
  const bill = (legs) => calculateCost(MODEL, { ...emptyUsage(), ...legs })

  it("prices at Moonshot's $2 / $10 per Mtok, with no tier past any context length", () => {
    assert.equal(bill({ input: 1_000_000, output: 1_000_000 }), 2 + 10)
  })

  it('bills cache hits at $0.20, a 5-minute write at the input rate, and a 1-hour one at 2x', () => {
    // Moonshot charges $2.00 for a 5m write, not the 1.25x ($2.50) default.
    assert.equal(bill({ cacheRead: 1_000_000 }), 0.2)
    assert.equal(bill({ cacheWrite5m: 1_000_000 }), 2)
    assert.equal(bill({ cacheWrite1h: 1_000_000 }), 4)
  })

  it("caps output at Moonshot's max_completion_tokens default", () => {
    assert.equal(getMaxTokens(MODEL), 131_072)
  })

  it('always reasons, at low, high or max', () => {
    assert.equal(canThink(MODEL), true)
    assert.equal(canDisableThink(MODEL), false)
    assert.deepEqual(effortsFor(MODEL), ['low', 'high', 'max'])
  })

  it('resolves the bare id Moonshot\'s docs use', () => {
    assert.equal(resolveModel('kimi-k3.1-pro'), MODEL)
    assert.equal(isRecognizedModel('kimi-k3.1-pro'), true)
  })
})

describe('Kimi K3.2 Flash (moonshotai/kimi-k3.2-flash)', () => {
  const MODEL = 'moonshotai/kimi-k3.2-flash'
  const bill = (legs) => calculateCost(MODEL, { ...emptyUsage(), ...legs })

  it("prices at Moonshot's $0.30 / $1.20 per Mtok, with no tier past any context length", () => {
    assert.equal(bill({ input: 1_000_000 }), 0.3)
    assert.equal(bill({ output: 1_000_000 }), 1.2)
  })

  it('bills cache hits at $0.006, 0.02x input, a 5-minute write at the input rate, and a 1-hour one at 2x', () => {
    assert.equal(bill({ cacheRead: 1_000_000 }), 0.006)
    assert.equal(bill({ cacheWrite5m: 1_000_000 }), 0.3)
    assert.equal(bill({ cacheWrite1h: 1_000_000 }), 0.6)
  })

  it("caps output at Moonshot's max_completion_tokens default", () => {
    assert.equal(getMaxTokens(MODEL), 131_072)
  })

  it('always reasons, at five levels where K3.1 Pro and K3 have three', () => {
    assert.equal(canThink(MODEL), true)
    assert.equal(canDisableThink(MODEL), false)
    assert.deepEqual(effortsFor(MODEL), ['low', 'medium', 'high', 'xhigh', 'max'])
  })

  it('resolves the bare id Moonshot\'s docs use', () => {
    assert.equal(resolveModel('kimi-k3.2-flash'), MODEL)
    assert.equal(isRecognizedModel('kimi-k3.2-flash'), true)
  })
})

describe('Kimi K3 (moonshotai/kimi-k3)', () => {
  const MODEL = 'moonshotai/kimi-k3'

  it("caps output at Moonshot's max_completion_tokens default, not the 1M context", () => {
    // The registry value is an OUTPUT budget. K3's context window is
    // 1,048,576 and max_completion_tokens may be raised that far, but its
    // documented default — and a sane per-request cap — is 131,072.
    assert.equal(getMaxTokens(MODEL), 131_072)
  })

  it('is thinking-capable and reads an effort knob (non-Anthropic thinking model)', () => {
    assert.equal(canThink(MODEL), true)
    assert.equal(canEffort(MODEL), true)
    assert.equal(canAdaptive(MODEL), false) // 'adaptive' is the Anthropic wire form
    assert.deepEqual(normalizeThinkEffort(MODEL, true), { useThink: true, useEffort: 'high' })
  })

  it('does not accept the Anthropic task-budgets beta', () => {
    assert.equal(canTaskBudget(MODEL), false)
  })

  it("prices at Moonshot's list rate, with cache hits at a tenth of fresh input", () => {
    const usage = { ...emptyUsage(), input: 1_000_000, output: 1_000_000 }
    assert.equal(calculateCost(MODEL, usage), 3 + 15)
    // $0.30 per Mtok cache-hit input — the 0.10x cacheRead multiplier lands
    // exactly on Moonshot's published cached-input price.
    assert.equal(calculateCost(MODEL, { ...emptyUsage(), cacheRead: 1_000_000 }), 0.3)
  })

  it('bills a 5-minute cache write at the input rate and a 1-hour one at 2x, as Moonshot does', () => {
    // $3.00 and $6.00 per Mtok, not the 1.25x ($3.75) default for the 5m leg.
    assert.equal(calculateCost(MODEL, { ...emptyUsage(), cacheWrite5m: 1_000_000 }), 3)
    assert.equal(calculateCost(MODEL, { ...emptyUsage(), cacheWrite1h: 1_000_000 }), 6)
  })

  it('is a paid model — usable without --free, rejected with it', () => {
    assert.doesNotThrow(() => validateModel(MODEL))
    assert.throws(() => validateModel(MODEL, { free: true }), /is not free/u)
  })
})

describe('Gemma 4 (google/gemma-4-31b-it, google/gemma-4-26b-a4b-it)', () => {
  const PAID = ['google/gemma-4-31b-it', 'google/gemma-4-26b-a4b-it']
  const FREE = ['google/gemma-4-31b-it:free', 'google/gemma-4-26b-a4b-it:free']
  const ALL = [...PAID, ...FREE]

  it('registers all four rows, paid tier and free endpoint alike', () => {
    for (const model of ALL) {
      assert.ok(KNOWN_MODELS.includes(model), model)
      assert.equal(isRecognizedModel(model), true, model)
    }
  })

  it('caps output at 128k on every row — the free endpoint serves the same weights', () => {
    for (const model of ALL) assert.equal(getMaxTokens(model), 128 * 1024, model)
  })

  it('prices the paid rows per Mtok in + out, and charges nothing for the free ones', () => {
    const usage = { ...emptyUsage(), input: 1_000_000, output: 1_000_000 }
    // Google now serves 26B on OpenRouter, so it takes Google's rate; 31B
    // still has no Google endpoint and takes the listed one, DeepInfra's.
    assert.equal(calculateCost('google/gemma-4-31b-it', usage), 0.2 + 0.4)
    assert.equal(calculateCost('google/gemma-4-26b-a4b-it', usage), 0.15 + 0.6)
    for (const model of FREE) assert.equal(calculateCost(model, usage), 0, model)
  })

  it('thinks and reads an effort knob on the free rows too', () => {
    for (const model of ALL) {
      assert.equal(canThink(model), true, model)
      assert.equal(canEffort(model), true, model)
      assert.equal(canAdaptive(model), false, model)
      assert.deepEqual(normalizeThinkEffort(model, true), { useThink: true, useEffort: 'high' })
    }
  })

  it('takes the default effort ladder — no gemma row narrows it', () => {
    for (const model of ALL) assert.deepEqual(effortsFor(model), ['low', 'medium', 'high', 'xhigh', 'max'], model)
  })

  it('gates each row on --free in the direction its price says', () => {
    for (const model of PAID) {
      assert.doesNotThrow(() => validateModel(model))
      assert.throws(() => validateModel(model, { free: true }), /is not free/u)
    }
    for (const model of FREE) {
      assert.doesNotThrow(() => validateModel(model, { free: true }))
      assert.throws(() => validateModel(model), /requires --free flag/u)
    }
  })

  it('does not accept the Anthropic task-budgets beta', () => {
    for (const model of ALL) assert.equal(canTaskBudget(model), false, model)
  })
})

describe('grok 4.7, 4.6 and 4.5', () => {
  // xAI prices all three at $2 / $6 and caps them at a 500K window; only
  // 4.5's cache reads differ.
  for (const [GROK, cached] of [['x-ai/grok-4.7', 0.5], ['x-ai/grok-4.6', 0.5], ['x-ai/grok-4.5', 0.3]]) {
    const bill = (fields) => calculateCost(GROK, { ...emptyUsage(), ...fields })

    it(`${GROK}: registers xAI's published $2 / $6 per Mtok, $${cached} cache reads and a 128k max_tokens`, () => {
      assert.equal(bill({ input: 100_000, output: 100_000 }), 0.2 + 0.6)
      assert.equal(bill({ cacheRead: 1_000 }), (1_000 * cached) / 1_000_000)
      assert.equal(getMaxTokens(GROK), 128 * 1024)
    })

    it(`${GROK}: doubles every leg once the prompt reaches 200,000 tokens, on the whole request`, () => {
      // xAI: "Requests whose prompt reaches 200k tokens are billed at the
      // higher rate" -- 200,000 itself included.
      assert.equal(bill({ input: 199_999 }), (199_999 * 2) / 1_000_000)
      assert.equal(bill({ input: 200_000 }), 0.8)
      assert.equal(bill({ input: 1_000_000, output: 1_000_000 }), 4 + 12)
      assert.equal(bill({ cacheRead: 1_000_000 }), cached * 2)
    })

    it(`${GROK}: always reasons, at the four efforts xAI lists`, () => {
      assert.equal(canThink(GROK), true)
      assert.equal(canDisableThink(GROK), false)
      assert.deepEqual(effortsFor(GROK), ['low', 'medium', 'high', 'xhigh'])
      assert.deepEqual(normalizeThinkEffort(GROK, true), { useThink: true, useEffort: 'high' })
    })
  }
})

describe('glm 5.4 and 5.3', () => {
  // Z.ai prices 5.4 as it does 5.3, and gives it 5.3's text parameters and
  // forced thinking.
  for (const GLM of ['z-ai/glm-5.4', 'z-ai/glm-5.3']) {
    it(`${GLM}: registers Z.ai's published $1.40 / $4.40 per Mtok, $0.26 cache reads and a 128k max_tokens`, () => {
      assert.equal(baseRate(GLM, 'input', 'output'), 1.4 + 4.4)
      assert.equal(baseRate(GLM, 'cacheRead'), 0.26)
      assert.equal(getMaxTokens(GLM), 128 * 1024)
    })

    it(`${GLM}: always reasons, at low, high or max`, () => {
      assert.equal(canThink(GLM), true)
      assert.equal(canDisableThink(GLM), false)
      assert.deepEqual(effortsFor(GLM), ['low', 'high', 'max'])
      assert.deepEqual(normalizeThinkEffort(GLM, true), { useThink: true, useEffort: 'high' })
    })
  }
})

describe('glm 5.3 flash', () => {
  const FLASH = 'z-ai/glm-5.3-flash'
  const bill = (field) => calculateCost(FLASH, { ...emptyUsage(), [field]: 1_000_000 })

  it("registers Z.ai's own $0.15 / $0.50 per Mtok, $0.03 cache reads and a 128k max_tokens", () => {
    // OpenRouter's headline price is a third-party fp4 host's; the row takes
    // Z.ai's.
    assert.equal(bill('input'), 0.15)
    assert.equal(bill('output'), 0.5)
    assert.equal(bill('cacheRead'), 0.03)
    assert.equal(getMaxTokens(FLASH), 128 * 1024)
  })

  it('always reasons, at low, high or max, as glm 5.3 does', () => {
    assert.equal(canThink(FLASH), true)
    assert.equal(canDisableThink(FLASH), false)
    assert.deepEqual(effortsFor(FLASH), ['low', 'high', 'max'])
  })
})

describe('qwen open-weight rows at Alibaba\'s OpenRouter rate', () => {
  const bill = (model, field) => calculateCost(model, { ...emptyUsage(), [field]: 1_000_000 })

  for (const [model, input, output, cacheRead] of [
    ['qwen/qwen3.8-2.4t-a95b', 2, 6, 0.25],
    ['qwen/qwen3.8-27b', 0.425, 2.55, 0.085],
    ['qwen/qwen3.6-27b', 0.45, 2.7, undefined],
  ]) {
    it(`${model}: $${input} / $${output}${cacheRead === undefined ? '' : `, cache reads $${cacheRead}`}`, () => {
      assert.equal(bill(model, 'input'), input)
      assert.equal(bill(model, 'output'), output)
      if (cacheRead !== undefined) assert.equal(bill(model, 'cacheRead'), cacheRead)
    })
  }
})

describe('qwen4 35b a3b', () => {
  // Qwen4's open-weight model, on Qwen4 Max's architecture and controls.
  const A3B = 'qwen/qwen4-35b-a3b'
  const bill = (field) => calculateCost(A3B, { ...emptyUsage(), [field]: 1_000_000 })

  it("registers Alibaba's international $0.06 / $0.36 per Mtok and a 128k max_tokens", () => {
    assert.equal(bill('input'), 0.06)
    assert.equal(bill('output'), 0.36)
    assert.equal(getMaxTokens(A3B), 128 * 1024)
  })

  it('bills cache hits at $0.003, 0.05x of input, and both writes at the usual 1.25x and 2x', () => {
    assert.equal(bill('cacheRead'), 0.003)
    assert.equal(bill('cacheWrite5m'), 0.075)
    assert.equal(bill('cacheWrite1h'), 0.12)
  })

  it('thinks by default, switches off, and takes low, high or xhigh', () => {
    // The model card's levels are xhigh, high, low and off, defaulting to
    // high; off is enable_thinking false.
    assert.equal(canThink(A3B), true)
    assert.equal(needsExplicitNoThink(A3B), true)
    assert.deepEqual(effortsFor(A3B), ['low', 'high', 'xhigh'])
    assert.deepEqual(normalizeThinkEffort(A3B, true), { useThink: true, useEffort: 'high' })
  })

  it('sits after the featured Qwen4 Max and Qwen3.8 Flash, above the outdated Qwen3.8 Max', () => {
    const order = KNOWN_MODELS.filter((id) => ['qwen/qwen4-max', 'qwen/qwen3.8-flash', A3B, 'qwen/qwen3.8-max'].includes(id))
    assert.deepEqual(order, ['qwen/qwen4-max', 'qwen/qwen3.8-flash', A3B, 'qwen/qwen3.8-max'])
  })
})

describe('qwen4 max', () => {
  const MAX = 'qwen/qwen4-max'
  const bill = (field) => calculateCost(MAX, { ...emptyUsage(), [field]: 1_000_000 })

  // Alibaba's OpenRouter endpoint runs 5% off its $1.50 / $4.50 list price,
  // with no end date given. Recheck it, and return to the list price when
  // the discount ends.
  it("registers Alibaba's promotional $1.425 / $4.275 per Mtok, one tier across the 1M window, and a 128k max_tokens", () => {
    assert.equal(bill('input'), 1.425)
    assert.equal(bill('output'), 4.275)
    assert.equal(getMaxTokens(MAX), 128 * 1024)
  })

  it('bills cache reads at $0.07125, 0.05x of input, and both writes at the usual 1.25x and 2x', () => {
    assert.equal(bill('cacheRead'), 0.07125)
    assert.equal(bill('cacheWrite5m'), 1.78125)
    assert.equal(bill('cacheWrite1h'), 2.85)
  })

  it('thinks by default, switches off, and takes the three efforts Alibaba names', () => {
    // Alibaba maps medium to high and max to xhigh; offering those would
    // swap the level silently, so the row names only low, high and xhigh.
    assert.equal(canThink(MAX), true)
    assert.equal(needsExplicitNoThink(MAX), true)
    assert.deepEqual(effortsFor(MAX), ['low', 'high', 'xhigh'])
    assert.deepEqual(normalizeThinkEffort(MAX, true), { useThink: true, useEffort: 'high' })
    assert.throws(() => resolveThinkEffort(MAX, true, 'medium'), /--effort medium is not supported by model\. Use: low, high, xhigh/u)
  })
})

describe('qwen3.8 max', () => {
  const MAX = 'qwen/qwen3.8-max'

  it("registers Alibaba's published $2 / $6 per Mtok and a 128k max_tokens", () => {
    assert.equal(baseRate(MAX, 'input', 'output'), 2 + 6)
    assert.equal(getMaxTokens(MAX), 128 * 1024)
  })

  it("bills cache reads at $0.25, outside Alibaba's usual 10%, and writes at its 125%", () => {
    assert.equal(baseRate(MAX, 'cacheRead'), 0.25)
    assert.equal(baseRate(MAX, 'cacheWrite5m'), 2.5)
  })

  it('always reasons, on the default effort ladder', () => {
    assert.equal(canThink(MAX), true)
    assert.equal(canDisableThink(MAX), false)
    assert.deepEqual(effortsFor(MAX), ['low', 'medium', 'high', 'xhigh', 'max'])
  })
})

describe('qwen3.8 flash', () => {
  const FLASH = 'qwen/qwen3.8-flash'
  const bill = (field) => calculateCost(FLASH, { ...emptyUsage(), [field]: 1_000_000 })

  it("registers Alibaba's international $0.15 / $0.47 per Mtok, its $0.016 cache reads and $0.20 cache writes", () => {
    assert.equal(bill('input'), 0.15)
    assert.equal(bill('output'), 0.47)
    assert.equal(bill('cacheRead'), 0.016)
    assert.equal(bill('cacheWrite5m'), 0.2)
    assert.equal(getMaxTokens(FLASH), 128 * 1024)
  })

  it('thinks by default with no effort knob, and switches off', () => {
    // Hybrid thinking, on by default; OpenRouter takes `reasoning` for it
    // but no `reasoning_effort`.
    assert.equal(canThink(FLASH), true)
    assert.equal(canEffort(FLASH), false)
    assert.deepEqual(resolveThinkEffort(FLASH, true), { useThink: true, useEffort: undefined })
    assert.throws(() => resolveThinkEffort(FLASH, true, 'high'), /--effort is not supported/u)
    assert.equal(needsExplicitNoThink(FLASH), true)
  })
})

describe('deepseek v4', () => {
  const PRO = 'deepseek/deepseek-v4-pro'
  const FLASH = 'deepseek/deepseek-v4.1-flash'

  it("registers DeepSeek's published peak rates and its 384K max output", () => {
    assert.equal(baseRate(PRO, 'input', 'output'), 1.32 + 3.96)
    assert.equal(baseRate(FLASH, 'input', 'output'), 0.3 + 1.2)
    for (const model of [PRO, FLASH]) assert.equal(getMaxTokens(model), 384 * 1024, model)
  })

  it('bills cache hits at the published rate, well under 0.10x of input', () => {
    assert.equal(baseRate(PRO, 'cacheRead'), 0.044)
    assert.equal(baseRate(FLASH, 'cacheRead'), 0.006)
  })

  it('thinks, and can be switched off', () => {
    for (const model of [PRO, FLASH]) {
      assert.equal(canThink(model), true, model)
      assert.equal(canDisableThink(model), true, model)
    }
  })

  it('takes low, high or max on flash, and high or xhigh on pro, as OpenRouter serves each id', () => {
    assert.deepEqual(effortsFor(FLASH), ['low', 'high', 'max'])
    assert.deepEqual(effortsFor(PRO), ['high', 'xhigh'])
  })
})

describe('amazon ergo', () => {
  // Amazon's rate on Bedrock, its own endpoint on OpenRouter: $1 / $3 per
  // Mtok, $0.03 cache reads, and 30-minute cache writes at $1.25.
  const ERGO = 'amazon/ergo-1.0'
  const bill = (field) => calculateCost(ERGO, { ...emptyUsage(), [field]: 1_000_000 })

  it("prices at Amazon's $1 / $3 per Mtok, cache reads at $0.03 and writes at the usual 1.25x", () => {
    assert.equal(bill('input'), 1)
    assert.equal(bill('output'), 3)
    assert.equal(bill('cacheRead'), 0.03)
    assert.equal(bill('cacheWrite5m'), 1.25)
  })

  it('registers its 128K of output', () => {
    assert.equal(getMaxTokens(ERGO), 128 * 1024)
  })

  it('always reasons, with no effort to set and no off switch', () => {
    // Amazon's model card: a fixed reasoning effort. OpenRouter takes
    // `reasoning` for it but no `reasoning_effort`, and `none` returns a 400.
    assert.equal(canThink(ERGO), true)
    assert.equal(canEffort(ERGO), false)
    assert.equal(canDisableThink(ERGO), false)
    assert.deepEqual(resolveThinkEffort(ERGO, true), { useThink: true, useEffort: undefined })
    assert.throws(() => resolveThinkEffort(ERGO, true, 'high'), /--effort is not supported/u)
  })
})

describe('meta muse wonder', () => {
  const WONDER = 'meta/muse-wonder'

  it('prices at Meta\'s $4 / $20 per Mtok, with cached input at $0.20, 0.05x of input', () => {
    assert.equal(baseRate(WONDER, 'input', 'output'), 4 + 20)
    assert.equal(baseRate(WONDER, 'cacheRead'), 0.2)
  })

  it('registers a 128K output default, leaving the shared window room for the prompt', () => {
    // Meta publishes no cap beyond the 1,048,576-token window that prompt and
    // output share. OpenRouter's endpoint takes up to 943,718, but as the
    // default that would leave ~105K for the prompt.
    assert.equal(getMaxTokens(WONDER), 128 * 1024)
  })

  it('reasons on every request, on the ladder through max', () => {
    assert.equal(canThink(WONDER), true)
    assert.equal(canDisableThink(WONDER), false)
    assert.deepEqual(effortsFor(WONDER), ['low', 'medium', 'high', 'xhigh', 'max'])
  })
})

describe('meta muse ember', () => {
  const EMBER = 'meta/muse-ember'
  const bill = (fields) => calculateCost(EMBER, { ...emptyUsage(), ...fields })

  it("prices at Meta's $0.10 / $0.50 per Mtok, with cached input at $0.004, to 200K of input", () => {
    assert.equal(bill({ input: 200_000 }), 0.02)
    assert.equal(bill({ output: 1_000_000 }), 0.5)
    assert.equal(bill({ cacheRead: 200_000 }), 0.0008)
  })

  it('bills every leg at 3x past 200,000 prompt tokens, cached ones included, on the whole request', () => {
    // Meta's long-context card: $0.30 / $1.50, with cached input at $0.012.
    assert.equal(bill({ input: 200_001 }), (200_001 * 0.1 * 3) / 1_000_000)
    assert.equal(bill({ input: 1_000_000, output: 1_000_000 }), 0.3 + 1.5)
    assert.equal(bill({ cacheRead: 1_000_000 }), 0.012)
  })

  it('registers a 128K output default, well under the 524,288 Meta allows', () => {
    assert.equal(getMaxTokens(EMBER), 128 * 1024)
  })

  it('reasons on every request, on the ladder through max', () => {
    // Effort runs minimal to max, defaulting to max; none returns a 400.
    assert.equal(canThink(EMBER), true)
    assert.equal(canDisableThink(EMBER), false)
    assert.deepEqual(effortsFor(EMBER), ['low', 'medium', 'high', 'xhigh', 'max'])
  })
})

describe('mistral 5 nano and flash', () => {
  // Mistral's preview prices are $0.105 / $0.30 for Nano and $0.21 / $0.60
  // for Flash, with cached input at $0.0125 and $0.025, about 0.12x. Its
  // OpenRouter endpoint runs both 50% off, with no end date given: recheck,
  // and return to Mistral's prices when the discount ends. The separate
  // `contributor` endpoint, 20% lower again, is not the rate used here.
  const NANO = 'mistralai/mistral-5-nano'
  const FLASH = 'mistralai/mistral-5-flash'
  const bill = (model, field) => calculateCost(model, { ...emptyUsage(), [field]: 1_000_000 })

  for (const [model, input, output, cached] of [[NANO, 0.0525, 0.15, 0.00625], [FLASH, 0.105, 0.3, 0.0125]]) {
    it(`${model}: prices at half of Mistral's rate, $${input} / $${output} per Mtok with $${cached} cached`, () => {
      assert.equal(bill(model, 'input'), input)
      assert.equal(bill(model, 'output'), output)
      assert.equal(bill(model, 'cacheRead'), cached)
    })
  }

  it('registers 256K of output on both', () => {
    for (const model of [NANO, FLASH]) assert.equal(getMaxTokens(model), 256 * 1024, model)
  })

  it('reasons at low, high or max, defaulting to high, with no off switch', () => {
    // The model cards list Low / High / Max (default High) and no none.
    for (const model of [NANO, FLASH]) {
      assert.equal(canThink(model), true, model)
      assert.deepEqual(effortsFor(model), ['low', 'high', 'max'], model)
      assert.deepEqual(normalizeThinkEffort(model, true), { useThink: true, useEffort: 'high' }, model)
      assert.equal(canDisableThink(model), false, model)
    }
  })

  it('runs Flash, Nano, then Large 4', () => {
    const lineup = [FLASH, NANO, 'mistralai/mistral-large-4-0']
    assert.deepEqual(KNOWN_MODELS.filter((id) => lineup.includes(id)), lineup)
  })
})

describe('mistral large 4', () => {
  // GA now, at $0.70 / $2.10 with cached input at $0.07, the usual 0.10x,
  // in place of the preview's $0.68 / $2.09 sale price.
  const LARGE4 = 'mistralai/mistral-large-4-0'
  const bill = (field) => calculateCost(LARGE4, { ...emptyUsage(), [field]: 1_000_000 })

  it("prices at Mistral's $0.70 / $2.10 per Mtok, with cached input at $0.07", () => {
    assert.equal(bill('input'), 0.7)
    assert.equal(bill('output'), 2.1)
    assert.equal(bill('cacheRead'), 0.07)
  })

  it('registers its 256K of output', () => {
    assert.equal(getMaxTokens(LARGE4), 256 * 1024)
  })

  it('reasons at low, medium or high, with no off switch now that none is gone', () => {
    // The preview's none / high pair became low / medium / high, and
    // Mistral says Large 4 does not accept none.
    assert.equal(canThink(LARGE4), true)
    assert.deepEqual(effortsFor(LARGE4), ['low', 'medium', 'high'])
    assert.deepEqual(normalizeThinkEffort(LARGE4, true), { useThink: true, useEffort: 'high' })
    assert.equal(canDisableThink(LARGE4), false)
    assert.equal(needsExplicitNoThink(LARGE4), false)
  })
})

describe('xiaomi mimo v2.6', () => {
  const PRO = 'xiaomi/mimo-v2.6-pro'
  const FLASH = 'xiaomi/mimo-v2.6-flash'

  it('prices pro and flash at Xiaomi\'s published rates, with 128K of output', () => {
    assert.equal(baseRate(PRO, 'input', 'output'), 0.435 + 0.87)
    assert.equal(baseRate(FLASH, 'input', 'output'), 0.14 + 0.28)
    for (const model of [PRO, FLASH]) assert.equal(getMaxTokens(model), 128 * 1024, model)
  })

  it('bills cache hits at the published rate, far under 0.10x of input', () => {
    assert.equal(baseRate(PRO, 'cacheRead'), 0.0036)
    assert.equal(baseRate(FLASH, 'cacheRead'), 0.0028)
  })

  it('thinks by default, and can be switched off', () => {
    for (const model of [PRO, FLASH]) {
      assert.equal(canThink(model), true, model)
      assert.equal(canDisableThink(model), true, model)
      assert.equal(needsExplicitNoThink(model), true, model)
    }
  })
})

describe('effortsFor / EFFORT_LEVELS', () => {
  // Every model that narrows, so the subset/'manual' checks below can't drift
  // past a row added later.
  const NARROWED = [
    'moonshotai/kimi-k3',
    'x-ai/grok-4.7', 'z-ai/glm-5.4', 'z-ai/glm-5.3',
    'deepseek/deepseek-v4-pro', 'deepseek/deepseek-v4.1-flash',
    'openai/gpt-5.5', 'openai/gpt-5.5-pro',
    'openai/gpt-5.4', 'openai/gpt-5.4-nano', 'openai/gpt-5.4-mini', 'openai/gpt-5.4-pro',
    'openai/gpt-5.3-codex',
  ]

  it('narrows K3 to the three levels its reasoning_effort takes', () => {
    assert.deepEqual(effortsFor('moonshotai/kimi-k3'), ['low', 'high', 'max'])
  })

  it('resolves aliases first, so the bare id narrows the same', () => {
    assert.deepEqual(effortsFor('kimi-k3'), effortsFor('moonshotai/kimi-k3'))
    // openai/gpt-5.6 is an alias of the Sol variant, which takes max.
    assert.deepEqual(effortsFor('openai/gpt-5.6'), effortsFor('openai/gpt-5.6-sol'))
  })

  it('gates max to the gpt-5.6 family and gpt-6', () => {
    for (const model of ['openai/gpt-6-astra', 'openai/gpt-6-astra-pro', 'openai/gpt-5.6-sol', 'openai/gpt-5.6-terra', 'openai/gpt-5.6-luna']) {
      assert.ok(effortsFor(model).includes('max'), model)
    }
    for (const model of ['openai/gpt-5.5', 'openai/gpt-5.4', 'openai/gpt-5.4-pro', 'openai/gpt-5.3-codex']) {
      assert.equal(effortsFor(model).includes('max'), false, model)
    }
  })

  it('gates xhigh to gpt-5.6 / 5.5 / 5.4 and 5.3-codex', () => {
    for (const model of ['openai/gpt-5.6-sol', 'openai/gpt-5.5', 'openai/gpt-5.4', 'openai/gpt-5.4-mini', 'openai/gpt-5.3-codex']) {
      assert.ok(effortsFor(model).includes('xhigh'), model)
    }
  })

  it('starts the pro models of their own at medium, as OpenAI lists them', () => {
    for (const model of ['openai/gpt-5.5-pro', 'openai/gpt-5.4-pro']) {
      assert.deepEqual(effortsFor(model), ['medium', 'high', 'xhigh'], model)
    }
  })

  it('offers manual only on the two rows that still take a fixed thinking budget', () => {
    for (const model of ['anthropic/claude-opus-4.6', 'anthropic/claude-sonnet-4.6']) {
      assert.deepEqual(effortsFor(model), ['low', 'medium', 'high', 'max', 'manual'], model)
    }
    for (const model of [...NARROWED, 'openai/gpt-6-astra', 'openai/gpt-5.6-sol', 'anthropic/claude-opus-5', 'anthropic/claude-sonnet-5', 'anthropic/claude-opus-4.8', 'anthropic/claude-opus-4.7', 'anthropic/claude-fable-5.1', 'google/gemma-4-31b-it']) {
      assert.equal(effortsFor(model).includes('manual'), false, model)
    }
    assert.ok(EFFORT_LEVELS.includes('manual'))
  })

  it('gives a row that names no ladder every level through max, and is undefined only for junk', () => {
    assert.deepEqual(effortsFor('anthropic/claude-opus-4.7'), ['low', 'medium', 'high', 'xhigh', 'max'])
    assert.deepEqual(effortsFor('google/gemma-4-31b-it'), ['low', 'medium', 'high', 'xhigh', 'max'])
    assert.equal(effortsFor('nobody/nothing'), undefined)
    assert.equal(effortsFor(undefined), undefined)
    assert.equal(effortsFor(123), undefined)
  })

  it('every narrowed set is a subset of the ladder — a model cannot invent a level', () => {
    for (const model of NARROWED) {
      for (const level of effortsFor(model)) assert.ok(EFFORT_LEVELS.includes(level), `${model}: ${level}`)
    }
  })
})

describe('supportedModels', () => {
  const ids = (provider, free) => supportedModels({ provider, free }).map((m) => m.id)
  const entry = (id, provider) => supportedModels({ provider }).find((m) => m.id === id)
  // The rows only their vendor serves: Mythos needs Anthropic's verification
  // and the cyber models OpenAI's Daybreak Red access, and OpenRouter serves
  // none of them.
  const VENDOR_ONLY = ['anthropic/claude-mythos-5.2', 'anthropic/claude-mythos-5.1', 'anthropic/claude-mythos-5', 'openai/gpt-6.2-cyber', 'openai/gpt-6-cyber', 'openai/gpt-5.6-cyber']

  it('is re-exported from index.js', () => {
    assert.equal(ai.supportedModels, supportedModels)
  })

  it('lists every paid row when no provider is named, in the table\'s order', () => {
    assert.deepEqual(supportedModels().map((m) => m.id), KNOWN_MODELS.filter((id) => !id.endsWith(':free')))
  })

  it('offers each vendor\'s current models ahead of its outdated ones, smaller ones included', () => {
    const order = ids()
    for (const [current, outdated] of [
      ['openai/gpt-6-luna', 'openai/gpt-6-astra'],
      ['openai/gpt-6.1-terra', 'openai/gpt-6.1-sol'],
      ['openai/gpt-6-luna', 'openai/gpt-6.2-cyber'],
      ['openai/gpt-6.2-cyber', 'openai/gpt-6.2-astra'],
      ['openai/gpt-6-sol', 'openai/gpt-6-cyber'],
      ['openai/gpt-6-cyber', 'openai/gpt-5.6-sol'],
      ['openai/gpt-6.2-sol', 'openai/gpt-6.2-astra'],
      ['openai/gpt-6.2-astra', 'openai/gpt-6-astra'],
      ['google/gemini-3.5-flash-lite', 'google/gemini-3.1-pro-preview'],
      ['google/gemini-3.5-flash-lite', 'google/gemini-4-argon'],
      ['google/gemini-3.5-flash-lite', 'google/gemini-4-hydrogen'],
      ['google/gemini-4-hydrogen', 'google/gemini-3.8-flash'],
      ['google/gemini-3.8-flash', 'google/gemini-4-argon'],
      ['qwen/qwen3.8-flash', 'qwen/qwen3.8-max'],
      ['nvidia/nemotron-3.5-lightning', 'nvidia/nemotron-3-super-120b-a12b'],
      ['anthropic/claude-opus-5.6', 'anthropic/claude-fable-5.2'],
      ['anthropic/claude-haiku-5.5', 'anthropic/claude-opus-5.5'],
      ['anthropic/claude-sonnet-5.6', 'anthropic/claude-haiku-5.5'],
      ['anthropic/claude-opus-5.5', 'anthropic/claude-sonnet-5.5'],
      ['anthropic/claude-sonnet-5.5', 'anthropic/claude-fable-5.1'],
      ['moonshotai/kimi-k3.1-pro', 'moonshotai/kimi-k3.2-flash'],
      ['moonshotai/kimi-k3.2-flash', 'moonshotai/kimi-k3'],
      ['x-ai/grok-4.7', 'x-ai/grok-4.6'],
      ['x-ai/grok-4.6', 'x-ai/grok-4.5'],
    ]) {
      assert.ok(order.indexOf(current) < order.indexOf(outdated), `${current} before ${outdated}`)
    }
  })

  it('gives openrouter the main list', () => {
    const served = ids('openrouter')
    for (const id of ['openai/gpt-oss-120b', 'qwen/qwen3.8-max', 'moonshotai/kimi-k3']) {
      assert.ok(served.includes(id), id)
    }
    for (const id of ['chrome/gemini-nano-v3', 'google/gemma-4-e2b-it', 'qwen/qwen3.6-27b-bf16']) {
      assert.equal(served.includes(id), false, id)
    }
  })

  it('lists the free endpoints only when asked for them, and then nothing else', () => {
    for (const provider of [undefined, 'openrouter']) {
      assert.equal(ids(provider).some((id) => id.endsWith(':free')), false, String(provider))
      assert.deepEqual(ids(provider, true), KNOWN_MODELS.filter((id) => id.endsWith(':free')), String(provider))
    }
    for (const provider of ['anthropic', 'openai', 'ollama', 'chrome', 'moonshot']) assert.deepEqual(ids(provider, true), [], provider)
  })

  it('lists only what validateModel accepts under the same flag', () => {
    for (const free of [false, true]) {
      for (const { id } of supportedModels({ free })) assert.doesNotThrow(() => validateModel(id, { free }), id)
    }
  })

  it('gives anthropic and openai their own namespace, less what only OpenRouter still reaches', () => {
    const anthropic = ids('anthropic')
    assert.ok(anthropic.length > 0)
    assert.deepEqual(anthropic.filter((id) => !VENDOR_ONLY.includes(id)), ids('openrouter').filter((id) => id.startsWith('anthropic/')))
    const openai = ids('openai')
    assert.ok(openai.length > 0 && openai.every((id) => id.startsWith('openai/')))
    assert.ok(openai.includes('openai/gpt-6-sol-pro'))
    for (const id of ['openai/gpt-oss-120b', 'openai/gpt-oss-120b:free']) assert.equal(openai.includes(id), false, id)
  })

  it('keeps each direct provider inside the main list, bar the rows only their vendor serves', () => {
    const main = ids('openrouter')
    for (const provider of ['anthropic', 'openai']) {
      for (const id of ids(provider)) assert.ok(main.includes(id) || VENDOR_ONLY.includes(id), `${provider}: ${id}`)
    }
  })

  it('lists each vendor-only row on its vendor and with no provider named, and leaves it off openrouter', () => {
    for (const id of VENDOR_ONLY) {
      assert.ok(ids(id.split('/')[0]).includes(id), id)
      assert.ok(ids().includes(id), id)
      assert.equal(ids('openrouter').includes(id), false, id)
    }
  })

  it('lists each model with the effort levels it takes, and none for a model without the knob', () => {
    assert.deepEqual(entry('moonshotai/kimi-k3').efforts, ['low', 'high', 'max'])
    assert.deepEqual(entry('openai/gpt-6-sol', 'openai').efforts, ['low', 'medium', 'high', 'xhigh', 'max'])
    assert.deepEqual(entry('anthropic/claude-sonnet-4.5').efforts, [])
    assert.deepEqual(entry('openai/gpt-4o-mini').efforts, [])
    assert.deepEqual(entry('chrome/gemini-nano-v3').efforts, [])
  })

  it('keeps gpt-6-astra\'s max on openrouter, which lists it for both astra rows', () => {
    for (const id of ['openai/gpt-6-astra', 'openai/gpt-6-astra-pro']) {
      assert.deepEqual(entry(id, 'openrouter').efforts, ['low', 'medium', 'high', 'xhigh', 'max'], id)
    }
  })

  it('keeps manual where Anthropic could serve the request, and drops it on openrouter', () => {
    assert.deepEqual(entry('anthropic/claude-opus-4.6', 'anthropic').efforts, ['low', 'medium', 'high', 'max', 'manual'])
    assert.deepEqual(entry('anthropic/claude-opus-4.6').efforts, ['low', 'medium', 'high', 'max', 'manual'])
    assert.deepEqual(entry('anthropic/claude-opus-4.6', 'openrouter').efforts, ['low', 'medium', 'high', 'max'])
  })

  it('hands out copies, so a caller cannot edit the ladders the registry checks against', () => {
    entry('openai/gpt-6-sol').efforts.push('nonsense')
    assert.deepEqual(effortsFor('openai/gpt-6-sol'), ['low', 'medium', 'high', 'xhigh', 'max'])
  })

  it('gives ollama every row it has a local build for, hosted ids included', () => {
    assert.deepEqual(ids('ollama'), ollamaModels())
    assert.ok(ids('ollama').includes('qwen/qwen3.6-27b'))
    assert.deepEqual(entry('google/gemma-4-e2b-it-qat', 'ollama').efforts, ['low', 'medium', 'high', 'xhigh', 'max'])
  })

  it('lists ollama model by model, best first, each model\'s own id ahead of its builds', () => {
    const ollama = ids('ollama')
    const bases = ollama.filter((id) => !ollama.some((other) => other !== id && id.startsWith(`${other}-`)))
    assert.deepEqual(bases, [
      'google/gemma-4-31b-it', 'google/gemma-4-26b-a4b-it', 'google/gemma-4-12b-it', 'google/gemma-4-e4b-it', 'google/gemma-4-e2b-it',
      'qwen/qwen3.8-27b', 'qwen/qwen3.6-27b', 'qwen/qwen3.6-35b-a3b',
      'nvidia/nemotron-3-super-120b-a12b', 'nvidia/nemotron-3.5-lightning',
    ])
    for (const [i, base] of bases.entries()) {
      const next = i + 1 < bases.length ? ollama.indexOf(bases[i + 1]) : ollama.length
      for (const id of ollama.slice(ollama.indexOf(base) + 1, next)) assert.ok(id.startsWith(`${base}-`), `${id} under ${base}`)
    }
  })

  it('gives chrome its on-device models, which take no effort', () => {
    const chrome = ids('chrome')
    assert.ok(chrome.length > 0)
    assert.deepEqual(chrome, KNOWN_MODELS.filter((id) => id.startsWith('chrome/')))
    for (const { id, efforts } of supportedModels({ provider: 'chrome' })) assert.deepEqual(efforts, [], id)
  })

  it('gives moonshot the rows under its own namespace, less the one its platform has yet to open', () => {
    // Moonshot sells K3.2 Flash through OpenRouter, and through its own API
    // only on request ("isn't available on the Kimi API Platform yet").
    assert.ok(ids('openrouter').includes('moonshotai/kimi-k3.2-flash'))
    assert.deepEqual(supportedModels({ provider: 'moonshot' }), [
      { id: 'moonshotai/kimi-k3.1-pro', efforts: ['low', 'high', 'max'] },
      { id: 'moonshotai/kimi-k3', efforts: ['low', 'high', 'max'] },
    ])
  })

  it('refuses every other provider by name', () => {
    for (const provider of ['gateway', 'moonshotai', 'Anthropic', '']) {
      assert.throws(() => supportedModels({ provider }), /Unknown provider: .*\. Use: anthropic, openai, openrouter, ollama, chrome, moonshot$/u, provider)
    }
  })
})

describe('compactThresholdFor', () => {
  it('is the input cap less the request\'s output, on the rows OpenAI documents compaction for', () => {
    // Aliases and pro rows included, all with a 922K cap.
    for (const model of ['openai/gpt-6-astra', 'openai/gpt-6-astra-pro', 'openai/gpt-6-sol', 'openai/gpt-6-luna', 'openai/gpt-6.1-sol', 'openai/gpt-6.1-terra-pro', 'openai/gpt-5.6-sol', 'openai/gpt-5.6-terra', 'openai/gpt-5.6-luna-pro', 'openai/gpt-5.6']) {
      assert.equal(compactThresholdFor(model, 128_000), 794_000, model)
    }
    // A smaller output budget leaves the session longer before it compacts.
    assert.equal(compactThresholdFor('openai/gpt-6-astra', 32_000), 890_000)
    assert.equal(compactThresholdFor('openai/gpt-5.3-codex', 128_000), 144_000) // of 272K
    assert.equal(compactThresholdFor('openai/gpt-5.3-codex', 32_000), 240_000)
  })

  it('is the whole 1M window less the request\'s output, on every Anthropic row from 4.6 up', () => {
    const rows = KNOWN_MODELS.filter((model) => model.startsWith('anthropic/') && !model.endsWith('-4.5'))
    assert.ok(rows.length >= 17, rows.join(', '))
    for (const model of rows) assert.equal(compactThresholdFor(model, 128_000), 872_000, model)
    assert.equal(compactThresholdFor('anthropic/claude-opus-5.6'), 1_000_000 - 128_000)
    assert.equal(compactThresholdFor('anthropic/claude-sonnet-4.6', 32_000), 968_000)
  })

  it('is undefined on an Anthropic row whose output leaves no room for the summary it also caps', () => {
    // 16K, and 64K at xhigh or max: what Anthropic names for Opus 5.6, every row held to it.
    for (const model of ['anthropic/claude-opus-5.6', 'anthropic/claude-sonnet-4.6', 'anthropic/claude-haiku-5.5']) {
      assert.equal(compactThresholdFor(model, 15_999), undefined, model)
      assert.equal(compactThresholdFor(model, 16_000), 984_000, model)
      for (const effort of ['low', 'medium', 'high', 'manual']) assert.equal(compactThresholdFor(model, 16_000, effort), 984_000, `${model} ${effort}`)
      for (const effort of ['xhigh', 'max']) {
        assert.equal(compactThresholdFor(model, 63_999, effort), undefined, `${model} ${effort}`)
        assert.equal(compactThresholdFor(model, 64_000, effort), 936_000, `${model} ${effort}`)
      }
    }
    // The Responses rows have no such floor: their summary is not the request's output.
    assert.equal(compactThresholdFor('openai/gpt-6-astra', 1024, 'max'), 922_000 - 1024)
  })

  it('takes the row\'s own output cap when the request names none', () => {
    assert.equal(compactThresholdFor('openai/gpt-6-astra'), 922_000 - 128_000)
    assert.equal(compactThresholdFor('openai/gpt-5.3-codex'), 272_000 - 128_000)
  })

  it('is never under half the cap, however much output a request asks for', () => {
    assert.equal(compactThresholdFor('openai/gpt-6-astra', 600_000), 461_000)
    assert.equal(compactThresholdFor('openai/gpt-5.3-codex', 200_000), 136_000)
    assert.equal(compactThresholdFor('openai/gpt-5.3-codex', 1_000_000), 136_000)
  })

  it('is undefined wherever compaction is undocumented', () => {
    for (const model of ['openai/gpt-5.5', 'openai/gpt-5.5-pro', 'openai/gpt-5.4', 'openai/gpt-5.4-mini', 'openai/gpt-4o-mini', 'anthropic/claude-opus-4.5', 'anthropic/claude-sonnet-4.5', 'anthropic/claude-haiku-4.5', 'nobody/nothing']) {
      assert.equal(compactThresholdFor(model), undefined, model)
    }
  })
})

describe('readsCacheBreakpoint', () => {
  it('is set for the gpt-5.6 family and gpt-6, aliases included', () => {
    for (const model of ['openai/gpt-6-astra', 'openai/gpt-6-astra-pro', 'openai/gpt-5.6-sol', 'openai/gpt-5.6-terra', 'openai/gpt-5.6-luna', 'openai/gpt-5.6', 'openai/gpt-6.2-cyber', 'openai/gpt-6-cyber', 'openai/gpt-5.6-cyber']) {
      assert.equal(readsCacheBreakpoint(model), true, model)
    }
  })

  it('is false for every model that would 400 on the field', () => {
    for (const model of ['openai/gpt-5.5', 'openai/gpt-5.4', 'openai/gpt-5.3-codex', 'openai/gpt-4o-mini', 'anthropic/claude-opus-5', 'nobody/nothing']) {
      assert.equal(readsCacheBreakpoint(model), false, model)
    }
  })
})
