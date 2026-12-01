import { changeSetHolds, checkLineOptions } from './text.js'

export function blocksHold(before, after, blocks, options) {
  return changeSetHolds(before, after, blocks, checkLineOptions(options))
}
