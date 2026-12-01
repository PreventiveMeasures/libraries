// V8 caps string length at ~2^29 bytes, and JSON.stringify throws this RangeError past it: an
// overflow that dropping data recovers, unlike a genuine bug (circular structure, BigInt).
export function isMaxStringLengthError(err) {
  return err instanceof RangeError && /Invalid string length/u.test(err.message)
}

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

// An `.invalid.json` is read by a person asking "what did the model actually send?", never by the
// pipeline, so it says why it was rejected.
export function serializeInvalid(reason, history) {
  return serializeWith(history, (h) => JSON.stringify({ reason, history: h }, undefined, 2))
}

// Only the first entry's request is ever read back, for the key.
export function dropRequestsAfterFirst(history) {
  return history.map((entry, i) => (i === 0 ? entry : { ...entry, request: null }))
}

// A resume replays the last entry, and Anthropic rejects replayed thinking without its signature
// (10 is a margin).
export function stripThinkingSignatures(history, keepLast = 10) {
  const cut = Math.max(0, history.length - keepLast)
  return history.map((entry, i) => (i < cut ? stripSignatures(entry) : entry))
}

function stripSignatures(value) {
  // `this` in a JSON replacer is the object holding `key`, so a `signature` outside a thinking
  // block (a tool-call arg, say) is kept.
  return JSON.parse(JSON.stringify(value, function dropSignature(key, val) {
    return key === 'signature' && this?.type === 'thinking' ? undefined : val
  }))
}
