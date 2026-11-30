// Piolium's tokens: severity words, id shapes, heading forms, field names. parse-piolium.js reads the structure.

import { isCommitHash, stripBrackets } from './md-structure.js'
import { isRepoSlug } from './meta.js'
import { SEVERITY_WORDS } from './severity.js'

// A tier from the first word of `s`, backticks and asterisks shed (`**CRITICAL** (raised after the PoC)`), or ''.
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

// The tier of a heading that is only a tier (`HIGH (2)`, `Medium-Risk Findings (3)`), over that tier's findings;
// "High memory usage in parser" is none.
export function severityGroupOf(heading) {
  return mapSeverity(/^(critical|high|medium|low|informational|informative|info)(?:[ -](?:severity|risk))?(?:[ -]findings?)?(?:\s*\(\d+\))?$/iu
    .exec((heading || '').trim())?.[1])
}

// A leading severity word on a free-form header (`HIGH: 3 findings`), for sections recognized by their content.
export function headerSeverity(header) {
  return mapSeverity(/^(critical|high|medium|low|informational|informative|info)\b/iu.exec((header || '').trim())?.[1])
}

// A variants heading (`#### Variants`, `### Variants (2)`), not a finding, wherever finding headings are read.
export function isVariantsHeading(heading) {
  return /^variants?\s*(?:\(\d+\))?\s*:?$/iu.test((heading || '').trim())
}

// A token as an upper-cased id and its slug: a final id (`C1-command-injection`) or a draft id (`p10-011`), whose
// closed set of phase letters keeps `UTF-8` or `SHA-256` from reading as one.
export function idFromToken(token) {
  const m = /^([CHML]-?\d{1,4}|(?:p|q|b|r|m|l|x|diff)\d{0,4}-\d{2,4})(?:-([A-Za-z0-9][\w-]*))?$/iu
    .exec(token || '')
  return m ? { id: m[1].toUpperCase(), slug: m[2] || '' } : null
}

// `command-injection` as `command injection`, the title an `<id>-<slug>` directory name carries.
export function slugTitle(slug) {
  return (slug || '').replaceAll('-', ' ')
}

// An id cell (`C1`, `[C1]`, `[p12-001](#p12-001)`) as the upper-case id.
export function idCell(s) {
  const v = (s || '').trim()
  const link = /^\[([^\]]+)\]\([^)]*\)$/u.exec(v)
  return stripBrackets(link ? link[1] : v).toUpperCase()
}

// A heading or item leading with a link, `[C1-command-injection](.../report.md): Title`, as
// `{ text: 'C1-command-injection Title', link }`.
export function leadingLink(value) {
  const m = /^\[([^\]]+)\]\(([^)]+)\)\s*[:\u2014\u2013-]*\s*(.*)$/u.exec(value)
  if (!m) return null
  return { text: m[3] ? `${m[1].trim()} ${m[3].trim()}` : m[1].trim(), link: m[2].trim() }
}

// `p10-011 - Title` or `C1: Title` as `{ id, slug, rest }`, the separator (or an en or em dash) shed; null when the
// first word is no id.
export function leadingId(text) {
  const space = text.search(/\s/u)
  const first = (space === -1 ? text : text.slice(0, space)).replace(/[:.,\u2014\u2013-]+$/u, '')
  const tok = idFromToken(first)
  if (!tok) return null
  const rest = (space === -1 ? '' : text.slice(space + 1)).replace(/^[:\u2014\u2013-]+\s*/u, '').trim()
  return { id: tok.id, slug: tok.slug, rest }
}

// A finding heading (`[C1] Title`, `[C1-slug](url)`, `C1-slug`, `p10-011 - Title`, `Title`) as its id, title and
// link, '' for what it lacks.
export function parseHeading(headingText) {
  const { text, link } = leadingLink(headingText) ?? { text: headingText, link: '' }
  const bracket = /^\[([^\]]+)\] *(.*)$/u.exec(text)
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

// `**Target**` and `**Commit audited**` from the preamble: the first code span or word of each, kept only as a
// repo slug and a commit hash.
export function preambleMeta(head) {
  const meta = {}
  // The value after the first line matching `re`, '' where none does.
  const value = (re) => {
    const rest = re.exec(head || '')?.[1]
    return rest === undefined ? '' : (/`([^`]+)`/u.exec(rest)?.[1] ?? rest.split(/\s+/u)[0] ?? '').trim()
  }
  const repo = value(/^\s*(?:[-*] +)?\*\*Target:?\*\*\s*(.*)$/imu)
  if (isRepoSlug(repo)) meta.repo = repo
  const commit = value(/^\s*(?:[-*] +)?\*\*Commit[^:*]*:?\*\*\s*(.*)$/imu)
  if (isCommitHash(commit)) meta.commitHash = commit
  return meta
}

// The labels a finding's code location goes by, most specific first; not `files` (attachments) or `code` (PoC).
export const CODE_REF_FIELDS = [
  'key code reference', 'key code', 'code reference', 'location',
  'affected file', 'file', 'path',
]
