// As Specification#to_s and Dependency#to_s write them.

import { LockfileError, quote } from '../error.js'
import { parseRequirement } from '../rubygems/version.js'
import { checkerOf, string } from '../shape.js'

const checker = checkerOf(string)

// Printable ASCII but a space, which would end the name, a parenthesis, which
// would start the version, `/` or `\`; no `.` first, which the spec linter refuses.
const SEGMENT = String.raw`(?!\.)[!-'*-.0-[\]-~]+`
const NAME = new RegExp(`^${SEGMENT}(?:/${SEGMENT})*$`, 'u')

// At most 1024 characters, the longest key Psych reads, as a root's name is in
// SPEC CHECKSUMS; any pod's, as V8 hashes a string past 16383 characters by its
// length alone, and a table of many names that long takes quadratic time.
const checkPodName = checker((name) => name.length <= 1024 && NAME.test(name), 'a pod\'s name')

export const rootOf = (name) => name.split('/', 1)[0]

export function checkRootName(name, where) {
  if (checkPodName(name, where).includes('/')) throw new LockfileError(`${quote(name)} is a subspec's name, where a root's is`, where)
  return name
}

// Pod::Version's pattern, once: CocoaPods takes it repeated, and with
// spaces around, none of which a version is written with.
const VERSION = /^\d+(?:\.[\dA-Za-z-]+)*(?:\+[\dA-Za-z.-]+)?$/u

const isVersion = (version) => VERSION.test(version)
const checkVersion = checker(isVersion, 'a version')

export function readPodString(text, where) {
  const m = /^(\S+) \((.+)\)$/u.exec(text)
  if (m === null) throw new LockfileError(`${quote(text)} is not a pod and its version, as CocoaPods writes them`, where)
  const version = checkVersion(m[2], where)
  return { name: checkPodName(m[1], where), version }
}

// As Gem::Requirement#as_list writes them.
function readRequirements(text, where) {
  const requirements = text.split(', ')
  for (const [index, requirement] of requirements.entries()) {
    if (parseRequirement(requirement, isVersion) === undefined) throw new LockfileError(`${quote(requirement)} is not a requirement, as CocoaPods writes one`, where)
    if (index > 0 && requirements[index - 1] > requirement) throw new LockfileError(`${quote(requirement)} after ${quote(requirements[index - 1])}, where CocoaPods sorts requirements`, where)
  }
  if (text === '>= 0') throw new LockfileError('">= 0", which CocoaPods writes as no requirement at all', where)
  return requirements
}

// Of the Podfile's, `Name (from ...)` too: external.js holds `description` to
// the external source.
export function readPodfileDependency(text, where) {
  const m = /^(\S+)(?: \((.+)\))?$/u.exec(text)
  if (m === null) throw new LockfileError(`${quote(text)} is not a dependency, as CocoaPods writes one`, where)
  const name = checkPodName(m[1], where)
  if (m[2]?.startsWith('from `')) return { name, requirements: [], description: m[2] }
  return { name, requirements: m[2] === undefined ? [] : readRequirements(m[2], where), description: undefined }
}

export function readDependency(text, where) {
  const { name, requirements, description } = readPodfileDependency(text, where)
  if (description !== undefined) throw new LockfileError(`${quote(text)} names an external source, which only the Podfile's dependencies do`, where)
  return { name, requirements }
}
