// Ruby's order of strings, by their UTF-8 bytes.
export const byBytes = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))

// Gem::Version's numbers and letters of a version, `-` being `.pre.`, less the zeros before its first letters.
function segments(version) {
  const parts = (String(version).replaceAll('-', '.pre.').match(/\d+|[A-Za-z]+/gu) ?? []).map((part) => (/^\d/u.test(part) ? Number(part) : part))
  const letters = parts.findIndex((part) => typeof part === 'string')
  let end = letters
  while (end > 0 && parts[end - 1] === 0) end--
  return letters === -1 ? parts : [...parts.slice(0, end), ...parts.slice(letters)]
}

// Gem::Version's order: letters, as of a prerelease, come before any number. Of versions that have none it is
// Pod::Version's too.
export function compareVersions(a, b) {
  const x = segments(a)
  const y = segments(b)
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const one = x[i] ?? 0
    const other = y[i] ?? 0
    if (one === other) continue
    if (typeof one !== typeof other) return typeof one === 'string' ? -1 : 1
    return typeof one === 'string' ? byBytes(one, other) : one - other
  }
  return 0
}
export const maxVersion = (versions) => versions.reduce((most, version) => (compareVersions(version, most) > 0 ? version : most))
