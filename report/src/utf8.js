// Triage's `common/utf8.js` without its decoder. A lone surrogate throws, where the WHATWG encoder would make it
// U+FFFD and an id hash a string nobody meant.

const encoder = new TextEncoder()

export function encodeUtf8(str) {
  if (typeof str !== 'string') {
    throw new TypeError(`encodeUtf8 expects a string, got ${typeof str}`)
  }
  if (!str.isWellFormed()) {
    throw new TypeError('encodeUtf8: input contains lone surrogates')
  }
  return encoder.encode(str)
}
