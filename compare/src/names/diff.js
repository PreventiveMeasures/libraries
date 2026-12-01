import { blocksHold } from '../blocks.js'
import { markedBlocks } from '../marked.js'
import { checkLineOptions, ranges, shownChangeSet } from '../text.js'
import { renameMap } from './rename.js'

function diffsOf(before, after, { extension = 'js', otherExtension = extension, whitespace = ['none'] } = {}) {
  if (!Array.isArray(whitespace)) throw new TypeError(`whitespace must be an array, not ${typeof whitespace}`)
  const settings = whitespace.map((setting) => checkLineOptions({ horizon: 0, whitespace: setting }))
  const warnings = []
  const mapped = renameMap(before, after, { extension, otherExtension })
  if (mapped.invariant) warnings.push(`a rename map check failed: ${mapped.invariant}`)
  // Not formatted again: its lines are the old side's, each where it was, and
  // formatting a formatted text lays it out other than the new side was.
  const renamed = mapped.reason ? before : mapped.text
  let unmarked = false
  const diffs = settings.map((options) => {
    const blocks = shownChangeSet(renamed, after, options).map(ranges)
    if (!blocksHold(renamed, after, blocks, options)) throw new Error('change blocks that do not take the old side to the new')
    const marks = mapped.reason ? [] : markedBlocks(before, mapped.text, after, options)
    unmarked ||= marks === null
    return { whitespace: options.whitespace, blocks, marks: marks ?? [] }
  })
  if (unmarked) warnings.push('a renamed text with lines the old one does not have; none marked')
  return { before: renamed, reason: mapped.reason ?? null, reads: mapped.reads ?? [], assumed: mapped.assumed ?? [], diffs, warnings }
}

// A promise still, as callers await it: what goes wrong rejects it.
export function renamedDiffs(before, after, options) {
  return new Promise((resolve) => {
    resolve(diffsOf(before, after, options))
  })
}

export async function renamedDiff(before, after, { whitespace = 'none', ...options } = {}) {
  const { before: renamed, reason, reads, assumed, diffs: [{ blocks, marks }], warnings } = await renamedDiffs(before, after, { ...options, whitespace: [whitespace] })
  return { before: renamed, blocks, reason, reads, assumed, marks, warnings }
}
