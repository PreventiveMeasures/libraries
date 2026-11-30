import { assert } from '#assert'
import { invalidateCacheEntry, setPartial, takePartial } from './cache.js'
import { addUsage, emptyUsage } from './models.js'
import { claimPrefix, prefixKey } from './prefix-gate.js'
import { flattenUserContent } from './prompt-cache.js'
import {
  appendToolResults, buildInitialUserMessage, countCompactions, extractResponseText, extractToolCalls,
  normalizeOneUsage, providerStamp, turnCost, unhandledOutputTypes,
} from './providers.js'
import { issueTurn, resolveTaskBudget } from './task-budget.js'

// One conversation with a model, end to end: a turn per request, the caller's tool calls handed
// back and their results threaded on, and what it cost. Reading the text is the caller's.
const DEFAULT_MAX_TOOL_TURNS = 30

// `model` (optional) prices each response as it is read, into `cost` wherever the provider did not
// report one. A sum cannot be priced afterwards: a long-context tier is chosen per request, and
// the sum's prompt is every request's prompt added together.
export function normalizeUsage(data, model) {
  // New format: array of { request, response } turns; null when none of them carries a usage.
  if (Array.isArray(data)) {
    let total = null
    for (const turn of data) {
      const usage = normalizeOneUsage(turn.response)
      if (usage) addUsage(total ??= emptyUsage(), price(usage, model))
    }
    return total
  }
  // Old format: single response object
  const usage = normalizeOneUsage(data)
  return usage && price(usage, model)
}

// Unpriced stays at zero, so a sum of them still falls through to the caller's own lookup.
function price(usage, model) {
  if (model !== undefined && !(usage.cost > 0)) usage.cost = turnCost(model, usage) ?? 0
  return usage
}

// One conversation to `{ text, error, usage, history }`, looping while the model calls `tools`, for
// at most `maxToolTurns` requests, not tool calls. `partial` is the cache options a resume reads
// and each turn writes; `onStart` gets the resumed turns, for tools with state to rebuild.
export async function ask({ model, maxTokens, systemPrompt, userContent, think = false, effort, tools, handleToolCall, maxToolTurns = DEFAULT_MAX_TOOL_TURNS, partial, onStart, debug, debugRequests, label, taskBudget = 'never', retries, ...rest }) {
  assert(!('userContentSuffix' in rest), 'userContentSuffix is gone \u2014 pass userContent as [preamble, suffix] instead')
  assert(Boolean(tools) === Boolean(handleToolCall), 'tools and handleToolCall must be both provided or both omitted')
  // `retries` is RETRIES when omitted, and checked before anything is sent: NaN or -1 would compare
  // false against every attempt and quietly mean zero.
  assert(retries === undefined || (Number.isSafeInteger(retries) && retries >= 0), 'retries must be a non-negative integer')
  const totalUsage = emptyUsage()
  const history = []
  const texts = []
  const done = () => ({ text: texts.filter(Boolean).join('\n'), usage: totalUsage, history })
  // One provider and one model for the whole conversation, so the wire-format stamp every entry
  // carries is resolved once.
  const stamp = providerStamp(model)
  const { always: taskBudgetAlways, onError: taskBudgetOnError } = resolveTaskBudget(model, taskBudget)

  // What the entry is keyed on: the whole user message, so a request that sent its shared part and
  // tail as separate blocks still resumes under the key its final result will be cached at.
  const keyContent = flattenUserContent(userContent)
  // Per-turn partial writes are best-effort resilience: a disk error (permissions, ENOSPC) must not
  // abort a conversation in progress, so log and carry on -- the final write still gets its chance.
  // setPartial recovers an oversized history's JSON.stringify overflow internally.
  const savePartial = async () => {
    if (!partial) return
    try {
      await setPartial(keyContent, history, partial)
    } catch (err) {
      if (debug) console.warn(`[chat] partial-cache write failed for ${label}: ${err.message}`)
    }
  }

  const previous = await resumeFrom(keyContent, partial, stamp, { debug, label })
  await onStart?.(previous ?? [])

  let messages
  // Replay the cached turns, their usage left out: it was paid, and counted, by the run that made
  // them. `messages` is rebuilt from the last entry's snapshot, since a request is provider-shaped.
  if (previous) {
    for (const entry of previous) {
      history.push(entry)
      texts.push(extractResponseText(entry.response))
    }
    const last = previous.at(-1)
    // A last turn without tool calls was the final answer, its setCache lost to a kill: return it
    // rather than pay for a re-roll.
    if (!Array.isArray(last.toolCalls) || last.toolCalls.length === 0) return done()
    messages = [...last.messages]
    appendToolResults(messages, last.response, last.toolCalls, last.results)
  } else {
    messages = [buildInitialUserMessage(model, userContent)]
  }

  const gateKey = prefixKey(model, tools, systemPrompt)
  // The previous turn's prompt, in tokens: a conversation's only grows, so a much smaller one is a
  // compaction even when the response does not say so.
  let lastPrompt = 0
  for (let turn = history.length; turn < maxToolTurns; turn++) {
    // Snapshot the pre-turn messages array before buildRequestBody -- appendToolResults mutates it
    // in place, so a post-hoc capture would leak the next turn's state into this entry.
    const preMessages = [...messages]
    // Head turn only: siblings sharing this prefix wait for its reply, to read the cache entry it
    // writes rather than each write one. Released as the reply lands: later turns extend a prefix
    // nobody shares.
    const release = turn === history.length ? await claimPrefix(gateKey) : null
    const { request, response, error, failedAttemptResponse } = await issueTurn({
      model, maxTokens, systemPrompt, messages, think, effort, tools, label, turn,
      taskBudgetAlways, taskBudgetOnError, debug, retries,
    }).finally(() => release?.())
    // task-budget=error path: the failed attempt's tokens still got paid for, so account for both
    // responses in the running total.
    if (failedAttemptResponse) addUsage(totalUsage, normalizeUsage(failedAttemptResponse, model))
    const usage = normalizeUsage(response, model)
    addUsage(totalUsage, usage)
    // Always, not only under debug: the session goes on from the provider's summary, which a reader
    // of its result should know. Told by a compaction item, or else by a prompt halved since the
    // last turn.
    const prompt = usage ? usage.input + usage.cacheRead + usage.cacheWrite5m + usage.cacheWrite1h : undefined
    const promptNote = prompt === undefined ? '' : ` (this turn's prompt: ${prompt} tokens)`
    if (countCompactions(response) > 0) {
      console.warn(`[chat] ${label} (turn ${turn}): the provider compacted the conversation${promptNote}`)
      lastPrompt = 0
    } else {
      if (prompt < lastPrompt / 2) console.warn(`[chat] ${label} (turn ${turn}): the prompt went from ${lastPrompt} to ${prompt} tokens with no compaction item in the response: the provider compacted or truncated it`)
      lastPrompt = prompt ?? lastPrompt
    }
    const unhandled = unhandledOutputTypes(response)
    if (unhandled.length > 0) console.warn(`[chat] ${label} (turn ${turn}): the response carries output items this client does not read: ${unhandled.join(', ')}`)

    const fail = async (toolCalls, failure) => {
      history.push({ request, response, messages: preMessages, toolCalls, results: [], error: failure, provider: stamp })
      await savePartial()
      return { text: null, error: failure, usage: totalUsage, history }
    }
    if (error) return await fail([], error)

    texts.push(extractResponseText(response))

    const toolCalls = extractToolCalls(response)
    const malformed = toolCalls.find((tc) => tc.argsError)
    if (malformed) return await fail(toolCalls, malformed.argsError)

    if (debugRequests && toolCalls.length > 0) console.log(`[debug] ${label} calling tool: ${JSON.stringify(toolCalls)}`)
    const results = toolCalls.length > 0 && handleToolCall ? await Promise.all(toolCalls.map((tc) => handleToolCall(tc))) : []
    history.push({ request, response, messages: preMessages, toolCalls, results, provider: stamp })
    await savePartial()

    if (toolCalls.length === 0 || !handleToolCall) return done()
    appendToolResults(messages, response, toolCalls, results)
  }

  return { text: null, error: 'Max tool call turns reached', usage: totalUsage, history }
}

// The partial this run picks up from, or null for a fresh start. Reading it here rather than taking
// one from the caller keeps the shape check, the provider check and the disposal of a bad one in
// one place, where no caller can skip them.
async function resumeFrom(keyContent, partial, stamp, { debug, label }) {
  if (!partial) return null
  const history = await takePartial(keyContent, partial)
  if (!history) return null
  if (!isResumableHistory(history, { provider: stamp })) {
    if (debug) console.warn(`[chat] partial for ${label} is malformed or cross-provider; starting fresh`)
    // Out of service, so the next process doesn't load it under a wrong shape too.
    await invalidateCacheEntry(keyContent, partial)
    return null
  }
  if (debug) console.debug(`[chat] resuming ${label} from ${history.length} cached turn(s)`)
  return history
}

// Whether a partial is safe to replay: every entry an object with a `response` and a `messages`
// array, stamped `provider` when one is given (blocks are adapter-shaped), the last no `error` and
// with a result per tool call -- else a resume re-surfaces, or masks, the failure.
export function isResumableHistory(history, { provider } = {}) {
  if (!Array.isArray(history) || history.length === 0) return false
  if (!history.every((e) => e && typeof e === 'object' && e.response && typeof e.response === 'object' && Array.isArray(e.messages))) return false
  if (provider !== undefined && !history.every((e) => e.provider === provider)) return false
  const last = history.at(-1)
  if (last.error) return false
  const tc = Array.isArray(last.toolCalls) ? last.toolCalls : []
  const rs = Array.isArray(last.results) ? last.results : []
  return tc.length === 0 || tc.length === rs.length
}

// Per-attempt cost log: `usage.cost` when set, by OpenRouter or ask()'s pricing, else priced here,
// 0 for an unknown model. `pass` names the caller (`[debug] Post-process tokens for ...`), to tell
// several passes over one `label` apart.
export function logTurnCost(label, model, usage, pass) {
  const cost = usage.cost > 0 ? usage.cost : (turnCost(model, usage) ?? 0)
  const what = pass ? `${pass} tokens` : 'Tokens'
  console.debug(`[debug] ${what} for ${label}: input=${usage.input} output=${usage.output} cacheRead=${usage.cacheRead} cacheWrite5m=${usage.cacheWrite5m} cacheWrite1h=${usage.cacheWrite1h} cost=$${cost.toFixed(4)}`)
}
