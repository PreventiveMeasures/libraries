import { Queue } from '@chalker/queue'
import { fetch } from '#fetch'

export const RETRIES = 2

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

// The hard ceiling on in-flight model requests, which every fetchJSON passes: a caller's own queue
// cannot cap the fan-out inside one of its slots. Unbounded until setFetchConcurrency() narrows it.
let queue = new Queue(Infinity)

export function setFetchConcurrency(limit) {
  queue = new Queue(limit)
}

// A gateway that cannot reach its upstream right now: a 429, a 5xx, or a 400 whose body says so
// (the Moonshot route on kimi-k3). Matched exactly, in the PARSED envelope, as a 4xx can echo a
// request whose source names the code; a code is added when one is SEEN.
const TRANSIENT_CODES = ['upstream_unavailable']

function namesTransientCode(body) {
  // Cheap gate first: an echoed request body runs to megabytes and there is nothing to parse unless
  // the token is somewhere in it. The parse is what actually decides -- the gate only avoids paying
  // for it.
  if (!TRANSIENT_CODES.some((code) => body.includes(code))) return false
  let json
  try { json = JSON.parse(body) } catch { return false }
  return TRANSIENT_CODES.includes(json?.error?.code ?? json?.code)
}

export function isTransientHttpFailure(status, body = '') {
  return status === 429 || status >= 500 || namesTransientCode(body)
}

// `Retry-After`, in both RFC 9110 forms, capped so no server parks a slot for an hour.
// Delta-seconds is `1*DIGIT`, not Number()'s `0x10` or `1e3`; undici's comma-joined pair, `5, 10`,
// which Date.parse reads as 2001-05-10, takes its first, the origin's.
const MAX_RETRY_AFTER = 60_000
const DELTA_SECONDS = /^\d+(?:\s*,\s*\d+)*$/u

export function parseRetryAfter(value, now = Date.now()) {
  if (!value) return null
  const clamp = (ms) => Math.min(Math.max(ms, 0), MAX_RETRY_AFTER)
  if (DELTA_SECONDS.test(value)) return clamp(Number(value.split(',')[0]) * 1000)
  const at = Date.parse(value)
  if (Number.isNaN(at)) return null
  return clamp(at - now)
}

// Exponential and jittered: 1s, 2s, 4s, 8s, 16s, then capped. A whole concurrency window is usually
// rejected together, and the jitter keeps it from retrying in lockstep.
const BASE_DELAY = 1000
const MAX_DELAY = 30_000
const JITTER = 0.25

export function retryDelayMs(attempt, retryAfter = null) {
  const after = parseRetryAfter(retryAfter)
  // A server's wait wins, but never under a second: `Retry-After: 0`, or a date just past, would
  // spend the whole budget in milliseconds.
  if (after !== null) return Math.max(after, BASE_DELAY)
  const base = Math.min(BASE_DELAY * 2 ** attempt, MAX_DELAY)
  return base + Math.floor(Math.random() * base * JITTER)
}

// What the retry loop classifies and paces by, on fields non-enumerable so that util.inspect and
// JSON.stringify print `API <status>: <body>` once, as before. Not HttpError, a server's status to
// send BACK: this one was RECEIVED, and the two can meet in one process.
class UpstreamError extends Error {
  constructor(status, body, retryAfter) {
    super(`API ${status}: ${body}`)
    Object.defineProperties(this, {
      name: { value: 'UpstreamError', configurable: true },
      status: { value: status, configurable: true },
      body: { value: body, configurable: true },
      retryAfter: { value: retryAfter, configurable: true },
    })
  }
}

// Retry lines carry the reason, not an echoed request: repeated per attempt, that can push the
// `Fatal: ...` out of a caller's captured stderr. The full body still rides the throw.
const LOG_BODY_LIMIT = 200

function retryReason(err) {
  if (!(err instanceof UpstreamError) || err.body.length <= LOG_BODY_LIMIT) return err.message
  return `API ${err.status}: ${err.body.slice(0, LOG_BODY_LIMIT)}\u2026`
}

// `retries` is per request, as one run can hold a batch that should outlast a flaky upstream and an
// interactive request that should fail at once. Omitted, RETRIES; ask() checks it is a count.
export async function fetchJSON(url, options, { debug, label, retries = RETRIES } = {}) {
  await queue.claim()
  try {
    // Each class counts its OWN re-asks. A single shared counter let a transient prelude spend the
    // flat budget a later failure was entitled to: two 429s followed by a 200 carrying non-JSON
    // rethrew the parse error with none of its two tries left.
    const used = { transient: 0, other: 0 }
    for (;;) {
      try {
        if (debug && label) console.debug(`[debug] ${label}`)
        const res = await fetch(url, options)
        if (!res.ok) {
          // Read outside the throw: a body failing mid-stream inside its argument list would turn
          // the 503 that earns the `retries` budget into a bare transport failure that does not.
          const body = await res.text().catch(() => '')
          throw new UpstreamError(res.status, body, res.headers.get('retry-after'))
        }
        return await res.json()
      } catch (err) {
        // A transient failure gets the `retries` budget, backing off; anything else -- a bad
        // request or key, a dropped socket -- a flat second and at most RETRIES tries, so
        // `retries: 0` retries nothing.
        const transient = err instanceof UpstreamError && isTransientHttpFailure(err.status, err.body)
        const kind = transient ? 'transient' : 'other'
        const attempt = used[kind]
        const budget = transient ? retries : Math.min(retries, RETRIES)
        if (attempt < budget) {
          used[kind] = attempt + 1
          const wait = transient ? retryDelayMs(attempt, err.retryAfter) : BASE_DELAY
          console.error(`[retry ${attempt + 1}/${budget} in ${(wait / 1000).toFixed(1)}s] ${retryReason(err)}`)
          await delay(wait)
          continue
        }
        throw err
      }
    }
  } finally {
    queue.release()
  }
}
