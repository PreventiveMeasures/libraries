import { compareVersions, parseVersion } from '@preventive/lockfile/pep440.js'

import { assertion, matches } from '../args.js'

export { compareVersions }

// 256 at most, before any regex runs.
export const isVersion = (text) => typeof text === 'string' && text.length <= 256 && parseVersion(text) !== undefined
export const assertPypiVersion = assertion('a PEP 440 version', isVersion)
// PEP 508's: letters, digits and `-_.` inside.
export const assertPypiName = assertion('a Python package name', matches(/^(?=.{1,255}$)[\dA-Za-z](?:[\w.-]*[\dA-Za-z])?$/u))

// PEP 503's: any case, and a run of `-`, `_` and `.` one `-`.
export const normalName = (name) => name.toLowerCase().replaceAll(/[-_.]+/gu, '-')

// PEP 440's: a bound with no local part is held against a version without
// its own, so 2.7.1+cu118 is 2.7.1.
export const compareToBound = (version, bound) => compareVersions(bound.includes('+') ? version : version.split('+')[0], bound)

const PART = /^\s*(<=|>=|<|>|=)?\s*(\S+)\s*$/u
const OPERATORS = {
  __proto__: null,
  '=': (cmp) => cmp === 0,
  '<': (cmp) => cmp < 0,
  '<=': (cmp) => cmp <= 0,
  '>': (cmp) => cmp > 0,
  '>=': (cmp) => cmp >= 0,
}

function requirementsOf(text) {
  if (text.length > 1024) return undefined
  const parts = text.split(',').map((part) => PART.exec(part))
  if (parts.some((match) => match === null || !isVersion(match[2]))) return undefined
  return parts.map(([, operator = '=', against]) => [operator, against])
}

// A pre-release is in a range around it, as for every ecosystem here.
export function readRange(text) {
  const parts = requirementsOf(text)
  return parts && ((version) => parts.every(([operator, against]) => OPERATORS[operator](compareToBound(version, against))))
}

export const lowerBoundsBelow = (range, version) => requirementsOf(range)?.every(([operator, against]) => (operator === '>=' || operator === '>') && compareVersions(against, version) < 0) === true

// None where it has an epoch, which no line spans.
export function releaseOf(version) {
  const { epoch, release } = parseVersion(version)
  return epoch === '0' ? release.map(BigInt) : undefined
}
