// Frozen: the id fingerprint of a Piolium finding's location, parseCodeRef (md-structure.js) as it read before a
// path with brackets (`app/(main)/[id]/page.ts`) was fixed, stamped as `_idBasis`. Every byte is in stored uuids:
// change nothing, share nothing; tests/finding-id-piolium.test.js pins it. The rest is read by the parts at the end.

function frozenCodeRef(raw) {
  let text = (raw || '').trim()
  let locationLink = ''
  // As `/\[([^\]]+)\]\(([^)]+)\)/u` matches, in linear time.
  const link = [...text.matchAll(/\[([^\]]+)(?:\](?:\(([^)]+)(\)|$))?|$)/gu)].find((m) => m[3])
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

// Key order is part of the id, as deriveFindingId keyed these before. `lineBullet` is a `**Line:**` value, the
// line where the reference has none.
export function frozenIdBasis({ severity, description, ref, lineBullet = '', id = '' }) {
  const read = frozenCodeRef(ref)
  const file = read.file || 'unknown'
  const line = read.line === '?' && lineBullet ? lineBullet : read.line
  const location = read.locationLink || (file === 'unknown' && id ? `piolium:${id}` : '')
  return location
    ? { severity, description, location }
    : { severity, description, file, line }
}

export function frozenCells(row) {
  return row.replace(/^\|/u, '').replace(/\|$/u, '').split('|').map((c) => c.trim())
}

export function frozenIdCell(s) {
  const v = (s || '').trim()
  const link = /^\[([^\]]+)\]\([^)]*\)$/u.exec(v)
  return (link ? link[1] : v).trim().replace(/^\[(.+)\]$/u, '$1').trim().toUpperCase()
}

export function frozenFences(text) {
  return [...text.matchAll(/(?<=^|\n) {0,3}(```|~~~)[^\n]*(?:\n(?! {0,3}\1)[^\n]*)*(?:\n[^\n]*)?/gu)].map((m) => [m.index, m.index + m[0].length])
}

export function frozenParagraph(label, body) {
  return `**${label}:** ${body}`
}
