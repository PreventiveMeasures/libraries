// A copy format() made, its blank lines that are its layout alone: what a viewer may leave out of what it
// draws, checked as the copy is (pretty.js sameCode).

import { LITERAL, SCRIPTS, checkedKind, parsed, sameCode, visit } from './pretty.js'
import { lines } from './whitespace.js'

// The ranges of a text that may read a blank line it holds, `[start, end]` in order of their starts (one
// may hold another): a script's templates (template literal types among them), JSX text, strings and
// comments, from its syntax tree as parsed (`tree`); a style sheet's comments, as css-tree tokenizes it;
// JSON's strings and comments (LITERAL).
function holding(code, csstree, tree) {
  const found = []
  if (tree) {
    visit(tree.program, (node) => {
      if (node.type === 'TemplateLiteral' || node.type === 'JSXText' || (node.type === 'Literal' && typeof node.value === 'string')) found.push([node.start, node.end])
    })
    for (const { start, end } of tree.comments) found.push([start, end])
  } else if (csstree) {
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
  return found.toSorted(([x], [y]) => x - y)
}

// The lines of a copy format() made that are blank by its layout alone, by number from zero as a diff
// numbers them (a final newline ending the last line): blanks alone on the line, outside what may read
// them (holding), which oxfmt keeps one of wherever the file it formatted has one or more. A viewer may
// leave any of them out of what it draws, a diff where two files differ in them alone say. Checked as a
// copy is: none where the copy without them reads otherwise (sameCode), nor for a kind of file format()
// doesn't take (checkedKind), or a copy that doesn't parse. A script's syntax tree is read once, for its
// ranges and the check; JSON and CSS read none, as format() doesn't, so they need neither of oxc's peers.
export async function layoutBlankLines(code, extension) {
  const kind = await checkedKind(extension)
  if (!kind || !/\n[\t ]*\n/u.test(code)) return []
  let tree = null
  try {
    tree = SCRIPTS.has(extension) ? parsed(code, extension) : null
  } catch {
    return []
  }
  if (SCRIPTS.has(extension) && tree === null) return []
  const blank = [], kept = [], ranges = holding(code, kind.csstree, tree)
  let at = 0, range = 0
  lines(code).forEach((line, i) => {
    // Past the ranges that end before the line: one that holds it, if any, starts before it.
    while (range < ranges.length && ranges[range][1] <= at) range++
    if (/^[\t ]*$/u.test(line) && !(range < ranges.length && ranges[range][0] < at)) blank.push(i)
    else kept.push(line)
    at += line.length + 1
  })
  if (blank.length === 0) return []
  try {
    return sameCode(code, `${kept.join('\n')}${code.endsWith('\n') ? '\n' : ''}`, extension, kind.csstree, tree) ? blank : []
  } catch {
    return []
  }
}
