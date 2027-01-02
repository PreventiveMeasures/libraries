// Ruby's order of strings, by their UTF-8 bytes.
export const byBytes = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))

// Gem::Version#canonical_segments: `-` is `.pre.`, and zeros before the first letters are left out.
function segments(version) {
  const parts = (String(version).replaceAll('-', '.pre.').match(/\d+|[A-Za-z]+/gu) ?? []).map((part) => (/^\d/u.test(part) ? Number(part) : part))
  const letters = parts.findIndex((part) => typeof part === 'string')
  const last = parts.findLastIndex((part, i) => i < letters && part !== 0)
  return parts.toSpliced(last + 1, letters - last - 1)
}
const rank = (segment) => (typeof segment === 'string' ? -1 : segment)

// Gem::Version's order, in which letters come before any number.
export function compareVersions(a, b) {
  const x = segments(a)
  const y = segments(b)
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const [one, other] = [x[i] ?? 0, y[i] ?? 0]
    if (one !== other) return rank(one) - rank(other) || byBytes(one, other)
  }
  return 0
}
export const maxVersion = (versions) => versions.reduce((most, version) => (compareVersions(version, most) > 0 ? version : most))
