import { blocksHold } from './blocks.js'

// The blanks diff -w leaves out of a line: the C locale's.
const BLANK = /[ \t\n\v\f\r]/u

export const lines = (text) => {
  const list = text.split('\n')
  if (list.at(-1) === '') list.pop()
  return list
}

// `x` and `y` are alike but for their blanks.
function mixesBlanks(x, y) {
  for (let i = 0, j = 0; ; i++, j++) {
    let gapX = '', gapY = ''
    while (i < x.length && BLANK.test(x[i])) gapX += x[i++]
    while (j < y.length && BLANK.test(y[j])) gapY += y[j++]
    if (gapX !== gapY && new Set(gapX + gapY).size > 1) return true
    if (i >= x.length || j >= y.length) return false
  }
}

// Blocks that are not blocks at all count as hiding too.
export function hidesMixedWhitespace(before, after, blocks) {
  try {
    if (!blocksHold(before, after, blocks, { whitespace: 'all' })) return true
  } catch {
    return true
  }
  const a = lines(before), b = lines(after)
  let ai = 0, bi = 0
  for (const { a0, a1, b1 } of [...blocks, { a0: a.length }]) {
    for (; ai < a0; ai++, bi++) if (a[ai] !== b[bi] && mixesBlanks(a[ai], b[bi])) return true
    ai = a1
    bi = b1
  }
  return false
}
