// Whether an advisory's only impact is a denial of service, for `advisories()` to stamp as `dosOnly`.
import { metricsOf } from './cvss.js'

// 'availability' where that alone is impacted, 'other' where confidentiality or integrity is; else undefined.
const IMPACTS = { 3: [['C', 'I'], ['A']], 4: [['VC', 'VI', 'SC', 'SI'], ['VA', 'SA']] }
const VECTOR = /^CVSS:[34]\./u
function impactOf(vector) {
  const given = metricsOf(vector, VECTOR)
  if (given === undefined) return undefined
  const [other, availability] = IMPACTS[vector[5]]
  if (![...other, ...availability].every((key) => given.has(key))) return undefined
  if (other.some((key) => given.get(key) !== 'N')) return 'other'
  return availability.some((key) => given.get(key) !== 'N') ? 'availability' : undefined
}

const cwes = (...numbers) => new Set(numbers.map((number) => `CWE-${number}`))
// Exhaustion or a clean abort. Not a NULL dereference (CWE-476), a segfault in native code.
const DOS_CWES = cwes(400, 1333, 770, 674, 835, 834, 407, 405, 406, 409, 776, 789, 1050, 730, 410, 401, 772, 775, 920, 1325, 606, 833, 1088, 248, 617, 369)
// On npm a mishandled exceptional condition is mostly a thrown error; elsewhere it may be a memory fault.
const NPM_DOS_CWES = cwes(755, 703)
// Scored as confidentiality or integrity in 95%+ of GitHub's reviewed advisories (of 20+), then prototype pollution
// and memory corruption.
const OTHER_CWES = cwes(
  79, 22, 200, 94, 918, 863, 89, 78, 862, 352, 502, 284, 287, 639, 77, 74, 601, 434, 306, 285, 269, 347, 59, 116, 693, 73, 295, 915, 346, 532,
  184, 367, 613, 668, 88, 436, 1336, 522, 209, 290, 732, 80, 829, 311, 93, 203, 23, 208, 276, 95, 384, 201, 1188, 312, 913, 288, 61, 330, 266, 426,
  470, 204, 552, 943, 441, 524, 319, 1236, 942, 354, 113, 212, 294, 798, 640, 427, 331, 29, 326, 150, 117, 807, 706, 1021, 15, 377, 350, 338, 521,
  280, 494, 359, 183, 36,
  1321, 119, 120, 121, 122, 415, 416, 787, 824, 843, 908,
)

// A title naming another impact, which outweighs any vector (GitHub scores prototype pollution C:N/I:N). Phrases of
// the impact, not of the means (a header injection, a memory leak) or a package (express-xss-sanitizer).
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

// What may make a crash more than one, never true nor false: a memory fault (exploitable in native code), a contract
// or chain (funds), a limit on authentication attempts (brute force), regex injection (what it matches), wrong values.
const DOUBT_CWES = cwes(125, 126, 127, 129, 131, 190, 191, 193, 476, 690, 307)
// On npm a NULL dereference (CWE-476) is mostly a TypeError: native code only as its title (a NULL pointer) or text
// (a segfault) tells.
const doubts = (ecosystem, id) => DOUBT_CWES.has(id) && !(ecosystem === 'npm' && id === 'CWE-476')
const BRUTE_FORCE = /brute[\s-]?forc/giu
const CHAIN = String.raw`\bcontracts?\b|\bsolidity\b|\berc-?\d{2,5}\b|\bgas\b|\bon[\s-]chain\b|\bconsensus\b|\breentran`
const DOUBT = new RegExp([
  String.raw`segfault|segmentation fault|\bsig(?:segv|bus)\b|access violation|out[\s-]of[\s-]bounds|\b(?:over|under)[\s-]?read`,
  String.raw`\bheap[\s-](?:buffer|corruption|over|under)|\bheap-based|null[\s-]pointer|nullptr|null[\s-]dereference|uninitiali[sz]ed`,
  String.raw`\binteger (?:overflow|underflow)|type confusion|memory safety`,
  CHAIN,
  String.raw`${BRUTE_FORCE.source}|\b(?:auth\w*|log[\s-]?in|sign[\s-]?in|passwords?|credentials?) (?:rate[\s-]?limit|throttl)`,
  String.raw`\b(?:regexp?|regular expression) injection|\b(?:incorrect|wrong) (?:values?|results?|outputs?)\b`,
].join('|'), 'iu')

// In an advisory's text, a sentence naming an impact on data, pollution, code execution, a 51% attack, memory
// corruption or a segfault (not a bounds-checked read), a CWE of another impact, or brute force not kept out by an
// intact protection: in doubt, never false.
const TEXT_DOUBT = /uninitiali[sz]ed memory|\bcorrupt(?:s|ing) (?:\w+ ){0,2}data\b|\bdata corruption\b|memory (?:disclosure|exposure|corruption)|(?:information|data) (?:disclosure|exposure|leak)|\bpollut|\b(?:code|command)[\s-]execution|\barbitrary (?:code|commands?)\b|(?<![\w-])rce(?![\w-])|\b51% attack|segmentation fault|segfault|\bsigsegv\b|use[\s-]after[\s-]free|double[\s-]free|\bbuffer (?:overflow|overrun)|\bout[\s-]of[\s-]bounds write|\bheap[\s-](?:overflow|corruption)/giu
const GUARDED = /(?<![\w-])(?:protect(?:ions?|s against|ed against|ing against)|defen[cs]e|prevent|mitigat|expensive|harder|slow)/iu
const UNGUARDED = /\b(?:bypass|circumvent|evad|defeat|disabl|insufficient|lack|missing|weak|abus)/iu
// GitHub's advisory template, left in: its example is of code execution.
const TEMPLATE = /For example: An unsafe deserialization vulnerability allows any unauthenticated user to execute arbitrary code on the server\./gu
// Unless denied in its clause: before it with no other verb between ("cannot lead to memory corruption", "does not
// expose data, or allow code execution"), or by its own verb after ("memory corruption was not demonstrated").
const JOINS = 'but|that|which|who|whose|where|when|while|because|since|if|unless'
const VERBS = 'can|could|may|might|will|would|should|must|is|are|was|were|be|been|has|have|had|allows?|enables?|lets?|permits?|leads?'
const BREAK = String.raw`, and\b|;|\b(?:${JOINS}|so)\b|(?<!\b(?:or|nor|to) )\b(?:${VERBS})\b`
// Sticky at the match, so a long sentence costs no more than a short one.
const DENIED_BEFORE = new RegExp(String.raw`(?<=(?:\b(?:no|nor|without|never|neither|cannot|unlike|rather than|instead of|different|distinct|separate|unrelated)|\bnot(?! only)|n't)\b(?: [\w-]+)?(?:(?!${BREAK}).){0,120})`, 'iuy')
const DENIED_AFTER = new RegExp(String.raw`(?: (?!(?:${JOINS})\b)[\w-]+){0,3} (?:(?:is|are|was|were|does|do|did|can|could|will|would|has|have|had) (?:not(?! only)|never)|isn't|aren't|wasn't|weren't|doesn't|don't|didn't|can't|cannot|couldn't|won't|never)\b`, 'iuy')
function at(pattern, sentence, index) {
  pattern.lastIndex = index
  return pattern.test(sentence)
}
const denied = (sentence, { index, 0: match }) => at(DENIED_BEFORE, sentence, index) || at(DENIED_AFTER, sentence, index + match.length)
// Sentences, not lines: a paragraph, list item, heading or table row ends one, a wrapped line doesn't.
const sentences = (text) => text.replace(/```[\s\S]*?```/gu, ' ').replace(TEMPLATE, ' ').split(/\n\s*\n|\n(?=\s*(?:[-*+]\s|\d+[.)]\s|#|\|))|(?<=[.!?])\s+/u).map((sentence) => sentence.replace(/\s+/gu, ' '))
const doubtsIn = (sentence) => [
  ...sentence.matchAll(TEXT_DOUBT),
  ...[...sentence.matchAll(/\bCWE-\d+/gu)].filter(([id]) => OTHER_CWES.has(id)),
  ...(GUARDED.test(sentence) && !UNGUARDED.test(sentence) ? [] : sentence.matchAll(BRUTE_FORCE)),
]
// Whether a sentence has a match of `matchesIn`'s that it doesn't deny.
const asserts = (details, matchesIn) => sentences(details).some((sentence) => matchesIn(sentence).some((match) => !denied(sentence, match)))
const doubtedBy = (details) => asserts(details, doubtsIn)

// A title saying it is a denial of service. Not CWE-400's name, which GitHub gave prototype pollution filed under it
// (and scored availability-only on npm: json-bigint), so in doubt there unless its text names one, and no contract
// or chain.
const CWE_400_NAME = /^uncontrolled resource consumption\b/iu
const DOS_TITLE = /denial[\s-]+of[\s-]+service|\b(?:re)?dos\b|\bexhaust|out[\s-]of[\s-]memory|\b(?:zip|decompression) bomb|billion laughs|infinite loop|uncontrolled (?:recursion|memory)|(?:regular expression|regexp?) complexity|catastrophic backtracking|quadratic|exponential|\bunbounded\b|\bcpu\b|event[\s-]loop|deadlock|\bhang(?:s|ing)?\b|\bstall(?:s|ed|ing)?\b|(?<![.\w])freez(?:e|es|ing)\b|soft[\s-]?locked/iu
// On npm a crash or an uncaught exception is a thrown error; elsewhere it may be a memory fault.
const NPM_DOS_TITLE = /\bcrash|\buncaught\b|\bunhandled (?:exception|rejection|error|promise)|\bprocess (?:termination|exit)|\bterminat\w* (?:the |a )?(?:\w+ )?process|\blos(?:e|es|ing|s) (?:of )?availability\b/iu
const TEXT_DOS = /denial[\s-]+of[\s-]+service|\b(?:re)?dos\b|\binfinite loop|catastrophic backtracking/giu
const CHAIN_TEXT = new RegExp(CHAIN, 'iu')
const namesDos = (details) => !CHAIN_TEXT.test(details) && asserts(details, (sentence) => [...sentence.matchAll(TEXT_DOS)])

// The vector an advisory's text states, where its fields have none (elysia's GHSA-hrhv-3p8p-5744): one 3.x, else
// one 4.0. A row takes it as `statedVector`, for `dosOnly` alone, never as its `cvssVector`.
const STATED = /\bCVSS:[34]\.\d(?:\/[A-Z]{1,4}:(?:[A-Z][a-z]{2,4}|[A-Z]{1,2}))+/gu
export function vectorStatedIn(text) {
  const stated = [...new Set(typeof text === 'string' ? text.match(STATED) : [])].filter((vector) => metricsOf(vector, VECTOR))
  const one = (version) => {
    const found = stated.filter((vector) => vector.startsWith(version))
    return found.length === 1 ? found[0] : undefined
  }
  return one('CVSS:3.') ?? one('CVSS:4.')
}
export function withStatedVector(row, text) {
  const vector = row.cvssVector === undefined ? vectorStatedIn(text) : undefined
  return vector === undefined ? row : { ...row, statedVector: vector }
}

// False where another impact is told; true where two of vector, CWE and title agree, or RustSec's category, and
// nothing puts it in doubt; else undefined, as for RustSec's notices.
export function dosOnly({ ecosystem, cvssVector, statedVector, cwe = [], title = '', details = '', categories = [], informational }) {
  if (informational !== undefined) return undefined
  const impact = impactOf(cvssVector ?? statedVector)
  if (impact === 'other' || categories.some((category) => category !== 'denial-of-service') || OTHER_IMPACT.test(title)) return false
  const npm = ecosystem === 'npm'
  const told = [
    impact === 'availability',
    cwe.some((id) => DOS_CWES.has(id) || (npm && NPM_DOS_CWES.has(id))),
    DOS_TITLE.test(title) || (npm && NPM_DOS_TITLE.test(title)),
  ].filter(Boolean).length
  if (cwe.some((id) => OTHER_CWES.has(id))) return told > 0 ? undefined : false
  if (categories.length === 0 && told < 2) return undefined
  const doubted = ecosystem === 'soldeer' || cwe.some((id) => doubts(ecosystem, id)) || DOUBT.test(title)
    || (npm && CWE_400_NAME.test(title) && String(cwe) === 'CWE-400' && !namesDos(details)) || doubtedBy(details)
  return doubted ? undefined : true
}
