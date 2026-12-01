// Input is cut short, as a line may be a megabyte, and the controls, line separators and bidi controls JSON
// leaves raw are escaped, so input cannot act on a terminal or reorder what is shown.

const UNSHOWN = /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu

// Cut between characters.
export const cut = (text, max) => (text.length > max ? text.slice(0, text.codePointAt(max - 1) > 0xFFFF ? max - 1 : max) : text)

export const hex = (char) => `U+${char.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`

export const quoted = (text) => JSON.stringify(text).replaceAll(UNSHOWN, (char) => `\\u${char.codePointAt(0).toString(16).padStart(4, '0')}`)

export const EXCERPT = 64

export function excerpt(text) {
  const short = cut(text, EXCERPT)
  return short === text ? quoted(text) : `${quoted(short)}...`
}

export class LineError extends Error {
  constructor(detail, line) {
    super(line === undefined ? detail : `${detail} at line ${line + 1}`)
    this.name = new.target.name
    this.line = line
  }
}
