import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { resolveTaskBudget } from '../src/task-budget.js'
import { isMaxTokensTruncation } from '../src/providers.js'

describe('isMaxTokensTruncation — what gates the error-mode retry', () => {
  it('matches every adapter\'s truncation error, whatever cap field it names', () => {
    // The retry fires on the shape, not one wording, so an adapter can
    // rename its cap field without silently disabling the fallback.
    for (const field of ['max_tokens', 'max_completion_tokens', 'max_output_tokens']) {
      assert.equal(isMaxTokensTruncation(`Response truncated: hit ${field} limit`), true, field)
    }
  })

  it('does not match other errors, or a missing one', () => {
    assert.equal(isMaxTokensTruncation('API error: overloaded'), false)
    assert.equal(isMaxTokensTruncation(null), false)
    assert.equal(isMaxTokensTruncation(undefined), false)
  })
})

describe('resolveTaskBudget', () => {
  const OFF = { always: false, onError: false }

  it('never: both flags off for every model', () => {
    for (const model of ['anthropic/claude-opus-4.7', 'anthropic/claude-sonnet-4.6', 'openai/gpt-5.5']) {
      assert.deepEqual(resolveTaskBudget(model, 'never'), OFF, model)
    }
  })

  it('always and error: the flag of their own on a model that takes the beta', () => {
    assert.deepEqual(resolveTaskBudget('anthropic/claude-opus-4.7', 'always'), { always: true, onError: false })
    assert.deepEqual(resolveTaskBudget('anthropic/claude-opus-4.7', 'error'), { always: false, onError: true })
  })

  it('always and error against an unsupported model: both flags drop to false (no 400 on mixed-model runs)', () => {
    // The CLI gate already blocks the main model from accepting `always`
    // / `error` on an unsupported model, but secondary passes (validate,
    // dedupe, …) can use a different model. Drop the flags so those
    // passes silently no-op instead of failing.
    assert.deepEqual(resolveTaskBudget('anthropic/claude-sonnet-4.6', 'always'), OFF)
    assert.deepEqual(resolveTaskBudget('anthropic/claude-opus-4.6', 'error'), OFF)
    assert.deepEqual(resolveTaskBudget('openai/gpt-5.5', 'always'), OFF)
  })

  it('unknown mode strings collapse to both flags false', () => {
    // Defensive — index.js already validates the CLI mode against
    // TASK_BUDGET_MODES, but resolveTaskBudget shouldn't silently treat
    // a typo as "always".
    assert.deepEqual(resolveTaskBudget('anthropic/claude-opus-4.7', 'sometimes'), OFF)
    assert.deepEqual(resolveTaskBudget('anthropic/claude-opus-4.7', undefined), OFF)
  })
})
