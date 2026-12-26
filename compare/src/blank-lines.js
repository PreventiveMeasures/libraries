import { LITERAL, SCRIPTS, attempt, checkedKind, parsed, sameCode, visit } from './pretty.js'
import { lines } from './whitespace.js'

// `[start, end]` in order, none within another: of a template, value or type, its text alone, as what it substitutes
// is code.
function holding(code, csstree, tree) {
  const found = []
  if (tree) {
    visit(tree.program, (node) => {
      if (node.type === 'TemplateElement' || node.type === 'JSXText' || (node.type === 'Literal' && typeof node.value === 'string')) found.push([node.start, node.end])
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
