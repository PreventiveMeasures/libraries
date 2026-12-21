import assert from 'node:assert/strict'

import { isGhsa, isRepo, isStrings, matches, show } from '../args.js'
import { readRecord, writeRecord } from '../cache.js'
import { pool } from '../pool.js'
import { intersects, satisfies, valid, validRange } from '../semver.js'

export const order = (a, b) => (a > b) - (a < b)
// An id as OSV and ruby-advisory-db write one.
export const isId = matches(/^(?=.{1,128}$)[A-Z][\dA-Z]*(?:-[\dA-Za-z]+)+$/u)
export const isCve = matches(/^CVE-\d{4}-\d{4,}$/u)
export const isUrl = (text) => /^https?:$/u.test(URL.parse(text)?.protocol)

export function advisoryUrl(ghsa, repo) {
  assert.ok(isGhsa(ghsa) && (repo === undefined || isRepo(repo)), `advisories: no GitHub advisory page for ${show(ghsa)} on ${show(repo)}`)
  return repo === undefined ? `https://github.com/advisories/${ghsa}` : `https://github.com/${repo}/security/advisories/${ghsa}`
}

// As `npm audit` matches: a prerelease is in a range around it.
const SEMVER = { includePrerelease: true, loose: true }

export const inRange = (version, range) => satisfies(version, range, SEMVER)

// A version semver can't read may be in any range.
export const mayBeInRange = (version, range) => valid(version) === null || inRange(version, range)

export const overlap = (a, b) => validRange(a, SEMVER) !== null && intersects(a, b, SEMVER)

// One set with no upper bound, as `>= 0` and `*` are.
const HIGHEST = `${Number.MAX_SAFE_INTEGER}.${Number.MAX_SAFE_INTEGER}.${Number.MAX_SAFE_INTEGER}`
export const isOpenAbove = (range) => !range.includes('|') && inRange(HIGHEST, range)

// A range or version semver can't read covers every version: a missed
// advisory is worse than a spare one.
export const covered = (asked, range, covers = mayBeInRange) => (validRange(range, SEMVER) === null ? [...asked] : asked.filter((version) => covers(version, range)))

// The same by an ecosystem's own readRange, undefined for a range it can't
// read, each version tested as `of` reads it.
export const coveredBy = (readRange, of = (version) => version) => (asked, range) => {
  const test = readRange(range)
  return test === undefined ? [...asked] : asked.filter((version) => test(of(version)))
}

// GitHub's `>= 1.0.0, < 1.2.6` is npm's without the commas.
export const npmRange = (range) => range.replaceAll(',', ' ')

export const isText = (value) => typeof value === 'string' && value.isWellFormed()

export function detailsOf(text, id) {
  if (text == null || text === '') return {}
  assert.ok(isText(text), `advisories: malformed details in ${id}`)
  return { details: text }
}

// MAL- records, CWE-506 (how GitHub files malware), or "malware" in the
// title (@solana/web3.js's GHSA-jcxm-7wvp-g6p5 has only CWE-200).
export const isMalware = ({ id, aliases, cwe, title }) => [id, ...aliases].some((each) => each.startsWith('MAL-')) || cwe.includes('CWE-506') || /\bmalware\b/iu.test(title ?? '')

export const SEVERITIES = ['critical', 'high', 'moderate', 'low', 'info']
// CVSS 4.0's `U` is a word: `U:Amber`.
export const isCvssVector = matches(/^CVSS:[34]\.\d(?:\/[A-Z]{1,4}:(?:[A-Z]{1,2}|[A-Z][a-z]{2,4}))+$/u)
const isCwe = matches(/^CWE-\d{1,6}$/u)

// The worst of some severities, undefined for none.
export const worst = (severities) => SEVERITIES.find((word) => severities.includes(word))

// The CVSS score and vector of each row a row has absorbed, its own first, kept on it until advisories() answers:
// a row absorbed in a later pass, a repository's after OSV's, is weighed against them all.
export const CVSS_TAKEN = Symbol('CVSS taken')
const cvssPair = ({ cvss, cvssVector }) => ({ cvss, cvssVector })

// Of the CVSS scores and vectors of a row and those it absorbed, its own first, the pair one of them gives, else the
// one of the two one gives. A score beside a vector no source gave it with may be of another vector, so where any
// two give different ones, the row's own stand.
function cvssOf(pairs) {
  if (['cvss', 'cvssVector'].some((key) => new Set(pairs.map((each) => each[key]).filter((value) => value !== undefined)).size > 1)) return pairs[0]
  return pairs.find((each) => each.cvss !== undefined && each.cvssVector !== undefined) ?? pairs.find((each) => each.cvss !== undefined || each.cvssVector !== undefined) ?? pairs[0]
}

// A row that took every version other rows of its advisory report takes the worst severity, every CWE id, and a
// CVSS score and vector as cvssOf does.
function absorb(row, others) {
  const severity = worst([row.severity, ...others.map((other) => other.severity)])
  const taken = [...(row[CVSS_TAKEN] ?? [cvssPair(row)]), ...others.map(cvssPair)]
  const { cvss, cvssVector } = cvssOf(taken)
  const joined = { ...row, ...(severity && { severity }), cwe: [...new Set([row, ...others].flatMap((each) => each.cwe))], [CVSS_TAKEN]: taken }
  delete joined.cvss
  delete joined.cvssVector
  return { ...joined, ...(cvss !== undefined && { cvss }), ...(cvssVector !== undefined && { cvssVector }) }
}

// Each row with those of `absorbed` that report its id, GHSA or an alias for a version it reports.
export const absorbInto = (rows, absorbed) => rows.map((row) => {
  const others = absorbed.filter((other) => other.name === row.name && [row.id, row.ghsa, ...row.aliases].includes(other.id) && other.versions.some((version) => row.versions.includes(version)))
  return others.length > 0 ? absorb(row, others) : row
})

// What a vector says is impacted: 'availability' alone, 'other' (confidentiality or integrity, of the system or,
// in 4.0, a subsequent one), or 'none'; undefined for one without each impact metric once.
const IMPACTS = { 3: [['C', 'I'], ['A']], 4: [['VC', 'VI', 'SC', 'SI'], ['VA', 'SA']] }
function impactOf(vector) {
  if (!isCvssVector(vector)) return undefined
  const [version, ...parts] = vector.split('/')
  const pairs = parts.map((part) => part.split(':'))
  const given = new Map(pairs)
  const [other, availability] = IMPACTS[version[5]]
  if (given.size !== pairs.length || ![...other, ...availability].every((key) => given.has(key))) return undefined
  if (other.some((key) => given.get(key) !== 'N')) return 'other'
  return availability.some((key) => given.get(key) !== 'N') ? 'availability' : 'none'
}

const cwes = (...numbers) => new Set(numbers.map((number) => `CWE-${number}`))
// Of exhausting a resource or of a clean abort (an uncaught exception, an assertion, a division by zero), whose only
// consequence is a denial of service. Not a NULL dereference (CWE-476): a TypeError in JavaScript, but a segfault in
// native code, which may be more.
const DOS_CWES = cwes(400, 1333, 770, 674, 835, 834, 407, 405, 406, 409, 776, 789, 1050, 730, 410, 401, 772, 775, 920, 1325, 606, 833, 1088, 248, 617, 369)
// Of another impact: those GitHub's reviewed advisories with a vector score as of confidentiality or integrity 95% of
// the time or more (of 20 or more), then prototype pollution, which GitHub often scores availability-only, and memory
// corruption, where a crash may be the least of it.
const OTHER_CWES = cwes(
  79, 22, 200, 94, 918, 863, 89, 78, 862, 352, 502, 284, 287, 639, 77, 74, 601, 434, 306, 285, 269, 347, 59, 116, 693, 73, 295, 915, 346, 532,
  184, 367, 613, 668, 88, 436, 1336, 522, 209, 290, 732, 80, 829, 311, 93, 203, 23, 208, 276, 95, 384, 201, 1188, 312, 913, 288, 61, 330, 266, 426,
  470, 204, 552, 943, 441, 524, 319, 1236, 942, 354, 113, 212, 294, 798, 640, 427, 331, 29, 326, 150, 117, 807, 706, 1021, 15, 377, 350, 338, 521,
  280, 494, 359, 183, 36,
  1321, 119, 120, 121, 122, 415, 416, 787, 824, 843, 908,
)

// A title naming an impact other than availability, which no vector outweighs: GitHub scores prototype pollution
// C:N/I:N where a crash is all that was shown. Each a phrase naming the impact, not a word that may only name the
// means (a spoofed source, a header injection, a memory leak, an XML entity expansion GitHub's titles call XXE) or
// the package (express-xss-sanitizer, steal).
const OTHER_IMPACT = new RegExp([
  String.raw`pollut`, String.raw`\b(?:code|command|remote|script) execution`, String.raw`\bexecut\w* (?:of )?arbitrary`, String.raw`(?<![\w-])rce(?![\w-])`,
  String.raw`\b(?:sandbox|container|jail|chroot|vm|guest) (?:escape|breakout)`,
  String.raw`\b(?:sql|nosql|command|shell|code|template|ldap|xpath|html|script|javascript|smtp|e?mail|log|argument|expression|ognl|xml|css|formula|csv|prompt|content|dll) injection`,
  String.raw`\b(?:path|directory|dir) traversal`, String.raw`\bdisclos`, String.raw`\bmemory (?:disclosure|exposure)`,
  String.raw`\b(?:information|info|sensitive|data|credentials?|secrets?|tokens?|passwords?|keys?) (?:exposure|leak)`,
  String.raw`\b(?:heap[\s-]|stack[\s-]based |heap[\s-]based )?buffer (?:overflow|overrun)`, String.raw`\bout[\s-]of[\s-]bounds write`,
  String.raw`\b(?:memory|data|heap|database|message|file|cache) corruption`, String.raw`use[\s-]after[\s-]free`, String.raw`double[\s-]free`, String.raw`\bdata races?\b`, String.raw`\bunsound`,
  String.raw`\bescalat`, String.raw`\btakeover`, String.raw`\bimpersonat`, String.raw`\bhijack`, String.raw`\bspoofing\b`, String.raw`\bsmuggl`,
  String.raw`(?<![\w-])(?:xss|ssrf|csrf)(?![\w-])`, String.raw`cross[\s-]site`, String.raw`request forgery`, String.raw`(?<!expansion\W{0,3})(?<![\w-])xxe(?![\w-])`,
  String.raw`\bopen redirect`, String.raw`\b(?:unsafe|insecure|untrusted) deserializ`,
  String.raw`\barbitrary (?:code|commands?|files?|scripts?|javascript|html|sql|objects?|methods?|class|modules?|redirects?|urls?|reads?|writes?)`,
  String.raw`\bfile (?:read|write|overwrite|deletion|disclosure)`, String.raw`\b(?:authentication|authori[sz]ation|access control|permissions?) (?:bypass|check)`,
  String.raw`\b(?:missing|improper|incorrect|broken|insufficient) (?:authentication|authori[sz]ation|access control|permissions?)`,
  String.raw`\btiming attack`, String.raw`\bside[\s-]channel`, String.raw`\bprivacy`, String.raw`\bbreach`,
  String.raw`\bfunds?\b`, String.raw`\bstolen\b`, String.raw`\btheft\b`, String.raw`\bloss of (?:funds|assets|tokens)`,
  String.raw`\bsteal(?:s|ing)? (?:funds|tokens|assets|credentials|cookies|sessions?|secrets?)\b`,
  String.raw`\bdrain(?:s|ed|ing)? (?:the |all )?(?:funds|tokens|assets|balances?|wallets?|vaults?|pools?|contracts?)\b`,
].join('|'), 'iu')

// What may make a crash or an exhaustion more than a denial of service: a memory fault, which in native code may be
// exploitable, by its CWE or its title; a contract or chain, where what is exhausted may hold funds for good; a limit
// on attempts at authentication, which keeps out brute force as much as it keeps up a service (OpenClaw's "hook auth
// rate limiter bypass" doubled the guesses allowed); an injected pattern, which changes what a regex matches as well as
// how long it takes (OpenClaw's Feishu mentions removed what they shouldn't); or wrong values ("Incorrect DER
// Encoding of Numbers Leading to Denial of Service and Incorrect Value Representation"). Never true, nor false.
const DOUBT_CWES = cwes(125, 126, 127, 129, 131, 190, 191, 193, 476, 690, 307)
const DOUBT = new RegExp([
  String.raw`segfault|segmentation fault|\bsig(?:segv|bus)\b|access violation|out[\s-]of[\s-]bounds|\b(?:over|under)[\s-]?read`,
  String.raw`\bheap[\s-](?:buffer|overflow|corruption|over|under)|\bheap-based|null[\s-]pointer|nullptr|null[\s-]dereference|uninitiali[sz]ed`,
  String.raw`\binteger (?:overflow|underflow)|type confusion|memory safety`,
  String.raw`\bcontracts?\b|\bsolidity\b|\berc-?\d{2,5}\b|\bgas\b|\bon[\s-]chain\b|\bconsensus\b|\breentran`,
  String.raw`brute[\s-]?forc|\b(?:auth\w*|log[\s-]?in|sign[\s-]?in|passwords?|credentials?) (?:rate[\s-]?limit|throttl)`,
  String.raw`\b(?:regexp?|regular expression) injection|\b(?:incorrect|wrong) (?:values?|results?|outputs?)\b`,
].join('|'), 'iu')

// A sentence of an advisory's text, where it has one, naming an impact on data, unless it denies it ("no data
// exposure"): http-proxy-agent's "denial of service and uninitialized memory leak", Python-Markdown's "can lead to
// Information Disclosure", prototype pollution, even as only the way in, a chain's "51% attack" (ckb), a memory fault
// (images' "Segmentation fault"), or a CWE of another impact (node-tar's "secondary parser-differential (CWE-436)").
// Or brute force, unless as what a protection keeps out: Password Pusher's rate limiter bypass "also allows attackers
// to more easily execute brute force attacks", but jose's PBES2 count is there "to make password brute-force ... more
// expensive". Its text is in doubt, never false.
const TEXT_DOUBT = /uninitiali[sz]ed memory|memory (?:disclosure|exposure|corruption)|(?:information|data) (?:disclosure|exposure|leak)|\bpollut|\b51% attack|segmentation fault|segfault|\bsigsegv\b|use[\s-]after[\s-]free|double[\s-]free/iu
const BRUTE_FORCE = /brute[\s-]?forc/iu
const GUARDED = /protect|defen[cs]e|prevent|mitigat|expensive|harder|slow/iu
const DENIED = /\b(?:no|not|nor|without|never|neither|cannot|can't|doesn't|does not|isn't|is not|unlike|rather than|different|distinct|separate|unrelated)\b/iu
// Its sentences, a line wrapped in a paragraph not ending one: "No key material,\nplaintext, or memory corruption
// occurs." (nostr) denies all three. A paragraph, a list item, a heading or a table row ends one.
const sentences = (text) => text.replace(/```[\s\S]*?```/gu, ' ').split(/\n\s*\n|\n(?=\s*(?:[-*+]\s|\d+[.)]\s|#|\|))|(?<=[.!?])\s+/u).map((sentence) => sentence.replace(/\s+/gu, ' '))
const namesOther = (sentence) => (sentence.match(/\bCWE-\d+/gu) ?? []).some((id) => OTHER_CWES.has(id))
const doubts = (sentence) => TEXT_DOUBT.test(sentence) || namesOther(sentence) || (BRUTE_FORCE.test(sentence) && !GUARDED.test(sentence))
const doubtedBy = (details) => sentences(details).some((sentence) => doubts(sentence) && !DENIED.test(sentence))

// A title saying it is a denial of service. Not "Uncontrolled Resource Consumption", CWE-400's name, which says no
// more than that CWE does: prototype pollution filed under it bears it too (@firebase/util, rdf-graph-array). Nor is
// that title, on an npm advisory of CWE-400 alone, anything to go by at all: GitHub scored prototype pollution so
// filed availability-only too (json-bigint, fastify-multipart), so there it is in doubt.
const CWE_400_NAME = /^uncontrolled resource consumption\b/iu
const DOS_TITLE = /denial[\s-]+of[\s-]+service|\b(?:re)?dos\b|\bexhaust|out[\s-]of[\s-]memory|\b(?:zip|decompression) bomb|billion laughs|infinite loop|uncontrolled (?:recursion|memory)|(?:regular expression|regexp?) complexity|catastrophic backtracking|quadratic|exponential|\bunbounded\b|\bcpu\b|event[\s-]loop|deadlock/iu

// Whether an advisory's only impact is a denial of service.
//
// False where its vector, a RustSec category or its title names another impact, or where only a CWE does and nothing
// says otherwise. True where RustSec files it under `denial-of-service` alone, or where two of a vector of
// availability alone, a CWE of a denial of service and a title saying so agree, as npm's registry has no CVSS 4.0
// vector to agree with; but not for what is in doubt, by its text too where it has one, nor in Solidity (soldeer),
// nor for an npm advisory known by CWE-400 and its name alone. Else undefined: where a CWE of another impact meets any
// of the three (as CWE-502 does on React Server Components' denials of service), or one of them stands alone. A title
// alone never makes it one.
export function dosOnly({ ecosystem, cvssVector, cwe = [], title = '', details = '', categories = [] }) {
  const impact = impactOf(cvssVector)
  if (impact === 'other' || categories.some((category) => category !== 'denial-of-service') || OTHER_IMPACT.test(title)) return false
  const told = [impact === 'availability', cwe.some((id) => DOS_CWES.has(id)), DOS_TITLE.test(title)].filter(Boolean).length
  if (cwe.some((id) => OTHER_CWES.has(id))) return told > 0 ? undefined : false
  if (ecosystem === 'soldeer' || cwe.some((id) => DOUBT_CWES.has(id)) || DOUBT.test(title)) return undefined
  if (ecosystem === 'npm' && CWE_400_NAME.test(title) && cwe.length === 1 && cwe[0] === 'CWE-400') return undefined
  if (doubtedBy(details)) return undefined
  return categories.length > 0 || told >= 2 ? true : undefined
}

// Each field only in its documented shape: GitHub's `medium` is `moderate`,
// and npm's unscored 0 no score.
export function metrics({ severity, score, vector, cwe }) {
  const word = typeof severity === 'string' ? severity.toLowerCase().replace(/^medium$/u, 'moderate') : undefined
  return {
    ...(SEVERITIES.includes(word) && { severity: word }),
    ...(typeof score === 'number' && score > 0 && score <= 10 && { cvss: score }),
    ...(isCvssVector(vector) && { cvssVector: vector }),
    cwe: isStrings(cwe) ? cwe.filter(isCwe) : [],
  }
}

// Only public ones are kept: one not public is asked again each time, so one made public is asked of OSV at once.
export async function publicOnly(asked, cache, { dir, atOnce, serves, key = (name) => name }) {
  const names = [...asked.keys()]
  const kept = await pool(names, atOnce, (name) => readRecord(dir, key(name), cache))
  const serving = new Set(names.filter((name, i) => kept[i]?.public === true))
  const missing = names.filter((name) => !serving.has(name))
  const found = await pool(missing, atOnce, serves)
  const added = missing.filter((name, i) => found[i])
  await pool(added, atOnce, (name) => writeRecord(dir, key(name), { public: true }, cache))
  for (const name of added) serving.add(name)
  return new Map([...asked].filter(([name]) => serving.has(name)))
}
