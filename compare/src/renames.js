// git's -M pairing (diffcore_rename_extended): identical content, then a basename unique among both sides'
// leftovers at a stricter score, then every pair left scored; ours between the first two, renames told by path,
// and before the last, bundle chunks (chunks.js).

import { crc32 } from '@exodus/bytes/crc.js'
import { chunkRenames } from './chunks.js'
import { scriptForm } from './form.js'
import { MAX_SCORE, PUNCTUATION, copiedReaching, similarity, spanCounts } from './similarity.js'
import { textOf } from './text.js'
import { bytesOf, sameContent } from './tree.js'

// git's limits: identical files weighed per destination, scores kept per one.
const SAME_CONTENT_CANDIDATES = 100
const CANDIDATES = 4

const basename = (path) => path.slice(path.lastIndexOf('/') + 1)

// A CRC-32, to bucket files of equal bytes; sameContent still decides.
function contentKey(file, bytes) {
  if (file.type === 'symlink') return `l${file.target}`
  const data = bytes(file)
  return `f${data.length}:${crc32(data)}`
}

// git's find_identical_files: the first unused identical source of the same
// basename among the first 100, or else the first of them.
function exactRenames({ sources, dests, sourceNames, destNames, used, record, bytes }) {
  const byContent = Map.groupBy(sources.keys(), (s) => contentKey(sources[s], bytes))
  for (let d = 0; d < dests.length; d++) {
    let best = -1, left = SAME_CONTENT_CANDIDATES
    for (const s of byContent.get(contentKey(dests[d], bytes)) ?? []) {
      if (used.has(s) || !sameContent(sources[s], dests[d])) continue
      if (best === -1 || sourceNames[s] === destNames[d]) best = s
      if (sourceNames[s] === destNames[d] || --left === 0) break
    }
    if (best !== -1) record(d, best, MAX_SCORE)
  }
}

const SCRIPTS = new Map([['.ts', '.js'], ['.mts', '.mjs'], ['.cts', '.cjs'], ['.tsx', '.jsx']])
// Extensions a file keeps its kind across, as triage's Compare groups them.
const FAMILIES = new Map([
  ...['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx'].map((extension) => [extension, 'script']),
  ...['.css', '.scss', '.sass', '.less'].map((extension) => [extension, 'style']),
])

function splitPath(path) {
  const dirs = path.split('/')
  const name = dirs.pop()
  const dot = name.lastIndexOf('.')
  return dot > 0 ? { dirs, stem: name.slice(0, dot), extension: name.slice(dot) } : { dirs, stem: name, extension: '' }
}

function buildKey(path) {
  const { dirs, stem, extension } = splitPath(path)
  return JSON.stringify([dirs.map((dir) => (dir === 'lib' || dir === 'src' ? null : dir)), stem, SCRIPTS.get(extension) ?? extension])
}

// As triage's Compare has them; no directory is left open up to the last node_modules and its package's name,
// which a group keeps.
function familyKeys(path) {
  const { dirs, stem, extension } = splitPath(path)
  const head = [stem, FAMILIES.get(extension) ?? extension]
  const modules = dirs.lastIndexOf('node_modules')
  const first = modules === -1 ? 0 : modules + (dirs[modules + 1]?.startsWith('@') ? 3 : 2)
  const keys = [JSON.stringify([...head, dirs])]
  for (let i = first; i < dirs.length; i++) keys.push(JSON.stringify([...head, dirs.toSpliced(i, 1, null)]))
  return keys
}

const halfway = (score, minimum) => Math.max(minimum, score + Math.trunc((MAX_SCORE - score) / 2))

function outdone({ pairs, used, scoreOf }, { remaining, open }, { s, d, score }, minimum) {
  const better = halfway(score, minimum)
  return open.some((o) => o !== d && !pairs.has(o) && scoreOf(s, o, better) >= better)
    || remaining.some((r) => r !== s && !used.has(r) && scoreOf(r, d, better) >= better)
}

// A file deleted, which a path may pair; not one rewritten, its path still taken.
const pathed = ({ sources, rewrites }, s) => sources[s].type === 'file' && !rewrites.has(sources[s])

function buildRenames(context, left, weigh, minimum) {
  const { sources, dests, pairs, used, record, scoreOf } = context
  const byKey = Map.groupBy(left.remaining.filter((s) => pathed(context, s)), (s) => buildKey(sources[s].path))
  const candidates = left.open.filter((d) => dests[d].type === 'file')
    .flatMap((d) => (byKey.get(buildKey(dests[d].path)) ?? []).map((s) => ({ s, d, score: scoreOf(s, d, 0) })))
  for (const pair of candidates.sort((x, y) => y.score - x.score)) {
    if (!pairs.has(pair.d) && !used.has(pair.s) && !(weigh && outdone(context, left, pair, minimum))) record(pair.d, pair.s, pair.score)
  }
}

// As triage's Compare pairs them (its detectRenames).
function familyRenames(context, left, weigh, minimum) {
  const { sources, dests, pairs, used, record, scoreOf } = context
  const buckets = new Map()
  const keyed = (files, indices, side) => new Map(indices.map((i) => {
    const keys = familyKeys(files[i].path)
    for (const key of keys) {
      (buckets.get(key) ?? buckets.set(key, { sources: [], dests: [] }).get(key))[side].push(i)
    }
    return [i, keys]
  }))
  const destKeys = keyed(dests, left.open.filter((d) => !pairs.has(d) && dests[d].type === 'file'), 'dests')
  const sourceKeys = keyed(sources, left.remaining.filter((s) => !used.has(s) && pathed(context, s)), 'sources')
  const partner = (keys, side) => {
    const met = new Set(keys.flatMap((key) => buckets.get(key)[side]))
    return met.size === 1 ? [...met][0] : -1
  }
  for (const [s, keys] of sourceKeys) {
    const d = partner(keys, 'dests')
    if (d === -1 || partner(destKeys.get(d), 'sources') !== s) continue
    const pair = { s, d, score: scoreOf(s, d, 0) }
    if (!(weigh && outdone(context, left, pair, minimum))) record(d, s, pair.score)
  }
}

// Under -M100%, or past the rename limit, no other candidate is scored, so none
// can be better.
function pathRenames(context, minimum, limit) {
  const left = unpaired(context)
  const weigh = minimum < MAX_SCORE && left.remaining.length * left.open.length <= limit * limit
  buildRenames(context, left, weigh, minimum)
  familyRenames(context, left, weigh, minimum)
}

function byBasename(names, indices) {
  const map = new Map()
  for (const i of indices) map.set(names[i], map.has(names[i]) ? -1 : i)
  return map
}

function basenameRenames({ sourceNames, destNames, record, scoreOf }, { remaining, open }, minimum) {
  const byDest = byBasename(destNames, open), bySource = byBasename(sourceNames, remaining)
  for (const s of remaining) {
    const d = byDest.get(sourceNames[s])
    if (d === undefined || d === -1 || bySource.get(sourceNames[s]) === -1) continue
    const score = scoreOf(s, d, minimum)
    if (score >= minimum) record(d, s, score)
  }
}

// git's candidate order. Sorts are stable, as git's is, so equals keep
// destination and slot order.
const byScore = (a, b) => b.score - a.score || b.nameScore - a.nameScore

// git's record_if_better: the first of the worst kept is replaced by a better.
function keepIfBetter(kept, candidate) {
  if (kept.length < CANDIDATES) {
    kept.push(candidate)
    return
  }
  let worst = 0
  for (let i = 1; i < kept.length; i++) if (byScore(kept[i], kept[worst]) > 0) worst = i
  if (byScore(kept[worst], candidate) > 0) kept[worst] = candidate
}

// git's walk down every pair left. A chunk set aside is taken, its files both
// free, once the walk is past what could outdo it.
function scoredRenames({ sourceNames, destNames, pairs, used, record, scoreOf }, { remaining, open }, minimum, aside) {
  const all = []
  for (const d of open) {
    const kept = []
    for (const s of remaining) keepIfBetter(kept, { score: scoreOf(s, d, minimum), nameScore: sourceNames[s] === destNames[d] ? 1 : 0, dst: d, src: s })
    all.push(...kept)
  }
  let next = 0
  const settle = (below) => {
    for (; next < aside.length && halfway(aside[next].score, minimum) > below; next++) {
      const { s, d, score } = aside[next]
      if (!pairs.has(d) && !used.has(s)) record(d, s, score)
    }
  }
  for (const { dst, src, score } of all.sort(byScore)) {
    if (score < minimum) break
    settle(score)
    if (!pairs.has(dst) && !used.has(src)) record(dst, src, score)
  }
  settle(-Infinity)
}

// A script's or a style sheet's text form (form.js), which reformatting leaves alike; null for any other file.
function formOf(file) {
  if (file.type !== 'file' || !FAMILIES.has(splitPath(file.path).extension)) return null
  const text = typeof file.data === 'string' ? file.data : textOf(file)
  return text === undefined ? null : bytesOf(scriptForm(text))
}

// Under it, a pair's larger form (about 80 lines of code) has too few spans for a score past half to tell.
const SMALL_FORM = 2048

// The score a pair by text form needs: a tenth of the way from git's to 100%, or, small, git's stricter one.
export const formMinimum = (minimum, size) => (size < SMALL_FORM ? stricter(minimum) : minimum + Math.trunc((MAX_SCORE - minimum) / 10))

// A file a build reformatted shares few of git's line spans: pairs left scored by text form, its spans cut at
// punctuation as a form has no lines.
function formRenames(context, minimum) {
  const counted = new Map(), forms = new Map()
  const form = (file) => (forms.has(file) ? forms.get(file) : forms.set(file, formOf(file)).get(file))
  const counts = (data) => counted.get(data) ?? counted.set(data, spanCounts(data, PUNCTUATION)).get(data)
  const scoreOf = (s, d) => {
    const [a, b] = [form(context.sources[s]), form(context.dests[d])]
    const least = formMinimum(minimum, Math.max(a?.length ?? 0, b?.length ?? 0)), score = similarity(a, b, least, counts)
    return score >= least ? score : 0
  }
  scoredRenames({ ...context, scoreOf }, unpaired(context), formMinimum(minimum, SMALL_FORM), [])
}

const unpaired = ({ sources, dests, pairs, used }) => ({
  remaining: sources.keys().filter((s) => !used.has(s)).toArray(),
  open: dests.keys().filter((d) => !pairs.has(d)).toArray(),
})

// git's stricter score, for a pair names alone put forward.
const stricter = (minimum) => halfway(minimum, minimum)

// Each added file's index in `dests` to its rename, { source, score }. `rewrites` are sources rewritten in place
// (compareTrees renamesFromRewrites), which only content pairs.
export function findRenames(sources, dests, { minimum, limit, byPath, byForm = false, rewrites = new Set() }) {
  const pairs = new Map(), used = new Set()
  if (sources.length === 0 || dests.length === 0) return pairs
  const counted = new Map(), encoded = new Map(), punctuated = new Map()
  const bytes = (file) => (file.type === 'file' ? encoded.get(file) ?? encoded.set(file, bytesOf(file.data)).get(file) : null)
  const counts = (data) => counted.get(data) ?? counted.set(data, spanCounts(data)).get(data)
  const punctuatedCounts = (data) => punctuated.get(data) ?? punctuated.set(data, spanCounts(data, PUNCTUATION)).get(data)
  const context = {
    sources, dests, pairs, used, rewrites,
    sourceNames: sources.map((file) => basename(file.path)),
    destNames: dests.map((file) => basename(file.path)),
    record(d, s, score) {
      pairs.set(d, { source: s, score })
      used.add(s)
    },
    bytes,
    scoreOf: (s, d, least) => similarity(bytes(sources[s]), bytes(dests[d]), least, counts),
    punctuatedScoreOf: (s, d, least) => similarity(bytes(sources[s]), bytes(dests[d]), least, punctuatedCounts, true),
  }
  exactRenames(context)
  if (byPath) pathRenames(context, minimum, limit)
  if (minimum >= MAX_SCORE) return pairs
  basenameRenames(context, unpaired(context), stricter(minimum))
  const left = unpaired(context)
  if (left.remaining.length * left.open.length > limit * limit) return pairs
  const aside = byPath ? chunkRenames(context, left, stricter(minimum), (pair) => outdone(context, left, pair, minimum)) : []
  scoredRenames(context, unpaired(context), minimum, aside)
  if (byForm) formRenames(context, minimum)
  return pairs
}

// The least a copy holds, as git's -B breaks no pair under it: fewer bytes than that are too few to tell by.
const COPY_SIZE = 400

// Copies (compareTrees copies): each added file left whose bytes one source holds the most of, at least git's
// stricter score of them and COPY_SIZE, git's line spans counted, as git counts what a file copied; the rest of that
// source removed in its diff. A source that went from its path (any but `stays`) and no rename took is renamed to
// the one of its copies it scores best with, as git calls the last of a deleted file's copies its rename.
export function findCopies(sources, dests, pairs, { minimum, limit, stays }) {
  const open = dests.keys().filter((d) => !pairs.has(d) && dests[d].type === 'file').toArray()
  const from = sources.keys().filter((s) => sources[s].type === 'file').toArray()
  if (open.length === 0 || from.length === 0 || open.length * from.length > limit * limit) return
  const least = stricter(minimum)
  const counted = new Map(), encoded = new Map()
  const bytes = (file) => encoded.get(file) ?? encoded.set(file, bytesOf(file.data)).get(file)
  const counts = (data) => counted.get(data) ?? counted.set(data, spanCounts(data)).get(data)
  const copies = []
  for (const d of open) {
    const to = bytes(dests[d])
    if (to.length < COPY_SIZE) continue
    let best = null
    for (const s of from) {
      // A source smaller than its share of the copy cannot hold it.
      const was = bytes(sources[s])
      if (was.length * MAX_SCORE < least * to.length) continue
      const copied = copiedReaching(counts(was), counts(to), least * to.length)
      if (copied < COPY_SIZE || copied * MAX_SCORE < least * to.length) continue
      if (best === null || copied > best.copied || (copied === best.copied && was.length < best.size)) best = { s, copied, size: was.length }
    }
    if (best !== null) copies.push({ d, s: best.s, score: Math.trunc(best.copied * MAX_SCORE / Math.max(best.size, to.length)) })
  }
  const renamed = new Set(pairs.values().map(({ source }) => source))
  for (const { d, s, score } of copies.sort((x, y) => y.score - x.score)) {
    const rename = !stays.has(sources[s]) && !renamed.has(s)
    if (rename) renamed.add(s)
    pairs.set(d, { source: s, score, copy: !rename })
  }
}
