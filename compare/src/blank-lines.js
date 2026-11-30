// A copy format() made, its blank lines that are its layout alone: what a viewer may leave out of what it
// draws, checked as the copy is (pretty.js sameCode).

import { LITERAL, SCRIPTS, parsed, sameCode, visit } from './pretty.js'
import { loadCssTree } from './peers.js'

// The ranges of a text that may read a blank line it holds, `[start, end]` in order and apart: a script's
// templates (template literal types among them), JSX text, strings and comments, from its syntax tree as
// parsed (`tree`); a style sheet's comments, as css-tree tokenizes it; JSON's strings and comments (LITERAL).
function holding(code, extension, csstree, tree) {
  const found = []
  if (tree !== null) {
    visit(tree.program, (node) => {
      if (node.type === 'TemplateLiteral' || node.type === 'JSXText' || (node.type === 'Literal' && typeof node.value === 'string')) found.push([node.start, node.end])
    })
    for (const { start, end } of tree.comments) found.push([start, end])
  } else if (extension === 'css') {
    csstree.tokenize(code, (type, start, end) => {
      if (type === csstree.tokenTypes.Comment) found.push([start, end])
    })
  } else {
    let at = 0
    code.split(LITERAL).forEach((part, i) => {
      if (i % 2) found.push([at, at + part.length])
      at += part.length
    })
  }
  const ranges = []
  for (const [start, end] of found.toSorted(([x], [y]) => x - y)) {
    const last = ranges.at(-1)
    if (last && start <= last[1]) last[1] = Math.max(last[1], end)
    else ranges.push([start, end])
  }
  return ranges
}

// The lines of a copy format() made that are blank by its layout alone, by number from zero as a diff
// numbers them (a final newline ending the last line): blanks alone on the line, outside what may read
// them (holding), which oxfmt keeps one of wherever the file it formatted has one or more. A viewer may
// leave any of them out of what it draws, a diff where two files differ in them alone say. Checked as a
// copy is: none where the copy without them reads otherwise (sameCode), nor for a kind of file format()
// doesn't take, or a copy that doesn't parse. A script's syntax tree is read once, for its ranges and the
// check; JSON and CSS read none, as format() doesn't, so they need neither of oxc's peers.
export async function layoutBlankLines(code, extension) {
  const csstree = extension === 'css' ? await loadCssTree() : null
  if (!(SCRIPTS.has(extension) || extension === 'json' || csstree) || !/\n[\t ]*\n/u.test(code)) return []
  let tree = null
  try {
    tree = SCRIPTS.has(extension) ? parsed(code, extension) : null
  } catch {
    return []
  }
  if (SCRIPTS.has(extension) && tree === null) return []
  const ranges = holding(code, extension, csstree, tree)
  const lines = code.split('\n')
  if (lines.at(-1) === '') lines.pop()
  const blank = []
  let at = 0, range = 0
  lines.forEach((line, i) => {
    while (range < ranges.length && ranges[range][1] <= at) range++
    if (/^[\t ]*$/u.test(line) && !(range < ranges.length && ranges[range][0] < at)) blank.push(i)
    at += line.length + 1
  })
  if (blank.length === 0) return []
  const set = new Set(blank)
  const without = `${lines.filter((_, i) => !set.has(i)).join('\n')}${code.endsWith('\n') ? '\n' : ''}`
  try {
    return sameCode(code, without, extension, csstree, tree) ? blank : []
  } catch {
    return []
  }
}
