import { env } from '#env'
import { ollamaEquivalents } from './models.js'

// Read per call rather than at module load, so the cache below stays keyed to the origin actually
// asked rather than the one that happened to be set first.
export function ollamaOrigin() {
  return env('OLLAMA_API_URL') || 'http://127.0.0.1:11434'
}

// Short: a turn is waiting on this, and every answer it could give is optional. A server too slow
// to list its models is treated as having none.
const PROBE_TIMEOUT_MS = 2000

// One probe per origin, for the life of the process. A model pulled mid-run is not noticed, which
// costs a substitution rather than a turn.
const probes = new Map()

// Long-running callers that pull models between turns can ask again.
export function forgetInstalledTags() {
  probes.clear()
}

async function probe(origin) {
  try {
    const res = await fetch(`${origin}/api/tags`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
    if (!res.ok) return new Set()
    const json = await res.json()
    return new Set((json?.models ?? []).map((entry) => entry?.name).filter(Boolean))
  } catch {
    // Never fatal. The tag asked for is still a real tag, and the request about to be made reports
    // a down server better than a probe can.
    return new Set()
  }
}

export async function installedTags(origin = ollamaOrigin()) {
  if (!probes.has(origin)) probes.set(origin, probe(origin))
  return await probes.get(origin)
}

export function preferredTag(tag, installed) {
  // The first is the row's own tag; the rest are the same build under another name.
  const [canonical, ...others] = ollamaEquivalents(tag)
  return others.find((name) => installed.has(name)) ?? canonical
}

export async function resolveOllamaTag(tag) {
  return preferredTag(tag, await installedTags())
}
