// Whether an advisory's only impact is a denial of service, as `dosOnly` tells it: the signals it weighs, and what
// puts it in doubt.
import { isMalware } from './common.js'
import { metricsOf } from './cvss.js'

// What a vector says is impacted: 'availability' alone, or 'other' (confidentiality or integrity, of the system or,
// in 4.0, a subsequent one); undefined for none, or for one without each impact metric once.
const IMPACTS = { 3: [['C', 'I'], ['A']], 4: [['VC', 'VI', 'SC', 'SI'], ['VA', 'SA']] }
function impactOf(vector) {
  const given = metricsOf(vector, /^CVSS:[34]\./u)
  if (given === undefined) return undefined
  const [other, availability] = IMPACTS[vector[5]]
  if (![...other, ...availability].every((key) => given.has(key))) return undefined
  if (other.some((key) => given.get(key) !== 'N')) return 'other'
  return availability.some((key) => given.get(key) !== 'N') ? 'availability' : undefined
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
  String.raw`\b(?:path|directory|dir) traversal`, String.raw`\bdisclos`, String.raw`\bmemory exposure`,
  String.raw`\b(?:information|info|sensitive|data|credentials?|secrets?|tokens?|passwords?|keys?) (?:exposure|leak)`,
  String.raw`\bbuffer (?:overflow|overrun)`, String.raw`\bout[\s-]of[\s-]bounds write`,
  String.raw`\b(?:memory|data|heap|database|message|file|cache) corruption`, String.raw`use[\s-]after[\s-]free`, String.raw`double[\s-]free`, String.raw`\bdata races?\b`, String.raw`\bunsound`,
  String.raw`\bescalat`, String.raw`\btakeover`, String.raw`\bimpersonat`, String.raw`\bhijack`, String.raw`\bspoofing\b`, String.raw`\bsmuggl`,
  String.raw`(?<![\w-])(?:xss|ssrf|csrf)(?![\w-])`, String.raw`cross[\s-]site`, String.raw`request forgery`, String.raw`(?<!expansion\W{0,3})(?<![\w-])xxe(?![\w-])`,
  String.raw`\bopen redirect`, String.raw`\b(?:unsafe|insecure|untrusted) deserializ`,
  String.raw`\barbitrary (?:code|command|file|script|javascript|html|sql|object|method|class|module|redirect|url|read|write)`,
  String.raw`\bfile (?:read|write|overwrite|deletion)`, String.raw`\b(?:authentication|authori[sz]ation|access control|permissions?) (?:bypass|check)`,
  String.raw`\b(?:missing|improper|incorrect|broken|insufficient) (?:authentication|authori[sz]ation|access control|permissions?)`,
  String.raw`\btiming attack`, String.raw`\bside[\s-]channel`, String.raw`\bprivacy`, String.raw`\bbreach`,
  String.raw`\bfunds?\b`, String.raw`\bstolen\b`, String.raw`\btheft\b`, String.raw`\bloss of (?:assets|tokens)`,
  String.raw`\bsteal(?:s|ing)? (?:tokens|assets|credentials|cookies|sessions?|secrets?)\b`,
  String.raw`\bdrain(?:s|ed|ing)? (?:the |all )?(?:tokens|assets|balances?|wallets?|vaults?|pools?|contracts?)\b`,
].join('|'), 'iu')

// What may make a crash or an exhaustion more than a denial of service: a memory fault, which in native code may be
// exploitable, by its CWE or its title; a contract or chain, where what is exhausted may hold funds for good; a limit
// on attempts at authentication, which keeps out brute force as much as it keeps up a service (OpenClaw's "hook auth
// rate limiter bypass" doubled the guesses allowed); an injected pattern, which changes what a regex matches as well as
// how long it takes (OpenClaw's Feishu mentions removed what they shouldn't); or wrong values ("Incorrect DER
// Encoding of Numbers Leading to Denial of Service and Incorrect Value Representation"). Never true, nor false.
const DOUBT_CWES = cwes(125, 126, 127, 129, 131, 190, 191, 193, 476, 690, 307)
const BRUTE_FORCE = /brute[\s-]?forc/giu
const DOUBT = new RegExp([
  String.raw`segfault|segmentation fault|\bsig(?:segv|bus)\b|access violation|out[\s-]of[\s-]bounds|\b(?:over|under)[\s-]?read`,
  String.raw`\bheap[\s-](?:buffer|corruption|over|under)|\bheap-based|null[\s-]pointer|nullptr|null[\s-]dereference|uninitiali[sz]ed`,
  String.raw`\binteger (?:overflow|underflow)|type confusion|memory safety`,
  String.raw`\bcontracts?\b|\bsolidity\b|\berc-?\d{2,5}\b|\bgas\b|\bon[\s-]chain\b|\bconsensus\b|\breentran`,
  String.raw`${BRUTE_FORCE.source}|\b(?:auth\w*|log[\s-]?in|sign[\s-]?in|passwords?|credentials?) (?:rate[\s-]?limit|throttl)`,
  String.raw`\b(?:regexp?|regular expression) injection|\b(?:incorrect|wrong) (?:values?|results?|outputs?)\b`,
].join('|'), 'iu')

// A sentence of an advisory's text, where it has one, naming an impact on data: http-proxy-agent's "denial of
// service and uninitialized memory leak", Python-Markdown's "can lead to Information Disclosure", prototype pollution,
// even as only the way in, a chain's "51% attack" (ckb), a memory fault (images' "Segmentation fault"), or a CWE of
// another impact (node-tar's "secondary parser-differential (CWE-436)"). Or brute force, unless as what a protection
// keeps out: Password Pusher's rate limiter bypass "also allows attackers to more easily execute brute force attacks",
// but jose's PBES2 count is there "to make password brute-force ... more expensive". Its text is in doubt, never false.
const TEXT_DOUBT = /uninitiali[sz]ed memory|memory (?:disclosure|exposure|corruption)|(?:information|data) (?:disclosure|exposure|leak)|\bpollut|\b51% attack|segmentation fault|segfault|\bsigsegv\b|use[\s-]after[\s-]free|double[\s-]free/giu
const GUARDED = /protect|defen[cs]e|prevent|mitigat|expensive|harder|slow/iu
// Unless the sentence denies that one, in its clause: before it, with no other verb between ("no data exposure", "No
// key material, plaintext, or memory corruption occurs", "NOT claimed: exponential blowup, memory corruption, or code
// execution", "cannot lead to memory corruption", "not the same issue as ... the Assembler prototype pollution
// advisory"), or by its verb after it ("Memory corruption and code execution were not demonstrated"). Not by denying
// something else: "an attacker with no privileges can read uninitialized memory", "memory corruption without user
// interaction", "Not only denial of service but also information disclosure".
const JOINS = 'but|that|which|who|whose|where|when|while|because|since|if|unless'
const BREAK = String.raw`, and\b|;|\b(?:${JOINS}|so|can|could|may|might|will|would|should|must|is|are|was|were|be|been|has|have|had|allows?|enables?|lets?|permits?|leads?)\b`
// Each tried where the match is (`lastIndex`, sticky), so that a long sentence costs no more than a short one.
const DENIED_BEFORE = new RegExp(String.raw`(?<=(?:\b(?:no|nor|without|never|neither|cannot|unlike|rather than|instead of|different|distinct|separate|unrelated)|\bnot(?! only)|n't)\b(?: [\w-]+)?(?:(?!${BREAK}).){0,120})`, 'iuy')
const DENIED_AFTER = new RegExp(String.raw`(?: (?!(?:${JOINS})\b)[\w-]+){0,3} (?:(?:is|are|was|were|does|do|did|can|could|will|would|has|have|had) (?:not(?! only)|never)|isn't|aren't|wasn't|weren't|doesn't|don't|didn't|can't|cannot|couldn't|won't|never)\b`, 'iuy')
function at(pattern, sentence, index) {
  pattern.lastIndex = index
  return pattern.test(sentence)
}
const denied = (sentence, { index, 0: match }) => at(DENIED_BEFORE, sentence, index) || at(DENIED_AFTER, sentence, index + match.length)
// Its sentences, a line wrapped in a paragraph not ending one: "No key material,\nplaintext, or memory corruption
// occurs." (nostr) denies all three. A paragraph, a list item, a heading or a table row ends one.
const sentences = (text) => text.replace(/```[\s\S]*?```/gu, ' ').split(/\n\s*\n|\n(?=\s*(?:[-*+]\s|\d+[.)]\s|#|\|))|(?<=[.!?])\s+/u).map((sentence) => sentence.replace(/\s+/gu, ' '))
const doubtsIn = (sentence) => [
  ...sentence.matchAll(TEXT_DOUBT),
  ...[...sentence.matchAll(/\bCWE-\d+/gu)].filter(([id]) => OTHER_CWES.has(id)),
  ...(GUARDED.test(sentence) ? [] : sentence.matchAll(BRUTE_FORCE)),
]
const doubtedBy = (details) => sentences(details).some((sentence) => doubtsIn(sentence).some((match) => !denied(sentence, match)))

// A title saying it is a denial of service. Not "Uncontrolled Resource Consumption", CWE-400's name, which says no
// more than that CWE does: prototype pollution filed under it bears it too (@firebase/util, rdf-graph-array). Nor is
// that title, on an npm advisory of CWE-400 alone, anything to go by at all: GitHub scored prototype pollution so
// filed availability-only too (json-bigint, fastify-multipart), so there it is in doubt.
const CWE_400_NAME = /^uncontrolled resource consumption\b/iu
const DOS_TITLE = /denial[\s-]+of[\s-]+service|\b(?:re)?dos\b|\bexhaust|out[\s-]of[\s-]memory|\b(?:zip|decompression) bomb|billion laughs|infinite loop|uncontrolled (?:recursion|memory)|(?:regular expression|regexp?) complexity|catastrophic backtracking|quadratic|exponential|\bunbounded\b|\bcpu\b|event[\s-]loop|deadlock/iu

// Whether an advisory's only impact is a denial of service: false where another impact is told, true where two of
// the signals agree (or RustSec says so) and nothing puts it in doubt, else undefined. advisories.d.ts gives the
// rules in full.
export function dosOnly({ ecosystem, id = '', aliases = [], cvssVector, cwe = [], title = '', details = '', categories = [], informational }) {
  if (informational !== undefined || isMalware({ id, aliases, cwe, title })) return undefined
  const impact = impactOf(cvssVector)
  if (impact === 'other' || categories.some((category) => category !== 'denial-of-service') || OTHER_IMPACT.test(title)) return false
  const told = [impact === 'availability', cwe.some((each) => DOS_CWES.has(each)), DOS_TITLE.test(title)].filter(Boolean).length
  if (cwe.some((each) => OTHER_CWES.has(each))) return told > 0 ? undefined : false
  if (categories.length === 0 && told < 2) return undefined
  const doubted = ecosystem === 'soldeer' || cwe.some((each) => DOUBT_CWES.has(each)) || DOUBT.test(title)
    || (ecosystem === 'npm' && CWE_400_NAME.test(title) && String(cwe) === 'CWE-400') || doubtedBy(details)
  return doubted ? undefined : true
}
