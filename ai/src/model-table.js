// OpenAI gates the high end per model, never per route: `max` is gpt-5.6 and gpt-6, `xhigh` reaches
// back through 5.5, 5.4 and 5.3-codex. Neither has `manual`, Anthropic's fixed-budget marker, so
// only a row naming it offers it.
export const EFFORTS_THROUGH_MAX = ['low', 'medium', 'high', 'xhigh', 'max']
const EFFORTS_THROUGH_XHIGH = ['low', 'medium', 'high', 'xhigh']

// Long-context tiers: a prompt -- fresh input plus every cache leg -- past `above` bills the WHOLE
// request at `input` times the row's input and cache rates and `output` times its output rate.
// OpenAI has one; the minis, nano, codex and gpt-5.6-cyber, its input capped at 272K, have none.
const OPENAI_LONG_CONTEXT = { above: 272_000, input: 2, output: 1.5 }

// xAI's doubles every leg once a prompt REACHES 200K, on grok-4.7, 4.6 and 4.5. A tier starts past
// `above`, so the line sits one token short of it.
const XAI_LONG_CONTEXT = { above: 199_999, input: 2, output: 2 }

// Server-side compaction (`context_management`), on the rows OpenAI documents it for: GPT-6 has
// GPT-5.6's, and the guide's example runs on gpt-5.3-codex; others may ignore it or 400. `inputCap`
// is the documented maximum input, the context window less its 128K of output.
const OPENAI_COMPACTION = { inputCap: 922_000 }
const OPENAI_COMPACTION_400K = { inputCap: 272_000 }

// Threshold compaction (`compact_20260112`, beta `compact-2026-01-12`), on the rows Anthropic lists
// it for: every one from 4.6 on, as a 4.5 answers it with a 400. `inputCap` is the whole 1M window,
// which the prompt alone may fill. The request's `max_tokens` caps the summary too, and one too low
// cuts it off or drops it with no error: `minOutput` is the floor Anthropic names for Opus 5.6, and
// `minOutputHighEffort` its floor at `xhigh` or `max`. Every row is held to them, as none is
// documented to write a shorter summary.
const ANTHROPIC_COMPACTION = { inputCap: 1_000_000, minOutput: 16_000, minOutputHighEffort: 64_000 }

// The `-pro` row OpenRouter serves as reasoning.mode=pro on the model.
const withPro = (id, row) => [[id, row], [`${id}-pro`, { ...row, noThink: 'unsupported', wireModel: id, reasoningMode: 'pro' }]]

// Prices in dollars per million tokens: every paid model OpenRouter serves, plus the `vendorOnly`
// rows only their maker's API reaches. Per vendor, rows run in a picker's order: current models as
// the vendor's lineup shows them, then outdated ones, even below a smaller current one.
export const MAIN_MODELS = [
  // Thinking is always on: `disabled` and a manual `budget_tokens` both 400. Cache reads are 0.05x
  // input rather than the usual 0.10x, so the row names them.
  ['anthropic/claude-opus-5.6', { input: 4, output: 20, cacheReadPrice: 0.2, maxTokens: 128_000, canThink: 'adaptive', noThink: 'unsupported', compaction: ANTHROPIC_COMPACTION }],
  ['anthropic/claude-fable-5.2', { input: 8, output: 40, cacheReadPrice: 0.2, maxTokens: 128_000, canThink: 'adaptive', noThink: 'unsupported', compaction: ANTHROPIC_COMPACTION }],
  ['anthropic/claude-mythos-5.2', { input: 8, output: 40, cacheReadPrice: 0.2, maxTokens: 128_000, canThink: 'adaptive', noThink: 'unsupported', vendorOnly: true, compaction: ANTHROPIC_COMPACTION }],
  ['anthropic/claude-sonnet-5.6', { input: 2, output: 10, cacheReadPrice: 0.1, maxTokens: 128_000, canThink: 'adaptive', noThink: 'unsupported', compaction: ANTHROPIC_COMPACTION }],
  // The one Anthropic tier: Opus, Sonnet and Fable from 4.6 on bill the full 1M window at standard
  // rates, and the older rows have a 200K window or are retired from the first-party API.
  ['anthropic/claude-haiku-5.5', { input: 0.1, output: 0.5, longContext: { above: 100_000, input: 5, output: 5 }, maxTokens: 128_000, canThink: 'adaptive', noThink: 'explicit', compaction: ANTHROPIC_COMPACTION }],
  ['anthropic/claude-opus-5.5', { input: 4, output: 20, cacheReadPrice: 0.2, maxTokens: 128_000, canThink: 'adaptive', noThink: 'unsupported', compaction: ANTHROPIC_COMPACTION }],
  ['anthropic/claude-sonnet-5.5', { input: 2, output: 10, cacheReadPrice: 0.1, maxTokens: 128_000, canThink: 'adaptive', noThink: 'between_tools', compaction: ANTHROPIC_COMPACTION }],
  ['anthropic/claude-fable-5.1', { input: 10, output: 50, cacheReadPrice: 0.25, maxTokens: 128_000, canThink: 'adaptive', noThink: 'unsupported', compaction: ANTHROPIC_COMPACTION }],
  ['anthropic/claude-mythos-5.1', { input: 10, output: 50, cacheReadPrice: 0.25, maxTokens: 128_000, canThink: 'adaptive', noThink: 'unsupported', vendorOnly: true, compaction: ANTHROPIC_COMPACTION }],
  ['anthropic/claude-fable-5', { input: 10, output: 50, maxTokens: 128_000, canThink: 'adaptive', noThink: 'unsupported', compaction: ANTHROPIC_COMPACTION }],
  ['anthropic/claude-mythos-5', { input: 10, output: 50, maxTokens: 128_000, canThink: 'adaptive', noThink: 'unsupported', vendorOnly: true, compaction: ANTHROPIC_COMPACTION }],
  ['anthropic/claude-opus-5', { input: 5, output: 25, maxTokens: 128_000, canThink: 'adaptive', noThink: 'explicit', compaction: ANTHROPIC_COMPACTION }],
  ['anthropic/claude-sonnet-5', { input: 2, output: 10, maxTokens: 128_000, canThink: 'adaptive', noThink: 'explicit', compaction: ANTHROPIC_COMPACTION }],
  ['anthropic/claude-opus-4.8', { input: 5, output: 25, maxTokens: 128_000, canThink: 'adaptive', compaction: ANTHROPIC_COMPACTION }],
  ['anthropic/claude-opus-4.7', { input: 5, output: 25, maxTokens: 128_000, canThink: 'adaptive', compaction: ANTHROPIC_COMPACTION }],
  ['anthropic/claude-opus-4.6', { input: 5, output: 25, maxTokens: 128_000, canThink: 'adaptive', efforts: ['low', 'medium', 'high', 'max', 'manual'], compaction: ANTHROPIC_COMPACTION }],
  ['anthropic/claude-sonnet-4.6', { input: 3, output: 15, maxTokens: 128_000, canThink: 'adaptive', efforts: ['low', 'medium', 'high', 'max', 'manual'], compaction: ANTHROPIC_COMPACTION }],
  ['anthropic/claude-opus-4.5', { input: 5, output: 25, maxTokens: 64 * 1024 }],
  ['anthropic/claude-sonnet-4.5', { input: 3, output: 15, maxTokens: 64 * 1024 }],
  ['anthropic/claude-haiku-4.5', { input: 1, output: 5, maxTokens: 64_000 }],
  // Two unrelated things wear `-pro`. withPro's is OpenRouter's alias for a mode: same weights,
  // same rate, more tokens spent. gpt-5.5-pro and gpt-5.4-pro are OPENAI MODEL NAMES, priced six
  // times their namesakes as other models. A new `-pro` is one or the other; the rate says which.
  ['openai/gpt-6.3-astra', { input: 8, output: 40, cacheReadPrice: 0.4, longContext: OPENAI_LONG_CONTEXT, maxTokens: 128_000, noThink: 'unsupported', cacheBreakpoint: true, compaction: OPENAI_COMPACTION }],
  ...withPro('openai/gpt-6.2-sol', { input: 2, output: 10, cacheReadPrice: 0.1, longContext: OPENAI_LONG_CONTEXT, maxTokens: 128_000, noThink: 'unsupported', cacheBreakpoint: true, compaction: OPENAI_COMPACTION }),
  ...withPro('openai/gpt-6.1-terra', { input: 1, output: 5, cacheReadPrice: 0.05, longContext: OPENAI_LONG_CONTEXT, maxTokens: 128_000, noThink: 'explicit', cacheBreakpoint: true, compaction: OPENAI_COMPACTION }),
  ...withPro('openai/gpt-6-luna', { input: 0.1, output: 0.5, longContext: OPENAI_LONG_CONTEXT, maxTokens: 128_000, noThink: 'explicit', cacheBreakpoint: true, compaction: OPENAI_COMPACTION }),
  ['openai/gpt-6.2-cyber', { input: 40, output: 200, cacheReadPrice: 2, longContext: OPENAI_LONG_CONTEXT, maxTokens: 128_000, noThink: 'unsupported', cacheBreakpoint: true, vendorOnly: true }],
  ...withPro('openai/gpt-6.2-astra', { input: 8, output: 40, cacheReadPrice: 0.4, longContext: OPENAI_LONG_CONTEXT, maxTokens: 128_000, noThink: 'unsupported', cacheBreakpoint: true, compaction: OPENAI_COMPACTION }),
  ...withPro('openai/gpt-6-astra', { input: 10, output: 50, longContext: OPENAI_LONG_CONTEXT, maxTokens: 128_000, noThink: 'unsupported', cacheBreakpoint: true, compaction: OPENAI_COMPACTION }),
  ...withPro('openai/gpt-6.1-sol', { input: 2, output: 10, cacheReadPrice: 0.1, longContext: OPENAI_LONG_CONTEXT, maxTokens: 128_000, noThink: 'unsupported', cacheBreakpoint: true, compaction: OPENAI_COMPACTION }),
  ...withPro('openai/gpt-6-sol', { input: 2, output: 10, longContext: OPENAI_LONG_CONTEXT, maxTokens: 128_000, noThink: 'explicit', cacheBreakpoint: true, compaction: OPENAI_COMPACTION }),
  ['openai/gpt-6-cyber', { input: 20, output: 100, longContext: OPENAI_LONG_CONTEXT, maxTokens: 128_000, noThink: 'explicit', cacheBreakpoint: true, vendorOnly: true }],
  ...withPro('openai/gpt-5.6-sol', { input: 5, output: 30, longContext: OPENAI_LONG_CONTEXT, maxTokens: 128_000, noThink: 'explicit', cacheBreakpoint: true, compaction: OPENAI_COMPACTION }),
  ...withPro('openai/gpt-5.6-terra', { input: 2, output: 12, longContext: OPENAI_LONG_CONTEXT, maxTokens: 128_000, noThink: 'explicit', cacheBreakpoint: true, compaction: OPENAI_COMPACTION }),
  ...withPro('openai/gpt-5.6-luna', { input: 0.2, output: 1.2, longContext: OPENAI_LONG_CONTEXT, maxTokens: 128_000, noThink: 'explicit', cacheBreakpoint: true, compaction: OPENAI_COMPACTION }),
  ['openai/gpt-5.6-cyber', { input: 12.5, output: 75, maxTokens: 128_000, noThink: 'explicit', cacheBreakpoint: true, vendorOnly: true }],
  // From gpt-5.5 down to gpt-4o-mini, OpenAI bills a cache write as ordinary input -- the 1.25x
  // write arrived with GPT-5.6 -- so each of these rows names its input rate as `cacheWritePrice`.
  ['openai/gpt-5.5', { input: 5, output: 30, cacheWritePrice: 5, longContext: OPENAI_LONG_CONTEXT, maxTokens: 128 * 1024, noThink: 'explicit', efforts: EFFORTS_THROUGH_XHIGH }],
  ['openai/gpt-5.5-pro', { input: 30, output: 180, cacheWritePrice: 30, longContext: OPENAI_LONG_CONTEXT, maxTokens: 128 * 1024, noThink: 'unsupported', efforts: ['medium', 'high', 'xhigh'] }],
  ['openai/gpt-5.4', { input: 2.5, output: 15, cacheWritePrice: 2.5, longContext: OPENAI_LONG_CONTEXT, maxTokens: 128 * 1024, efforts: EFFORTS_THROUGH_XHIGH }],
  ['openai/gpt-5.4-nano', { input: 0.2, output: 1.25, cacheWritePrice: 0.2, maxTokens: 128 * 1024, efforts: EFFORTS_THROUGH_XHIGH }],
  ['openai/gpt-5.4-mini', { input: 0.75, output: 4.5, cacheWritePrice: 0.75, maxTokens: 128 * 1024, efforts: EFFORTS_THROUGH_XHIGH }],
  ['openai/gpt-5.4-pro', { input: 30, output: 180, cacheWritePrice: 30, longContext: OPENAI_LONG_CONTEXT, maxTokens: 128 * 1024, noThink: 'unsupported', efforts: ['medium', 'high', 'xhigh'] }],
  ['openai/gpt-5.3-codex', { input: 1.75, output: 14, cacheWritePrice: 1.75, maxTokens: 128 * 1024, noThink: 'unsupported', efforts: EFFORTS_THROUGH_XHIGH, compaction: OPENAI_COMPACTION_400K }],
  ['openai/gpt-4.1-mini', { input: 0.4, output: 1.6, cacheReadPrice: 0.1, cacheWritePrice: 0.4, maxTokens: 32768, canThink: false }],
  ['openai/gpt-4o-mini', { input: 0.15, output: 0.6, cacheReadPrice: 0.075, cacheWritePrice: 0.15, maxTokens: 16384, canThink: false }],
  ['openai/gpt-oss-120b', { input: 0.09, output: 0.36, maxTokens: 128 * 1024, canThink: false, openRouterOnly: true }],
  ['google/gemini-4-carbon', { input: 4, output: 20, cacheReadPrice: 0.2, maxTokens: 64 * 1024, noThink: 'unsupported', efforts: ['low', 'medium', 'high'] }],
  ['google/gemini-4-neon', { input: 3, output: 15, cacheReadPrice: 0.15, maxTokens: 64 * 1024, noThink: 'unsupported', efforts: EFFORTS_THROUGH_XHIGH }],
  ['google/gemini-helium', { input: 1.5, output: 7.5, cacheReadPrice: 0.075, maxTokens: 64 * 1024, noThink: 'unsupported', efforts: EFFORTS_THROUGH_XHIGH }],
  ['google/gemini-3.5-flash-lite', { input: 0.3, output: 2.5, maxTokens: 64 * 1024, noThink: 'unsupported', efforts: ['low', 'medium', 'high'] }],
  ['google/gemini-4-hydrogen', { input: 1.5, output: 7.5, cacheReadPrice: 0.075, maxTokens: 64 * 1024, noThink: 'unsupported', efforts: EFFORTS_THROUGH_XHIGH }],
  ['google/gemini-3.8-flash', { input: 0.75, output: 3.75, maxTokens: 64 * 1024, noThink: 'unsupported' }],
  ['google/gemini-4-argon', { input: 4, output: 20, cacheReadPrice: 0.2, maxTokens: 64 * 1024, noThink: 'unsupported', efforts: ['low', 'medium', 'high'] }],
  ['google/gemini-3.1-pro-preview', { input: 2, output: 12, longContext: { above: 200_000, input: 2, output: 1.5 }, maxTokens: 64 * 1024, noThink: 'unsupported' }],
  ['google/gemini-3.1-flash-lite-preview', { input: 0.25, output: 1.5, maxTokens: 64 * 1024, noThink: 'explicit' }],
  ['google/gemma-4-31b-it', { input: 0.2, output: 0.4, maxTokens: 128 * 1024 }],
  ['google/gemma-4-26b-a4b-it', { input: 0.15, output: 0.6, maxTokens: 128 * 1024 }],
  ['nvidia/nemotron-3-ultra-550b-a55b', { input: 0.5, output: 2.15, cacheReadPrice: 0.1, maxTokens: 128 * 1024, noThink: 'explicit' }],
  ['nvidia/nemotron-3.5-super-vl', { input: 0.15, output: 0.47, cacheReadPrice: 0.02, maxTokens: 128 * 1024, noThink: 'explicit', efforts: [] }],
  ['nvidia/nemotron-3.5-lightning', { input: 0.06, output: 0.16, cacheReadPrice: 0.03, maxTokens: 128 * 1024 }],
  ['nvidia/nemotron-3-super-120b-a12b', { input: 0.075, output: 0.4, maxTokens: 128 * 1024, noThink: 'explicit' }],
  ['qwen/qwen4-max', { input: 1.425, output: 4.275, cacheReadPrice: 0.07125, maxTokens: 128 * 1024, noThink: 'explicit', efforts: ['low', 'high', 'xhigh'] }],
  ['qwen/qwen3.8-flash', { input: 0.15, output: 0.47, cacheReadPrice: 0.016, cacheWritePrice: 0.2, maxTokens: 128 * 1024, noThink: 'explicit', efforts: [] }],
  ['qwen/qwen4-35b-a3b', { input: 0.06, output: 0.36, cacheReadPrice: 0.003, maxTokens: 128 * 1024, noThink: 'explicit', efforts: ['low', 'high', 'xhigh'] }],
  ['qwen/qwen3.8-max', { input: 2, output: 6, cacheReadPrice: 0.25, maxTokens: 128 * 1024, noThink: 'unsupported' }],
  ['qwen/qwen3.8-2.4t-a95b', { input: 2, output: 6, cacheReadPrice: 0.25, maxTokens: 64 * 1024, noThink: 'unsupported' }],
  ['qwen/qwen3.8-27b', { input: 0.425, output: 2.55, cacheReadPrice: 0.085, maxTokens: 64 * 1024, noThink: 'explicit' }],
  ['qwen/qwen3.6-27b', { input: 0.45, output: 2.7, maxTokens: 64 * 1024, noThink: 'explicit' }],
  ['qwen/qwen3.6-35b-a3b', { input: 0.109, output: 0.815, cacheReadPrice: 0.098, maxTokens: 64 * 1024, noThink: 'explicit' }],
  ['deepseek/deepseek-v4.1-flash', { input: 0.3, output: 1.2, cacheReadPrice: 0.006, maxTokens: 384 * 1024, noThink: 'explicit', efforts: ['low', 'high', 'max'] }],
  ['deepseek/deepseek-v4-pro', { input: 1.32, output: 3.96, cacheReadPrice: 0.044, maxTokens: 384 * 1024, noThink: 'explicit', efforts: ['high', 'xhigh'] }],
  ['x-ai/grok-4.7', { input: 2, output: 6, cacheReadPrice: 0.5, longContext: XAI_LONG_CONTEXT, maxTokens: 128 * 1024, noThink: 'unsupported', efforts: EFFORTS_THROUGH_XHIGH }],
  ['x-ai/grok-4.6', { input: 2, output: 6, cacheReadPrice: 0.5, longContext: XAI_LONG_CONTEXT, maxTokens: 128 * 1024, noThink: 'unsupported', efforts: EFFORTS_THROUGH_XHIGH }],
  ['x-ai/grok-4.5', { input: 2, output: 6, cacheReadPrice: 0.3, longContext: XAI_LONG_CONTEXT, maxTokens: 128 * 1024, noThink: 'unsupported', efforts: EFFORTS_THROUGH_XHIGH }],
  ['z-ai/glm-5.4', { input: 1.4, output: 4.4, cacheReadPrice: 0.26, maxTokens: 128 * 1024, noThink: 'unsupported', efforts: ['low', 'high', 'max'] }],
  ['z-ai/glm-5.3', { input: 1.4, output: 4.4, cacheReadPrice: 0.26, maxTokens: 128 * 1024, noThink: 'unsupported', efforts: ['low', 'high', 'max'] }],
  ['z-ai/glm-5.3-flash', { input: 0.15, output: 0.5, cacheReadPrice: 0.03, maxTokens: 128 * 1024, noThink: 'unsupported', efforts: ['low', 'high', 'max'] }],
  ['moonshotai/kimi-k3.1-pro', { input: 2, output: 10, cacheWritePrice: 2, maxTokens: 131_072, noThink: 'unsupported', efforts: ['low', 'high', 'max'] }],
  ['moonshotai/kimi-k3.2-flash', { input: 0.3, output: 1.2, cacheReadPrice: 0.006, cacheWritePrice: 0.3, maxTokens: 131_072, noThink: 'unsupported', openRouterOnly: true }],
  // Kimi K3 (1M context) at Moonshot's list rate. OpenRouter resells it a little cheaper but
  // reports its own per-request cost, which wins over this table, so one row serves both routes.
  // `maxTokens` is the output default.
  ['moonshotai/kimi-k3', { input: 3, output: 15, cacheWritePrice: 3, maxTokens: 131_072, noThink: 'unsupported', efforts: ['low', 'high', 'max'] }],
  ['xiaomi/mimo-v2.6-pro', { input: 0.435, output: 0.87, cacheReadPrice: 0.0036, maxTokens: 128 * 1024, noThink: 'explicit' }],
  ['xiaomi/mimo-v2.6-flash', { input: 0.14, output: 0.28, cacheReadPrice: 0.0028, maxTokens: 128 * 1024, noThink: 'explicit' }],
  ['mistralai/mistral-5-flash', { input: 0.105, output: 0.3, cacheReadPrice: 0.0125, maxTokens: 256 * 1024, noThink: 'unsupported', efforts: ['low', 'high', 'max'] }],
  ['mistralai/mistral-5-nano', { input: 0.0525, output: 0.15, cacheReadPrice: 0.00625, maxTokens: 256 * 1024, noThink: 'unsupported', efforts: ['low', 'high', 'max'] }],
  ['mistralai/mistral-large-4-0', { input: 0.7, output: 2.1, maxTokens: 256 * 1024, noThink: 'unsupported', efforts: ['low', 'medium', 'high'] }],
  ['meta/muse-wonder', { input: 4, output: 20, cacheReadPrice: 0.2, maxTokens: 128 * 1024, noThink: 'unsupported' }],
  ['meta/muse-ember', { input: 0.1, output: 0.5, cacheReadPrice: 0.004, longContext: { above: 200_000, input: 3, output: 3 }, maxTokens: 128 * 1024, noThink: 'unsupported' }],
  ['amazon/ergo-1.0', { input: 1, output: 3, cacheReadPrice: 0.03, maxTokens: 128 * 1024, noThink: 'unsupported', efforts: [] }],
]

// Models that run on this machine, which OpenRouter has no endpoint for.
export const LOCAL_MODELS = [
  // Chrome's on-device models, unpriced: nobody sells them, and the provider says a local run costs
  // nothing. `baseModel`/`specNames`/`modelVersion`/`component` are Chrome's own spellings.
  ['chrome/gemini-nano-v3', { maxTokens: 4096, canThink: false, baseModel: 'nano_v3', specNames: ['v3Nano'], modelVersion: 'v3', component: 'nano_v3_gpu_component' }],
  ['chrome/gemma-4-e2b-it', { maxTokens: 4096, canThink: false, baseModel: 'gemma4_2b', specNames: ['gemma4-2b-it'], modelVersion: 'v4', component: 'gemma4_component' }],
  ['chrome/gemma-4-e4b-it', { maxTokens: 4096, canThink: false, baseModel: 'gemma4_4b', specNames: ['gemma-4-E4B-it'], modelVersion: 'v4_4b', component: 'gemma4_4b_component' }],
  ['chrome/gemma-4-12b-it', { maxTokens: 4096, canThink: false, baseModel: 'gemma4_12b', modelVersion: 'v4_12b', component: 'gemma4_12b_component' }],
  // Local builds Ollama serves. No price: nobody sells them today, and a zero would quietly become
  // wrong the day one of them is listed. One id per build, because the weights differ and so do the
  // answers.
  ['google/gemma-4-31b-it-q8_0', { maxTokens: 128 * 1024 }],
  ['google/gemma-4-31b-it-q4_k_m', { maxTokens: 128 * 1024 }],
  ['google/gemma-4-31b-it-qat', { maxTokens: 128 * 1024 }],
  ['google/gemma-4-26b-a4b-it-q8_0', { maxTokens: 128 * 1024 }],
  ['google/gemma-4-26b-a4b-it-q4_k_m', { maxTokens: 128 * 1024 }],
  ['google/gemma-4-26b-a4b-it-mtp-q4_k_m', { maxTokens: 128 * 1024 }],
  ['google/gemma-4-26b-a4b-it-qat', { maxTokens: 128 * 1024 }],
  ['google/gemma-4-12b-it', { maxTokens: 128 * 1024 }],
  ['google/gemma-4-12b-it-q8_0', { maxTokens: 128 * 1024 }],
  ['google/gemma-4-12b-it-q4_k_m', { maxTokens: 128 * 1024 }],
  ['google/gemma-4-12b-it-qat', { maxTokens: 128 * 1024 }],
  ['google/gemma-4-e4b-it', { maxTokens: 128 * 1024 }],
  ['google/gemma-4-e4b-it-q8_0', { maxTokens: 128 * 1024 }],
  ['google/gemma-4-e4b-it-q4_k_m', { maxTokens: 128 * 1024 }],
  ['google/gemma-4-e4b-it-qat', { maxTokens: 128 * 1024 }],
  ['google/gemma-4-e2b-it', { maxTokens: 128 * 1024 }],
  ['google/gemma-4-e2b-it-q8_0', { maxTokens: 128 * 1024 }],
  ['google/gemma-4-e2b-it-q4_k_m', { maxTokens: 128 * 1024 }],
  ['google/gemma-4-e2b-it-qat', { maxTokens: 128 * 1024 }],
  ['qwen/qwen3.8-27b-bf16', { maxTokens: 64 * 1024 }],
  ['qwen/qwen3.8-27b-q4_k_m', { maxTokens: 64 * 1024 }],
  ['qwen/qwen3.6-27b-bf16', { maxTokens: 64 * 1024 }],
  ['qwen/qwen3.6-27b-q4_k_m', { maxTokens: 64 * 1024 }],
  ['qwen/qwen3.6-35b-a3b-bf16', { maxTokens: 64 * 1024 }],
  ['qwen/qwen3.6-35b-a3b-q4_k_m', { maxTokens: 64 * 1024 }],
  ['nvidia/nemotron-3.5-lightning-q8_0', { maxTokens: 128 * 1024 }],
  ['nvidia/nemotron-3.5-lightning-q4_k_m', { maxTokens: 128 * 1024 }],
  ['nvidia/nemotron-3-super-120b-a12b-q8_0', { maxTokens: 128 * 1024 }],
  ['nvidia/nemotron-3-super-120b-a12b-q4_k_m', { maxTokens: 128 * 1024 }],
]

// OpenRouter's free endpoints -- may log/store/use your data.
export const FREE_MODELS = [
  ['openai/gpt-oss-120b:free', { input: 0, output: 0, maxTokens: 128 * 1024, canThink: false, free: true }],
  ['openai/gpt-oss-20b:free', { input: 0, output: 0, maxTokens: 128 * 1024, canThink: false, free: true }],
  ['nvidia/nemotron-3-ultra-550b-a55b:free', { input: 0, output: 0, maxTokens: 128 * 1024, noThink: 'explicit', free: true }],
  ['nvidia/nemotron-3.5-super-vl:free', { input: 0, output: 0, maxTokens: 128 * 1024, noThink: 'explicit', efforts: [], free: true }],
  ['nvidia/nemotron-3.5-lightning:free', { input: 0, output: 0, maxTokens: 128 * 1024, free: true }],
  ['nvidia/nemotron-3-super-120b-a12b:free', { input: 0, output: 0, maxTokens: 128 * 1024, noThink: 'explicit', free: true }],
  ['qwen/qwen3.6-plus:free', { input: 0, output: 0, maxTokens: 64 * 1024, canThink: false, free: true }],
  ['qwen/qwen3-coder:free', { input: 0, output: 0, maxTokens: 128 * 1024, canThink: false, free: true }],
  ['google/gemma-4-31b-it:free', { input: 0, output: 0, maxTokens: 128 * 1024, free: true }],
  ['google/gemma-4-26b-a4b-it:free', { input: 0, output: 0, maxTokens: 128 * 1024, free: true }],
  ['google/gemma-3-27b-it:free', { input: 0, output: 0, maxTokens: 8192, canThink: false, free: true }],
]
