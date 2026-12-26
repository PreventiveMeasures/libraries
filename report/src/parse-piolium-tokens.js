import { isCommitHash, stripBrackets } from './md-structure.js'
import { isRepoSlug } from './meta.js'
import { SEVERITY_WORDS } from './severity.js'

// Piolium's assembler grades critical to medium, but drafts can carry LOW or INFO, so the whole ladder is read.
export function mapSeverity(s) {
  const first = ((s || '').trim().split(/\s+/u)[0] || '').replaceAll(/[`*]+/gu, '')
  return SEVERITY_WORDS.get(first.toUpperCase()) ?? ''
}

// Keep the pre-alias fallback for the ID fingerprint, while displaying the
// newly recognized tier. Inputs are ordered from strongest to weakest source.
export function resolveSeverity(...tiers) {
  return {
    severity: tiers.find(Boolean) || 'medium',
    identitySeverity: tiers.find(tier => tier && tier !== 'informative') || 'medium',
  }
}

// The tier a final-report id carries (`C1`, `H-001`): an exact scheme, so `CVE-2024-1234` is not critical.
export function severityFromId(id) {
  const m = /^([CHML])-?\d+$/iu.exec((id || '').trim())
  if (!m) return ''
  return { C: 'critical', H: 'high', M: 'medium', L: 'low' }[m[1].toUpperCase()]
}

// Only a heading that is a tier alone; "High memory usage in parser" is none.
export function severityGroupOf(heading) {
  return mapSeverity(/^(critical|high|medium|low|informational|informative|info)(?:[ -](?:severity|risk))?(?:[ -]findings?)?(?:\s*\(\d+\))?$/iu
    .exec((heading || '').trim())?.[1])
}

export function headerSeverity(header) {
  return mapSeverity(/^(critical|high|medium|low|informational|informative|info)\b/iu.exec((header || '').trim())?.[1])
}

export function isVariantsHeading(heading) {
  return /^variants?\s*(?:\(\d+\))?\s*:?$/iu.test((heading || '').trim())
}

// A draft id's closed set of phase letters keeps `UTF-8` or `SHA-256` from reading as one.
export function idFromToken(token) {
  const m = /^([CHML]-?\d{1,4}|(?:p|q|b|r|m|l|x|diff)\d{0,4}-\d{2,4})(?:-([A-Za-z0-9][\w-]*))?$/iu
    .exec(token || '')
  return m ? { id: m[1].toUpperCase(), slug: m[2] || '' } : null
}

export function slugTitle(slug) {
  return (slug || '').replaceAll('-', ' ')
}

// Emphasis and backticks are markup, never an id's own.
export function idCell(s) {
  const v = (s || '').replaceAll(/[`*]+/gu, '').trim()
  const link = /^\[([^\]]+)\]\([^)]*\)$/u.exec(v)
  return stripBrackets(link ? link[1] : v).toUpperCase()
}

export function leadingLink(value) {
  const m = /^\[([^\]]+)\]\(([^)]+)\)(?:\s*[:\u2014\u2013-]+)?\s*(\S.*)?$/u.exec(value)
  if (!m) return null
  return { text: m[3] ? `${m[1].trim()} ${m[3].trim()}` : m[1].trim(), link: m[2].trim() }
}

export function leadingId(text) {
  const space = text.search(/\s/u)
  let end = space === -1 ? text.length : space
  while (end > 0 && ':.,\u2014\u2013-'.includes(text[end - 1])) end--
  const tok = idFromToken(text.slice(0, end))
  if (!tok) return null
  const rest = (space === -1 ? '' : text.slice(space + 1)).replace(/^[:\u2014\u2013-]+\s*/u, '').trim()
  return { id: tok.id, slug: tok.slug, rest }
}

export function parseHeading(headingText) {
  const { text, link } = leadingLink(headingText) ?? { text: headingText, link: '' }
  const bracket = /^\[([^\]]+)\](.*)$/u.exec(text)
  if (bracket) {
    const tok = idFromToken(bracket[1].trim())
    if (tok) return { id: tok.id, title: bracket[2].trim() || slugTitle(tok.slug) || tok.id, link }
    // Bracketed content of another scheme (`[SEC-001]`) still keys the seen-set.
    return { id: bracket[1].trim().toUpperCase(), title: bracket[2].trim(), link }
  }
  const lead = leadingId(text)
  if (lead) return { id: lead.id, title: lead.rest || slugTitle(lead.slug) || lead.id, link }
  return { id: '', title: text.trim(), link }
}

export function preambleMeta(head) {
  const meta = {}
  const value = (re) => {
    const rest = re.exec(head || '')?.[1]
    return rest === undefined ? '' : (/`([^`]+)`/u.exec(rest)?.[1] ?? rest.split(/\s+/u)[0] ?? '').trim()
  }
  const repo = value(/^[ \t]*(?:[-*] +)?\*\*Target:?\*\*\s*(.*)$/imu)
  if (isRepoSlug(repo)) meta.repo = repo
  const commit = value(/^[ \t]*(?:[-*] +)?\*\*Commit[^:*]*:?\*\*\s*(.*)$/imu)
  if (isCommitHash(commit)) meta.commitHash = commit
  return meta
}

// Most specific first. Not `files` (attachments) or `code` (PoC).
export const CODE_REF_FIELDS = [
  'key code reference', 'key code', 'code reference', 'location',
  'affected file', 'file', 'path',
]
