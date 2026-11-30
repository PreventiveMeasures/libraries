// A copy format() made, its blank lines that are its layout alone: what a viewer may leave out of what it
// draws, checked as the copy is (pretty.js sameCode).

import { LITERAL, SCRIPTS, attempt, checkedKind, parsed, sameCode, visit } from './pretty.js'
import { lines } from './whitespace.js'

// The ranges of a text that may read a blank line it holds, `[start, end]` in order of their starts (one may hold
// another): a script's templates (template literal types among them), JSX text, strings and comments, from its tree
// as parsed (`tree`); a style sheet's comments, as css-tree tokenizes it; JSON's strings and comments (LITERAL).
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

// The lines of a copy format() made blank by its layout alone, numbered from zero as a diff does: blanks alone
// outside what may read them (holding), as oxfmt keeps one wherever the file has any; none where the copy reads
// otherwise without them (sameCode), or format() doesn't take or parse it. JSON and CSS are read without oxc.
export async function layoutBlankLines(code, extension) {
  const kind = await checkedKind(extension)
  if (!kind || !/\n[\t ]*\n/u.test(code)) return []
  const tree = SCRIPTS.has(extension) ? attempt(() => parsed(code, extension)) : null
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
  return attempt(() => sameCode(code, `${kept.join('\n')}${code.endsWith('\n') ? '\n' : ''}`, extension, kind.csstree, tree)) ? blank : []
}
