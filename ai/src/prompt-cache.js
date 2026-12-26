import { readsCacheBreakpoint } from './models.js'

// Apart from the adapters, so a model caches alike on every route. No API infers the two
// breakpoints marked here: the end of the system prompt and of a user message's shared part. The
// conversation tail takes top-level `cache_control`, which moves as it grows.

export const isAnthropicRoute = (model) => model.startsWith('anthropic/')

// The routes whose provider reads Anthropic's `cache_control`, each sent the marker its own
// provider documents rather than one OpenRouter would translate, as any gateway may stand in. A
// model-gated marker, like gpt-5.6's, is a registry row.
const readsExplicitBreakpoint = (model) => isAnthropicRoute(model) || model.startsWith('qwen/')

// 1h, worth its 2.0x write premium on the system prompt, the one thing stable for a whole run.
export const ANTHROPIC_SYSTEM_CACHE = { type: 'ephemeral', ttl: '1h' }

// gpt-5.6 needs the marker too: its implicit breakpoint sits on the LATEST message, which no later
// request matches. A prompt under ~1024 tokens just isn't cached.
export function chatCompletionsSystemMessage(model, systemPrompt) {
  const marker = isAnthropicRoute(model) ? { cache_control: ANTHROPIC_SYSTEM_CACHE } : prefixMarker(model)
  if (!marker) return { role: 'system', content: systemPrompt }
  // An empty block can carry no marker, a 400 on Anthropic, and an empty prompt needs no message.
  if (!systemPrompt) return null
  return { role: 'system', content: [{ type: 'text', text: systemPrompt, ...marker }] }
}

// The block carrying the marker and all before it are the reusable part. Null where a model caches
// on its own.
function prefixMarker(model) {
  if (readsExplicitBreakpoint(model)) return { cache_control: { type: 'ephemeral' } }
  if (readsCacheBreakpoint(model)) return { prompt_cache_breakpoint: { mode: 'explicit' } }
  return null
}

// Joined by `''` alone: cache-scan.js flattens stored blocks the same way to recompute a key.
export const flattenUserContent = (userContent) => (Array.isArray(userContent) ? userContent.join('') : userContent)

// `userContent` is a string, or blocks whose LAST one varies: one marker closes the block before
// it, so variants share an entry for the preamble (gpt-5.6 reads only from breakpoints).
const splitInitialUserMessage = (textType) => (model, userContent) => {
  // An empty block is not a cache boundary, it is a 400 on Anthropic -- and dropping it keeps
  // `(content, '')` meaning what it always did, a message with nothing to split.
  const blocks = (Array.isArray(userContent) ? userContent : [userContent]).filter(Boolean)
  const marker = blocks.length < 2 ? null : prefixMarker(model)
  if (!marker) return { role: 'user', content: blocks.join('') }
  const shared = blocks.length - 2
  return { role: 'user', content: blocks.map((text, i) => (i === shared ? { type: textType, text, ...marker } : { type: textType, text })) }
}

export const chatCompletionsInitialUserMessage = splitInitialUserMessage('text')
export const responsesInitialUserMessage = splitInitialUserMessage('input_text')

// Whether a request's conversation is worth a cache write: from turn 1 on. A census found 13.3% of
// tool-carrying requests ever called a tool, under the 27.8% a turn-0 write needs to pay off, while
// never writing would cost a tool-exploring session ~30x its head against ~5x.
export const cachesConversation = ({ turn = 0 }) => turn > 0
