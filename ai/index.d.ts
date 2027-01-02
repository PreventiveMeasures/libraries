/**
 * A model client: the model registry and its prices, a conversation per `ask()`, and a response cache on disk
 *
 * ```js
 * import { ask, setCacheDir, setProvider } from '@preventive/ai'
 * ```
 *
 * Choose a provider (`setProvider`) before asking anything, and a directory (`setCacheDir`) before
 * anything that reads or writes the cache: there is no default.
 *
 * @module @preventive/ai
 */

/** What requests cost, in tokens and in dollars */
export interface Usage {
  /** Input tokens neither read from nor written to the prompt cache */
  input: number;
  output: number;
  /** Prompt-cache tokens, priced off the model's input rate */
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  /** In dollars: the provider's own figure where it gives one, else the price table's where it has one, else 0 */
  cost: number;
}

/** A tool offered to the model, in Anthropic's shape; the other providers' adapters translate it */
export interface Tool {
  name: string;
  description: string;
  /** A JSON Schema of the arguments */
  input_schema: unknown;
}

/** A tool call out of a response */
export interface ToolCall {
  /** What the provider matches the result to the call by */
  id: string;
  name: string;
  args?: unknown;
  /** Set in place of `args` where the arguments the model wrote are not JSON */
  argsError?: string | undefined;
}

/**
 * A completed turn, as the cache stores it and a resume replays it
 *
 * `request` and `response` are in the provider's shape; `messages` is the conversation before the turn.
 */
export interface HistoryEntry {
  request: unknown;
  response: unknown;
  messages: unknown[];
  toolCalls: ToolCall[];
  /** One per tool call */
  results: string[];
  /** The `providerStamp` it was written under */
  provider?: string | undefined;
  error?: string | undefined;
}

/** What addresses a cache entry besides its user content; `buildCacheOpts` makes one */
export interface CacheOpts {
  /** The caller's name for the kind of request */
  type: string;
  model: string;
  systemPrompt: string;
  /** As `normalizeThinkEffort` resolves it */
  think: boolean;
  effort?: string | undefined;
  /** An extra id, for requests that differ in something their user content does not carry */
  bundleId?: string | undefined;
}

/** A conversation for `ask()` */
export interface AskOptions {
  model: string;
  maxTokens: number;
  systemPrompt: string;
  /**
   * One string, or blocks whose last is the part that varies
   *
   * Where the route takes a prompt-cache marker, the blocks before the last are marked for the provider to
   * cache, for the requests that share them. Keys are of the blocks joined, so a split never changes one.
   */
  userContent: string | string[];
  think?: boolean | undefined;
  effort?: string | undefined;
  /** With `handleToolCall`, or neither */
  tools?: Tool[] | undefined;
  /** The result sent back for a call */
  handleToolCall?: ((call: ToolCall) => string | Promise<string>) | undefined;
  /** The most requests the conversation makes, not tool calls (default: 30) */
  maxToolTurns?: number | undefined;
  /**
   * Where the history is saved after every turn, and an interrupted run's saved turns are resumed from
   *
   * A process resumes a given partial once, so a retry after a rejected answer starts fresh.
   */
  partial?: CacheOpts | undefined;
  /** Called before the first request with the turns being resumed, `[]` on a fresh run */
  onStart?: ((history: HistoryEntry[]) => void | Promise<void>) | undefined;
  debug?: boolean | undefined;
  debugRequests?: boolean | undefined;
  /** Names the conversation in logs and errors */
  label?: string | undefined;
  /**
   * One of `TASK_BUDGET_MODES` (default: `'never'`): `'always'` sends Anthropic's task budget, `'error'`
   * only on the retry of a truncated response; a model not in `TASK_BUDGET_MODELS` is sent none
   */
  taskBudget?: string | undefined;
  /**
   * Re-asks per request (default: `RETRIES`): up to this many for a 429, a 5xx or an upstream-unavailable
   * error, and no more than `RETRIES` for any other failure; anything but a non-negative integer throws
   */
  retries?: number | undefined;
}

/** Why a response was refused, by the model or by a content filter around it */
export interface Refusal {
  /** Anthropic's name for the reason, such as `cyber`; null where the provider gives none */
  category: string | null;
  /** The provider's or the model's own words */
  message: string | null;
}

/**
 * How a conversation ended
 *
 * `usage` and `history` are whole whether or not it failed, so what it spent can be counted and cached.
 */
export interface AskResult {
  /** Every turn's text, joined by newlines; null exactly when `error` is set, and empty when `refusal` is */
  text: string | null;
  /** An error or truncated response, tool arguments that are not JSON, or the `maxToolTurns` cap */
  error?: string | undefined;
  /** Set where the last response was a refusal; what text it carried is in `history` alone */
  refusal?: Refusal | undefined;
  /** What this call's requests cost; turns resumed from a partial are not counted again */
  usage: Usage;
  history: HistoryEntry[];
}

/** A cache entry as read back */
export interface CacheEntry {
  /** The candidate it was found under */
  userContent: string;
  /** The response text */
  text: string;
  /** The stored turn history, or null */
  json: unknown;
  /** The entry's key, which names its files */
  key: string;
}

/** Why another model answered a request, kept beside its entry as `<key>.fallback.json` */
export interface FallbackRecord {
  retries: number;
  reason: string;
}

/** A default for a caller to use where no model is named; the registry has a row for it */
export declare const DEFAULT_MODEL: string;

/** Every effort level, with `'manual'`: Anthropic's fixed thinking budget, which other providers refuse */
export declare const EFFORT_LEVELS: readonly string[];

/**
 * Every model id the registry has a row for
 *
 * What a caller offers, never what a request may name: a model with no row can still be asked, at no known
 * price.
 */
export declare const KNOWN_MODELS: readonly string[];

/** The models that take Anthropic's task-budget beta */
export declare const TASK_BUDGET_MODELS: ReadonlySet<string>;

/** The values of `AskOptions.taskBudget` */
export declare const TASK_BUDGET_MODES: readonly string[];

/** Adds `usage` into `total`, field by field; null or undefined adds nothing */
export declare function addUsage(total: Usage, usage: Usage | null | undefined): void;

/**
 * One request's price by the price table, in dollars, or null for a model with no rate
 *
 * The long-context tier is chosen from the prompt `usage` carries, so a sum of requests is not priced right:
 * `normalizeUsage` prices them one by one.
 */
export declare function calculateCost(model: string, usage: Usage): number | null;

/** Whether the model can be asked with thinking off; true for an id with no row */
export declare function canDisableThink(model: unknown): boolean;

/** Whether the model takes an effort level */
export declare function canEffort(model: unknown): boolean;

/** Whether the model is in `TASK_BUDGET_MODELS` */
export declare function canTaskBudget(model: unknown): boolean;

/** Whether the model can think */
export declare function canThink(model: unknown): boolean;

/** The effort levels the model takes, to read where `canEffort` says it takes any; undefined for an id with no row */
export declare function effortsFor(model: unknown): readonly string[] | undefined;

/** A Usage of zeros */
export declare function emptyUsage(): Usage;

/** The model's output token cap, 65536 for an id with no row */
export declare function getMaxTokens(model: string): number;

/**
 * Whether the registry knows the id, an alias or a blocked model included
 *
 * The other lookups take an unknown id for a model that cannot think, so this tells a typo apart.
 */
export declare function isRecognizedModel(model: unknown): boolean;

/**
 * The thinking and effort a request to the model goes out with
 *
 * Thinking only where the model can, an effort only where it takes one (default: `'high'`); what it can't
 * take is dropped silently, where `resolveThinkEffort` throws.
 */
export declare function normalizeThinkEffort(
  model: string,
  think: unknown,
  effort?: string
): { useThink: boolean; useEffort: string | undefined };

/**
 * The registry id an alias names, else `model`
 *
 * Most lookups here take a registry id as it is, so resolve one where it comes in.
 */
export declare function resolveModel(model: string): string;

/**
 * `normalizeThinkEffort`, for a request about to go out
 *
 * @throws Error where `think` or `effort` is asked of a model that can't take it, saying so of an unknown id
 */
export declare function resolveThinkEffort(
  model: string,
  think: unknown,
  effort?: string
): { useThink: boolean; useEffort: string | undefined };

/**
 * The models `provider` serves (default: every row), each with the effort levels it takes there
 *
 * With `free`, the free models and nothing else; without it, none of them.
 */
export declare function supportedModels(opts?: {
  provider?: 'anthropic' | 'openai' | 'openrouter' | 'ollama' | 'chrome' | 'moonshot' | undefined;
  free?: boolean | undefined;
}): { id: string; efforts: string[] }[];

/** The error message for an id the registry doesn't know, naming the `flag` that can't be applied to it */
export declare function unknownModelMessage(model: unknown, flag: string): string;

/** Throws for a blocked model, or one whose being free disagrees with `free` (default: false) */
export declare function validateModel(model: string, opts?: { free?: boolean | undefined }): void;

/**
 * One conversation: a request, then one per round of tool calls, until the model answers without one
 *
 * An error or truncated response ends it with `error` set, and a refused one with `refusal`, its tool calls
 * not run; a request still failing after its retries throws.
 */
export declare function ask(options: AskOptions): Promise<AskResult>;

/** Logs a request's tokens and cost for `label` to `console.debug`; `pass` tells passes over one label apart */
export declare function logTurnCost(label: string, model: string, usage: Usage, pass?: string | undefined): void;

/**
 * The usage of a stored response, or the sum over a stored history; null where none carries any
 *
 * Given `model`, each response is priced as it is read, the one way to price a sum. A response in which
 * Anthropic compacted the conversation is priced per step: the summary, then the reply.
 */
export declare function normalizeUsage(data: unknown, model?: string | undefined): Usage | null;

/**
 * Chooses the provider every request goes to
 *
 * @throws Error on an unknown name, a missing API key, or a gateway with no URL set; for `chrome`, where
 *   Chrome has no on-device model downloaded
 */
export declare function setProvider(name: string): void;

/**
 * Releases what the providers hold open: only `chrome` holds anything, a browser that keeps the process
 * alive, so a run can end with this whichever it used
 */
export declare function closeProvider(): Promise<void>;

/**
 * The provider, and its route for the model where it has several, that a history entry is written under;
 * undefined before `setProvider`
 *
 * A partial is resumed only under the stamp it was written under.
 */
export declare function providerStamp(model: string): string | undefined;

/** A stored response's text, read as the active provider shapes it */
export declare function extractResponseText(response: unknown): string;

/** Why a stored response, of any provider's, is a refusal; null for one that is not */
export declare function refusalOf(response: unknown): Refusal | null;

/** One request's cost in dollars: 0 on a provider that runs on this machine, else `calculateCost`'s */
export declare function turnCost(model: string, usage: Usage): number | null;

/**
 * The re-asks a request gets by default, and the most it gets for a failure other than a 429, a 5xx or an
 * upstream-unavailable error
 */
export declare const RETRIES: number;

/** Caps the requests in flight at once, over every caller (default: no cap) */
export declare function setFetchConcurrency(limit: number): void;

/** Sets the cache's directory; until then every call that reads or writes the cache throws */
export declare function setCacheDir(dir: string): void;

/** The cache's directory; throws while unset */
export declare function cacheDir(): string;

/** The CacheOpts of a request, from `normalizeThinkEffort`'s values, so the key is of what is sent */
export declare function buildCacheOpts(type: string, resolved: {
  model: string;
  systemPrompt: string;
  useThink: boolean;
  useEffort?: string | undefined;
  bundleId?: string | undefined;
}): CacheOpts;

/** An entry's key: a SHA-256 hex digest of what addresses it, with any `setUniqueRerun` key */
export declare function cacheKey(systemPrompt: string, userContent: string, opts?: {
  think?: boolean | undefined;
  effort?: string | undefined;
  bundleId?: string | undefined;
}): Promise<string>;

/**
 * Takes an entry out of service, for an answer no later run should serve or resume onto
 *
 * Its turn history moves to `<key>.invalid.json`, over any already there, for a person to read.
 */
export declare function invalidateCacheEntry(userContent: string, opts: CacheOpts): Promise<void>;

/** The hits and misses counted in this process so far; subtract two snapshots for a window */
export declare function getCacheStats(): { hits: number; misses: number };

/**
 * The entry for `userContent`, or null
 *
 * A list is candidates tried in order, not `ask()`'s blocks: join those first. `validate` returns what the
 * caller needs of an entry, as `value`, or anything falsy to pass over it, and counts the lookup as one hit
 * or miss; without it nothing is counted.
 */
export declare function getCached<T>(userContent: string | string[], opts: CacheOpts, options: {
  validate: (entry: CacheEntry) => T | Promise<T>;
}): Promise<(CacheEntry & { value: Awaited<T> }) | null>;
export declare function getCached(userContent: string | string[], opts: CacheOpts): Promise<CacheEntry | null>;

/** Keeps a rejected response for a person to read, as `setInvalid` does, and returns the Error to throw */
export declare function invalidResponseError(
  error: string,
  userContent: string,
  history: HistoryEntry[],
  opts: CacheOpts
): Promise<Error>;

/**
 * The entries of a type, model and system prompt whose key their stored user content reproduces under
 * `opts`, in no set order
 *
 * One written under other think or effort, a `bundleId` or another `setUniqueRerun` key is left out.
 * `concurrency` (default: 20) is the files read at once.
 */
export declare function listCacheEntries(type: string, model: string, systemPrompt: string, opts?: {
  think?: boolean | undefined;
  effort?: string | undefined;
  concurrency?: number | undefined;
}): Promise<{ key: string; userContent: string }[]>;

/** Counts a hit, for a lookup made without `getCached`'s `validate` */
export declare function recordCacheHit(): void;

/** Counts a miss, for a lookup made without `getCached`'s `validate` */
export declare function recordCacheMiss(): void;

/**
 * Renames the model's entries to the keys `cacheKey` gives them now, after it changed
 *
 * Only Anthropic-shaped requests are recomputed; the others count as `skipped`. A file it can't read or
 * rename counts in `errors`, rather than throwing.
 */
export declare function rehashCache(model: string, opts?: {
  /** The request types to leave alone: one keyed on a `bundleId` can't be recomputed from its stored request */
  skipType?: ((type: string) => boolean) | undefined;
}): Promise<{ scanned: number; renamed: number; unchanged: number; skipped: number; errors: number }>;

/**
 * Writes an entry, the response text and its turn history, and returns its key
 *
 * A rejected-response dump beside it goes, and so does its fallback record unless `fallback` gives one.
 */
export declare function setCache(
  userContent: string,
  result: string,
  history: HistoryEntry[],
  opts: CacheOpts,
  extra?: { fallback?: FallbackRecord | undefined }
): Promise<string>;

/**
 * Keeps a rejected response beside its entry as `<key>.invalid.json`, for a person to read; nothing reads
 * it back
 *
 * An empty `text` is not kept. A failed write warns rather than throws.
 */
export declare function setInvalid(
  userContent: string,
  history: HistoryEntry[],
  opts: CacheOpts,
  info: { reason: string; text?: string | null | undefined }
): Promise<void>;

/** Records why another model answered the request */
export declare function setFallback(userContent: string, opts: CacheOpts, record: FallbackRecord): Promise<void>;

/** The fallback record, or null where there is none or the entry has its answer */
export declare function getFallback(userContent: string, opts: CacheOpts): Promise<FallbackRecord | null>;

/** Folds `key` into every cache key in this process, so a run can be repeated without reading the last one's */
export declare function setUniqueRerun(key: string): void;

/** A turn history as an entry stores it, for a caller writing one without `setCache` */
export declare function serializeHistory(history: HistoryEntry[]): string;

/** A turn history with the `reason` it was rejected, as `setInvalid` stores it */
export declare function serializeInvalid(reason: string, history: HistoryEntry[]): string;
