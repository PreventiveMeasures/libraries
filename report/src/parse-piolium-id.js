// Frozen: the id fingerprint of a Piolium finding's location, parseCodeRef (md-structure.js) as it read before a
// path with brackets (`app/(main)/[id]/page.ts`) was fixed, stamped as `_idBasis`. Every byte is in stored uuids:
// change nothing, share nothing; tests/finding-id-piolium.test.js pins it. Severity and description are read live,
// but with the frozen parts below, in place of what now reads an escaped pipe, an emphasized id and a fence.

// The first match of `/\[([^\]]+)\]\(([^)]+)\)/u`, which read the rest again from every bracket of a link not closed.
function frozenLink(text) {
  return [...text.matchAll(/\[([^\]]+)(?:\](?:\(([^)]+)(\)|$))?|$)/gu)].find((m) => m[3])
}

function frozenCodeRef(raw) {
  let text = (raw || '').trim()
  let locationLink = ''
  const link = frozenLink(text)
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
  const label = (link ? link[1] : v).trim()
  const bracket = /^\[(.+)\]$/u.exec(label)
  return (bracket ? bracket[1].trim() : label).toUpperCase()
}

export function frozenFencedLines(text) {
  let fence = ''
  return text.split('\n').map((line) => {
    const m = /^ {0,3}(```|~~~)/u.exec(line)
    const delimiter = m !== null && (!fence || m[1] === fence)
    if (delimiter) fence = fence ? '' : m[1]
    return delimiter || fence !== ''
  })
}

export function frozenParagraph(label, body) {
  return `**${label}:** ${body}`
}
