import { assert } from '#assert'
import { serializeHistory, serializeInvalid } from './cache-history.js'
import { ensureDir, join, move, moveIfExists, readTextOrNull, removeBestEffort, removeIfExists, writeAtomic } from '#fs'

// Where entries live is the caller's to decide: no default and no environment variable, which would
// put a run's entries where nobody chose and read every earlier one as a miss. A caller that
// forgets gets one clear error, not a tree under a directory named `undefined`.
let root

export function setCacheDir(dir) {
  assert(typeof dir === 'string' && dir.length > 0, 'setCacheDir: expected a directory path')
  root = dir
}

export function cacheDir() {
  assert(root, 'Cache directory is not set \u2014 call setCacheDir() before using the cache')
  return root
}

// Some helpers below are exported for cache-scan.js alone, to address an entry as this file lays it
// out. The history helpers are re-exported for the callers and tests that import them from here.
export { dropRequestsAfterFirst, isMaxStringLengthError, stripThinkingSignatures } from './cache-history.js'

let uniqueRerun

export function setUniqueRerun(key) {
  uniqueRerun = key
}

// Process-wide tally of the run's cache lookups: a hit is an entry the caller used, a miss is none
// or one it rejected. Monotonic: a caller diffs two getCacheStats() snapshots for a window.
const cacheStats = { hits: 0, misses: 0 }

export function recordCacheHit() {
  cacheStats.hits += 1
}

export function recordCacheMiss() {
  cacheStats.misses += 1
}

export function getCacheStats() {
  return { ...cacheStats }
}

// Web Crypto, which a page has and node:crypto is not: byte-identical to
// `createHash('sha256').update(str).digest('hex')`, so every existing key still resolves. Async
// only because `subtle.digest` is.
const utf8 = new TextEncoder()

async function sha256(data) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', utf8.encode(data))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

// The model's directory under the cache root: `/` folded to `-`, and anything else outside a
// filename-safe charset refused.
export function modelDirName(model) {
  const safeModel = model.replaceAll('/', '-')
  assert(/^[a-zA-Z0-9._:-]+$/u.test(safeModel), `Invalid model name: ${model}`)
  return safeModel
}

export async function modelSubdir(type, model, systemPrompt) {
  const safeModel = modelDirName(model)
  // `.` and `..` pass modelDirName's charset but are moves, not directories: `..` would put the
  // cache ABOVE its root -- for the server, outside the per-token directory that isolates callers.
  assert(safeModel !== '.' && safeModel !== '..', `Invalid model name: ${model}`)
  const promptHash = (await sha256(systemPrompt)).slice(0, 8)
  return join(safeModel, `${type}-${promptHash}`)
}

// `new -> old` for a type a caller renamed, so its cache is not orphaned: the prompt, and so the
// hash and every key, is unchanged, and the directory moves whole, any failure surfacing.
const TYPE_RENAMES = new Map([
  ['solidity.security', 'solidity'],
])

const migratedTypes = new Set()
export async function runTypeMigrations(type, model, systemPrompt) {
  if (migratedTypes.has(type)) return
  migratedTypes.add(type)
  const previous = TYPE_RENAMES.get(type)
  if (!previous) return
  const oldDir = join(cacheDir(), await modelSubdir(previous, model, systemPrompt))
  const newDir = join(cacheDir(), await modelSubdir(type, model, systemPrompt))
  try {
    if (!await moveIfExists(oldDir, newDir)) return
    console.log(`[cache] migrated ${previous} -> ${type}`)
  } catch (err) {
    throw new Error(`Cache migration ${oldDir} -> ${newDir} failed: ${err.message}`, { cause: err })
  }
}

// Degrading an unreadable entry to a miss is right -- a run should not die over one -- but silently is
// not: each phantom miss re-spends a model request and overwrites the entry, so consecutive warm runs
// report different hit/miss totals. Hence the warning before the null.
async function tryRead(path) {
  try {
    return await readTextOrNull(path)
  } catch (err) {
    console.warn(`[cache] read failed (${err.code ?? err.message}) for ${path} \u2014 treating as a miss`)
    return null
  }
}

// Cache options from normalizeThinkEffort()'s resolved values, so the key is what hits the wire.
// `bundleId` is for a caller whose requests vary on what the message does not carry (a workspace
// reached through tools, say); omitted when undefined, so other keys stay as they were.
export function buildCacheOpts(type, { model, systemPrompt, useThink, useEffort, bundleId }) {
  const opts = { type, model, systemPrompt, think: useThink, effort: useEffort }
  if (bundleId !== undefined) opts.bundleId = bundleId
  return opts
}

export async function cacheKey(systemPrompt, userContent, { think = false, effort, bundleId } = {}) {
  const info = { systemPrompt, userContent }
  if (think) info.think = true
  if (effort) info.effort = effort
  // Distinguishes one caller's inputs from another's without putting the id in userContent (the
  // model message). Omitted when absent so callers that pass none hash the exact same shape and
  // keep their entries.
  if (bundleId !== undefined) info.bundleId = bundleId
  if (uniqueRerun) info.uniqueRerun = uniqueRerun
  return await sha256(JSON.stringify(info))
}

async function readJSON(path) {
  const raw = await tryRead(path)
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

export async function readCachedJSON(dir, key) {
  return await readJSON(join(dir, `${key}.json`))
}

// Resolve `(dir, key)` from a userContent + cacheOpts pair. `subdir` is returned alongside because
// the legacy-fallback path in getCached needs to compose `<root>/old/<subdir>/<key>.md` directly.
async function resolveCachePaths(userContent, { type, model, systemPrompt, think, effort, bundleId }) {
  const subdir = await modelSubdir(type, model, systemPrompt)
  const key = await cacheKey(systemPrompt, userContent, { think, effort, bundleId })
  return { subdir, dir: join(cacheDir(), subdir), key }
}

async function readEntry(userContent, opts) {
  const { subdir, dir, key } = await resolveCachePaths(userContent, opts)
  const mdPath = join(dir, `${key}.md`)

  const fromMd = await tryRead(mdPath)
  if (fromMd) return { userContent, text: fromMd, json: await readCachedJSON(dir, key), key }

  // Legacy location: ./old/file.md
  const legacyPath = join(cacheDir(), 'old', subdir, `${key}.md`)
  const result = await tryRead(legacyPath)
  if (result) {
    await ensureDir(dir)
    await move(legacyPath, mdPath)
    return { userContent, text: result, json: null, key }
  }

  return null
}

// The entry for this request, or null. `validate` judges an entry, returning what the caller needs
// or falsy, and makes the lookup a REQUEST, counted as one hit or miss. A LIST of `userContent` is
// candidates tried in order, one request; the winner carries `value`.
export async function getCached(userContent, opts, { validate } = {}) {
  await runTypeMigrations(opts.type, opts.model, opts.systemPrompt)
  for (const candidate of Array.isArray(userContent) ? userContent : [userContent]) {
    const entry = await readEntry(candidate, opts)
    if (!entry) continue
    if (!validate) return entry
    const value = await validate(entry)
    if (!value) continue
    recordCacheHit()
    return { ...entry, value }
  }
  if (validate) recordCacheMiss()
  return null
}

// Returns the key, as getCached stamps it on a hit, so a later scan can recognise fresh writes too.
// `fallback` is the record of why another model gave `result` (setFallback), written beside it;
// without one, a record from before is stale and goes.
export async function setCache(userContent, result, history, opts, { fallback } = {}) {
  // Serialised before touching disk, so an overflow that cannot be recovered throws before a
  // dangling `.md` is written.
  const json = serializeHistory(history)
  const { dir, key } = await resolveCachePaths(userContent, opts)
  await ensureDir(dir)
  // `.json` before `.md`: the `.md` is the entry's existence marker (getCached and getPartial both
  // gate on it), so it must land last -- otherwise a crash between the two writes leaves an `.md`
  // whose companion history is missing or stale.
  await writeAtomic(join(dir, `${key}.json`), json)
  await writeAtomic(join(dir, `${key}.md`), result)
  // This key's last word is now a usable response, so the failure record beside it is stale -- and a
  // stale one is worse than none, since it invites debugging something already fixed. Best-effort:
  // the entry above is written and valid either way.
  await removeBestEffort(join(dir, `${key}${INVALID_SUFFIX}`))
  await (fallback ? writeFallback(dir, key, fallback) : removeBestEffort(join(dir, `${key}${FALLBACK_SUFFIX}`)))
  return key
}

// A partial: the JSON history without its `.md`, written per turn so an interrupted chat resumes
// from its last completed turn. setCache's `.md` supersedes it, with no finalise step.
async function readPartial(dir, key) {
  // A `.md` companion means the cache is final -- defer to getCached.
  if (await tryRead(join(dir, `${key}.md`))) return null
  const json = await readCachedJSON(dir, key)
  return Array.isArray(json) ? json : null
}

export async function getPartial(userContent, opts) {
  const { dir, key } = await resolveCachePaths(userContent, opts)
  return await readPartial(dir, key)
}

const taken = new Set()

// One process resumes a given partial once. The run that takes it goes on to overwrite it turn by
// turn, so a caller that asks the same thing again -- retrying after an answer it rejected -- must
// start fresh instead of being handed back the answer it just threw away.
export async function takePartial(userContent, opts) {
  const { subdir, dir, key } = await resolveCachePaths(userContent, opts)
  const id = `${subdir}/${key}`
  if (taken.has(id)) return null
  taken.add(id)
  return await readPartial(dir, key)
}

export async function setPartial(userContent, history, opts) {
  const { dir, key } = await resolveCachePaths(userContent, opts)
  await ensureDir(dir)
  await writeAtomic(join(dir, `${key}.json`), serializeHistory(history))
}

// Rejected responses, NEVER read back: the loaders gate on `<key>.md` / `<key>.json`, and the scans
// in cache-scan.js skip every sidecar.
const INVALID_SUFFIX = '.invalid.json'

// Why another model answered this request instead (`{ retries, reason }`), kept beside its
// entry: by setFallback for an entry the answer went elsewhere, by setCache for one it is in.
export const FALLBACK_SUFFIX = '.fallback.json'

// The files kept beside an entry that are not one.
export function isSidecar(fileName) {
  return fileName.endsWith(INVALID_SUFFIX) || fileName.endsWith(FALLBACK_SUFFIX)
}

const writeFallback = async (dir, key, record) => await writeAtomic(join(dir, `${key}${FALLBACK_SUFFIX}`), `${JSON.stringify(record)}\n`)

export async function setFallback(userContent, opts, record) {
  const { dir, key } = await resolveCachePaths(userContent, opts)
  await ensureDir(dir)
  await writeFallback(dir, key, record)
}

// The record, while the entry holds no answer of its own; null otherwise.
export async function getFallback(userContent, opts) {
  const { dir, key } = await resolveCachePaths(userContent, opts)
  if (await tryRead(join(dir, `${key}.md`))) return null
  return await readJSON(join(dir, `${key}${FALLBACK_SUFFIX}`))
}

// Keep a response the run couldn't use, for a person to read -- not an empty one (`text` ''),
// recorded as `censored`; a null `text` is a failed REQUEST. Overwrites the last rejection, and a
// failed write only warns: diagnostics never break a run.
let announcedInvalid = false
export async function setInvalid(userContent, history, opts, { reason, text }) {
  if (typeof text === 'string' && text.trim() === '') return
  const { dir, key } = await resolveCachePaths(userContent, opts)
  const path = join(dir, `${key}${INVALID_SUFFIX}`)
  try {
    const json = serializeInvalid(reason, history)
    await ensureDir(dir)
    await writeAtomic(path, json)
    // Once per process: a line per rejection would double the warning the pass already printed, and
    // what the operator needs is to learn the convention exists, not to be told again for every
    // file.
    if (!announcedInvalid) {
      announcedInvalid = true
      console.warn(`[cache] rejected responses are kept for inspection as *${INVALID_SUFFIX} (never read back), e.g. ${path}`)
    }
  } catch (err) {
    console.warn(`[cache] could not save the rejected response to ${path}: ${err.message}`)
  }
}

// setInvalid for a call site that ends in a throw: the response kept, the Error to raise returned.
export async function invalidResponseError(error, userContent, history, opts) {
  await setInvalid(userContent, history, opts, { reason: error })
  return new Error(error)
}

// Take a key's entry out of service, keeping what it held: the answer goes, and the history moves
// to `.invalid.json` bare, not in setInvalid's envelope -- a rename costs one syscall whatever it
// weighs, and one too big to re-serialise is the kind that gets rejected.
export async function invalidateCacheEntry(userContent, opts) {
  const { dir, key } = await resolveCachePaths(userContent, opts)
  // `.md` first: it is the entry's existence marker, which is why setCache writes it last. Removing
  // it first holds the same invariant if only one of the two calls lands.
  await removeIfExists(join(dir, `${key}.md`))
  // Over whatever dump was already there, the newer evidence being the more useful. Atomic, so no
  // reader sees the history under both names, or neither.
  await moveIfExists(join(dir, `${key}.json`), join(dir, `${key}${INVALID_SUFFIX}`))
}
