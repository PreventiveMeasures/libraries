import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import * as ai from '../index.js'

import { DEFAULT_MODEL, EFFORT_LEVELS, KNOWN_MODELS, TASK_BUDGET_MODELS, TASK_BUDGET_MODES, calculateCost, canAdaptive, canDisableThink, canEffort, canTaskBudget, canThink, compactThresholdFor, effortsFor, emptyUsage, getMaxTokens, isRecognizedModel, needsBetweenToolsNoThink, needsExplicitNoThink, normalizeThinkEffort, ollamaModels, ollamaTagFor, readsCacheBreakpoint, reasoningModeFor, resolveModel, resolveThinkEffort, supportedModels, unknownModelMessage, validateModel, wireModelFor } from '../src/models.js'

const MTOK = 1_000_000
const bill = (model, usage) => calculateCost(model, { ...emptyUsage(), ...usage })

// A million tokens is past the line of every row with a long-context tier,
// and haiku 5.5's is at 100K, so a base rate is read off fewer: a sixteenth of
// a million, as scaling by a power of two keeps it bit-exact against the
// published figure.
const BASE = MTOK / 16

// $ per Mtok on each of `legs`, billed for a request of `tokens` on that leg alone.
const ratesAt = (tokens, model, legs) => Object.fromEntries(legs.map((leg) => [leg, bill(model, { [leg]: tokens }) * (MTOK / tokens)]))

const ANTHROPIC_FROM_4_6 = KNOWN_MODELS.filter((id) => id.startsWith('anthropic/') && !id.endsWith('-4.5'))
const OPENAI_FROM_5_6 = KNOWN_MODELS.filter((id) => /^openai\/gpt-(?:6|5\.6)/u.test(id))

const THROUGH_XHIGH = ['low', 'medium', 'high', 'xhigh']
const THROUGH_MAX = [...THROUGH_XHIGH, 'max']

// What each row charges per Mtok on the usage legs its vendor publishes a rate
// for, its output cap, and the effort levels it takes, if any. A row that names
// no levels of its own takes every one through max, rather than reject a level
// the model may well take.
//
// The usual cache multiples of input are 0.10x for a read, 1.25x for a 5-minute
// write and 2x for a 1-hour one.
//
// In the registry's order, which is a model picker's: a vendor's current models
// as its own lineup shows them, then its outdated ones, a larger outdated one
// below a smaller current one.
const ROWS = [
  // Reads at 0.05x of input here, on both Sonnets and on opus 5.5; at 0.025x on
  // fable 5.2 and 5.1.
  ['anthropic/claude-opus-5.6', { input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8 }, 128_000, THROUGH_MAX],
  // Each Mythos row is its Fable twin, served only to organizations Anthropic
  // has verified: the same model, priced the same on every leg, with the same
  // limits and thinking rules.
  ['anthropic/claude-fable-5.2', { input: 8, output: 40, cacheRead: 0.2, cacheWrite5m: 10, cacheWrite1h: 16 }, 128_000, THROUGH_MAX],
  ['anthropic/claude-mythos-5.2', { input: 8, output: 40, cacheRead: 0.2, cacheWrite5m: 10, cacheWrite1h: 16 }, 128_000, THROUGH_MAX],
  ['anthropic/claude-sonnet-5.6', { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 4 }, 128_000, THROUGH_MAX],
  ['anthropic/claude-haiku-5.5', { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite5m: 0.125, cacheWrite1h: 0.2 }, 128_000, THROUGH_MAX],
  // No `manual`: it means a fixed budget_tokens, and that request 400s here as
  // surely as `thinking: disabled` does.
  ['anthropic/claude-opus-5.5', { input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8 }, 128_000, THROUGH_MAX],
  ['anthropic/claude-sonnet-5.5', { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 4 }, 128_000, THROUGH_MAX],
  ['anthropic/claude-fable-5.1', { input: 10, output: 50, cacheRead: 0.25, cacheWrite5m: 12.5, cacheWrite1h: 20 }, 128_000, THROUGH_MAX],
  ['anthropic/claude-mythos-5.1', { input: 10, output: 50, cacheRead: 0.25, cacheWrite5m: 12.5, cacheWrite1h: 20 }, 128_000, THROUGH_MAX],
  ['anthropic/claude-fable-5', { input: 10, output: 50, cacheRead: 1, cacheWrite5m: 12.5, cacheWrite1h: 20 }, 128_000, THROUGH_MAX],
  ['anthropic/claude-mythos-5', { input: 10, output: 50, cacheRead: 1, cacheWrite5m: 12.5, cacheWrite1h: 20 }, 128_000, THROUGH_MAX],
  ['anthropic/claude-opus-5', { input: 5, output: 25, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10 }, 128_000, THROUGH_MAX],
  ['anthropic/claude-sonnet-5', { input: 2, output: 10, cacheRead: 0.2, cacheWrite5m: 2.5, cacheWrite1h: 4 }, 128_000, THROUGH_MAX],
  ['anthropic/claude-opus-4.8', { input: 5, output: 25, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10 }, 128_000, THROUGH_MAX],
  ['anthropic/claude-opus-4.7', { input: 5, output: 25, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10 }, 128_000, THROUGH_MAX],
  // The two that still take a fixed thinking budget, which is `manual`.
  ['anthropic/claude-opus-4.6', { input: 5, output: 25, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10 }, 128_000, ['low', 'medium', 'high', 'max', 'manual']],
  ['anthropic/claude-sonnet-4.6', { input: 3, output: 15, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6 }, 128_000, ['low', 'medium', 'high', 'max', 'manual']],

  // OpenAI's flagship from 2026-12-11, at 6.2 Astra's rates and limits, leads
  // the OpenAI rows as it leads OpenAI's own lineup. OpenAI's cache writes last
  // 30 minutes.
  ['openai/gpt-6.3-astra', { input: 8, output: 40, cacheRead: 0.4, cacheWrite5m: 10 }, 128_000, THROUGH_MAX],
  ['openai/gpt-6.2-sol', { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5 }, 128_000, THROUGH_MAX],
  ['openai/gpt-6.1-terra', { input: 1, output: 5, cacheRead: 0.05, cacheWrite5m: 1.25 }, 128_000, THROUGH_MAX],
  ['openai/gpt-6-luna', { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite5m: 0.125 }, 128_000, THROUGH_MAX],
  // The cyber rows all need OpenAI's Daybreak Red access, and 6.2 a separate
  // approval on top. OpenRouter serves none (it lists 6.2, with no endpoint
  // behind it), so they are vendorOnly. With no `access_programs` sent, OpenAI
  // selects daybreak_red for its Red models. Their pages list no effort levels,
  // but Bedrock's cards and OpenRouter do: low through max.
  ['openai/gpt-6.2-cyber', { input: 40, output: 200, cacheRead: 2, cacheWrite5m: 50 }, 128_000, THROUGH_MAX],
  ['openai/gpt-6.2-astra', { input: 8, output: 40, cacheRead: 0.4, cacheWrite5m: 10 }, 128_000, THROUGH_MAX],
  ['openai/gpt-6-astra', { input: 10, output: 50, cacheRead: 1, cacheWrite5m: 12.5 }, 128_000, THROUGH_MAX],
  ['openai/gpt-6.1-sol', { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5 }, 128_000, THROUGH_MAX],
  ['openai/gpt-6-sol', { input: 2, output: 10, cacheRead: 0.2, cacheWrite5m: 2.5 }, 128_000, THROUGH_MAX],
  ['openai/gpt-6-cyber', { input: 20, output: 100, cacheRead: 2, cacheWrite5m: 25 }, 128_000, THROUGH_MAX],
  // Sol's promotional $4 / $20 ended on 2026-11-30.
  ['openai/gpt-5.6-sol', { input: 5, output: 30, cacheRead: 0.5, cacheWrite5m: 6.25 }, 128_000, THROUGH_MAX],
  ['openai/gpt-5.6-terra', { input: 2, output: 12, cacheRead: 0.2, cacheWrite5m: 2.5 }, 128_000, THROUGH_MAX],
  ['openai/gpt-5.6-luna', { input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite5m: 0.25 }, 128_000, THROUGH_MAX],
  ['openai/gpt-5.6-cyber', { input: 12.5, output: 75, cacheRead: 1.25, cacheWrite5m: 15.625 }, 128_000, THROUGH_MAX],
  // OpenAI's pricing page lists a cache-write column only from GPT-5.6 on;
  // before that, a write is billed as the input it is. No `max` before it
  // either.
  ['openai/gpt-5.5', { input: 5, output: 30, cacheRead: 0.5, cacheWrite5m: 5 }, 128_000, THROUGH_XHIGH],
  // OpenAI starts the pro models of their own at medium.
  ['openai/gpt-5.5-pro', { input: 30, output: 180, cacheWrite5m: 30 }, 128_000, ['medium', 'high', 'xhigh']],
  ['openai/gpt-5.4', { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite5m: 2.5 }, 128_000, THROUGH_XHIGH],
  ['openai/gpt-5.4-nano', { input: 0.2, output: 1.25, cacheWrite5m: 0.2 }, 128_000, THROUGH_XHIGH],
  ['openai/gpt-5.4-mini', { input: 0.75, output: 4.5, cacheWrite5m: 0.75 }, 128_000, THROUGH_XHIGH],
  ['openai/gpt-5.4-pro', { input: 30, output: 180, cacheWrite5m: 30 }, 128_000, ['medium', 'high', 'xhigh']],
  ['openai/gpt-5.3-codex', { input: 1.75, output: 14, cacheWrite5m: 1.75 }, 128_000, THROUGH_XHIGH],

  // Carbon and Argon share one rate card: $4 / $20 with $0.20 cached since
  // 2026-12-01, when the introductory $2 / $10 and $0.10 ended. Argon is
  // deprecated: from 2026-12-15 Google routes it to Carbon, at Carbon's rate.
  // Cached input is 0.05x of input on every gemini 4 and on Helium.
  //
  // Google documents 65,536 as the default synchronous cap for every gemini 4;
  // past it, up to 1,048,576, takes long decode (background mode or client-side
  // continuation), which no route here drives.
  //
  // Google features Carbon, Neon and Helium, in that order, and lists Hydrogen
  // as outdated.
  ['google/gemini-4-carbon', { input: 4, output: 20, cacheRead: 0.2 }, 64 * 1024, ['low', 'medium', 'high']],
  // Neon and Hydrogen launched at their standard price, with no introductory
  // rate.
  ['google/gemini-4-neon', { input: 3, output: 15, cacheRead: 0.15 }, 64 * 1024, THROUGH_XHIGH],
  // Google's successor to Hydrogen, on Hydrogen's rate card. The cap is its
  // default, and the most any of its OpenRouter endpoints allows. Google adds a
  // `minimal` level, near-off rather than off, which has no rung here.
  ['google/gemini-helium', { input: 1.5, output: 7.5, cacheRead: 0.075 }, 64 * 1024, THROUGH_XHIGH],
  // Google's levels run minimal to high, defaulting to minimal, so leaving the
  // level out keeps it at minimal.
  ['google/gemini-3.5-flash-lite', { input: 0.3, output: 2.5, cacheRead: 0.03 }, 64 * 1024, ['low', 'medium', 'high']],
  ['google/gemini-4-hydrogen', { input: 1.5, output: 7.5, cacheRead: 0.075 }, 64 * 1024, THROUGH_XHIGH],
  // $0.75 / $3.75 is Google's promotional price for 3.8 Flash, through
  // 2026-12-31. From 2027-01-01 it is $1.50 / $7.50: reprice the row then.
  ['google/gemini-3.8-flash', { input: 0.75, output: 3.75 }, 64 * 1024, THROUGH_MAX],
  ['google/gemini-4-argon', { input: 4, output: 20, cacheRead: 0.2 }, 64 * 1024, ['low', 'medium', 'high']],
  ['google/gemini-3.1-pro-preview', { input: 2, output: 12, cacheRead: 0.2 }, 64 * 1024, THROUGH_MAX],
  ['google/gemini-3.1-flash-lite-preview', { input: 0.25, output: 1.5 }, 64 * 1024, THROUGH_MAX],
  // Google serves 26B on OpenRouter, so it takes Google's rate; 31B has no
  // Google endpoint there and takes the listed one, DeepInfra's.
  ['google/gemma-4-31b-it', { input: 0.2, output: 0.4 }, 128 * 1024, THROUGH_MAX],
  ['google/gemma-4-26b-a4b-it', { input: 0.15, output: 0.6 }, 128 * 1024, THROUGH_MAX],

  // NVIDIA sells none of these on OpenRouter, so each takes the price OpenRouter
  // lists: CoreWeave's for Ultra and Super VL, DeepInfra's for the other two. It
  // takes no reasoning_effort for Super VL on either route, and reports it on
  // none of the others.
  ['nvidia/nemotron-3-ultra-550b-a55b', { input: 0.5, output: 2.15, cacheRead: 0.1 }, 128 * 1024, THROUGH_MAX],
  ['nvidia/nemotron-3.5-super-vl', { input: 0.15, output: 0.47, cacheRead: 0.02 }, 128 * 1024, []],
  ['nvidia/nemotron-3.5-lightning', { input: 0.06, output: 0.16, cacheRead: 0.03 }, 128 * 1024, THROUGH_MAX],
  ['nvidia/nemotron-3-super-120b-a12b', { input: 0.075, output: 0.4 }, 128 * 1024, THROUGH_MAX],

  // Alibaba features Qwen4 Max and Qwen3.8 Flash, and lists Qwen3.8 Max as
  // outdated.
  //
  // Alibaba's OpenRouter endpoint runs Qwen4 Max 5% off its $1.50 / $4.50 list
  // price, with no end date given. Recheck it, and return to the list price when
  // the discount ends. Alibaba maps medium to high and max to xhigh; offering
  // those would swap the level silently, so the row names only low, high and
  // xhigh.
  ['qwen/qwen4-max', { input: 1.425, output: 4.275, cacheRead: 0.07125, cacheWrite5m: 1.78125, cacheWrite1h: 2.85 }, 128 * 1024, ['low', 'high', 'xhigh']],
  // Alibaba's international rate, as on Qwen4 35B. OpenRouter takes `reasoning`
  // for it but no `reasoning_effort`.
  ['qwen/qwen3.8-flash', { input: 0.15, output: 0.47, cacheRead: 0.016, cacheWrite5m: 0.2 }, 128 * 1024, []],
  // Qwen4's open-weight model, on Qwen4 Max's architecture and controls. The
  // model card's levels are xhigh, high, low and off, defaulting to high.
  ['qwen/qwen4-35b-a3b', { input: 0.06, output: 0.36, cacheRead: 0.003, cacheWrite5m: 0.075, cacheWrite1h: 0.12 }, 128 * 1024, ['low', 'high', 'xhigh']],
  // Reads outside Alibaba's usual 10%, and writes at its 125%.
  ['qwen/qwen3.8-max', { input: 2, output: 6, cacheRead: 0.25, cacheWrite5m: 2.5 }, 128 * 1024, THROUGH_MAX],
  // The open-weight rows take Alibaba's OpenRouter rate, bar Qwen3.6 35B, which
  // no Alibaba endpoint serves there: the listed price is PrimeIntellect's.
  ['qwen/qwen3.8-2.4t-a95b', { input: 2, output: 6, cacheRead: 0.25 }, 64 * 1024, THROUGH_MAX],
  ['qwen/qwen3.8-27b', { input: 0.425, output: 2.55, cacheRead: 0.085 }, 64 * 1024, THROUGH_MAX],
  ['qwen/qwen3.6-27b', { input: 0.45, output: 2.7 }, 64 * 1024, THROUGH_MAX],
  ['qwen/qwen3.6-35b-a3b', { input: 0.109, output: 0.815, cacheRead: 0.098 }, 64 * 1024, THROUGH_MAX],

  // DeepSeek's peak rates, and the levels OpenRouter serves each id at.
  ['deepseek/deepseek-v4.1-flash', { input: 0.3, output: 1.2, cacheRead: 0.006 }, 384 * 1024, ['low', 'high', 'max']],
  ['deepseek/deepseek-v4-pro', { input: 1.32, output: 3.96, cacheRead: 0.044 }, 384 * 1024, ['high', 'xhigh']],

  // xAI prices all three alike and caps them at a 500K window; only 4.5's cache
  // reads differ.
  ['x-ai/grok-4.7', { input: 2, output: 6, cacheRead: 0.5 }, 128 * 1024, THROUGH_XHIGH],
  ['x-ai/grok-4.6', { input: 2, output: 6, cacheRead: 0.5 }, 128 * 1024, THROUGH_XHIGH],
  ['x-ai/grok-4.5', { input: 2, output: 6, cacheRead: 0.3 }, 128 * 1024, THROUGH_XHIGH],

  // Z.ai prices 5.4 as it does 5.3, and gives it 5.3's text parameters and
  // forced thinking.
  ['z-ai/glm-5.4', { input: 1.4, output: 4.4, cacheRead: 0.26 }, 128 * 1024, ['low', 'high', 'max']],
  ['z-ai/glm-5.3', { input: 1.4, output: 4.4, cacheRead: 0.26 }, 128 * 1024, ['low', 'high', 'max']],
  // OpenRouter's headline price is a third-party fp4 host's; the row takes
  // Z.ai's.
  ['z-ai/glm-5.3-flash', { input: 0.15, output: 0.5, cacheRead: 0.03 }, 128 * 1024, ['low', 'high', 'max']],

  // Moonshot charges the input rate for a 5-minute write, not 1.25x of it.
  //
  // The cap is an OUTPUT budget. K3's context window is 1,048,576 and
  // max_completion_tokens may be raised that far, but its documented default —
  // and a sane per-request cap — is 131,072.
  ['moonshotai/kimi-k3.1-pro', { input: 2, output: 10, cacheRead: 0.2, cacheWrite5m: 2, cacheWrite1h: 4 }, 131_072, ['low', 'high', 'max']],
  ['moonshotai/kimi-k3.2-flash', { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite5m: 0.3, cacheWrite1h: 0.6 }, 131_072, THROUGH_MAX],
  ['moonshotai/kimi-k3', { input: 3, output: 15, cacheRead: 0.3, cacheWrite5m: 3, cacheWrite1h: 6 }, 131_072, ['low', 'high', 'max']],

  ['xiaomi/mimo-v2.6-pro', { input: 0.435, output: 0.87, cacheRead: 0.0036 }, 128 * 1024, THROUGH_MAX],
  ['xiaomi/mimo-v2.6-flash', { input: 0.14, output: 0.28, cacheRead: 0.0028 }, 128 * 1024, THROUGH_MAX],

  // Mistral's preview prices are $0.105 / $0.30 for Nano and $0.21 / $0.60 for
  // Flash, with cached input at $0.0125 and $0.025, about 0.12x. Its OpenRouter
  // endpoint runs both 50% off, with no end date given: recheck, and return to
  // Mistral's prices when the discount ends. The separate `contributor`
  // endpoint, 20% lower again, is not the rate used here. The model cards list
  // low, high and max, defaulting to high, and no none.
  ['mistralai/mistral-5-flash', { input: 0.105, output: 0.3, cacheRead: 0.0125 }, 256 * 1024, ['low', 'high', 'max']],
  ['mistralai/mistral-5-nano', { input: 0.0525, output: 0.15, cacheRead: 0.00625 }, 256 * 1024, ['low', 'high', 'max']],
  // GA now, in place of the preview's $0.68 / $2.09 sale price, and its none /
  // high pair of levels.
  ['mistralai/mistral-large-4-0', { input: 0.7, output: 2.1, cacheRead: 0.07 }, 256 * 1024, ['low', 'medium', 'high']],

  // Meta publishes no cap beyond the 1,048,576-token window that prompt and
  // output share. OpenRouter's endpoint takes up to 943,718, but as the default
  // that would leave ~105K for the prompt.
  ['meta/muse-wonder', { input: 4, output: 20, cacheRead: 0.2 }, 128 * 1024, THROUGH_MAX],
  // Meta allows it 524,288 of output. Effort runs minimal to max, defaulting to
  // max.
  ['meta/muse-ember', { input: 0.1, output: 0.5, cacheRead: 0.004 }, 128 * 1024, THROUGH_MAX],

  // Amazon's rate on Bedrock, its own endpoint on OpenRouter, with cache writes
  // that last 30 minutes. Amazon's model card gives it a fixed reasoning effort:
  // OpenRouter takes `reasoning` for it but no `reasoning_effort`.
  ['amazon/ergo-1.0', { input: 1, output: 3, cacheRead: 0.03, cacheWrite5m: 1.25 }, 128 * 1024, []],
]

describe('model rows', () => {
  for (const [model, rates, maxTokens, efforts] of ROWS) {
    it(`${model}: $${rates.input} / $${rates.output} per Mtok, and its cache rates`, () => {
      assert.deepEqual(ratesAt(BASE, model, Object.keys(rates)), rates)
    })

    it(`${model}: caps output at ${maxTokens}`, () => {
      assert.equal(getMaxTokens(model), maxTokens)
    })

    it(`${model}: thinks, ${efforts.length > 0 ? `at ${efforts.join(', ')}` : 'with no effort to set'}`, () => {
      assert.deepEqual(effortsFor(model), efforts)
      assert.deepEqual(normalizeThinkEffort(model, true), { useThink: true, useEffort: efforts.length > 0 ? 'high' : undefined })
    })
  }

  it('anthropic/claude-opus-4.5 and claude-sonnet-4.5: cap output at 64000', () => {
    for (const model of ['anthropic/claude-opus-4.5', 'anthropic/claude-sonnet-4.5']) assert.equal(getMaxTokens(model), 64_000, model)
  })

  it('run in the order above', () => {
    const models = ROWS.map(([model]) => model)
    assert.deepEqual(KNOWN_MODELS.filter((model) => models.includes(model)), models)
  })

  // OpenAI prices cached input per model, not as one multiple of input:
  // 0.25x on gpt-4.1-mini, 0.5x on gpt-4o-mini. The 0.10x default would
  // bill a cache-heavy run at a fraction of what OpenAI charges.
  for (const [model, rates] of [
    ['openai/gpt-4.1-mini', { input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite5m: 0.4 }],
    ['openai/gpt-4o-mini', { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite5m: 0.15 }],
    // OpenAI serves it nowhere on OpenRouter: the listed price is Google's.
    ['openai/gpt-oss-120b', { input: 0.09, output: 0.36 }],
  ]) {
    it(`${model}: $${rates.input} / $${rates.output} per Mtok, and does not think`, () => {
      assert.deepEqual(ratesAt(BASE, model, Object.keys(rates)), rates)
      assert.equal(canThink(model), false)
    })
  }
})

describe('long-context tier', () => {
  const OPENAI_LINE = 272_000
  // xAI: "Requests whose prompt reaches 200k tokens are billed at the higher
  // rate" -- 200,000 itself included.
  const XAI_LINE = 199_999

  // The most prompt tokens each row bills at its base rate, and what one past
  // them makes the whole request cost: for OpenAI, the long-context columns of
  // its pricing page, which list no cached rate for the pro models and no
  // cache-write one before GPT-5.6.
  const TIERS = [
    ['anthropic/claude-haiku-5.5', 100_000, { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite5m: 0.625, cacheWrite1h: 1 }],
    ['openai/gpt-6.3-astra', OPENAI_LINE, { input: 16, output: 60, cacheRead: 0.8, cacheWrite5m: 20 }],
    ['openai/gpt-6.2-sol', OPENAI_LINE, { input: 4, output: 15, cacheRead: 0.2, cacheWrite5m: 5 }],
    ['openai/gpt-6.1-terra', OPENAI_LINE, { input: 2, output: 7.5, cacheRead: 0.1, cacheWrite5m: 2.5 }],
    ['openai/gpt-6-luna', OPENAI_LINE, { input: 0.2, output: 0.75, cacheRead: 0.02, cacheWrite5m: 0.25 }],
    ['openai/gpt-6.2-cyber', OPENAI_LINE, { input: 80, output: 300, cacheRead: 4, cacheWrite5m: 100 }],
    ['openai/gpt-6.2-astra', OPENAI_LINE, { input: 16, output: 60, cacheRead: 0.8, cacheWrite5m: 20 }],
    ['openai/gpt-6-astra', OPENAI_LINE, { input: 20, output: 75, cacheRead: 2, cacheWrite5m: 25 }],
    ['openai/gpt-6.1-sol', OPENAI_LINE, { input: 4, output: 15, cacheRead: 0.2, cacheWrite5m: 5 }],
    ['openai/gpt-6-sol', OPENAI_LINE, { input: 4, output: 15, cacheRead: 0.4, cacheWrite5m: 5 }],
    ['openai/gpt-6-cyber', OPENAI_LINE, { input: 40, output: 150, cacheRead: 4, cacheWrite5m: 50 }],
    ['openai/gpt-5.6-sol', OPENAI_LINE, { input: 10, output: 45, cacheRead: 1, cacheWrite5m: 12.5 }],
    ['openai/gpt-5.6-terra', OPENAI_LINE, { input: 4, output: 18, cacheRead: 0.4, cacheWrite5m: 5 }],
    ['openai/gpt-5.6-luna', OPENAI_LINE, { input: 0.4, output: 1.8, cacheRead: 0.04, cacheWrite5m: 0.5 }],
    ['openai/gpt-5.5', OPENAI_LINE, { input: 10, output: 45, cacheRead: 1 }],
    ['openai/gpt-5.5-pro', OPENAI_LINE, { input: 60, output: 270 }],
    ['openai/gpt-5.4', OPENAI_LINE, { input: 5, output: 22.5, cacheRead: 0.5 }],
    ['openai/gpt-5.4-pro', OPENAI_LINE, { input: 60, output: 270 }],
    ['google/gemini-3.1-pro-preview', 200_000, { input: 4, output: 18, cacheRead: 0.4 }],
    ['x-ai/grok-4.7', XAI_LINE, { input: 4, output: 12, cacheRead: 1 }],
    ['x-ai/grok-4.6', XAI_LINE, { input: 4, output: 12, cacheRead: 1 }],
    ['x-ai/grok-4.5', XAI_LINE, { input: 4, output: 12, cacheRead: 0.6 }],
    ['meta/muse-ember', 200_000, { input: 0.3, output: 1.5, cacheRead: 0.012 }],
  ]

  for (const [model, line, { output, ...prompt }] of TIERS) {
    it(`${model}: bills $${prompt.input} / $${output} per Mtok once a prompt is past ${line} tokens`, () => {
      assert.deepEqual(ratesAt(MTOK, model, Object.keys(prompt)), prompt)
      assert.equal(bill(model, { input: MTOK, output: MTOK }), prompt.input + output)
      // Every tier at least doubles the input rate, and one token over the line
      // doubles every token of the request, not just the one past it.
      assert.ok(bill(model, { input: line + 1 }) > 2 * bill(model, { input: line }))
    })
  }

  it('is on no other row', () => {
    // Anthropic publishes none but haiku's: 4.6 and later bill the whole 1M
    // window at the standard rate, opus 5.5 included, which a review asked to
    // price higher past 200k. Kimi and qwen4-max have one price at any length,
    // and gpt-5.6-cyber's input stops at 272K.
    const priced = KNOWN_MODELS.filter((model) => bill(model, {}) !== null)
    const tiered = priced.filter((model) => bill(model, { input: MTOK, output: MTOK }) !== 16 * bill(model, { input: BASE, output: BASE }))
    // An openrouter pro alias has its base model's, the way it shares its base rate.
    assert.deepEqual(tiered.filter((model) => reasoningModeFor(model) !== 'pro'), TIERS.map(([model]) => model))
  })

  it('draws the line after 272,000 prompt tokens, and then prices the whole request at the tier', () => {
    assert.equal(bill('openai/gpt-5.5', { input: 272_000 }), 1.36)
    assert.equal(bill('openai/gpt-5.5', { input: 272_001 }), 2.72001)
  })

  it('counts cached tokens toward the line, as OpenAI does', () => {
    // 100k fresh at $10 and 200k cached at $1: 300k of prompt is past the
    // line though neither leg is on its own.
    assert.equal(bill('openai/gpt-5.5', { input: 100_000, cacheRead: 200_000 }), 1 + 0.2)
  })

  it('draws it on the prompt alone — a long answer to a short prompt stays at the base rate', () => {
    assert.equal(bill('openai/gpt-5.5', { input: 1000, output: MTOK }), 0.005 + 30)
  })
})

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

  it('think=true with an effort the model does not take: effort defaults to "high"', () => {
    assert.deepEqual(normalizeThinkEffort('moonshotai/kimi-k3', true, 'medium'), { useThink: true, useEffort: 'high' })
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

  it('refuses every effort on a row that thinks with no effort knob', () => {
    for (const model of ['nvidia/nemotron-3.5-super-vl', 'nvidia/nemotron-3.5-super-vl:free', 'qwen/qwen3.8-flash', 'amazon/ergo-1.0']) {
      assert.deepEqual(resolveThinkEffort(model, true), { useThink: true, useEffort: undefined }, model)
      for (const effort of ['low', 'high', 'max']) assert.throws(() => resolveThinkEffort(model, true, effort), /^Error: --effort is not supported by model or --think is not enabled$/u, `${model} ${effort}`)
    }
  })

  it('lets an unknown model through when nothing was asked of it', () => {
    // Unregistered ids still route through OpenRouter / a gateway; only a
    // think or effort request they cannot carry is an error.
    assert.deepEqual(resolveThinkEffort('foo/bar', false), { useThink: false, useEffort: undefined })
    assert.deepEqual(resolveThinkEffort('foo/bar'), { useThink: false, useEffort: undefined })
  })

  it('names the flag that was refused, and where the id would be added', () => {
    assert.match(unknownModelMessage('foo/bar', '--effort high'), /^Unknown model foo\/bar .* --effort high cannot be applied .* model table in `ai\/src\/model-table\.js`/u)
  })
})

describe('canTaskBudget', () => {
  it('is true for the models on the task-budgets-2026-03-13 beta, and no other', () => {
    // Sonnet 5 sits between Sonnet 5.5 and Opus 4.7, both on the beta, but
    // the task-budgets page lists it as not supported.
    assert.deepEqual(KNOWN_MODELS.filter(canTaskBudget), [
      'anthropic/claude-opus-5.6',
      'anthropic/claude-fable-5.2',
      'anthropic/claude-mythos-5.2',
      'anthropic/claude-sonnet-5.6',
      'anthropic/claude-haiku-5.5',
      'anthropic/claude-opus-5.5',
      'anthropic/claude-sonnet-5.5',
      'anthropic/claude-fable-5.1',
      'anthropic/claude-mythos-5.1',
      'anthropic/claude-fable-5',
      'anthropic/claude-mythos-5',
      'anthropic/claude-opus-5',
      'anthropic/claude-opus-4.8',
      'anthropic/claude-opus-4.7',
    ])
  })

  it('is false for an unknown model id', () => {
    assert.equal(canTaskBudget('made/up-model'), false)
  })
})

describe('TASK_BUDGET_MODES', () => {
  it('exposes the three CLI-accepted values', () => {
    assert.deepEqual(TASK_BUDGET_MODES, ['never', 'always', 'error'])
  })
})

describe('DEFAULT_MODEL', () => {
  it('is opus 5.6, which Anthropic points new work at', () => {
    assert.equal(DEFAULT_MODEL, 'anthropic/claude-opus-5.6')
    // A row of the table, so a caller that names no model is priced and
    // capped: an unlisted id costs nothing the table can price and takes the
    // fallback output cap.
    assert.ok(KNOWN_MODELS.includes(DEFAULT_MODEL))
  })
})

describe('canAdaptive', () => {
  it('is true for every Anthropic row from 4.6 up, and no other', () => {
    // Fable 5 included: only the opt-out sets it apart from opus 5.
    assert.deepEqual(KNOWN_MODELS.filter(canAdaptive), ANTHROPIC_FROM_4_6)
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
    //
    // providers.js emits reasoning.mode whenever the row names one, think or
    // not. Without this --no-think is waved through on a pro row and the caller
    // is billed pro-mode reasoning on a run they asked to be non-thinking.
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
    ['openai/gpt-6-sol-pro', false, false],
    ['openai/gpt-6-luna-pro', false, false],
    ['openai/gpt-5.6-sol-pro', false, false],
    ['openai/gpt-5.6-terra-pro', false, false],
    ['openai/gpt-5.6-luna-pro', false, false],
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

  it('is between_tools on sonnet 5.5 alone, which only the Messages API spells', () => {
    // Not on sonnet 5.6, where it 400s.
    assert.deepEqual(KNOWN_MODELS.filter(needsBetweenToolsNoThink), ['anthropic/claude-sonnet-5.5'])
  })
})

// The same model on two routes: a paid one, and a free one that may log what it
// is sent.
describe('paid/free pairs', () => {
  for (const paid of ['nvidia/nemotron-3-ultra-550b-a55b', 'nvidia/nemotron-3.5-super-vl', 'nvidia/nemotron-3.5-lightning', 'nvidia/nemotron-3-super-120b-a12b', 'google/gemma-4-31b-it', 'google/gemma-4-26b-a4b-it']) {
    const free = `${paid}:free`

    it(`${free}: costs nothing, and thinks and caps output as the paid route does`, () => {
      assert.equal(bill(free, { input: MTOK, output: MTOK }), 0)
      assert.equal(getMaxTokens(free), 128 * 1024)
      assert.deepEqual(effortsFor(free), effortsFor(paid))
      assert.deepEqual(normalizeThinkEffort(free, true), normalizeThinkEffort(paid, true))
    })

    it(`${free}: is gated behind --free, and the paid route against it`, () => {
      assert.doesNotThrow(() => validateModel(paid))
      assert.throws(() => validateModel(paid, { free: true }), { message: `Model ${paid} is not free. Use a :free model with --free.` })
      assert.doesNotThrow(() => validateModel(free, { free: true }))
      assert.throws(() => validateModel(free), { message: `Model ${free} requires --free flag.` })
    })
  }
})

describe('satellite tables name real registry rows', () => {
  // TASK_BUDGET_MODELS is keyed by model id and maintained by hand beside
  // the registry, so a typo — the hyphenated wire form, say — is silent:
  // the beta just stops applying, with every other test still green.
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
    for (const [local] of entries.filter(([id]) => buildIn(id))) {
      assert.equal(bill(local, { input: MTOK, output: MTOK }), null, local)
    }
  })
})

// Two different things are called "pro" here. One is a MODE on another
// model — same weights and same rate, just more tokens spent thinking — so
// the row names its base as the wire model and 'pro' as the mode. The other
// is a model of its own at its own rate, and is simply a row.
describe('openai pro rows', () => {
  const BASES = ['openai/gpt-6.2-sol', 'openai/gpt-6.1-terra', 'openai/gpt-6-luna', 'openai/gpt-6.2-astra', 'openai/gpt-6-astra', 'openai/gpt-6.1-sol', 'openai/gpt-6-sol', 'openai/gpt-5.6-sol', 'openai/gpt-5.6-terra', 'openai/gpt-5.6-luna']

  for (const base of BASES) {
    const pro = `${base}-pro`

    it(`${pro}: priced like ${base} — pro spends more tokens, not more per token`, () => {
      for (const tokens of [BASE, MTOK]) {
        const usage = { input: tokens, output: tokens, cacheRead: tokens, cacheWrite5m: tokens }
        assert.equal(bill(pro, usage), bill(base, usage), `${tokens} tokens a leg`)
      }
      assert.equal(getMaxTokens(pro), getMaxTokens(base))
      assert.deepEqual(effortsFor(pro), effortsFor(base))
    })

    it(`${pro}: names ${base} as its wire model and pro as its mode`, () => {
      assert.equal(wireModelFor(pro), base)
      assert.equal(reasoningModeFor(pro), 'pro')
      // A row of its own, not an alias: the two answer differently, so they
      // must not share a cache dir.
      assert.equal(resolveModel(pro), pro)
      assert.ok(KNOWN_MODELS.includes(pro))
    })
  }

  it('leaves every other row its own wire model, with no mode', () => {
    // gpt-5.5-pro and gpt-5.4-pro too: they cost far more than the rows
    // they are named after, which is the thing that says each is a
    // different model rather than the same one thinking harder.
    // gpt-6.3-astra has no pro row: OpenAI says 6.3 Astra does not support pro
    // mode, and OpenRouter lists no alias.
    assert.deepEqual(KNOWN_MODELS.filter((model) => reasoningModeFor(model) !== undefined), BASES.map((base) => `${base}-pro`))
    assert.deepEqual(KNOWN_MODELS.filter((model) => wireModelFor(model) !== model), BASES.map((base) => `${base}-pro`))
    assert.equal(wireModelFor('nobody/nothing'), 'nobody/nothing')
    assert.equal(reasoningModeFor('nobody/nothing'), undefined)
  })
})

describe('resolveModel (alias canonicalization)', () => {
  for (const [alias, model] of [
    ['openai/gpt-5.6', 'openai/gpt-5.6-sol'],
    // The bare ids Moonshot's own docs use.
    ['kimi-k3', 'moonshotai/kimi-k3'],
    ['kimi-k3.1-pro', 'moonshotai/kimi-k3.1-pro'],
    ['kimi-k3.2-flash', 'moonshotai/kimi-k3.2-flash'],
  ]) {
    it(`maps ${alias} to ${model}`, () => {
      assert.equal(resolveModel(alias), model)
      assert.ok(KNOWN_MODELS.includes(model))
      assert.equal(isRecognizedModel(alias), true)
      // Why the alias earns its place: unresolved, every lookup takes a wrong
      // default, and the worst is canThink — thinking would switch OFF on a
      // model that always reasons and bills for it.
      assert.equal(canThink(alias), false)
      assert.equal(getMaxTokens(alias), 64 * 1024) // DEFAULT_MAX_TOKENS
      assert.equal(bill(alias, { input: MTOK }), null)
    })
  }

  it('passes a non-alias model through unchanged', () => {
    assert.equal(resolveModel('openai/gpt-5.6-terra'), 'openai/gpt-5.6-terra')
    assert.equal(resolveModel('anthropic/claude-opus-4.8'), 'anthropic/claude-opus-4.8')
    assert.equal(resolveModel('made/up-model'), 'made/up-model')
  })
})

describe('effortsFor / EFFORT_LEVELS', () => {
  it('resolves aliases first, so the bare id narrows the same', () => {
    assert.deepEqual(effortsFor('kimi-k3'), ['low', 'high', 'max'])
    // openai/gpt-5.6 is an alias of the Sol variant, which takes max.
    assert.deepEqual(effortsFor('openai/gpt-5.6'), THROUGH_MAX)
  })

  it('offers manual only on the two rows that still take a fixed thinking budget', () => {
    assert.deepEqual(KNOWN_MODELS.filter((model) => effortsFor(model).includes('manual')), ['anthropic/claude-opus-4.6', 'anthropic/claude-sonnet-4.6'])
  })

  it('is undefined for junk', () => {
    assert.equal(effortsFor('nobody/nothing'), undefined)
    assert.equal(effortsFor(undefined), undefined)
    assert.equal(effortsFor(123), undefined)
  })

  it('every row takes a subset of the ladder — a model cannot invent a level', () => {
    for (const model of KNOWN_MODELS) {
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

  it('gives anthropic and openai what openrouter serves of their namespace, and the rows only they serve', () => {
    for (const provider of ['anthropic', 'openai']) {
      const main = ids('openrouter').filter((id) => id.startsWith(`${provider}/`) && id !== 'openai/gpt-oss-120b')
      assert.ok(main.length > 0, provider)
      assert.deepEqual(ids(provider).filter((id) => !VENDOR_ONLY.includes(id)), main, provider)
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
    assert.deepEqual(entry('nvidia/nemotron-3.5-super-vl', 'openrouter').efforts, [])
    assert.deepEqual(supportedModels({ free: true }).find((m) => m.id === 'nvidia/nemotron-3.5-super-vl:free').efforts, [])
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
  // None is documented for the cyber models.
  const RESPONSES = OPENAI_FROM_5_6.filter((id) => !id.endsWith('-cyber'))

  it('is the input cap less the request\'s output, on the rows OpenAI documents compaction for', () => {
    // The gpt-5.6 alias and the pro rows included, all with a 922K cap.
    for (const model of [...RESPONSES, 'openai/gpt-5.6']) {
      assert.equal(compactThresholdFor(model, 128_000), 794_000, model)
    }
    // A smaller output budget leaves the session longer before it compacts.
    assert.equal(compactThresholdFor('openai/gpt-6-astra', 32_000), 890_000)
    assert.equal(compactThresholdFor('openai/gpt-5.3-codex', 128_000), 144_000) // of 272K
    assert.equal(compactThresholdFor('openai/gpt-5.3-codex', 32_000), 240_000)
  })

  it('is the whole 1M window less the request\'s output, on every Anthropic row from 4.6 up', () => {
    for (const model of ANTHROPIC_FROM_4_6) assert.equal(compactThresholdFor(model, 128_000), 872_000, model)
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
    const documented = new Set([...ANTHROPIC_FROM_4_6, ...RESPONSES, 'openai/gpt-5.3-codex'])
    for (const model of [...KNOWN_MODELS.filter((id) => !documented.has(id)), 'nobody/nothing']) {
      assert.equal(compactThresholdFor(model), undefined, model)
    }
  })
})

describe('readsCacheBreakpoint', () => {
  it('is true from gpt-5.6 on, and false for every model that would 400 on the field', () => {
    assert.deepEqual(KNOWN_MODELS.filter(readsCacheBreakpoint), OPENAI_FROM_5_6)
  })

  it('resolves aliases first, and is false for an unknown id', () => {
    assert.equal(readsCacheBreakpoint('openai/gpt-5.6'), true)
    assert.equal(readsCacheBreakpoint('nobody/nothing'), false)
  })
})
