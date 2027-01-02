import { CHROME_ADAPTER } from '#chrome'
import { env } from '#env'
import { assert } from '#assert'
import { fetchJSON } from './fetch-json.js'
import { ollamaOrigin, resolveOllamaTag } from './ollama.js'
import { calculateCost, canThink, compactThresholdFor, effortsFor, needsExplicitNoThink, ollamaModels, ollamaTagFor, reasoningModeFor, resolveModel, sumUsage, wireModelFor } from './models.js'
import { anthropicAuthHeader, anthropicShape, chatCompletionsBase, parseArgs, stripNamespace, toAnthropicModel, truncationError } from './wire-formats.js'

export { isMaxTokensTruncation } from './wire-formats.js'
import { cachesConversation, chatCompletionsInitialUserMessage, chatCompletionsSystemMessage, isAnthropicRoute, responsesInitialUserMessage } from './prompt-cache.js'

// A function tool's fields: chat completions nests them under `function: {...}`, the OpenAI
// Responses API takes them flat.
const functionTool = (tool) => ({ name: tool.name, description: tool.description, parameters: tool.input_schema })

function resolveEffort({ think, effort, model }) {
  if (!think) {
    if (effort) throw new Error('Thinking not enabled')
    return undefined
  }
  if (effort === 'manual') throw new Error('Manual effort unsupported on non-Anthropic providers')
  const allowed = effortsFor(model)
  if (allowed?.length === 0) {
    if (effort) throw new Error('Model does not support effort')
    return undefined
  }
  const level = effort ?? 'high'
  if (allowed && !allowed.includes(level)) {
    throw new Error(`Effort "${level}" is not supported by this model. Use: ${allowed.join(', ')}`)
  }
  return level
}

// `max_completion_tokens`, as OpenAI deprecated `max_tokens` and OpenRouter followed; the flat
// `reasoning_effort`, as any backend reads it.
function chatCompletionsBody(wireModel, system, model, maxTokens, messages, { think = false, effort, tools } = {}) {
  const body = { model: wireModel, max_completion_tokens: maxTokens, messages: [system, ...messages].filter(Boolean) }
  if (tools) body.tools = tools.map((tool) => ({ type: 'function', function: functionTool(tool) }))
  const level = resolveEffort({ think, effort, model })
  if (level) body.reasoning_effort = level
  return body
}

const bearerAuth = (key) => ({ Authorization: `Bearer ${key}` })
const endpoint = (url, keyEnv, authHeader = bearerAuth) => ({ url, authHeader, apiKey: () => env(keyEnv) })

// `compaction` is the API reference's name, and OpenAI's own Codex client reads
// `compaction_summary` as the same item, so a response may carry either.
const COMPACTION_TYPES = new Set(['compaction', 'compaction_summary'])
const isCompaction = (item) => COMPACTION_TYPES.has(item?.type)

// The Responses output items something here reads. Anything else is replayed without a word, and a
// renamed item is how a change on OpenAI's side would first show.
const HANDLED_OUTPUT_TYPES = new Set(['message', 'reasoning', 'function_call', ...COMPACTION_TYPES])

// A Responses history from its latest compaction item on. The item carries everything before it,
// and OpenAI's compaction guide lets a stateless caller drop the rest: a compacted session's
// requests stay the size compaction made them, and each extends the one before it until the next.
function fromLatestCompaction(messages) {
  const latest = messages.findLastIndex(isCompaction)
  return latest > 0 ? messages.slice(latest) : [...messages]
}

// `modelId` strips the namespace on the direct route and keeps it on a gateway's. Both resolve
// `wireModelFor` first: a `-pro` id becomes its base model plus `reasoning.mode`.
function openaiResponsesShape(modelId) {
  return {
    buildRequestBody(model, maxTokens, systemPrompt, messages, { think = false, effort, tools } = {}) {
      // No cache_control: Responses caches server-side, by the input's fingerprint.
      const body = {
        model: modelId(model),
        instructions: systemPrompt,
        input: fromLatestCompaction(messages),
        max_output_tokens: maxTokens,
        // Stateless: the default keeps every request on OpenAI's servers, a retention decision for
        // someone else's source. appendToolResults replays every output item (see `include`).
        store: false,
      }
      // Without `store`, a replayed reasoning item 400s ("Item with id 'rs_...' not found") unless
      // it carries its encrypted reasoning. Keyed on the row, not `think` (astra reasons either
      // way); gpt-4o-mini and gpt-4.1-mini reject the field.
      if (canThink(resolveModel(model))) body.include = ['reasoning.encrypted_content']
      if (tools) body.tools = tools.map((tool) => ({ type: 'function', ...functionTool(tool) }))
      // Compaction is for what grows turn by turn, a session with tools. A request without them that
      // comes near the cap should fail where it can be seen, not have its prompt summarised away.
      // Sent from the first turn on, so a session's requests all carry the same body.
      const compactThreshold = tools ? compactThresholdFor(model, maxTokens) : undefined
      if (compactThreshold) body.context_management = [{ type: 'compaction', compact_threshold: compactThreshold }]
      // Thinking off on a row that reasons unless told not to: an omitted effort is the model's own
      // default, `medium` on every such row, so `none` has to be named.
      const level = resolveEffort({ think, effort, model }) ?? (needsExplicitNoThink(model) ? 'none' : undefined)
      // Mode picks the pro path, effort the reasoning within it. A row's mode goes out even with no
      // effort, behind --no-think's refusal: never the base model under the pro row's cache dir.
      const mode = reasoningModeFor(model)
      if (level || mode) body.reasoning = { ...(level ? { effort: level } : null), ...(mode ? { mode } : null) }
      return body
    },

    checkResponse(json) {
      if (json.error) return `API error: ${json.error.message ?? 'unknown'}`
      if (json.status === 'failed') return 'API error: failed'
      if (json.status === 'incomplete' && json.incomplete_details?.reason === 'max_output_tokens') {
        return truncationError('max_output_tokens')
      }
      return null
    },

    isRefusal: (json) => json.status === 'incomplete' && json.incomplete_details?.reason === 'content_filter',

    extractResponseText(json) {
      return (json.output ?? [])
        .filter((i) => i.type === 'message')
        .flatMap((m) => (m.content ?? []).filter((b) => b.type === 'output_text').map((b) => b.text))
        .join('')
    },

    extractToolCalls(json) {
      return (json.output ?? [])
        .filter((i) => i.type === 'function_call')
        .map((i) => ({ id: i.call_id, name: i.name, ...parseArgs(i.arguments, i.name) }))
    },

    countCompactions(json) {
      return (json.output ?? []).filter(isCompaction).length
    },

    unhandledOutputTypes(json) {
      return [...new Set((json.output ?? []).map((i) => i.type).filter((type) => !HANDLED_OUTPUT_TYPES.has(type)))]
    },

    appendToolResults(messages, json, toolCalls, results) {
      // Every output item goes back verbatim: under `store: false`, a reasoning item's
      // `encrypted_content` has no other copy.
      for (const item of json.output ?? []) messages.push(item)
      for (let i = 0; i < toolCalls.length; i++) {
        messages.push({ type: 'function_call_output', call_id: toolCalls[i].id, output: results[i] })
      }
    },

    // Only gpt-5.6 and later read the marker; everything else here gets a concatenated string.
    buildInitialUserMessage: responsesInitialUserMessage,
  }
}

// Both formats spell a bare failure `{ error }`, but it is handled identically either way, so only
// the positive markers matter.
const isResponsesResponse = (json) => Array.isArray(json?.output) || typeof json?.status === 'string'


// Messages replies carry a `content` block array (or `type: 'error'`), so the parsing side
// dispatches on the response itself and needs no model threaded through it.
const isAnthropicResponse = (json) => json?.type === 'error' || Array.isArray(json?.content)

const isOpenAIRoute = (model) => model.startsWith('openai/')

// The namespace picks the upstream, whose own endpoint, body, headers and parsing the route speaks
// (Cloudflare AI Gateway and LiteLLM serve Anthropic natively only). `origin` is the part before
// `/v1`.
function gatewayAdapter(origin) {
  // The id stays namespaced: on a gateway it is the routing key the operator configured, not a
  // model name the upstream API resolves.
  const messages = anthropicShape((model) => model)
  const responses = openaiResponsesShape(wireModelFor)
  const chat = CHAT_COMPLETIONS_SHAPE
  const shapes = { messages, responses, chat }
  // OpenAI takes Responses, as chat completions caps effort below `max` and has no
  // `reasoning.mode`. A missing model, which buildRequestHeaders allows, takes the chat
  // route, not a TypeError.
  const routeOf = (model) => (isAnthropicRoute(model ?? '') ? 'messages' : isOpenAIRoute(model ?? '') ? 'responses' : 'chat')
  const routesMessages = (model) => routeOf(model) === 'messages'
  const parse = (json) => (isAnthropicResponse(json) ? messages : isResponsesResponse(json) ? responses : chat)
  const urls = {
    messages: `${origin}/v1/messages`,
    responses: `${origin}/v1/responses`,
    chat: origin ? `${origin}/v1/chat/completions` : '',
  }
  return {
    // For setProvider's "is this gateway configured" check; urlFor is what goes on the wire.
    url: urls.chat,
    urlFor: (model) => urls[routeOf(model)],
    apiUrlEnv: 'AI_GATEWAY_API_URL',
    // Bearer, plus x-api-key on the Messages route: a pass-through gateway forwards the latter,
    // LiteLLM and Portkey check the former, and neither rejects the spare.
    authHeader: (key, model) => ({ ...bearerAuth(key), ...(routesMessages(model) ? anthropicAuthHeader(key) : null) }),
    apiKey: () => env('AI_GATEWAY_API_KEY'),
    // Names the wire format in the resumable-history stamp: one provider name covers three shapes
    // here, so the name alone can't tell a partial written on one route apart from another.
    wireRoute: routeOf,

    buildRequestBody: (model, ...rest) => shapes[routeOf(model)].buildRequestBody(model, ...rest),
    buildInitialUserMessage: (model, ...rest) => shapes[routeOf(model)].buildInitialUserMessage(model, ...rest),
    // The beta headers (task budget, compaction) belong to the Messages route only.
    extraHeaders: (opts) => (routesMessages(opts.model) ? messages.extraHeaders(opts) : null),

    checkResponse: (json) => parse(json).checkResponse(json),
    isRefusal: (json) => parse(json).isRefusal(json),
    extractResponseText: (json) => parse(json).extractResponseText(json),
    extractToolCalls: (json) => parse(json).extractToolCalls(json),
    countCompactions: (json) => parse(json).countCompactions?.(json),
    unhandledOutputTypes: (json) => parse(json).unhandledOutputTypes?.(json),
    appendToolResults: (thread, json, toolCalls, results) => parse(json).appendToolResults(thread, json, toolCalls, results),
  }
}

// Moonshot direct spreads chatCompletionsBase instead: it wants the concatenating user message, not
// the prefix/suffix split this adds.
const CHAT_COMPLETIONS_SHAPE = {
  ...chatCompletionsBase('max_completion_tokens'),

  buildRequestBody(model, maxTokens, systemPrompt, messages, opts = {}) {
    const body = chatCompletionsBody(model, chatCompletionsSystemMessage(model, systemPrompt), model, maxTokens, messages, opts)
    // Same request-level field the Anthropic adapter sends, gated the same way -- a gateway forwards
    // it verbatim, so an Anthropic model caches its conversation identically either way it is
    // reached. Anthropic-backed routes only: no other provider we route reads this field.
    if (isAnthropicRoute(model) && cachesConversation(opts.turn)) body.cache_control = { type: 'ephemeral' }
    return body
  },

  buildInitialUserMessage: chatCompletionsInitialUserMessage,
}

const ADAPTERS = {
  anthropic: {
    ...endpoint('https://api.anthropic.com/v1/messages', 'ANTHROPIC_API_KEY', anthropicAuthHeader),
    ...anthropicShape(toAnthropicModel),
  },

  openai: {
    // Responses, not chat completions: chat caps effort below `max` and pairs it badly with tool
    // calls on gpt-5, and OpenAI's migration guide points there. OPENAI_API_URL is the origin,
    // before `/v1`, as OPENROUTER_API_URL is.
    ...endpoint((env('OPENAI_API_URL') || 'https://api.openai.com') + '/v1/responses', 'OPENAI_API_KEY'),
    ...openaiResponsesShape((model) => stripNamespace(wireModelFor(model), 'openai/')),
  },

  // OpenRouter normalizes every model onto /v1/chat/completions and exposes no /v1/messages, so
  // unlike a general gateway it speaks exactly one wire format -- Anthropic included, translated on
  // their side.
  openrouter: {
    ...CHAT_COMPLETIONS_SHAPE,
    ...endpoint((env('OPENROUTER_API_URL') || 'https://openrouter.ai/api') + '/v1/chat/completions', 'OPENROUTER_API_KEY'),

    // Thinking off on a row that reasons unless told not to, by OpenRouter's own
    // `reasoning.enabled`, which it translates per upstream. Not in CHAT_COMPLETIONS_SHAPE: a
    // gateway's upstreams share no off field.
    buildRequestBody(model, maxTokens, systemPrompt, messages, opts = {}) {
      const body = CHAT_COMPLETIONS_SHAPE.buildRequestBody(model, maxTokens, systemPrompt, messages, opts)
      if (!opts.think && needsExplicitNoThink(model)) body.reasoning = { enabled: false }
      return body
    },
  },

  // A gateway of your own: LiteLLM, Portkey, a self-hosted proxy. No default origin.
  gateway: gatewayAdapter(env('AI_GATEWAY_API_URL')),

  // Ollama's OpenAI-compatible endpoint, serving models already pulled onto this machine. Local and
  // keyless: OLLAMA_API_KEY exists only for one reached through a proxy that wants auth.
  ollama: {
    // Not CHAT_COMPLETIONS_SHAPE: that one marks a reusable prefix for the routes whose vendors
    // read one, and a local server reads none. Several rows here are qwen/*, which would otherwise
    // be sent Anthropic's cache_control blocks by an endpoint that has no prompt cache at all.
    ...chatCompletionsBase('max_completion_tokens'),
    // The rows it serves are hosted models too, and priced as such. Nothing leaves the machine
    // here, so the table's rate is the wrong answer.
    runsLocally: true,
    // Resolved per request rather than at module load, so this and the tag probe in src/ollama.js
    // always agree on which server is being asked.
    urlFor: () => `${ollamaOrigin()}/v1/chat/completions`,
    // Omitted rather than sent empty: a local server rejects nothing, but a proxy in front of one
    // can reject a Bearer with no token after it.
    authHeader: (key) => (key ? bearerAuth(key) : {}),
    // The default preflight demands a key, which no local server has, so selection would fail on
    // exactly the machines this is for. Nothing else is checkable here: whether the tag is pulled
    // is a question only the server can answer, and it answers it on the first turn.
    preflight: () => env('OLLAMA_API_KEY'),

    // Ollama addresses a model by tag and keeps one per precision, so what goes on the wire is
    // never the registry id.
    buildRequestBody(model, maxTokens, systemPrompt, messages, opts) {
      const tag = ollamaTagFor(model)
      assert(tag, `Provider \`ollama\` has no local build for ${model}. Use one of: ${ollamaModels().join(', ')}`)
      const body = chatCompletionsBody(tag, { role: 'system', content: systemPrompt }, model, maxTokens, messages, opts)
      // With no effort sent, Ollama goes by the build's default, which on qwen and nemotron is to think.
      if (!opts?.think) body.reasoning_effort = 'none'
      return body
    },

    // Some tags have a twin that is the same model with speculative decoding switched on, and
    // taking it needs the server asked which it has. That is a question buildRequestBody cannot
    // ask, being synchronous and offline.
    async finalizeBody(body) {
      const tag = await resolveOllamaTag(body.model)
      return tag === body.model ? body : { ...body, model: tag }
    },
  },

  chrome: CHROME_ADAPTER,

  // Moonshot's own platform (platform.kimi.ai / api.moonshot.ai): OpenAI-compatible.
  moonshot: {
    ...chatCompletionsBase('max_completion_tokens'),
    ...endpoint('https://api.moonshot.ai/v1/chat/completions', 'MOONSHOT_API_KEY'),

    // The system message is keyed on the namespaced id: a plain string for every row here. kimi-k3
    // has no off switch, so think=false sends no effort (its row refuses --no-think).
    buildRequestBody(model, maxTokens, systemPrompt, messages, opts) {
      return chatCompletionsBody(stripNamespace(model, 'moonshotai/'), chatCompletionsSystemMessage(model, systemPrompt), model, maxTokens, messages, opts)
    },
  },
}

let provider

function httpPreflight(name, adapter) {
  const key = adapter.apiKey()
  assert(key, `Missing API key for ${name}`)
  // Only a gateway entry can be missing one, and only when its origin env var is unset -- every
  // other adapter hardcodes its endpoint.
  assert(adapter.url, `Missing API URL for ${name}. Set ${adapter.apiUrlEnv}.`)
  return key
}

export function setProvider(name) {
  assert(Object.hasOwn(ADAPTERS, name), `Unknown provider: ${name}. Use: ${Object.keys(ADAPTERS).join(', ')}`)
  const adapter = ADAPTERS[name]
  const apiKeyValue = (adapter.preflight ?? httpPreflight)(name, adapter) ?? null
  provider = { ...adapter, name, apiKeyValue }
}

// EVERY adapter, not only the selected one: a run that used chrome and moved on still has a browser
// keeping node alive. A later turn reopens it.
export async function closeProvider() {
  await Promise.all(Object.values(ADAPTERS).map((adapter) => adapter.close?.()))
}

// Null for an unpriced row, as unknown is not free.
export function turnCost(model, usage) {
  if (provider?.runsLocally) return 0
  return calculateCost(model, usage)
}

export function providerStamp(model) {
  // Undefined before setProvider: callers gate on a falsy stamp rather than a thrown TypeError.
  if (!provider) return undefined
  const route = provider.wireRoute?.(model)
  return route ? `${provider.name}:${route}` : provider.name
}

export function getProvider() {
  return provider
}

const delegate = (method) => (...args) => provider[method](...args)

export const buildRequestBody = delegate('buildRequestBody')

// Per request, as a gateway authenticates an anthropic/* model the Messages way and the rest by
// Bearer.
export function buildRequestHeaders(opts = {}) {
  return {
    'Content-Type': 'application/json',
    ...provider.authHeader(provider.apiKeyValue, opts.model),
    ...provider.extraHeaders?.(opts),
  }
}

export function buildRequestUrl(model) {
  return provider.urlFor?.(model) ?? provider.url
}

export async function sendRequest(model, body, { taskBudget = false, debug, label, retries } = {}) {
  if (provider.send) return await provider.send(model, body, { debug, label })
  const sent = provider.finalizeBody ? await provider.finalizeBody(body) : body
  const headers = buildRequestHeaders({ taskBudget, model, body: sent })
  return await fetchJSON(buildRequestUrl(model), { method: 'POST', headers, body: JSON.stringify(sent) }, { debug, label, retries })
}

export const checkResponse = delegate('checkResponse')
// The vendor's filter ended the reply, maybe after text or a whole tool call, neither of which counts.
export const isRefusal = delegate('isRefusal')
export const extractResponseText = delegate('extractResponseText')

// `id` is what the provider matches a result by: `tool_use_id`, `call_id` or `tool_call_id`.
export const extractToolCalls = delegate('extractToolCalls')
export const appendToolResults = delegate('appendToolResults')

// OpenAI's Responses API and Anthropic's Messages API compact; nothing else here does.
export const countCompactions = (json) => provider.countCompactions?.(json) ?? 0

export const unhandledOutputTypes = (json) => provider.unhandledOutputTypes?.(json) ?? []

export const buildInitialUserMessage = delegate('buildInitialUserMessage')

// The tokens a response was billed for, every step summed.
export function normalizeOneUsage(data) {
  return sumUsage(usageSteps(data))
}

// Each sampling step a response was billed for, the reply's last: one, unless Anthropic compacted
// the conversation within the request. The top-level counts are then the reply's alone, and the
// summary written ahead of it is a `compaction` entry of `usage.iterations`. The steps are priced
// one by one, as a long-context tier goes by each one's own prompt.
export function usageSteps(data) {
  const reply = replyUsage(data)
  return reply ? [...compactionSteps(data), reply] : []
}

// With the compaction beta, every response lists its steps there, and an entry of that type appears
// only when the request summarised. A re-applied summary costs nothing, and lists none.
function compactionSteps(data) {
  const { iterations } = data.usage
  if (!Array.isArray(iterations)) return []
  return iterations.filter((step) => step?.type === 'compaction').map((step) => ({
    input: amount(step.input_tokens),
    output: amount(step.output_tokens),
    // Documented without cache fields, read in case a step ever carries them.
    cacheRead: amount(step.cache_read_input_tokens),
    cacheWrite5m: amount(step.cache_creation_input_tokens),
    cacheWrite1h: 0,
    cost: 0,
  }))
}

// A token count or a cost, as a number whatever the reply spells it as: the sums would join strings.
// A numeric string is taken as its number, since passing one over would bill its tokens at nothing.
// What is no amount (other text, a negative, null) is as if not given: 0 where nothing else gives
// it, which for a cost leaves the price table's figure.
function amount(value, otherwise = 0) {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  return Number.isFinite(number) && number >= 0 ? number : otherwise
}

function replyUsage(data) {
  const u = data?.usage
  // `in` throws on a primitive, and the answer it came with is paid for.
  if (u === null || typeof u !== 'object') return null
  // Anthropic and Responses both name `input_tokens` / `output_tokens`; their cache fields tell
  // them apart (`cache_read_input_tokens` against `input_tokens_details`).
  if ('input_tokens' in u) {
    const cc = u.cache_creation
    const cacheWrite1h = amount(cc?.ephemeral_1h_input_tokens)
    const prompt = amount(u.input_tokens)
    // Anthropic's `input_tokens` EXCLUDES cache reads and writes, OpenAI's includes both:
    // subtracted for OpenAI alone, or a cached read is charged twice, full and at 0.1x.
    const anthropic = u.cache_read_input_tokens !== undefined
    const cacheRead = anthropic
      ? amount(u.cache_read_input_tokens)
      : Math.min(amount(u.input_tokens_details?.cached_tokens), prompt)
    // From GPT-5.6, OpenAI bills a cache write at 1.25x input, Anthropic's 5m rate, so it goes on
    // that leg; earlier rows name their input rate as `cacheWritePrice`.
    const openaiWrite = anthropic
      ? 0
      : Math.min(amount(u.input_tokens_details?.cache_write_tokens), prompt - cacheRead)
    const cacheWrite5m = amount(cc ? cc.ephemeral_5m_input_tokens : u.cache_creation_input_tokens) + openaiWrite
    return {
      input: anthropic ? prompt : prompt - cacheRead - openaiWrite,
      output: amount(u.output_tokens),
      cacheRead, cacheWrite5m, cacheWrite1h,
      cost: 0,
    }
  }
  // Chat completions: OpenRouter's own `cost` wins; Moonshot's tokens are priced here, its 0.1x hit
  // rate being cacheRead's. `prompt_tokens` includes the cached ones, so they are subtracted for
  // the fresh input.
  if ('prompt_tokens' in u) {
    const prompt = amount(u.prompt_tokens)
    // Capped at the prompt itself: a backend that ever reported the two as disjoint counts would
    // otherwise claim more cache reads than there were prompt tokens (and drive the fresh-input
    // count negative).
    const cacheRead = Math.min(amount(u.cached_tokens, amount(u.prompt_tokens_details?.cached_tokens)), prompt)
    // OpenAI reports its cache writes here too, folded into prompt_tokens like the reads, and to
    // the same 5m leg as the Responses spelling above. Capped at what the reads left over.
    const cacheWrite = Math.min(amount(u.prompt_tokens_details?.cache_write_tokens), prompt - cacheRead)
    return {
      input: prompt - cacheRead - cacheWrite,
      output: amount(u.completion_tokens),
      cacheRead, cacheWrite5m: cacheWrite, cacheWrite1h: 0,
      cost: amount(u.cost),
    }
  }
  return null
}
