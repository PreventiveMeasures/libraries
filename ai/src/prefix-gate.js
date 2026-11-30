// The first request through each cache prefix goes alone: an entry is readable only once its writer
// has replied, so N at once would each pay the write premium, not one write and N-1 reads. A
// disk-cache hit never gets here: warming nothing, it would free the rest against a cold prefix.
const heads = new Map()

const NOOP = () => {}

// Everything ahead of the per-request content in the rendered prefix, which a cache entry is keyed
// on: the model, then the tools, which render before the system prompt.
export function prefixKey(model, tools, systemPrompt) {
  const toolNames = tools ? tools.map((tool) => tool.name).join(',') : ''
  return `${model}\u0000${toolNames}\u0000${systemPrompt}`
}

// Returns the function that releases the waiters. The head gets a real one and must call it once
// its response is in (a rejected request releases too, or every sibling would hang behind a
// failure); everyone else gets a no-op, having already waited.
export async function claimPrefix(key) {
  const head = heads.get(key)
  if (head) {
    await head
    return NOOP
  }
  let release
  heads.set(key, new Promise((resolve) => { release = resolve }))
  return release
}

// The settled promise stays in the map as the "already warm" marker, so this is only for tests that
// need a clean slate between cases.
export function resetPrefixGates() {
  heads.clear()
}
