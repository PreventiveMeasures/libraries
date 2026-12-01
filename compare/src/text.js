// Text is UTF-8 with no NUL, as deptree's compare command takes it; git only wants no NUL in the first 8000
// bytes, so a file git diffs as bytes may be binary here.

import { utf8toString } from '@exodus/bytes/utf8.js'
import { DiffError, changeSet as diffChangeSet, formatChangeSet } from '@preventive/diff'

// Not GNU diff's lines set aside before the search: git sets aside lines by rules of its own, and GNU's would
// leave the counts git prints further from compare's than searching every line does.
const changeSet = (a, b, options) => diffChangeSet(a, b, { ...options, discard: false })

export function textOf(file) {
  if (file === null) return ''
  const content = file.type === 'symlink' ? file.target : file.data
  if (typeof content === 'string') return content.includes('\0') ? undefined : content
  if (content.includes(0)) return undefined
  try {
    return utf8toString(content)
  } catch {
    return undefined
  }
}

const WHITESPACE = new Set(['none', 'all', 'change', 'trailing'])

export function checkBoolean(name, value) {
  if (typeof value !== 'boolean') throw new TypeError(`${name} must be a boolean, not ${typeof value}`)
}
export function checkLimit(name, value) {
  if (value !== Infinity && !(Number.isSafeInteger(value) && value >= 0)) throw new RangeError(`${name} must be a whole number or Infinity, not ${value}`)
}

export function checkLineOptions({ horizon = Infinity, whitespace = 'none', ignoreCase = false, shortest = false } = {}) {
  checkLimit('horizon', horizon)
  if (!WHITESPACE.has(whitespace)) throw new RangeError(`whitespace must be 'none', 'all', 'change' or 'trailing', not ${whitespace}`)
  checkBoolean('ignoreCase', ignoreCase)
  checkBoolean('shortest', shortest)
  return { horizon, whitespace, ignoreCase, shortest }
}

const changes = (blocks) => blocks.reduce((n, { a0, a1, b0, b1 }) => n + a1 - a0 + b1 - b0, 0)
export const records = (text) => (text === '' ? [] : text.split(/(?<=\n)/u))
const minding = (options) => ({ ...options, ignoreCase: false, whitespace: 'none' })
const ignoring = (options) => (options.whitespace ?? 'none') !== 'none' || Boolean(options.ignoreCase)

// Under options already checked (checkLineOptions).
export function changeSetHolds(a, b, blocks, { whitespace, ignoreCase }) {
  try {
    formatChangeSet(a, b, blocks, { format: 'normal', ignoreCase, whitespace })
    return true
  } catch (error) {
    if (error instanceof DiffError) return false
    throw error
  }
}

// Ignoring blanks or case should never show more than minding them, but past the search's cutoff it may: it is
// then the diff minding them, its blocks diffed again ignoring them.
function noLonger(a, b, options, blocks, minded) {
  const A = records(a), B = records(b)
  const block = (a0, a1, b0, b1) => ({ a0, a1, b0, b1, remove: A.slice(a0, a1), insert: B.slice(b0, b1) })
  const again = minded.flatMap(({ a0, a1, b0, b1 }) => (a0 === a1 || b0 === b1
    ? [block(a0, a1, b0, b1)]
    : changeSet(A.slice(a0, a1).join(''), B.slice(b0, b1).join(''), options).map((part) => block(a0 + part.a0, a0 + part.a1, b0 + part.b0, b0 + part.b1))))
  const best = changes(again) < changes(blocks) && changeSetHolds(a, b, again, options) ? again : blocks
  return changes(best) < changes(minded) ? best : minded
}

export function lineChangeSet(a, b, options) {
  if (options.shortest) return shownChangeSet(a, b, options)
  const blocks = changeSet(a, b, options)
  return ignoring(options) ? noLonger(a, b, options, blocks, changeSet(a, b, minding(options))) : blocks
}

// The shortest diff its cost allows, as --minimal has it; past that the search's cutoff, which can face a run with
// lines alike far from its own (old code new code now precedes, faced with its braces). Its work grows as the
// square of the lines it changes, at most the quick diff's or one minding blanks and case: 2e8, or 1e4 a line read.
const SHORTEST_A_LINE = 1e4, SHORTEST_COST = 2e8
const lineCount = (text) => text.split('\n').length
function shortestWithin(a, b, options, lines, bound) {
  const budget = Math.max(SHORTEST_COST, SHORTEST_A_LINE * lines), quick = changeSet(a, b, options)
  let changed = changes(quick)
  if (changed ** 2 > budget) changed = Math.min(changed, bound())
  return changed ** 2 > budget ? quick : changeSet(a, b, { ...options, minimal: true })
}
// For lines read, as names are paired by; ignoring blanks or case, it may show more than minding them.
export function shortestChangeSet(a, b, options, lines = lineCount(a) + lineCount(b)) {
  return shortestWithin(a, b, options, lines, () => (ignoring(options) ? changes(changeSet(a, b, minding(options))) : Infinity))
}
// For lines shown: ignoring blanks or case, never more than minding them.
export function shownChangeSet(a, b, options, lines = lineCount(a) + lineCount(b)) {
  if (!ignoring(options)) return shortestChangeSet(a, b, options, lines)
  const minded = shortestChangeSet(a, b, minding(options), lines)
  return noLonger(a, b, options, shortestWithin(a, b, options, lines, () => changes(minded)), minded)
}

export const ranges = ({ a0, a1, b0, b1 }) => ({ a0, a1, b0, b1 })

export const lineBlocks = (a, b, options) => lineChangeSet(a, b, checkLineOptions({ shortest: true, ...options })).map(ranges)

// No counts for binary content, as --numstat prints `-` for it.
export function contentOf(old, fresh, options) {
  const a = textOf(old), b = textOf(fresh)
  if (a === undefined || b === undefined) return { binary: true, blocks: [], insertions: null, deletions: null }
  const blocks = a === b ? [] : lineChangeSet(a, b, options)
  let deletions = 0, insertions = 0
  for (const { a0, a1, b0, b1 } of blocks) {
    insertions += b1 - b0
    deletions += a1 - a0
  }
  return { binary: false, blocks, insertions, deletions }
}
