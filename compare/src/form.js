// What a formatter may respell in a script, which pretty.js's check sets aside and renames.js pairs files by.

export const NUMBER = /(?<![\p{L}\p{N}_$])(?:0[box][\d_a-f]+n?|\d[\d_]*(?:\.[\d_]*)?(?:e[+-]?\d+)?n?)|(?<![\p{N}.])\.\d[\d_]*(?:e[+-]?\d+)?/giu

export const LINE_END = /[\n\r\u2028\u2029]/u

// A number but for the zeros ending its fraction, one digit kept after the point.
export const unpadded = (number) => number.replace(/(\.\d)(\d+)(?![\d_])/u, (_, kept, rest) => kept + rest.replace(/(?<!0)0+$/u, ''))

// A number as the formatter spells it (`.50E+3` as `0.5e3`), but for what JSON may read as another
// type: a point keeps a digit after it, a whole number its zero exponent (`1.0`, `1e0`).
export function numberSpelling(text) {
  const number = text.toLowerCase()
  const parts = /^0[box]|n$/u.test(number) ? null : /^([^e]*)(?:e([+-]?)0*(\d+))?$/u.exec(number)
  if (!parts) return number
  const [, mantissa = '', sign = '', exponent = ''] = parts
  const fraction = unpadded(mantissa.startsWith('.') ? `0${mantissa}` : mantissa).replace(/\.$/u, '')
  const zero = /^0+$/u.test(exponent)
  return exponent === '' || (zero && fraction.includes('.')) ? fraction : `${fraction}e${sign === '-' && !zero ? '-' : ''}${exponent}`
}

// A text but for each comma before a closing bracket, blanks and comments between them passed over. Where there are
// comments, it is read from its end, or one would be read again for each comma before or in it: `ends` marks where such
// a bracket comes next, `line` is the next line break, and `close` where a block comment opened here closes.
function withoutLastCommas(text) {
  if (!/,\s*\/[/*]/u.test(text)) return text.replaceAll(/,(?=\s*[\])}>])/gu, '')
  const ends = new Uint8Array(text.length + 1), parts = []
  let close = text.length, line = text.length, to = text.length
  for (let i = text.length - 1; i >= 0; i--) {
    const next = text[i + 1], unit = text[i]
    if (text[i + 2] === '*' && text[i + 3] === '/') close = i + 4
    switch (unit) {
      case ')': case ']': case '}': case '>': ends[i] = 1; break
      case '/':
        if (next === '/' || next === '*') ends[i] = ends[next === '/' ? line : close]
        break
      case ',':
        if (ends[i + 1] === 0) break
        parts.push(text.slice(i + 1, to))
        to = i
        break
      default:
        if (!/\s/u.test(unit)) break
        if (LINE_END.test(unit)) line = i
        ends[i] = ends[i + 1]
    }
  }
  return text.slice(0, to) + parts.toReversed().join('')
}

// A script's `1e0` is its `1`.
const scriptNumber = (text) => numberSpelling(text).replace(/^(\d[\d_]*)e0$/u, '$1')

// A script's text but for what the formatter may respell, its syntax tree compared after: blanks, parentheses,
// semicolons, quotes, numbers, a comma before a closing bracket past comments, and an escape a quote may lose (`"a\\\"b"` as `'a\\"b'`).
export const scriptForm = (text) => withoutLastCommas(text.replaceAll(NUMBER, scriptNumber))
  .replaceAll(/(?<!\\)\\+(?=["'])/gu, (run) => run.slice(run.length % 2)).replaceAll(/[\s();]/gu, '').replaceAll("'", '"')
