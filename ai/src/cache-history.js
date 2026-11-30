// Serialising a chat history for disk, for every cache writer: setCache, setPartial and setInvalid.
// Apart from cache.js, as fitting a long conversation in a string is a problem of its own.

// V8 caps string length at ~2^29 bytes and JSON.stringify throws this exact RangeError when a value
// serialises past it. Lets serializeHistory tell an oversized-history overflow (recoverable by
// dropping data) apart from a genuine bug (circular structure, BigInt) that should surface.
export function isMaxStringLengthError(err) {
  return err instanceof RangeError && /Invalid string length/u.test(err.message)
}

// Two size cuts, as a long session gets huge: `request` nulled past the first entry, whose request
// alone is read back (for the key), and on an overflow, thinking signatures stripped from all but
// the last 10. An overflow past that, or any other error, rethrows.
function serializeWith(history, wrap) {
  const slim = dropRequestsAfterFirst(history)
  try {
    return wrap(slim)
  } catch (err) {
    if (!isMaxStringLengthError(err)) throw err
    return wrap(stripThinkingSignatures(slim, 10))
  }
}

export function serializeHistory(history) {
  return serializeWith(history, (h) => JSON.stringify(h, undefined, 2))
}

// The same size policy for a REJECTED response, wrapped in an envelope naming why it was rejected.
// An `.invalid.json` is read by a person asking "what did the model actually send?", never by the
// pipeline, so it has to explain itself; the raw provider response sits in the history underneath.
export function serializeInvalid(reason, history) {
  return serializeWith(history, (h) => JSON.stringify({ reason, history: h }, undefined, 2))
}

// A copy with `request` nulled on every entry but the first, which passes through by reference; the
// rest are shallow copies, so the live conversation's objects are never mutated.
export function dropRequestsAfterFirst(history) {
  return history.map((entry, i) => (i === 0 ? entry : { ...entry, request: null }))
}

// A copy without Anthropic thinking-block signatures, bar the last `keepLast` entries: a resume
// replays the last one, and Anthropic rejects replayed thinking without its signature (10 is a
// margin). Stripped entries are deep copies, so the live history is never mutated.
export function stripThinkingSignatures(history, keepLast = 10) {
  const cut = Math.max(0, history.length - keepLast)
  return history.map((entry, i) => (i < cut ? stripSignatures(entry) : entry))
}

function stripSignatures(value) {
  // `this` in a JSON replacer is the object holding `key`, so drop `signature` only on thinking
  // blocks and leave any unrelated field of the same name (e.g. a tool-call arg) untouched.
  // JSON.parse rebuilds a fresh tree, so no shared block is mutated.
  return JSON.parse(JSON.stringify(value, function dropSignature(key, val) {
    return key === 'signature' && this?.type === 'thinking' ? undefined : val
  }))
}
