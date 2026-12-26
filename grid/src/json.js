// A fence or a sentence around the JSON is no error worth a re-ask. Its shape is the caller's to check,
// where what counts as valid is known.

const FENCE = /```(?:json)?\s*([\s\S]*?)```/u

function outermost(text, open, close) {
  const start = text.indexOf(open)
  if (start < 0) return null
  const end = text.lastIndexOf(close)
  if (end < start) return null
  try {
    return { value: JSON.parse(text.slice(start, end + 1)) }
  } catch {
    return null
  }
}

const objectIn = (text) => outermost(text, '{', '}')
const arrayIn = (text) => outermost(text, '[', ']')

// The whole text's object is tried before a fence, which can be one quoted in a string of it, and its array
// last, so "the picks [below]" ahead of an object does not win over it
export function extractJSON(text) {
  if (typeof text !== 'string') throw new TypeError('extractJSON: expected the response text')
  const fenced = FENCE.exec(text)?.[1] ?? ''
  const found = objectIn(text) ?? objectIn(fenced) ?? arrayIn(fenced) ?? arrayIn(text)
  if (!found) throw new SyntaxError('no JSON in the response')
  return found.value
}

export function expectObject(value, what) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`expected a JSON object with ${what}`)
  return value
}

// Anything but a string as '', so `true` or an object never reads as text
export const textOf = (value) => (typeof value === 'string' ? value.trim() : '')

export function requiredText(value, what) {
  const text = textOf(value)
  if (!text) throw new TypeError(`expected ${what}`)
  return text
}

// One blank answer among eight is not worth a re-ask
export function stringList(value) {
  if (!Array.isArray(value)) return []
  return value.map(textOf).filter(Boolean)
}

// A question dropped would read as fewer asked for
export function sentenceList(value, what) {
  if (!Array.isArray(value)) throw new TypeError(`expected a list of ${what}`)
  const kept = stringList(value)
  if (kept.length !== value.length) throw new TypeError(`expected every one of the ${what} to be a sentence`)
  return kept
}

// Not Number(value): Number(null) is 0 and Number(true) 1, and either read as a score would demote a
// finalist for a malformed answer
export function numberOf(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/u.test(value.trim())) return Number(value)
  return undefined
}

// By numberOf's rules, so `true` or `[1]` is never the first row
function ordinalOf(value, size) {
  const n = numberOf(value)
  return n !== undefined && Number.isInteger(n) && n >= 1 && n <= size ? n : undefined
}

export function distinctOrdinals(list, size, ordinal = (member) => member) {
  const seen = new Set()
  return list.flatMap((member) => {
    const n = ordinalOf(ordinal(member), size)
    if (n === undefined || seen.has(n)) return []
    seen.add(n)
    return [[n, member]]
  })
}

// One line, so a summary with a newline in it does not read as two rows on a page
export const oneLine = (text) => String(text ?? '').replace(/\s*\n\s*/gu, ' ').trim()
