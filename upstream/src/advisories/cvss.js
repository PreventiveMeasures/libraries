// CVSS 3.x and 4.0 scores, as their specifications compute them, and the rating of a score.
import { isCvssVector } from './common.js'

// A vector's metrics if it is of the version and gives none twice, else undefined.
function metricsOf(vector, version) {
  if (!isCvssVector(vector) || !version.test(vector)) return undefined
  const given = new Map()
  for (const [key, value] of vector.split('/').slice(1).map((part) => part.split(':'))) {
    if (given.has(key)) return undefined
    given.set(key, value)
  }
  return given
}

// CVSS 3.x's base metrics, each value's weight.
const IMPACT = { H: 0.56, L: 0.22, N: 0 }
const WEIGHTS = {
  AV: { N: 0.85, A: 0.62, L: 0.55, P: 0.2 },
  AC: { L: 0.77, H: 0.44 },
  PR: { N: 0.85, L: 0.62, H: 0.27 },
  UI: { N: 0.85, R: 0.62 },
  S: { U: 0, C: 1 },
  C: IMPACT,
  I: IMPACT,
  A: IMPACT,
}
// A privilege required weighs more where the scope changes.
const PR_CHANGED = { N: 0.85, L: 0.68, H: 0.5 }

// Up to a tenth, as CVSS 3.1 rounds, past floating point's error.
function roundUp(value) {
  const whole = Math.round(value * 100_000)
  return whole % 10_000 === 0 ? whole / 100_000 : (Math.floor(whole / 10_000) + 1) / 10
}

// A CVSS 3.0 or 3.1 vector's base score, with each base metric once and no metric twice; undefined for any other.
// Temporal and environmental metrics don't change the base score.
export function cvss3Score(vector) {
  const given = metricsOf(vector, /^CVSS:3\.[01]\//u)
  if (!given || !Object.keys(WEIGHTS).every((key) => Object.hasOwn(WEIGHTS[key], given.get(key)))) return undefined
  const [av, ac, pr, ui, scope, c, i, a] = Object.keys(WEIGHTS).map((key) => WEIGHTS[key][given.get(key)])
  const changed = scope === 1
  const iss = 1 - (1 - c) * (1 - i) * (1 - a)
  const impact = changed ? 7.52 * (iss - 0.029) - 3.25 * (iss - 0.02) ** 15 : 6.42 * iss
  if (impact <= 0) return 0
  const exploitability = 8.22 * av * ac * (changed ? PR_CHANGED[given.get('PR')] : pr) * ui
  return roundUp(Math.min((changed ? 1.08 : 1) * (impact + exploitability), 10))
}

// CVSS 4.0's metrics, the values each takes: the base metrics, every one of which a vector gives, then the threat,
// environmental and supplemental ones, any of which it may.
const BASE = { AV: 'N A L P', AC: 'L H', AT: 'N P', PR: 'N L H', UI: 'N P A', VC: 'H L N', VI: 'H L N', VA: 'H L N', SC: 'H L N', SI: 'H L N', SA: 'H L N' }
const OTHERS = {
  E: 'X A P U', CR: 'X H M L', IR: 'X H M L', AR: 'X H M L',
  MAV: 'X N A L P', MAC: 'X L H', MAT: 'X N P', MPR: 'X N L H', MUI: 'X N P A', MVC: 'X H L N', MVI: 'X H L N', MVA: 'X H L N', MSC: 'X H L N', MSI: 'X S H L N', MSA: 'X S H L N',
  S: 'X N P', AU: 'X N Y', R: 'X A U I', V: 'X D C', RE: 'X L M H', U: 'X Clear Green Amber Red',
}
const VALUES = Object.fromEntries(Object.entries({ ...BASE, ...OTHERS }).map(([key, values]) => [key, values.split(' ')]))

// An unset threat or security requirement is the worst case.
const UNSET = { E: 'A', CR: 'H', IR: 'H', AR: 'H' }
// Each scored metric's value, its environmental one where set.
const scoredOf = (given) => Object.fromEntries([...Object.keys(BASE), ...Object.keys(UNSET)].map((key) => {
  const value = [given.get(`M${key}`), given.get(key)].find((each) => each !== undefined && each !== 'X')
  return [key, value ?? UNSET[key]]
}))

// The score of each MacroVector, by its six EQs' levels: the specification's, as FIRST's calculator gives them.
const MACRO_SCORES = {
  '000000': 10, '000001': 9.9, '000010': 9.8, '000011': 9.5, '000020': 9.5, '000021': 9.2, '000100': 10, '000101': 9.6, '000110': 9.3, '000111': 8.7,
  '000120': 9.1, '000121': 8.1, '000200': 9.3, '000201': 9, '000210': 8.9, '000211': 8, '000220': 8.1, '000221': 6.8, '001000': 9.8, '001001': 9.5,
  '001010': 9.5, '001011': 9.2, '001020': 9, '001021': 8.4, '001100': 9.3, '001101': 9.2, '001110': 8.9, '001111': 8.1, '001120': 8.1, '001121': 6.5,
  '001200': 8.8, '001201': 8, '001210': 7.8, '001211': 7, '001220': 6.9, '001221': 4.8, '002001': 9.2, '002011': 8.2, '002021': 7.2, '002101': 7.9,
  '002111': 6.9, '002121': 5, '002201': 6.9, '002211': 5.5, '002221': 2.7, '010000': 9.9, '010001': 9.7, '010010': 9.5, '010011': 9.2, '010020': 9.2,
  '010021': 8.5, '010100': 9.5, '010101': 9.1, '010110': 9, '010111': 8.3, '010120': 8.4, '010121': 7.1, '010200': 9.2, '010201': 8.1, '010210': 8.2,
  '010211': 7.1, '010220': 7.2, '010221': 5.3, '011000': 9.5, '011001': 9.3, '011010': 9.2, '011011': 8.5, '011020': 8.5, '011021': 7.3, '011100': 9.2,
  '011101': 8.2, '011110': 8, '011111': 7.2, '011120': 7, '011121': 5.9, '011200': 8.4, '011201': 7, '011210': 7.1, '011211': 5.2, '011220': 5,
  '011221': 3, '012001': 8.6, '012011': 7.5, '012021': 5.2, '012101': 7.1, '012111': 5.2, '012121': 2.9, '012201': 6.3, '012211': 2.9, '012221': 1.7,
  '100000': 9.8, '100001': 9.5, '100010': 9.4, '100011': 8.7, '100020': 9.1, '100021': 8.1, '100100': 9.4, '100101': 8.9, '100110': 8.6, '100111': 7.4,
  '100120': 7.7, '100121': 6.4, '100200': 8.7, '100201': 7.5, '100210': 7.4, '100211': 6.3, '100220': 6.3, '100221': 4.9, '101000': 9.4, '101001': 8.9,
  '101010': 8.8, '101011': 7.7, '101020': 7.6, '101021': 6.7, '101100': 8.6, '101101': 7.6, '101110': 7.4, '101111': 5.8, '101120': 5.9, '101121': 5,
  '101200': 7.2, '101201': 5.7, '101210': 5.7, '101211': 5.2, '101220': 5.2, '101221': 2.5, '102001': 8.3, '102011': 7, '102021': 5.4, '102101': 6.5,
  '102111': 5.8, '102121': 2.6, '102201': 5.3, '102211': 2.1, '102221': 1.3, '110000': 9.5, '110001': 9, '110010': 8.8, '110011': 7.6, '110020': 7.6,
  '110021': 7, '110100': 9, '110101': 7.7, '110110': 7.5, '110111': 6.2, '110120': 6.1, '110121': 5.3, '110200': 7.7, '110201': 6.6, '110210': 6.8,
  '110211': 5.9, '110220': 5.2, '110221': 3, '111000': 8.9, '111001': 7.8, '111010': 7.6, '111011': 6.7, '111020': 6.2, '111021': 5.8, '111100': 7.4,
  '111101': 5.9, '111110': 5.7, '111111': 5.7, '111120': 4.7, '111121': 2.3, '111200': 6.1, '111201': 5.2, '111210': 5.7, '111211': 2.9, '111220': 2.4,
  '111221': 1.6, '112001': 7.1, '112011': 5.9, '112021': 3, '112101': 5.8, '112111': 2.6, '112121': 1.5, '112201': 2.3, '112211': 1.3, '112221': 0.6,
  '200000': 9.3, '200001': 8.7, '200010': 8.6, '200011': 7.2, '200020': 7.5, '200021': 5.8, '200100': 8.6, '200101': 7.4, '200110': 7.4, '200111': 6.1,
  '200120': 5.6, '200121': 3.4, '200200': 7, '200201': 5.4, '200210': 5.2, '200211': 4, '200220': 4, '200221': 2.2, '201000': 8.5, '201001': 7.5,
  '201010': 7.4, '201011': 5.5, '201020': 6.2, '201021': 5.1, '201100': 7.2, '201101': 5.7, '201110': 5.5, '201111': 4.1, '201120': 4.6, '201121': 1.9,
  '201200': 5.3, '201201': 3.6, '201210': 3.4, '201211': 1.9, '201220': 1.9, '201221': 0.8, '202001': 6.4, '202011': 5.1, '202021': 2, '202101': 4.7,
  '202111': 2.1, '202121': 1.1, '202201': 2.4, '202211': 0.9, '202221': 0.4, '210000': 8.8, '210001': 7.5, '210010': 7.3, '210011': 5.3, '210020': 6,
  '210021': 5, '210100': 7.3, '210101': 5.5, '210110': 5.9, '210111': 4, '210120': 4.1, '210121': 2, '210200': 5.4, '210201': 4.3, '210210': 4.5,
  '210211': 2.2, '210220': 2, '210221': 1.1, '211000': 7.5, '211001': 5.5, '211010': 5.8, '211011': 4.5, '211020': 4, '211021': 2.1, '211100': 6.1,
  '211101': 5.1, '211110': 4.8, '211111': 1.8, '211120': 2, '211121': 0.9, '211200': 4.6, '211201': 1.8, '211210': 1.7, '211211': 0.7, '211220': 0.8,
  '211221': 0.2, '212001': 5.3, '212011': 2.4, '212021': 1.4, '212101': 2.4, '212111': 1.2, '212121': 0.5, '212201': 1, '212211': 0.3, '212221': 0.1,
}

// Each EQ's highest severity vectors, by its level, and its depth: how many tenths of severity distance its
// levels span. EQ3 and EQ6 are taken together, by EQ3's level then EQ6's.
const EQS = [
  { highest: [['AV:N/PR:N/UI:N'], ['AV:A/PR:N/UI:N', 'AV:N/PR:L/UI:N', 'AV:N/PR:N/UI:P'], ['AV:P/PR:N/UI:N', 'AV:A/PR:L/UI:P']], depth: [1, 4, 5] },
  { highest: [['AC:L/AT:N'], ['AC:H/AT:N', 'AC:L/AT:P']], depth: [1, 2] },
  {
    highest: [
      [['VC:H/VI:H/VA:H/CR:H/IR:H/AR:H'], ['VC:H/VI:H/VA:L/CR:M/IR:M/AR:H', 'VC:H/VI:H/VA:H/CR:M/IR:M/AR:M']],
      [['VC:L/VI:H/VA:H/CR:H/IR:H/AR:H', 'VC:H/VI:L/VA:H/CR:H/IR:H/AR:H'], ['VC:L/VI:H/VA:L/CR:H/IR:M/AR:H', 'VC:L/VI:H/VA:H/CR:H/IR:M/AR:M', 'VC:H/VI:L/VA:H/CR:M/IR:H/AR:M', 'VC:H/VI:L/VA:L/CR:M/IR:H/AR:H', 'VC:L/VI:L/VA:H/CR:H/IR:H/AR:M']],
      [[], ['VC:L/VI:L/VA:L/CR:H/IR:H/AR:H']],
    ],
    depth: [[7, 6], [8, 8], [undefined, 10]],
  },
  { highest: [['SC:H/SI:S/SA:S'], ['SC:H/SI:H/SA:H'], ['SC:L/SI:L/SA:L']], depth: [6, 5, 4] },
]
// Each metric's severity, in tenths from the most severe value.
const H_L_N = { H: 0, L: 1, N: 2 }
const H_M_L = { H: 0, M: 1, L: 2 }
const S_H_L_N = { S: 0, H: 1, L: 2, N: 3 }
const LEVELS = { AV: { N: 0, A: 1, L: 2, P: 3 }, PR: { N: 0, L: 1, H: 2 }, UI: { N: 0, P: 1, A: 2 }, AC: { L: 0, H: 1 }, AT: { N: 0, P: 1 }, VC: H_L_N, VI: H_L_N, VA: H_L_N, SC: S_H_L_N, SI: S_H_L_N, SA: S_H_L_N, CR: H_M_L, IR: H_M_L, AR: H_M_L }

// A vector's severity distance from the first of its MacroVector's highest severity vectors none of its metrics is
// more severe than.
function distanceIn(scored, highest) {
  for (const vector of highest) {
    const steps = vector.split('/').map((part) => part.split(':')).map(([key, value]) => LEVELS[key][scored[key]] - LEVELS[key][value])
    if (steps.every((step) => step >= 0)) return steps.reduce((sum, step) => sum + step)
  }
  return undefined
}

function macroVectorOf({ AV, PR, UI, AC, AT, VC, VI, VA, SC, SI, SA, E, CR, IR, AR }) {
  const eq1 = AV === 'N' && PR === 'N' && UI === 'N' ? 0 : ((AV === 'N' || PR === 'N' || UI === 'N') && AV !== 'P' ? 1 : 2)
  const eq2 = AC === 'L' && AT === 'N' ? 0 : 1
  const eq3 = VC === 'H' && VI === 'H' ? 0 : (VC === 'H' || VI === 'H' || VA === 'H' ? 1 : 2)
  const eq4 = SI === 'S' || SA === 'S' ? 0 : (SC === 'H' || SI === 'H' || SA === 'H' ? 1 : 2)
  const eq5 = { A: 0, P: 1, U: 2 }[E]
  const eq6 = (CR === 'H' && VC === 'H') || (IR === 'H' && VI === 'H') || (AR === 'H' && VA === 'H') ? 0 : 1
  return [eq1, eq2, eq3, eq4, eq5, eq6]
}

const scoreOf = (levels) => MACRO_SCORES[levels.join('')]
const lower = (levels, ...eqs) => levels.map((level, eq) => (eqs.includes(eq) ? level + 1 : level))

// A CVSS 4.0 vector's score, from every metric it gives (CVSS-B, -BT, -BE or -BTE), as the specification's
// reference calculator computes it; undefined for one without each base metric or with a metric twice.
export function cvss4Score(vector) {
  const given = metricsOf(vector, /^CVSS:4\.0\//u)
  if (!given || !Object.keys(BASE).every((key) => given.has(key)) || ![...given].every(([key, each]) => VALUES[key]?.includes(each))) return undefined
  const scored = scoredOf(given)
  if (['VC', 'VI', 'VA', 'SC', 'SI', 'SA'].every((key) => scored[key] === 'N')) return 0
  const levels = macroVectorOf(scored)
  const [eq1, eq2, eq3, eq4, , eq6] = levels
  const score = scoreOf(levels)
  // Each EQ's next lower MacroVector, EQ3 and EQ6's the higher scored of two from 0 and 0.
  const next = [
    scoreOf(lower(levels, 0)),
    scoreOf(lower(levels, 1)),
    eq3 === 0 && eq6 === 0 ? Math.max(scoreOf(lower(levels, 5)), scoreOf(lower(levels, 2))) : scoreOf(eq6 === 0 ? lower(levels, 5) : (eq3 === 2 ? lower(levels, 2, 5) : lower(levels, 2))),
    scoreOf(lower(levels, 3)),
    scoreOf(lower(levels, 4)),
  ]
  const proportions = [
    distanceIn(scored, EQS[0].highest[eq1]) / EQS[0].depth[eq1],
    distanceIn(scored, EQS[1].highest[eq2]) / EQS[1].depth[eq2],
    distanceIn(scored, EQS[2].highest[eq3][eq6]) / EQS[2].depth[eq3][eq6],
    distanceIn(scored, EQS[3].highest[eq4]) / EQS[3].depth[eq4],
    // EQ5's one value is its highest severity vector's.
    0,
  ]
  const steps = next.flatMap((lowerScore, eq) => (lowerScore === undefined ? [] : [(score - lowerScore) * proportions[eq]]))
  const value = score - (steps.length === 0 ? 0 : steps.reduce((sum, step) => sum + step) / steps.length)
  // To a tenth, half up, past floating point's error.
  return Math.round((Math.min(Math.max(value, 0), 10) + 1e-6) * 10) / 10
}

// A CVSS 3.0, 3.1 or 4.0 vector's score, undefined for any other.
export const cvssScore = (vector) => cvss3Score(vector) ?? cvss4Score(vector)

// A score's rating, as CVSS 3.x and 4.0 name it, CVSS's `medium` being `moderate`; a score of 0, `none`, has none.
export const ratingOf = (score) => {
  if (typeof score !== 'number' || !(score > 0 && score <= 10)) return undefined
  return score < 4 ? 'low' : (score < 7 ? 'moderate' : (score < 9 ? 'high' : 'critical'))
}
