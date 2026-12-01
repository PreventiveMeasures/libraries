// `given` is `before` renamed, line for line: a block whose old lines, as `given` has them, are its new lines
// changed in renamed names alone.

import { blocksHold } from './blocks.js'
import { checkLineOptions, lineChangeSet, ranges, records } from './text.js'

export function markedBlocks(before, given, after, options) {
  const lineOptions = checkLineOptions(options)
  const renamed = records(given)
  if (renamed.length !== records(before).length) return null
  const alike = (olds, news) => blocksHold(olds.join(''), news.join(''), [], lineOptions)
  return lineChangeSet(before, after, lineOptions)
    .filter(({ a0, a1, b0, b1, insert }) => a1 - a0 === b1 - b0 && alike(renamed.slice(a0, a1), insert))
    .map(ranges)
}
