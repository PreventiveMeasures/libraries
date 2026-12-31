import { canAdaptive, canTaskBudget, compactThresholdFor, needsBetweenToolsNoThink, needsExplicitNoThink } from './models.js'
import { ANTHROPIC_SYSTEM_CACHE, cachesConversation, chatCompletionsInitialUserMessage, flattenUserContent } from './prompt-cache.js'

// task-budget.js gates its error-mode retry on this prefix rather than one exact wording, so
// renaming an adapter's cap field can't silently disable that retry.
const TRUNCATION_PREFIX = 'Response truncated: hit '
export const truncationError = (maxTokensField) => `${TRUNCATION_PREFIX}${maxTokensField} limit`
export const isMaxTokensTruncation = (error) => typeof error === 'string' && error.startsWith(TRUNCATION_PREFIX)
// Malformed JSON is the model's, not a bug, so it comes back as `argsError` for the caller's retry
// rather than a throw.
export function parseArgs(raw, name) {
  try { return { args: JSON.parse(raw) } } catch (err) {
    return { argsError: `Tool call ${name}: malformed JSON args (${err.message})` }
  }
}

// `refusal` where the model declined, `content_policy_violation` where a filter around it did.
const REFUSAL_ERROR_TYPES = new Set(['refusal', 'content_policy_violation'])

// Why a response is a refusal, or null for any other. A refusal is an ordinary 200 in every format,
// with no text, some, or a whole answer's worth ahead of the decline, so nothing but these fields
// tells it from an answer. Read off the response's own shape, not the selected provider's: a stored
// history can hold another's.
export function refusalOf(json) {
  // Messages.
  if (json?.stop_reason === 'refusal') return refusal(json.stop_details?.explanation, json.stop_details?.category)
  // Chat completions. OpenRouter documents a Messages refusal as `content_filter` and
  // `message.refusal`, and no field for its category; OpenAI's models can set `refusal` on a `stop`.
  const choice = json?.choices?.[0]
  if (choice) {
    const declined = choice.finish_reason === 'content_filter' || choice.native_finish_reason === 'refusal'
      || Boolean(choice.message?.refusal) || REFUSAL_ERROR_TYPES.has(choice.error?.metadata?.error_type)
    return declined ? refusal(choice.message?.refusal || choice.error?.message) : null
  }
  // Responses.
  const output = Array.isArray(json?.output) ? json.output : []
  const block = output.flatMap((item) => item?.content ?? []).find((b) => b?.type === 'refusal')
  const filtered = json?.status === 'incomplete' && json.incomplete_details?.reason === 'content_filter'
  return block || filtered ? refusal(block?.refusal) : null
}

const textOrNull = (value) => (typeof value === 'string' && value !== '' ? value : null)
const refusal = (message, category) => ({ category: textOrNull(category), message: textOrNull(message) })

export function stripNamespace(model, prefix) {
  return model.startsWith(prefix) ? model.slice(prefix.length) : model
}

// Anthropic uses hyphens in version numbers: claude-opus-4.6 -> claude-opus-4-6
export function toAnthropicModel(model) {
  return stripNamespace(model, 'anthropic/').replaceAll(/(\d+)\.(\d+)/gu, '$1-$2')
}
// The Messages format is shared by the direct adapter and a gateway routing an anthropic/* model,
// so nothing here may assume api.anthropic.com.
export const anthropicAuthHeader = (key) => ({ 'x-api-key': key, 'anthropic-version': '2023-06-01' })

const TASK_BUDGET_BETA = 'task-budgets-2026-03-13'
const COMPACTION_BETA = 'compact-2026-01-12'

// `modelId`: api.anthropic.com takes the bare hyphenated name; a gateway matches on the namespaced
// id the operator configured, so it passes the id through.
export function anthropicShape(modelId) {
  return {
    buildRequestBody(model, maxTokens, systemPrompt, messages, { think = false, effort, tools, taskBudget = false, turn = 0 } = {}) {
      const systemContent = [{ type: 'text', text: systemPrompt, cache_control: ANTHROPIC_SYSTEM_CACHE }]
      const body = { model: modelId(model), max_tokens: maxTokens, system: systemContent, messages: [...messages] }
      if (tools) body.tools = tools
      // Compaction for a session with tools, from its first turn on, as on the Responses route. Once
      // the input reaches the trigger, the API summarises the conversation into a `compaction` block
      // ahead of the reply, which appendToolResults replays with the rest of the content: the API
      // then ignores everything before it. Not paused (`pause_after_compaction`): the reply in the
      // same response is a turn like any other. The beta header is read off this field. None where
      // `maxTokens` leaves no room for the summary (see compactThresholdFor).
      const compactThreshold = tools ? compactThresholdFor(model, maxTokens, effort) : undefined
      if (compactThreshold) {
        body.context_management = { edits: [{ type: 'compact_20260112', trigger: { type: 'input_tokens', value: compactThreshold } }] }
      }
      // The conversation tail, at the default 5-minute TTL.
      if (cachesConversation({ turn })) body.cache_control = { type: 'ephemeral' }
      if (think) {
        if (canAdaptive(model) && effort !== 'manual') {
          body.thinking = { type: 'adaptive' }
          if (effort) body.output_config = { effort }
        } else {
          body.thinking = { type: 'enabled', budget_tokens: Math.floor(maxTokens * 0.75) }
          if (effort && effort !== 'manual') throw new Error('Model does not support effort')
        }
      } else if (effort) {
        throw new Error('Thinking not enabled')
      } else if (needsExplicitNoThink(model)) {
        // Safe to send with no effort set: the disabled form 400s only at xhigh / max, and this
        // branch is reached only when `effort` is unset.
        body.thinking = { type: 'disabled' }
      } else if (needsBetweenToolsNoThink(model)) {
        body.thinking = { type: 'between_tools' }
      }
      // The task-budgets-2026-03-13 beta, merged into an `output_config` that may carry `effort`
      // (the docs set the two together). Its `anthropic-beta` header is extraHeaders' to add.
      if (taskBudget) {
        if (!canTaskBudget(model)) throw new Error(`Model ${model} does not support task_budget`)
        body.output_config = { ...body.output_config, task_budget: { type: 'tokens', total: maxTokens } }
      }
      return body
    },

    // Comma-separated, as the API reads several betas from one header. Compaction's goes with the
    // body that asks for it, so a caller passing no `body` gets the task budget's alone.
    extraHeaders({ taskBudget = false, body } = {}) {
      const betas = []
      if (taskBudget) betas.push(TASK_BUDGET_BETA)
      if (body?.context_management) betas.push(COMPACTION_BETA)
      return betas.length > 0 ? { 'anthropic-beta': betas.join(',') } : null
    },

    checkResponse(json) {
      if (json.type === 'error') return `API error: ${json.error?.message ?? 'unknown'}`
      if (json.stop_reason === 'max_tokens') return truncationError('max_tokens')
      return null
    },

    extractResponseText(json) {
      return (json.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('')
    },

    extractToolCalls(json) {
      return (json.content ?? [])
        .filter((b) => b.type === 'tool_use')
        .map((b) => ({ id: b.id, name: b.name, args: b.input }))
    },

    countCompactions(json) {
      return (json.content ?? []).filter((b) => b.type === 'compaction').length
    },

    // `content` goes back whole: a `compaction` block in it is what the next request continues from.
    appendToolResults(messages, json, toolCalls, results) {
      messages.push({ role: 'assistant', content: json.content })
      messages.push({
        role: 'user',
        content: toolCalls.map((tc, i) => ({ type: 'tool_result', tool_use_id: tc.id, content: results[i] })),
      })
    },

    // Messages names its blocks `text`, as chat completions does.
    buildInitialUserMessage: chatCompletionsInitialUserMessage,
  }
}


export function chatCompletionsBase(maxTokensField) {
  return {
    checkResponse(json) {
      if (json.error) return `API error: ${json.error.message ?? 'unknown'}`
      if (json.choices?.[0]?.finish_reason === 'length') return truncationError(maxTokensField)
      return null
    },

    extractResponseText(json) {
      return json.choices?.[0]?.message?.content ?? ''
    },

    extractToolCalls(json) {
      const calls = json.choices?.[0]?.message?.tool_calls ?? []
      return calls.map((tc) => ({ id: tc.id, name: tc.function.name, ...parseArgs(tc.function.arguments, tc.function.name) }))
    },

    appendToolResults(messages, json, toolCalls, results) {
      messages.push(json.choices[0].message, ...toolCalls.map((tc, i) => ({ role: 'tool', tool_call_id: tc.id, content: results[i] })))
    },

    // One string, for a backend with nothing to mark up: Moonshot caches on its own, a local model
    // not at all. CHAT_COMPLETIONS_SHAPE overrides it where the vendor reads a breakpoint.
    buildInitialUserMessage(model, userContent) {
      return { role: 'user', content: flattenUserContent(userContent) }
    },
  }
}
