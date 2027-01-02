import { indentless } from './css.js'

const empty = ({ type, value }) => type === 'Line' && value.trim() === ''
// Each empty `//` in a stretch of a script between its tokens, as format() drops it: blanks left alone.
export const unempty = (text) => text.replaceAll(/(?<!\/)\/\/[^\S\n\r\u2028\u2029]*(?![^\n\r\u2028\u2029])/gu, '')

// A script's comments but the empty `//`, which format() drops.
export const keptComments = ({ comments: list }) => list.filter((comment) => !empty(comment))
// Each as written, a hashbang too, but for its indentation and the blanks ending it, which formatting trims.
export const comments = (tree) => [tree.program.hashbang ?? [], keptComments(tree)].flat()
  .map(({ type, value }) => `${type} ${indentless(value).replace(/(?<![\t ])[\t ]+$/u, '')}`)

export function blanksFrom(text, at) {
  let from = at
  while (from > 0 && (text[from - 1] === ' ' || text[from - 1] === '\t')) from--
  return from
}

const LINE_END = /[\n\r\u2028\u2029]/u

// Each empty `//` dropped, with its line where it is alone there: oxfmt keeps one, and a list or object holding it
// stays broken over lines.
export function emptyComments(text, { comments: list }) {
  return list.filter(empty).map(({ start, end }) => {
    const from = blanksFrom(text, start)
    const alone = from === 0 || LINE_END.test(text[from - 1])
    const ending = alone ? /^(?:\r\n|[\n\r\u2028\u2029])?/u.exec(text.slice(end, end + 2))[0] : ''
    return [from, end + ending.length, '']
  })
}
