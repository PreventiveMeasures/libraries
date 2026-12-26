import { enableCompileCache } from 'node:module'
import { availableParallelism } from 'node:os'
import { isAbsolute, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker, parentPort, workerData } from 'node:worker_threads'

import { transformerOf } from './babel-transformer.js'

// Metro's getMaxWorkers (6 of 8 CPUs) made builds slower: the main thread can't keep more busy, and each
// worker costs ~300 MB and Babel's startup. On 4 CPUs, a React Native build took 0.4-0.7 s less with 3
// than with 2, and no less with 4.
export function defaultWorkers(cores = availableParallelism()) {
  return cores >= 4 ? 3 : 1
}

const BACKLOG = 8
// Configuration and transform setup give even tiny files some work, in source-character units.
const FILE_COST = 1024
// A worker's ~300 ms startup doesn't pay off for a few files.
const IN_BAND = 16
const READY = 'ready'
// Each worker's young generation, in MB: 16 MB semi-spaces. Node's default with 16 GB of RAM, 192 MB
// (64 MB semi-spaces), let 3 workers hold ~400 MB more for no faster a build: Babel's garbage is a
// file's, and dies with its transform. A --max-semi-space-size given to Node still takes precedence.
const YOUNG_MB = 48

// esbuild's inline map can be larger than the code it maps, but adds no nodes for Babel to transform.
const sourceSize = (source = '') => {
  const map = source.lastIndexOf('\n//# sourceMappingURL=data:')
  return map < 0 ? source.length : map
}

export const isOwnEnv = (env) => env === null || Object.entries(env).every(([name, value]) => process.env[name] === value)

export function babelWorkers(corePath, options, profile = null, max = null, { warm = false, eager = false } = {}) {
  const most = max ?? defaultWorkers()
  // options.processEnv: what of process.env the workers run with, as the config and its plugins read it; where
  // this process's differs, nothing is transformed in band.
  const env = options.processEnv ?? null
  const inBandOk = !options.keepPlugins && isOwnEnv(env)
  const bySize = options.oneBuild && !options.sourceMaps
  const workers = []
  const made = () => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { babel: { corePath, options, profile: profile !== null } }, resourceLimits: { maxYoungGenerationSizeMb: YOUNG_MB }, ...(env !== null && { env: { ...process.env, ...env } }) })
    // `asked`: the answers it owes, in order.
    const info = { worker, asked: [], ready: false, load: 0, closing: false }
    worker.on('message', (answer) => {
      // READY is its first message, so any means it is ready.
      info.ready = true
      if (answer !== READY) {
        const task = info.asked.shift()
        info.load -= task.cost
        task.resolve(answer)
      }
      // Only a busy worker keeps the process alive, or one to be stopped: terminate() refs it, and it may have sent
      // this before it was asked to.
      if (info.asked.length === 0 && !info.closing) worker.unref()
    })
    // A dead worker leaves the pool and fails what it owes, which would otherwise wait forever.
    let failure
    worker.on('error', (error) => (failure = error))
    worker.on('exit', (code) => {
      workers.splice(workers.indexOf(info), 1)
      for (const { reject } of info.asked) reject(failure ?? new Error(`Babel's worker exited with code ${code}`))
    })
    worker.unref()
    workers.push(info)
    return info
  }
  // Cold builds without output maps account for source size as well as per-file work. Counting files
  // alone queues small files behind a large transform while another worker can finish its queue.
  const inWorker = (message) => {
    const least = workers.reduce((a, b) => (b.load < a.load ? b : a), workers[0])
    const chosen = least !== undefined && (least.asked.length < BACKLOG || workers.length >= most) ? least : made()
    const { worker, asked } = chosen
    const answer = { ...Promise.withResolvers(), cost: bySize ? FILE_COST + sourceSize(message.source) : 1 }
    chosen.load += answer.cost
    if (asked.push(answer) === 1) worker.ref()
    // eslint-disable-next-line unicorn/require-post-message-target-origin -- a worker, of no origin
    worker.postMessage(message)
    return answer.promise
  }
  // keepPlugins (--self-test's second build) runs nothing in band, where the first build gated the plugins.
  if (options.keepPlugins) made()
  if (warm) while (workers.length < most) made()
  let inBand = null
  let handled = 0
  const ask = async (message) => {
    if (!inBandOk || (handled >= IN_BAND && workers.some(({ ready }) => ready))) return inWorker(message)
    if (++handled >= IN_BAND) while (workers.length < (eager ? most : 1)) made()
    // No fingerprint: the main thread has loaded more than Babel. A failure to load is each file's.
    inBand ??= Promise.try(() => transformerOf({ corePath, options, profile: profile !== null }))
    return (await inBand).transform(message)
  }
  const transform = async (source, filename, without = [], entry = undefined) => {
    const { error, loc, spent, ...result } = await ask({ source, filename, without, entry })
    if (error !== undefined) throw Object.assign(new Error(error), loc && { loc })
    if (spent !== undefined) addSpent(profile, spent)
    return result
  }
  if (options.fingerprinter != null) {
    let fingerprint = null
    transform.fingerprint = () => (fingerprint ??= inWorker({ fingerprint: true }))
  }
  // For a process that goes on after the build (an embedder's, a test's): idle workers keep their memory.
  transform.close = () => Promise.all(workers.map((info) => {
    info.closing = true
    return info.worker.terminate()
  }))
  return transform
}

const OWN = ['config', 'parsing', 'scopes', 'printing']

// plugins and own map a key to { files, calls, ms }, `files` counting those where a plugin's visitors
// (or parser or printer) ran; before maps main-thread work before Babel to { files, ms }.
export function newProfile() {
  return { files: 0, ms: 0, plugins: new Map(), own: new Map(), before: new Map() }
}

export function timedBefore(profile, name, fn) {
  if (profile === null || fn === null) return fn
  const sum = { files: 0, ms: 0 }
  profile.before.set(name, sum)
  return (...args) => {
    const start = performance.now()
    try {
      return fn(...args)
    } finally {
      sum.files++
      sum.ms += performance.now() - start
    }
  }
}

// `spent` is profilerOf()'s, in babel-transformer.js.
function addSpent(profile, { ms, plugins, own }) {
  profile.files++
  profile.ms += ms
  for (const [map, spent] of [[profile.plugins, plugins], [profile.own, own]]) {
    for (const [key, [calls, time, worked]] of spent) {
      const sum = map.get(key) ?? { files: 0, calls: 0, ms: 0 }
      map.set(key, { files: sum.files + (worked ? 1 : 0), calls: sum.calls + calls, ms: sum.ms + time })
    }
  }
}

export function profileReport({ files, ms, plugins, own, before = new Map() }, root) {
  const line = (...cells) => cells.map((cell, i) => String(cell).padStart([8, 6, 7, 9, 0][i])).join('  ')
  const row = (name, entry) => line(Math.round(entry.ms), ms > 0 ? ((100 * entry.ms) / ms).toFixed(1) : '0.0', entry.files ?? '', entry.calls ?? '', name)
  const sorted = [...plugins].toSorted(([, a], [, b]) => b.ms - a.ms)
  const owned = OWN.map((name) => [name, own.get(name) ?? { files: 0, calls: 0, ms: 0 }])
  const rest = ms - [...sorted, ...owned].reduce((sum, [, entry]) => sum + entry.ms, 0)
  return [
    `Babel: ${files} files, ${Math.round(ms)} ms, summed over its threads`,
    line('ms', '%', 'files', 'calls', 'plugin'),
    ...sorted.map(([key, entry]) => row(isAbsolute(key) ? relative(root, key) : key, entry)),
    line('ms', '%', 'files', 'calls', 'Babel, outside plugins'),
    ...owned.map(([name, entry]) => row(name, entry)),
    row('traversal, and the rest', { ms: rest }),
    ...(before.size === 0 ? [] : [line('ms', '', 'files', '', 'before Babel, on the main thread'), ...before.entries().map(([name, entry]) => line(Math.round(entry.ms), '', entry.files, '', name))]),
    '',
  ].join('\n')
}

if (workerData?.babel !== undefined) {
  // Only serve reuses compiled code on disk; a one-off bundle keeps nothing across runs.
  if (!workerData.babel.options.oneBuild) enableCompileCache()
  // options.fingerprinter: the path of a module whose workerFingerprint() makes the worker's fingerprint
  // (@preventive/rn-serve's src/fingerprint.js), as the worker loads its config.
  const { fingerprinter = null } = workerData.babel.options
  const fingerprintOf = fingerprinter === null ? null : (await import(pathToFileURL(fingerprinter).href)).workerFingerprint
  const { transform, fingerprint } = transformerOf({ ...workerData.babel, fingerprintOf })
  // eslint-disable-next-line unicorn/require-post-message-target-origin -- a worker's port, of no origin
  const post = (message) => parentPort.postMessage(message)
  parentPort.on('message', (message) => post(message.fingerprint ? fingerprint : transform(message)))
  post(READY)
}
