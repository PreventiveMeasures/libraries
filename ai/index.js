// Everything outside `ai/` imports through this file, so a name not exported here is internal, free
// to move between the modules below. Export a name once a caller needs it, not in advance.

export {
  DEFAULT_MODEL, EFFORT_LEVELS, KNOWN_MODELS, TASK_BUDGET_MODELS, TASK_BUDGET_MODES,
  addUsage, calculateCost, canDisableThink, canEffort, canTaskBudget, canThink,
  effortsFor, emptyUsage, getMaxTokens, isRecognizedModel, normalizeThinkEffort,
  resolveModel, resolveThinkEffort, supportedModels, unknownModelMessage, validateModel,
} from './src/models.js'

export { ask, logTurnCost, normalizeUsage } from './src/chat.js'

export { setProvider, closeProvider, providerStamp, extractResponseText, refusalOf, turnCost } from './src/providers.js'

export { RETRIES, setFetchConcurrency } from './src/fetch-json.js'

export {
  buildCacheOpts, cacheDir, cacheKey, getCacheStats, getCached, getFallback, invalidResponseError,
  invalidateCacheEntry, recordCacheHit, recordCacheMiss, setCache, setCacheDir,
  setFallback, setInvalid, setUniqueRerun,
} from './src/cache.js'
export { listCacheEntries, rehashCache } from './src/cache-scan.js'

export { serializeHistory, serializeInvalid } from './src/cache-history.js'
