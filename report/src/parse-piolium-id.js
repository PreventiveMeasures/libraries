// Frozen: the id fingerprint of a Piolium finding's location, parseCodeRef (md-structure.js) as it read before a
// path with brackets (`app/(main)/[id]/page.ts`) was fixed, stamped as `_idBasis`. Every byte is in stored uuids:
// change nothing, share nothing; tests/finding-id-piolium.test.js pins it. Severity and description come in live.

// parseCodeRef as of the last commit before the link reading was fixed, with its own copies of the expressions,
// so nothing can drift underneath it.
function frozenCodeRef(raw) {
  let text = (raw || '').trim()
  let locationLink = ''
  const link = /\[([^\]]+)\]\(([^)]+)\)/u.exec(text)
  if (link) {
    text = link[1].trim()
    locationLink = link[2].trim()
  }
  let line = ''
  const anchor = /#L(\d+)/u.exec(locationLink)
  if (anchor) line = anchor[1]
  const spans = [...text.matchAll(/`([^`]+)`/gu)].map((m) => m[1].trim())
  const pathish = spans.find((s) => !s.includes('(') && (s.includes('/') || /\.\w/u.test(s)))
  let file = pathish ?? (text.replaceAll('`', '').trim().split(/[\s,]+/u).find(Boolean) || '')
  const frag = /^(.*?)#L(\d+)(?:-L?\d+)?$/u.exec(file)
  if (frag) {
    file = frag[1]
    if (!line) line = frag[2]
  }
  const colon = /^(.+):(\d+(?:-\d+)?)$/u.exec(file)
  if (colon) {
    if (!line) line = colon[2]
    return { file: colon[1], line, locationLink }
  }
  return { file, line: line || '?', locationLink }
}

// The object deriveFindingId hashes, keys in this order, which is part of the id: the link, or `piolium:<id>` for
// an unlocated finding, else file and line, as deriveFindingId keyed these before. `lineBullet` is a `**Line:**`
// value, the line where the reference has none.
export function frozenIdBasis({ severity, description, ref, lineBullet = '', id = '' }) {
  const read = frozenCodeRef(ref)
  const file = read.file || 'unknown'
  const line = read.line === '?' && lineBullet ? lineBullet : read.line
  const location = read.locationLink || (file === 'unknown' && id ? `piolium:${id}` : '')
  return location
    ? { severity, description, location }
    : { severity, description, file, line }
}
