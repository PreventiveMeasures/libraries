// PEP 508 as packaging reads it, a marker for its grammar alone.

import { LockfileError, quote } from '../error.js'
import { checker, string } from '../toml/shape.js'
import { isSpecifiers, trimBlanks } from './pep440.js'

// A distribution's name, and the form PEP 503 makes of it, an extra's and a
// group's too. ASCII alone, as uv and PyPI take: `iu` would take the long s
// and the Kelvin sign, which lowercases to `k`, and so to another's normal form.
const NAME = /^(?:[\dA-Za-z]|[\dA-Za-z][\w.-]*[\dA-Za-z])$/u
const NORMAL = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u

export const isName = (name) => NAME.test(name)
export const normalName = (name) => name.toLowerCase().replace(/[-_.]+/gu, '-')

export const checkName = checker(isName, 'a package name')

export function checkNormalName(value, where) {
  if (!NORMAL.test(string(value, where))) {
    throw new LockfileError(isName(value) ? `${quote(value)} is not a name in normal form, ${quote(normalName(value))}` : `${quote(value)} is not a name`, where)
  }
  return value
}

// PEP 508's variables, with `extras` and `dependency_groups`, which
// pylock.toml's markers test.
const VARIABLES = new Set([
  'python_version', 'python_full_version', 'os_name', 'sys_platform', 'platform_release', 'platform_system', 'platform_version',
  'platform_machine', 'platform_python_implementation', 'implementation_name', 'implementation_version', 'extra', 'extras', 'dependency_groups',
])
const KEYWORDS = new Set(['and', 'or', 'in', 'not'])

const TOKEN = /[ \t]*(?:([()])|('[^']*'|"[^"]*")|(===|==|!=|<=|>=|~=|<|>)|([A-Za-z_][\w.]*)|(.|$))/gsuy
const MAX_DEPTH = 64

function tokenize(text) {
  const tokens = []
  for (const [, bracket, quoted, operator, word, end] of text.matchAll(TOKEN)) {
    if (end === '') break
    if (bracket !== undefined) tokens.push(bracket)
    else if (quoted !== undefined) tokens.push('string')
    else if (operator !== undefined) tokens.push('op')
    else if (KEYWORDS.has(word)) tokens.push(word)
    else if (VARIABLES.has(word)) tokens.push('variable')
    else return undefined
  }
  return tokens
}

// marker_or; for whether it reads, `and` and `or` are alike.
function readOr(tokens, pos, depth) {
  let at = readExpression(tokens, pos, depth)
  while (at !== -1 && (tokens[at] === 'and' || tokens[at] === 'or')) at = readExpression(tokens, at + 1, depth)
  return at
}

const operands = (left, right) => (left === 'variable' && right === 'string') || (left === 'string' && right === 'variable')

function readExpression(tokens, pos, depth) {
  if (tokens[pos] === '(') {
    if (depth >= MAX_DEPTH) return -1
    const at = readOr(tokens, pos + 1, depth + 1)
    return at !== -1 && tokens[at] === ')' ? at + 1 : -1
  }
  const op = tokens[pos + 1]
  const width = op === 'op' || op === 'in' ? 1 : op === 'not' && tokens[pos + 2] === 'in' ? 2 : 0
  return width > 0 && operands(tokens[pos], tokens[pos + 1 + width]) ? pos + 1 + width + 1 : -1
}

function isMarker(text) {
  const tokens = /[[\p{Cc}\p{Zl}\p{Zp}]--\t]/v.test(text) ? undefined : tokenize(text)
  return tokens !== undefined && tokens.length > 0 && readOr(tokens, 0, 0) === tokens.length
}

export const checkMarker = checker(isMarker, 'an environment marker')

// Poetry writes the marker no environment meets as `<empty>`, and reads it back as that.
export const checkPoetryMarker = (value, where) => (value === '<empty>' ? value : checkMarker(value, where))

// After a URL, PEP 508 wants a space before the `;`.
const REQUIREMENT = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?[ \t]*(?:\[([^\]]*)\])?[ \t]*(.*)$/su

// `isBracketed` is for the versions of a requirement that has them in brackets.
function isRequirement(text, isBracketed = isSpecifiers) {
  const [, extras, tail] = REQUIREMENT.exec(text) ?? []
  if (tail === undefined) return false
  if (extras !== undefined && trimBlanks(extras) !== '' && !extras.split(',').every((extra) => isName(trimBlanks(extra)))) return false
  if (tail.startsWith('@')) {
    const [, url, rest] = /^@[ \t]*([^ \t]*)(.*)$/su.exec(tail)
    const marker = /^(?:[ \t]+;[ \t]*(.*))?$/su.exec(rest)
    return URL.canParse(url) && marker !== null && (marker[1] === undefined || isMarker(marker[1]))
  }
  const sep = tail.indexOf(';')
  let specifiers = trimBlanks(sep === -1 ? tail : tail.slice(0, sep))
  const bracketed = specifiers.startsWith('(')
  if (bracketed) {
    if (!specifiers.endsWith(')')) return false
    specifiers = specifiers.slice(1, -1)
  }
  return (specifiers === '' || (bracketed ? isBracketed : isSpecifiers)(specifiers)) && (sep === -1 || isMarker(trimBlanks(tail.slice(sep + 1))))
}

export const checkRequirementText = checker((text) => isRequirement(text), 'a requirement')

// As Poetry writes one: `>=5.0,!=6.0.*,!=6.1.*` may be the ranges it comes to, `>=5.0,<6.0.dev0 || >=6.2.dev0`.
export const checkPoetryRequirement = checker((text) => isRequirement(text, (versions) => versions.split('||').every(isSpecifiers)), 'a requirement')
