import { assert } from '#assert'
import { serializeHistory, serializeInvalid } from './cache-history.js'
import { ensureDir, join, moveIfExists, readTextOrNull, removeBestEffort, removeIfExists, writeAtomic } from '#fs'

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

// Re-exported for the tests; several exports below are for cache-scan.js alone.
export { dropRequestsAfterFirst, isMaxStringLengthError, stripThinkingSignatures } from './cache-history.js'

let uniqueRerun

export function setUniqueRerun(key) {
  uniqueRerun = key
}

// A hit is an entry the caller used; a miss, none or one it rejected.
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
// `createHash('sha256').update(str).digest('hex')`, so every existing key still resolves.
const utf8 = new TextEncoder()

async function sha256(data) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', utf8.encode(data))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}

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

// `new -> old` for a type a caller renamed: the prompt, and so every key, is unchanged, so the
// directory moves whole.
const TYPE_RENAMES = new Map([
  ['solidity.security', 'solidity'],
])

// Per directory, not per type: the model and prompt are in the path, and a type's second model left
// unmigrated misses every old entry, then fills the new directory the next run's rename fails on
// (ENOTEMPTY). A lookup racing the rename waits for it; a failure throws to the caller that ran it.
const migrations = new Map()
export async function runTypeMigrations(type, model, systemPrompt) {
  const previous = TYPE_RENAMES.get(type)
  if (!previous) return
  const id = [cacheDir(), type, model, systemPrompt].join('\u0000')
  const pending = migrations.get(id)
  if (pending) return await pending
  const migration = migrateType(previous, type, model, systemPrompt)
  migrations.set(id, migration.catch(() => {}))
  await migration
}

async function migrateType(previous, type, model, systemPrompt) {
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

// From normalizeThinkEffort()'s resolved values, so the key is what hits the wire.
export function buildCacheOpts(type, { model, systemPrompt, useThink, useEffort, bundleId }) {
  const opts = { type, model, systemPrompt, think: useThink, effort: useEffort }
  if (bundleId !== undefined) opts.bundleId = bundleId
  return opts
}

export async function cacheKey(systemPrompt, userContent, { think = false, effort, bundleId } = {}) {
  const info = { systemPrompt, userContent }
  if (think) info.think = true
  if (effort) info.effort = effort
  // Omitted when absent, so callers that pass none hash the same shape and keep their entries.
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

async function resolveCachePaths(userContent, { type, model, systemPrompt, think, effort, bundleId }) {
  const subdir = await modelSubdir(type, model, systemPrompt)
  const key = await cacheKey(systemPrompt, userContent, { think, effort, bundleId })
  return { subdir, dir: join(cacheDir(), subdir), key }
}

// The paths this process has moved entries to, out of `old/`.
const moved = new Set()

async function readEntry(userContent, opts) {
  const { subdir, dir, key } = await resolveCachePaths(userContent, opts)
  const mdPath = join(dir, `${key}.md`)
  const readMd = async () => {
    const text = await tryRead(mdPath)
    return text ? { userContent, text, json: await readCachedJSON(dir, key), key } : null
  }

  const entry = await readMd()
  if (entry) return entry

  const legacyPath = join(cacheDir(), 'old', subdir, `${key}.md`)
  const result = await tryRead(legacyPath)
  if (result) {
    await ensureDir(dir)
    // Ahead of the move, as another lookup may find the entry gone before this one hears it is done.
    moved.add(mdPath)
    // Gone where another lookup of the same content read it too, and moved it first.
    await moveIfExists(legacyPath, mdPath)
    return { userContent, text: result, json: null, key }
  }

  // Moved by another lookup between the two reads, which both missed it. Any other miss costs no third.
  return moved.has(mdPath) ? await readMd() : null
}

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

// Without a `fallback`, a record from before is stale and goes.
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
  if (await tryRead(join(dir, `${key}.md`))) return null
  const json = await readCachedJSON(dir, key)
  return Array.isArray(json) ? json : null
}

export async function getPartial(userContent, opts) {
  const { dir, key } = await resolveCachePaths(userContent, opts)
  return await readPartial(dir, key)
}

const taken = new Set()

// Once per process: the run that takes a partial overwrites it turn by turn, so a retry after an
// answer it rejected would be handed back the answer it just threw away. By the whole path, as
// another cache directory's partial for the same request is another partial.
export async function takePartial(userContent, opts) {
  const { dir, key } = await resolveCachePaths(userContent, opts)
  const id = join(dir, key)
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

export const FALLBACK_SUFFIX = '.fallback.json'

export function isSidecar(fileName) {
  return fileName.endsWith(INVALID_SUFFIX) || fileName.endsWith(FALLBACK_SUFFIX)
}

const writeFallback = async (dir, key, record) => await writeAtomic(join(dir, `${key}${FALLBACK_SUFFIX}`), `${JSON.stringify(record)}\n`)

export async function setFallback(userContent, opts, record) {
  const { dir, key } = await resolveCachePaths(userContent, opts)
  await ensureDir(dir)
  await writeFallback(dir, key, record)
}

export async function getFallback(userContent, opts) {
  const { dir, key } = await resolveCachePaths(userContent, opts)
  if (await tryRead(join(dir, `${key}.md`))) return null
  return await readJSON(join(dir, `${key}${FALLBACK_SUFFIX}`))
}

// Not an empty response (`text` ''), recorded as `censored`; a null `text` is a failed REQUEST.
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
    // the operator only needs to learn the convention exists.
    if (!announcedInvalid) {
      announcedInvalid = true
      console.warn(`[cache] rejected responses are kept for inspection as *${INVALID_SUFFIX} (never read back), e.g. ${path}`)
    }
  } catch (err) {
    console.warn(`[cache] could not save the rejected response to ${path}: ${err.message}`)
  }
}

export async function invalidResponseError(error, userContent, history, opts) {
  await setInvalid(userContent, history, opts, { reason: error })
  return new Error(error)
}

// The history moves bare, not in setInvalid's envelope: a rename costs one syscall whatever it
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
