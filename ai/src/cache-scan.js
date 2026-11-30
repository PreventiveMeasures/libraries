import { Queue } from '@chalker/queue'

import { FALLBACK_SUFFIX, cacheDir, cacheKey, isSidecar, modelDirName, modelSubdir, readCachedJSON, runTypeMigrations } from './cache.js'
import { join, move, moveIfExists, readDirOrEmpty, readText } from '#fs'
import { canAdaptive } from './models.js'

// The two scans over what a cache has accumulated: listing a config's entries, and recomputing
// every key after the way keys are built changed. Apart from cache.js, as these read the STORED
// REQUEST back, with the provider shapes in it.

// The request type back out of a subdirectory name. The prompt hash is a fixed 8 hex chars, so the
// type is everything before the last dash -- dashes inside a type (`null-low`) survive. A name
// modelSubdir didn't write matches nothing, and is left alone rather than guessed about.
const SUBDIR_RE = /^(?<type>.+)-[0-9a-f]{8}$/u

function flattenContent(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map((b) => b?.text ?? '').join('')
  return null
}

// Extract the cacheKey inputs from an Anthropic request body. Returns null for non-Anthropic
// requests (OpenRouter puts the system message inside `messages`, not at the top level).
function anthropicRequestKey(req, model) {
  if (!req || typeof req !== 'object' || !req.system) return null
  const systemPrompt = flattenContent(req.system)
  if (!systemPrompt) return null
  const firstMsg = req.messages?.[0]
  if (!firstMsg || firstMsg.role !== 'user') return null
  const userContent = flattenContent(firstMsg.content)
  if (!userContent) return null
  // `{ type: 'disabled' }` and `{ type: 'between_tools' }` are explicit no-thinks, so the field's
  // presence alone doesn't mean thinking was on -- reading it that way would rehash those entries to
  // a key no lookup generates.
  const think = Boolean(req.thinking) && !['disabled', 'between_tools'].includes(req.thinking.type)
  let effort
  if (req.thinking?.type === 'adaptive') {
    effort = req.output_config?.effort
  } else if (req.thinking?.type === 'enabled' && canAdaptive(model)) {
    // An adaptive-capable model with explicit enabled+budget thinking means the user asked for
    // --effort manual.
    effort = 'manual'
  }
  return { systemPrompt, userContent, think, effort }
}

// A stored request's userContent: its first `role: 'user'` entry, in `messages` or Responses'
// `input`, with split blocks flattened back to the string the key was hashed over. Null for a shape
// without one.
function requestUserContent(req) {
  // Chrome's Prompt API body: history in `initialPrompts`, the asked turn here.
  if (typeof req?.prompt === 'string') return req.prompt
  const user = [req?.messages, req?.input].find(Array.isArray)?.find((m) => m?.role === 'user')
  return user ? flattenContent(user.content) : null
}

// The request a cache entry was keyed from. Cache JSON is either a single { request, response } or
// an array of turns, and serializeHistory nulls `request` on every entry but the first, so only
// json[0].request is reliable -- fine, the key was hashed from the first turn's request.
function storedRequest(json) {
  const firstTurn = Array.isArray(json) ? json[0] : json
  return firstTurn?.request ?? firstTurn
}

// The key of a directory entry that is an entry's `.json`, or null. Not a sidecar: renaming a
// rejected-response dump to a recomputed key would make it a `<key>.json` every later run loads.
function entryKey(file) {
  if (!file.isFile() || !file.name.endsWith('.json') || isSidecar(file.name)) return null
  return file.name.slice(0, -'.json'.length)
}

// The `{ key, userContent }` of a config's entries whose key reproduces from their own userContent,
// which drops other think/effort, a bundleId and a foreign unique-rerun key. No `.md` is read
// (getCached does that). Fans out under `concurrency`, so `out` is in no set order.
export async function listCacheEntries(type, model, systemPrompt, { think = false, effort, concurrency = 20 } = {}) {
  await runTypeMigrations(type, model, systemPrompt)
  const dir = join(cacheDir(), await modelSubdir(type, model, systemPrompt))
  const dirents = await readDirOrEmpty(dir)
  const queue = new Queue(concurrency)
  const out = []
  await Promise.all(dirents.map(async (dirent) => {
    const key = entryKey(dirent)
    if (key === null) return
    await queue.claim()
    try {
      const json = await readCachedJSON(dir, key)
      if (!json) return
      const userContent = requestUserContent(storedRequest(json))
      if (userContent === null) return
      if (await cacheKey(systemPrompt, userContent, { think, effort }) !== key) return
      out.push({ key, userContent })
    } finally {
      queue.release()
    }
  }))
  return out
}

// Recompute every key of the model's entries from the logged Anthropic request, after cacheKey
// changed, and rename what no longer matches. `skipType` names the types not to touch, the caller's
// to say: one keyed on a bundleId cannot be recomputed from the stored request.
export async function rehashCache(model, { skipType = () => false } = {}) {
  const modelDir = join(cacheDir(), modelDirName(model))

  const result = { scanned: 0, renamed: 0, unchanged: 0, skipped: 0, errors: 0 }
  const subdirs = await readDirOrEmpty(modelDir)
  for (const entry of subdirs) {
    if (!entry.isDirectory()) continue
    const entryType = SUBDIR_RE.exec(entry.name)?.groups.type
    if (entryType !== undefined && skipType(entryType)) continue
    const dir = join(modelDir, entry.name)
    const files = await readDirOrEmpty(dir)
    for (const file of files) {
      const oldKey = entryKey(file)
      if (oldKey === null) continue
      result.scanned += 1
      const jsonPath = join(dir, `${oldKey}.json`)
      let parsed
      try {
        parsed = JSON.parse(await readText(jsonPath))
      } catch (err) {
        console.warn(`[rehash] ${jsonPath}: failed to parse (${err.message})`)
        result.errors += 1
        continue
      }

      const keyInput = anthropicRequestKey(storedRequest(parsed), model)
      if (!keyInput) {
        result.skipped += 1
        continue
      }

      const newKey = await cacheKey(keyInput.systemPrompt, keyInput.userContent, keyInput)
      if (newKey === oldKey) {
        result.unchanged += 1
        continue
      }

      try {
        await move(jsonPath, join(dir, `${newKey}.json`))
        await moveIfExists(join(dir, `${oldKey}.md`), join(dir, `${newKey}.md`))
        // The record of which model answered goes with it, or a partial loses where its answer is.
        await moveIfExists(join(dir, `${oldKey}${FALLBACK_SUFFIX}`), join(dir, `${newKey}${FALLBACK_SUFFIX}`))
        result.renamed += 1
        console.log(`[rehash] ${dir}: ${oldKey} -> ${newKey}`)
      } catch (err) {
        console.warn(`[rehash] ${jsonPath}: rename failed (${err.message})`)
        result.errors += 1
      }
    }
  }
  return result
}
