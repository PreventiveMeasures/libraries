import { assert } from '#assert'
import { EFFORTS_THROUGH_MAX, FREE_MODELS, LOCAL_MODELS, MAIN_MODELS } from './model-table.js'

const DEFAULT_MAX_TOKENS = 64 * 1024

const MODELS = new Map([...MAIN_MODELS, ...LOCAL_MODELS, ...FREE_MODELS])

// The names the price table knows, in its order: what to OFFER (the server's console suggests from
// it), never what to allow -- `--model` takes any string, and an unknown one simply has no price.
export const KNOWN_MODELS = [...MODELS.keys()]

const LISTING_PROVIDERS = ['anthropic', 'openai', 'openrouter', 'ollama', 'chrome', 'moonshot']

// The providers that make the models they serve, and the namespace those models carry.
const OWN_NAMESPACE = { anthropic: 'anthropic/', openai: 'openai/', moonshot: 'moonshotai/' }

// The models a provider serves, every model when none is named: OpenRouter the main list bar the
// `vendorOnly` rows, a maker its own namespace bar `openRouterOnly`, Ollama its tag table's, Chrome
// its on-device rows. `free` means OpenRouter's free rows, as in validateModel.
function servedRows(provider, free) {
  if (free) return provider === undefined || provider === 'openrouter' ? FREE_MODELS : []
  const rows = [...MAIN_MODELS, ...LOCAL_MODELS]
  if (provider === undefined) return rows
  if (provider === 'openrouter') return MAIN_MODELS.filter(([, row]) => !row.vendorOnly)
  if (provider === 'ollama') return ollamaModels().map((id) => [id, MODELS.get(id)])
  if (provider === 'chrome') return rows.filter(([id]) => baseModelFor(id))
  return MAIN_MODELS.filter(([id, row]) => id.startsWith(OWN_NAMESPACE[provider]) && !row.openRouterOnly)
}

export function supportedModels({ provider, free = false } = {}) {
  assert(provider === undefined || LISTING_PROVIDERS.includes(provider), `Unknown provider: ${provider}. Use: ${LISTING_PROVIDERS.join(', ')}`)
  const keepsManual = provider === undefined || provider === 'anthropic'
  return servedRows(provider, free).map(([id]) => ({
    id,
    efforts: canEffort(id) ? effortsFor(id).filter((level) => keepsManual || level !== 'manual') : [],
  }))
}

// What a caller gets when it names no model. A row of the model table, so the price, the output cap
// and the thinking rules all resolve for it.
export const DEFAULT_MODEL = 'anthropic/claude-opus-5.5'

const BLOCKED = new Set([
  'anthropic/claude-opus-4.1',
  'anthropic/claude-opus-4',
])

// Ids resolved at the input boundary, so a run's cache, request and cost key off one row. `gpt-5.6`
// is OpenAI's alias for gpt-5.6-sol, kept off the table to have no cache dir or price of its own;
// bare kimi ids are Moonshot's, which unresolved take every default (no thinking, 64k).
const MODEL_ALIASES = new Map([
  ['openai/gpt-5.6', 'openai/gpt-5.6-sol'],
  ['kimi-k3', 'moonshotai/kimi-k3'],
  ['kimi-k3.1-pro', 'moonshotai/kimi-k3.1-pro'],
])

export function resolveModel(model) {
  return MODEL_ALIASES.get(model) ?? model
}

// The row an id names, aliases resolved.
const rowFor = (model) => MODELS.get(resolveModel(model))

// Whether the registry knows the id. Every other lookup gives an unknown one a default -- it still
// routes through OpenRouter or a gateway -- so a typo reads as a model that cannot reason, and a
// caller blames the id when this says no. A BLOCKED id counts: validateModel refuses it by name.
export function isRecognizedModel(model) {
  const id = resolveModel(model)
  return MODELS.has(id) || BLOCKED.has(id)
}

// What to say when a --think / --effort request names an id the registry doesn't recognise. `flag`
// is the part of the request that was refused, since that is the half of the command line to change
// if the id is right.
export function unknownModelMessage(model, flag) {
  return `Unknown model ${model} \u2014 it is not in the model registry, so ${flag} cannot be applied to it. Check the spelling, or add a row for it to the model table in \`ai/src/model-table.js\`.`
}

export function validateModel(model, { free = false } = {}) {
  assert(!BLOCKED.has(model), `Model ${model} is not supported. Use claude-opus-4.5 or newer.`)
  const info = MODELS.get(model)
  const isFree = info ? info.free : model.endsWith(':free')
  if (free) {
    assert(isFree, `Model ${model} is not free. Use a :free model with --free.`)
  } else {
    assert(!isFree, `Model ${model} requires --free flag.`)
  }
}

export function getMaxTokens(model) {
  return MODELS.get(model)?.maxTokens ?? DEFAULT_MAX_TOKENS
}

// A row's `canThink`: absent for extended thinking ({ type: 'enabled', budget_tokens }), 'adaptive'
// for adaptive thinking ({ type: 'adaptive' }), false for none. An id with no row does not think.
export function canThink(model) {
  const row = MODELS.get(model)
  return row !== undefined && row.canThink !== false
}

export function canAdaptive(model) {
  return MODELS.get(model)?.canThink === 'adaptive'
}

// `noThink`: how a think=false request turns thinking off, one field so no row claims a
// contradictory pair. Absent: omitting means off. 'explicit': omitting leaves thinking ON, so the
// off switch is sent (Messages' `disabled`, Responses' `none`, OpenRouter's `enabled: false`).
export function needsExplicitNoThink(model) {
  return MODELS.get(model)?.noThink === 'explicit'
}

// 'between_tools' (sonnet 5.5): the disabled form 400s, and `{ type: 'between_tools' }`, the lowest
// setting, is the Messages API's switch. OpenRouter marks it reasoning-mandatory, so a chat route
// sends nothing.
export function needsBetweenToolsNoThink(model) {
  return MODELS.get(model)?.noThink === 'between_tools'
}

// 'unsupported': no off switch -- the disabled form 400s at any effort (the fable 5 family), or the
// API has none (kimi-k3, the gpt-6 astra rows, every model OpenRouter marks reasoning-mandatory).
// Omitting is the only legal request, though thinking stays on.
export function canDisableThink(model) {
  return MODELS.get(model)?.noThink !== 'unsupported'
}

// The models that take Anthropic's `task-budgets-2026-03-13` beta, its header and
// `output_config.task_budget`. Callers gate on it, so `--task-budget=always` no-ops rather than
// 400s on a mixed-model run. Exported for a caller's --help to render.
export const TASK_BUDGET_MODELS = new Set([
  'anthropic/claude-opus-5.5',
  'anthropic/claude-fable-5.2',
  'anthropic/claude-mythos-5.2',
  'anthropic/claude-sonnet-5.5',
  'anthropic/claude-haiku-5.5',
  'anthropic/claude-fable-5.1',
  'anthropic/claude-mythos-5.1',
  'anthropic/claude-fable-5',
  'anthropic/claude-mythos-5',
  'anthropic/claude-opus-5',
  'anthropic/claude-opus-4.7',
  'anthropic/claude-opus-4.8',
])

export function canTaskBudget(model) {
  return TASK_BUDGET_MODELS.has(model)
}

export const TASK_BUDGET_MODES = ['never', 'always', 'error']

// Every effort level the CLI accepts. 'manual' is Anthropic's fixed-budget marker rather than a
// rung on the ladder -- the non-Anthropic adapters reject it. Exported so the CLI's option check and
// the server's request validation read one array instead of mirroring a literal that can drift.
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'manual']

// The levels a model's reasoning knob takes: the row's `efforts`, else EFFORTS_THROUGH_MAX; empty
// for a row with no knob, undefined for an id with no row. Keyed by model, not route: K3 takes the
// same three via Moonshot or a gateway. Tolerates a non-string: the server checks effort first.
export function effortsFor(model) {
  const row = rowFor(model)
  return row && (row.efforts ?? EFFORTS_THROUGH_MAX)
}

// A row the direct API serves as a MODE of another: astra pro is astra, `reasoning.mode: 'pro'`.
// Responses sends the base plus the mode; chat completions has no mode, so OpenRouter and a gateway
// send the slug. A row, not an alias: its answers differ, so its cache dir must too.
export function wireModelFor(model) {
  return rowFor(model)?.wireModel ?? model
}

// Undefined for every hosted row, which is what tells the adapter a model is not one of Chrome's.
export function baseModelFor(model) {
  return rowFor(model)?.baseModel
}

// Keyed by base model rather than registry id, so the adapter can look one up from what it already
// carries.
const BY_BASE_MODEL = new Map([...MODELS.values()].filter((r) => r.baseModel).map((r) => [r.baseModel, r]))

export function specNamesFor(baseModel) {
  return BY_BASE_MODEL.get(baseModel)?.specNames ?? []
}

export function modelVersionFor(baseModel) {
  return BY_BASE_MODEL.get(baseModel)?.modelVersion
}

// What Chrome calls the row's weights where it records having them: the asset_id of its entry in
// the manifest ledger.
export function componentFor(baseModel) {
  return BY_BASE_MODEL.get(baseModel)?.component
}

// Ollama's tag for a row, kept apart as the naming is Ollama's (some `-bf16` tags hold F16). A bare
// id takes the build nearest its hosted route: bf16 for gemma, served so; q8_0 for qwen, served at
// fp8, which no GGUF is. Other builds are ids of their own: a 4-bit answer is not an 8-bit one.
const OLLAMA_TAGS = new Map([
  ['google/gemma-4-31b-it', 'gemma4:31b-it-bf16'], // 63GB
  ['google/gemma-4-31b-it-q8_0', 'gemma4:31b-it-q8_0'], // 34GB
  ['google/gemma-4-31b-it-q4_k_m', ['gemma4:31b-it-q4_K_M', 'gemma4:31b']], // 20GB
  ['google/gemma-4-31b-it-qat', 'gemma4:31b-it-qat'], // 19GB
  ['google/gemma-4-26b-a4b-it', 'gemma4:26b-a4b-it-bf16'], // 52GB
  ['google/gemma-4-26b-a4b-it-q8_0', 'gemma4:26b-a4b-it-q8_0'], // 28GB
  ['google/gemma-4-26b-a4b-it-q4_k_m', 'gemma4:26b-a4b-it-q4_K_M'], // 18GB, worse than -mtp: 4-bit attention where that is 8-bit
  ['google/gemma-4-26b-a4b-it-mtp-q4_k_m', ['gemma4:26b-a4b-it-mtp-q4_K_M', 'gemma4:26b']], // 19GB
  ['google/gemma-4-26b-a4b-it-qat', 'gemma4:26b-a4b-it-qat'], // 16GB
  ['google/gemma-4-12b-it', 'gemma4:12b-it-bf16'], // 24GB
  ['google/gemma-4-12b-it-q8_0', 'gemma4:12b-it-q8_0'], // 13GB
  ['google/gemma-4-12b-it-q4_k_m', ['gemma4:12b-it-q4_K_M', 'gemma4:12b']], // 7.6GB
  ['google/gemma-4-12b-it-qat', 'gemma4:12b-it-qat'], // 7.2GB
  ['google/gemma-4-e4b-it', 'gemma4:e4b-it-bf16'], // 16GB
  ['google/gemma-4-e4b-it-q8_0', 'gemma4:e4b-it-q8_0'], // 12GB
  ['google/gemma-4-e4b-it-q4_k_m', ['gemma4:e4b-it-q4_K_M', 'gemma4:e4b']], // 9.6GB
  ['google/gemma-4-e4b-it-qat', 'gemma4:e4b-it-qat'], // 6.1GB
  ['google/gemma-4-e2b-it', 'gemma4:e2b-it-bf16'], // 10GB
  ['google/gemma-4-e2b-it-q8_0', 'gemma4:e2b-it-q8_0'], // 8.1GB
  ['google/gemma-4-e2b-it-q4_k_m', ['gemma4:e2b-it-q4_K_M', 'gemma4:e2b']], // 7.2GB
  ['google/gemma-4-e2b-it-qat', 'gemma4:e2b-it-qat'], // 4.3GB
  ['qwen/qwen3.8-27b', ['qwen3.8:27b-q8_0', 'qwen3.8:27b-mtp-q8_0']], // 30GB
  ['qwen/qwen3.8-27b-bf16', ['qwen3.8:27b-bf16', 'qwen3.8:27b-mtp-bf16']], // 56GB
  ['qwen/qwen3.8-27b-q4_k_m', ['qwen3.8:27b-q4_K_M', 'qwen3.8:27b-mtp-q4_K_M', 'qwen3.8:27b']], // 18GB
  ['qwen/qwen3.6-27b', ['qwen3.6:27b-q8_0', 'qwen3.6:27b-mtp-q8_0']], // 30GB
  ['qwen/qwen3.6-27b-bf16', ['qwen3.6:27b-bf16', 'qwen3.6:27b-mtp-bf16']], // 56GB
  ['qwen/qwen3.6-27b-q4_k_m', ['qwen3.6:27b-q4_K_M', 'qwen3.6:27b-mtp-q4_K_M', 'qwen3.6:27b']], // 17GB
  ['qwen/qwen3.6-35b-a3b', ['qwen3.6:35b-a3b-q8_0', 'qwen3.6:35b-a3b-mtp-q8_0']], // 39GB
  ['qwen/qwen3.6-35b-a3b-bf16', ['qwen3.6:35b-a3b-bf16', 'qwen3.6:35b-a3b-mtp-bf16']], // 71GB
  ['qwen/qwen3.6-35b-a3b-q4_k_m', ['qwen3.6:35b-a3b-q4_K_M', 'qwen3.6:35b-a3b-mtp-q4_K_M', 'qwen3.6:35b-a3b']], // 24GB
  // Hosted one each at fp8 and bf16, so no majority to match: bf16 is the reference, and never
  // worse than the route it stands in for.
  ['nvidia/nemotron-3-super-120b-a12b', 'nemotron-3-super:120b-a12b-bf16'], // 247GB
  ['nvidia/nemotron-3-super-120b-a12b-q8_0', 'nemotron-3-super:120b-a12b-q8_0'], // 132GB
  ['nvidia/nemotron-3-super-120b-a12b-q4_k_m', ['nemotron-3-super:120b-a12b-q4_K_M', 'nemotron-3-super:120b-a12b', 'nemotron-3-super:120b']], // 87GB
  ['nvidia/nemotron-3.5-lightning', 'nemotron-3.5-lightning:30b-a3b-bf16'], // 66GB
  ['nvidia/nemotron-3.5-lightning-q8_0', 'nemotron-3.5-lightning:30b-a3b-q8_0'], // 35GB
  ['nvidia/nemotron-3.5-lightning-q4_k_m', ['nemotron-3.5-lightning:30b-a3b-q4_K_M', 'nemotron-3.5-lightning:30b-a3b', 'nemotron-3.5-lightning:30b']], // 25GB
])

// Undefined for a model Ollama has no mapping for, which is what tells the adapter to refuse rather
// than post a registry id no local server knows. A row names one tag, or several when the same
// build is published under more than one name. The first is the one the id claims.
const namesOf = (entry) => (Array.isArray(entry) ? entry : [entry])

export function ollamaTagFor(model) {
  const entry = OLLAMA_TAGS.get(resolveModel(model))
  return entry && namesOf(entry)[0]
}

// Every name for a row's build, the id's own tag first: a `-mtp-` twin is the same weights decoding
// speculatively, a short tag the same manifest as `ollama pull` names it, so they share an id and a
// cache entry. Never `:latest`, re-pointed across model SIZES (gemma4:latest is e4b today).
const BY_TAG = new Map([...OLLAMA_TAGS.values()].map((names) => [namesOf(names)[0], namesOf(names)]))

export function ollamaEquivalents(tag) {
  return BY_TAG.get(tag) ?? [tag]
}

export function ollamaModels() {
  return [...OLLAMA_TAGS.keys()]
}

export function reasoningModeFor(model) {
  return rowFor(model)?.reasoningMode
}

// The `compact_threshold` a tool session on this row sends, undefined for a row without compaction:
// the input cap less this request's output, so a turn under it can write all its output and still
// send the next, as the cap is checked whether or not compaction ran. Never under half the cap.
export function compactThresholdFor(model, maxOutput = getMaxTokens(resolveModel(model))) {
  const compaction = rowFor(model)?.compaction
  if (!compaction) return undefined
  return Math.max(Math.floor(compaction.inputCap / 2), compaction.inputCap - maxOutput)
}

// Whether the model reads OpenAI's explicit `prompt_cache_breakpoint` marker. Version-gated rather
// than namespace-wide, so it lives on the row like `efforts` does: the field arrived with gpt-5.6,
// and every earlier model rejects a request carrying it with a 400 rather than ignoring it.
export function readsCacheBreakpoint(model) {
  return Boolean(rowFor(model)?.cacheBreakpoint)
}

// Whether the model has an effort knob: every thinking model but a non-adaptive Anthropic one,
// which takes a fixed budget_tokens instead, and a row naming an empty `efforts`.
export function canEffort(model) {
  if (!canThink(model)) return false
  if (model.startsWith('anthropic/') && !canAdaptive(model)) return false
  return MODELS.get(model).efforts?.length !== 0
}

// The think/effort that will hit the wire. The defaults are folded in here so every cache key
// reflects the request shape: a no-effort run and an effort=high one cannot share a slot.
export function normalizeThinkEffort(model, think, effort) {
  const useThink = Boolean(think) && canThink(model)
  const useEffort = useThink && canEffort(model) ? (effort ?? 'high') : undefined
  return { useThink, useEffort }
}

// normalizeThinkEffort for a request about to go out: what the model drops is an error, not a
// silent downgrade. An id with no row drops both, like a model that cannot reason, so it is named
// unknown rather than send the caller to read capabilities instead of the id they typed.
export function resolveThinkEffort(model, think, effort) {
  const { useThink, useEffort } = normalizeThinkEffort(model, think, effort)
  const known = isRecognizedModel(model)
  if (useThink !== Boolean(think)) {
    throw new Error(known ? '--think is not supported by model' : unknownModelMessage(model, '--think'))
  }
  if (effort && useEffort !== effort) {
    throw new Error(known ? '--effort is not supported by model or --think is not enabled' : unknownModelMessage(model, '--effort'))
  }
  const allowed = effortsFor(model)
  if (useEffort && allowed && !allowed.includes(useEffort)) {
    throw new Error(`--effort ${useEffort} is not supported by model. Use: ${allowed.join(', ')}`)
  }
  return { useThink, useEffort }
}

// Canonical usage-accumulator shape -- what the provider adapters' normalizeOneUsage emits and
// calculateCost consumes. They live here, next to the price table, so a caller can sum usage
// without pulling in the conversation loop.
const USAGE_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h', 'cost']

export function emptyUsage() {
  return Object.fromEntries(USAGE_FIELDS.map((field) => [field, 0]))
}

export function addUsage(total, usage) {
  if (!usage) return
  for (const field of USAGE_FIELDS) total[field] += usage[field]
}

// Anthropic's cache multipliers on base input: read 0.10x, 5m write 1.25x, 1h write 2.00x; a row's
// flat `cacheReadPrice` / `cacheWritePrice` (per Mtok) replaces the read / 5m rate. Prices ONE
// request: the tier reads the prompt, and a sum's is every request's (normalizeUsage prices each).
export function calculateCost(model, usage) {
  const prices = MODELS.get(model)
  if (!prices) return null
  // A row the table knows without knowing a rate: a local build nobody sells. Null rather than
  // zero, which would be a claim, and the wrong one as soon as somebody lists it.
  if (prices.input == null || prices.output == null) return null
  const cacheReadTokens = usage.cacheRead ?? 0
  const cacheWrite5mTokens = usage.cacheWrite5m ?? 0
  const cacheWrite1hTokens = usage.cacheWrite1h ?? 0
  const prompt = usage.input + cacheReadTokens + cacheWrite5mTokens + cacheWrite1hTokens
  const tier = prices.longContext && prompt > prices.longContext.above ? prices.longContext : undefined
  // Multiplied through last rather than folded into the rates, for the reason below: at the base
  // tier every term is then the exact expression it was before tiers existed.
  const inputTier = tier?.input ?? 1
  const outputTier = tier?.output ?? 1
  const inputCost = (usage.input * prices.input * inputTier) / 1_000_000
  // Branch instead of resolving one rate up front: folding `input * 0.10` first rounds differently
  // from multiplying the tokens through, moving every unoverridden row's price in the last bits (3
  // * 0.10 !== 0.3).
  const cacheReadCost = prices.cacheReadPrice == null
    ? (cacheReadTokens * prices.input * 0.10 * inputTier) / 1_000_000
    : (cacheReadTokens * prices.cacheReadPrice * inputTier) / 1_000_000
  const cacheWrite5mCost = prices.cacheWritePrice == null
    ? (cacheWrite5mTokens * prices.input * 1.25 * inputTier) / 1_000_000
    : (cacheWrite5mTokens * prices.cacheWritePrice * inputTier) / 1_000_000
  const cacheWrite1hCost = (cacheWrite1hTokens * prices.input * 2.00 * inputTier) / 1_000_000
  const outputCost = (usage.output * prices.output * outputTier) / 1_000_000
  return inputCost + cacheReadCost + cacheWrite5mCost + cacheWrite1hCost + outputCost
}
