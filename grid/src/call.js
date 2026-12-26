import {
  addUsage, ask as askModel, buildCacheOpts, emptyUsage, getCached, getMaxTokens, normalizeThinkEffort,
  setCache, setInvalid,
} from '@preventive/ai'
import { extractJSON } from './json.js'

export function newTally() {
  return { usage: emptyUsage(), calls: 0, hits: 0, misses: 0 }
}

const NUDGE = '\n\nReturn only the JSON asked for, with no other text before or after it.'

// The calls a run has under way, by its tally. The same call made meanwhile waits, then reads the answer from the
// cache: asked at once, both would miss and be paid for, and only one of the two answers be kept. Another run's
// is not waited for, as it can fail or be stopped where this one would not.
const underway = new WeakMap()

// The cache directory is the caller's to set, through ai's setCacheDir. `parse` throws on text it cannot
// use, and judges a cached entry the same way, so one written under a laxer reader reads as a miss.
export async function call({ think = false, effort, ...rest }) {
  const { type, model, systemPrompt, userContent, tally } = rest
  const { useThink, useEffort } = normalizeThinkEffort(model, think, effort)
  const opts = buildCacheOpts(type, { model, systemPrompt, useThink, useEffort })
  const key = Array.isArray(userContent) ? userContent.join('') : userContent
  const id = JSON.stringify([opts, key])
  if (!underway.has(tally)) underway.set(tally, new Map())
  const calls = underway.get(tally)
  const same = calls.get(id)
  if (same) {
    await same
    return await answer({ ...rest, opts, key })
  }
  const first = answer({ ...rest, opts, key })
  calls.set(id, first)
  try {
    return await first
  } finally {
    calls.delete(id)
  }
}

async function answer({ type, model, systemPrompt, userContent, opts, key, parse = extractJSON, label = type, retries, tally, ask = askModel }) {
  const read = (text) => {
    try {
      return { value: parse(text) }
    } catch (err) {
      return { error: err }
    }
  }
  // Wrapped, so a parsed value that is itself falsy still counts as a hit
  const hit = await getCached(key, opts, { validate: (entry) => { const got = read(entry.text); return got.error ? null : got } })
  if (hit) {
    tally.hits += 1
    return hit.value.value
  }
  tally.misses += 1

  const request = { model, maxTokens: getMaxTokens(model), systemPrompt, think: opts.think, effort: opts.effort, label, retries }
  const first = await issue(ask, { ...request, userContent }, tally)
  const parsed = read(first.text)
  if (!parsed.error) {
    await setCache(key, first.text, first.history, opts)
    return parsed.value
  }

  // Kept for a person to read
  await setInvalid(key, first.history, opts, { reason: parsed.error.message, text: first.text })
  const nudged = Array.isArray(userContent) ? [...userContent.slice(0, -1), userContent.at(-1) + NUDGE] : userContent + NUDGE
  const second = await issue(ask, { ...request, userContent: nudged }, tally)
  const reparsed = read(second.text)
  if (reparsed.error) throw new Error(`${label}: malformed response after a retry: ${reparsed.error.message}`)
  // Under the original key, so the next run reads this answer rather than re-spend the first request
  await setCache(key, second.text, second.history, opts)
  return reparsed.value
}

async function issue(ask, request, tally) {
  const result = await ask(request)
  tally.calls += 1
  addUsage(tally.usage, result.usage)
  if (result.error || typeof result.text !== 'string') throw new Error(`${request.label}: ${result.error ?? 'empty response'}`)
  return result
}
