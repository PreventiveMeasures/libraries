import { indentless } from './css.js'
import { LINE_END } from './form.js'

export const empty = ({ type, value }) => type === 'Line' && value.trim() === ''
// Each empty `//` in a stretch of a script between its tokens, as format() drops it: blanks left alone.
export const unempty = (text) => text.replaceAll(/(?<!\/)\/\/[^\S\n\r\u2028\u2029]*(?![^\n\r\u2028\u2029])/gu, '')

// A comment as written, but for its indentation and the blanks ending it, which formatting trims; an empty `//`,
// which format() drops, none. A hashbang is one too.
export const comments = ({ comments: list, program: { hashbang } }) => (hashbang ? [hashbang, ...list] : list).filter((comment) => !empty(comment)).map(({ type, value }) => `${type} ${indentless(value).replace(/(?<![\t ])[\t ]+$/u, '')}`)

export function blanksFrom(text, at) {
  let from = at
  while (from > 0 && (text[from - 1] === ' ' || text[from - 1] === '\t')) from--
  return from
}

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
