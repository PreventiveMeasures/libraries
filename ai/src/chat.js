import { assert } from '#assert'
import { invalidateCacheEntry, setPartial, takePartial } from './cache.js'
import { addUsage, emptyUsage } from './models.js'
import { claimPrefix, prefixKey } from './prefix-gate.js'
import { flattenUserContent } from './prompt-cache.js'
import {
  appendToolResults, buildInitialUserMessage, countCompactions, extractResponseText, extractToolCalls,
  providerStamp, refusalOf, turnCost, unhandledOutputTypes, usageSteps,
} from './providers.js'
import { issueTurn, resolveTaskBudget } from './task-budget.js'

const DEFAULT_MAX_TOOL_TURNS = 30

export function normalizeUsage(data, model) {
  if (Array.isArray(data)) {
    let total = null
    for (const turn of data) {
      const usage = priceResponse(turn.response, model)
      if (usage) addUsage(total ??= emptyUsage(), usage)
    }
    return total
  }
  return priceResponse(data, model)
}

// A response's steps priced one by one and summed: a compaction ahead of the reply is a request of
// its own, with its own prompt (see usageSteps).
function priceResponse(response, model) {
  const steps = usageSteps(response).map((step) => price(step, model))
  if (steps.length <= 1) return steps[0] ?? null
  const total = emptyUsage()
  for (const step of steps) addUsage(total, step)
  return total
}

// Unpriced stays at zero, so a sum of them still falls through to the caller's own lookup.
function price(usage, model) {
  if (model !== undefined && !(usage.cost > 0)) usage.cost = turnCost(model, usage) ?? 0
  return usage
}

// `maxToolTurns` counts requests, not tool calls.
export async function ask({ model, maxTokens, systemPrompt, userContent, think = false, effort, tools, handleToolCall, maxToolTurns = DEFAULT_MAX_TOOL_TURNS, partial, onStart, debug, debugRequests, label, taskBudget = 'never', retries, ...rest }) {
  assert(!('userContentSuffix' in rest), 'userContentSuffix is gone \u2014 pass userContent as [preamble, suffix] instead')
  assert(Boolean(tools) === Boolean(handleToolCall), 'tools and handleToolCall must be both provided or both omitted')
  // Checked before anything is sent: NaN or -1 would compare false against every attempt and
  // quietly mean zero.
  assert(retries === undefined || (Number.isSafeInteger(retries) && retries >= 0), 'retries must be a non-negative integer')
  const totalUsage = emptyUsage()
  const history = []
  const texts = []
  const done = () => ({ text: texts.filter(Boolean).join('\n'), usage: totalUsage, history })
  // Resolved once: one provider and one model serve the whole conversation.
  const stamp = providerStamp(model)
  const { always: taskBudgetAlways, onError: taskBudgetOnError } = resolveTaskBudget(model, taskBudget)

  // The whole user message, so a request that sent its shared part and tail as separate blocks
  // still resumes under the key its final result will be cached at.
  const keyContent = flattenUserContent(userContent)
  // Best effort: a disk error (permissions, ENOSPC) must not abort a conversation in progress, and
  // the final write still gets its chance.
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
  // Usage left out: it was paid, and counted, by the run that made the turns. `messages` is rebuilt
  // from the last entry's snapshot, since a request is provider-shaped.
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
    // The first request through this prefix goes alone: siblings sharing it wait for its reply, to
    // read the cache entry it writes rather than each write one. Released as the reply lands, so a
    // later turn, extending a prefix nobody shares, finds the gate already open and passes through.
    const release = await claimPrefix(gateKey)
    const { request, response, error, failedAttemptResponse } = await issueTurn({
      model, maxTokens, systemPrompt, messages, think, effort, tools, label, turn,
      taskBudgetAlways, taskBudgetOnError, debug, retries,
    }).finally(release)
    // The truncated attempt's tokens were paid for too.
    if (failedAttemptResponse) addUsage(totalUsage, normalizeUsage(failedAttemptResponse, model))
    const usage = normalizeUsage(response, model)
    addUsage(totalUsage, usage)
    // Always, not only under debug: the session goes on from the provider's summary, which a reader
    // of its result should know. Told by a compaction item, or else by a prompt halved since the
    // last turn.
    // The reply's own prompt: a compaction step ahead of it read the conversation it summarised.
    const reply = usageSteps(response).at(-1)
    const prompt = reply ? reply.input + reply.cacheRead + reply.cacheWrite5m + reply.cacheWrite1h : undefined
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

    const end = async (toolCalls, outcome) => {
      history.push({ request, response, messages: preMessages, toolCalls, results: [], error: outcome.error, provider: stamp })
      await savePartial()
      return { ...outcome, usage: totalUsage, history }
    }
    if (error) return await end([], { text: null, error })

    // Not an answer, whatever came with it: text cut off at the decline can still look complete, and
    // a call in it was never finished. So no text, the earlier turns' included, and no call is run.
    // Not an `error` either: asking again can work, which is the caller's to decide.
    const refusal = refusalOf(response)
    if (refusal) return await end([], { text: '', refusal })

    texts.push(extractResponseText(response))

    const toolCalls = extractToolCalls(response)
    const malformed = toolCalls.find((tc) => tc.argsError)
    if (malformed) return await end(toolCalls, { text: null, error: malformed.argsError })

    if (debugRequests && toolCalls.length > 0) console.log(`[debug] ${label} calling tool: ${JSON.stringify(toolCalls)}`)
    const results = toolCalls.length > 0 && handleToolCall ? await Promise.all(toolCalls.map((tc) => handleToolCall(tc))) : []
    history.push({ request, response, messages: preMessages, toolCalls, results, provider: stamp })
    await savePartial()

    if (toolCalls.length === 0 || !handleToolCall) return done()
    appendToolResults(messages, response, toolCalls, results)
  }

  return { text: null, error: 'Max tool call turns reached', usage: totalUsage, history }
}

// Read here rather than taken from the caller, so the shape check, the provider check and the
// disposal of a bad partial are in one place, where no caller can skip them.
async function resumeFrom(keyContent, partial, stamp, { debug, label }) {
  if (!partial) return null
  const history = await takePartial(keyContent, partial)
  if (!history) return null
  if (!isResumableHistory(history, { provider: stamp })) {
    if (debug) console.warn(`[chat] partial for ${label} is malformed, cross-provider or ends in a refusal; starting fresh`)
    // Out of service, so the next process doesn't load it under a wrong shape too.
    await invalidateCacheEntry(keyContent, partial)
    return null
  }
  if (debug) console.debug(`[chat] resuming ${label} from ${history.length} cached turn(s)`)
  return history
}

// Blocks are adapter-shaped, hence `provider`. The last entry needs no `error`, no refusal and a
// result per tool call, or a resume re-surfaces, or masks, the failure.
export function isResumableHistory(history, { provider } = {}) {
  if (!Array.isArray(history) || history.length === 0) return false
  if (!history.every((e) => e && typeof e === 'object' && e.response && typeof e.response === 'object' && Array.isArray(e.messages))) return false
  if (provider !== undefined && !history.every((e) => e.provider === provider)) return false
  const last = history.at(-1)
  if (last.error || refusalOf(last.response)) return false
  const tc = Array.isArray(last.toolCalls) ? last.toolCalls : []
  const rs = Array.isArray(last.results) ? last.results : []
  return tc.length === 0 || tc.length === rs.length
}

// `usage.cost` is set by OpenRouter or by ask()'s pricing. `pass` tells several passes over one
// `label` apart.
export function logTurnCost(label, model, usage, pass) {
  const cost = usage.cost > 0 ? usage.cost : (turnCost(model, usage) ?? 0)
  const what = pass ? `${pass} tokens` : 'Tokens'
  console.debug(`[debug] ${what} for ${label}: input=${usage.input} output=${usage.output} cacheRead=${usage.cacheRead} cacheWrite5m=${usage.cacheWrite5m} cacheWrite1h=${usage.cacheWrite1h} cost=$${cost.toFixed(4)}`)
}
