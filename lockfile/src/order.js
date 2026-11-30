// Ruby and Rust compare strings by their bytes, which for UTF-8 is the order of their code points; JS compares
// UTF-16 code units, which past U+FFFF is not. Of well-formed strings, which the readers alone take, the code
// unit where two first differ is in the first code point that differs.
export function compareCodePoints(a, b) {
  const length = Math.min(a.length, b.length)
  for (let i = 0; i < length; i++) if (a[i] !== b[i]) return a.codePointAt(i) - b.codePointAt(i)
  return a.length - b.length
}
