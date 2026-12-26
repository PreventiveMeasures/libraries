// Frozen: the id fingerprint of a Claude Security finding, a second parse of its block (the title, `## Details`,
// `## Location`, `## Impact`, `## Reproduction steps`, the severity) that parse-md.js stamps as `_idBasis`. Every
// byte is in stored uuids: change nothing, share nothing with parse-md.js; tests/finding-id-md.test.js pins it.

const VALID_SEVERITIES = new Set(['critical', 'high', 'medium', 'low', 'high_bug', 'bug', 'informational'])

// Key order is part of the id: the location, else file and line, as deriveFindingId keys a finding with no basis.
export function frozenIdBasis(block) {
  const basis = frozenParse(block)
  if (!basis) return null
  const { severity, description, location, file, line } = basis
  return location
    ? { severity, description, location }
    : { severity, description, file, line }
}

// `## Evidence` is outside the subset: a finding cited only there keys by 'unknown' and '?', and findings alike in
// all the rest share an id. That is the rule: an id that leaves data out is recoverable, one that moves is not.
function frozenParse(block) {
  const newlineIdx = block.indexOf('\n')
  const title = (newlineIdx === -1 ? block : block.slice(0, newlineIdx)).trim()
  if (!title) return null
  const body = newlineIdx === -1 ? '' : block.slice(newlineIdx + 1)

  const { sectionsText, metaText } = splitBody(body)
  const sections = parseSections(sectionsText)
  const meta = parseMeta(metaText)
  const { file, line, locationLink } = parseLocation(sections.location || '')

  const sevRaw = (meta.severity || '').toLowerCase()
  const severity = VALID_SEVERITIES.has(sevRaw) ? sevRaw : 'medium'

  return {
    severity,
    description: buildDescription(title, sections),
    location: locationLink,
    file: file || 'unknown',
    line,
  }
}

function splitBody(body) {
  const dashRe = /^---\s*$/mu
  const dashMatch = dashRe.exec(body)
  if (!dashMatch) return { sectionsText: body, metaText: '' }
  const sectionsText = body.slice(0, dashMatch.index).trim()
  const rest = body.slice(dashMatch.index + dashMatch[0].length).replace(/^\n/u, '')
  const next = dashRe.exec(rest)
  const metaText = next ? rest.slice(0, next.index) : rest
  return { sectionsText, metaText }
}

function parseSections(sectionsText) {
  const sections = {}
  const parts = sectionsText.split(/^## /mu)
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i]
    const nl = part.indexOf('\n')
    const header = (nl === -1 ? part : part.slice(0, nl)).trim().toLowerCase()
    const content = (nl === -1 ? '' : part.slice(nl + 1)).trim()
    if (header) sections[header] = content
  }
  return sections
}

// The matches of `/\*\*([^:]+):\*\*\s*(.+)/gu`, which read on to the next colon from every `**` before it.
function parseMeta(metaText) {
  const meta = {}
  for (const m of metaText.matchAll(/\*\*([^:]+)(?::(?:\*\*\s*(.+))?|$)/gu)) {
    if (m[2] !== undefined) meta[m[1].trim().toLowerCase()] = m[2].trim()
  }
  return meta
}

// The first match of `/\[([^\]]+)\]\(([^)]+)\)/u`, which read the rest again from every bracket of a link not closed.
function frozenLink(text) {
  return [...text.matchAll(/\[([^\]]+)(?:\](?:\(([^)]+)(\)|$))?|$)/gu)].find((m) => m[3])
}

function parseLocation(loc) {
  let file = '', line = '?', locationLink = ''
  const linkMatch = frozenLink(loc)
  if (linkMatch) {
    file = linkMatch[1].trim()
    locationLink = linkMatch[2]
    const lineFromUrl = linkMatch[2].match(/#L(\d+)/u)
    if (lineFromUrl) line = lineFromUrl[1]
  } else {
    file = loc.trim()
    locationLink = loc.trim()
  }
  const colonMatch = file.match(/^(.+):(\d+)$/u)
  if (colonMatch) {
    file = colonMatch[1]
    if (line === '?') line = colonMatch[2]
  }
  return { file, line, locationLink }
}

function buildDescription(title, sections) {
  const bodyParts = [title]
  if (sections.details) bodyParts.push(sections.details)
  if (sections.impact) bodyParts.push(`Impact: ${sections.impact}`)
  if (sections['reproduction steps']) bodyParts.push(`Reproduction: ${sections['reproduction steps']}`)
  return stripBold(bodyParts.join('\n\n'))
}

function stripBold(text) { return text.replaceAll('**', '') }
