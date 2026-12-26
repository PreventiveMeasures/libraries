import { LockfileError, at, quote } from '../error.js'
import { fail } from '../lines.js'
import { isGemName, isPlatform } from '../rubygems/gem.js'
import { compareVersions, isVersion, parseRequirement } from '../rubygems/version.js'
import { stringChecker as checker } from '../shape.js'
import { splitLockName } from './syntax.js'

// At most 1024 characters each, more than a file's name takes, which a gem's has
// all three in: V8 hashes a string past 16383 characters by its length alone,
// and a table of many keys that long takes quadratic time.
const upTo1024 = (is) => (text) => text.length <= 1024 && is(text)

const checkGemName = checker(upTo1024(isGemName), 'a gem name')
export const checkVersion = checker(upTo1024(isVersion), 'a version as RubyGems writes one')
export const checkPlatform = checker(upTo1024(isPlatform), 'a platform as RubyGems writes one')

const fullName = ({ name, version, platform = 'ruby' }) => (platform === 'ruby' ? `${name}-${version}` : `${name}-${version}-${platform}`)

function readLockName({ name, version, platform }, where) {
  checkGemName(name, where)
  checkVersion(version, where)
  if (platform === 'ruby') throw new LockfileError('the platform ruby, which Bundler leaves out of a gem of no platform', where)
  if (platform !== undefined) checkPlatform(platform, where)
  return { name, version, platform: platform ?? 'ruby' }
}

// One may be written twice: Gem::Requirement drops a second of the same text
// alone, and keeps both of `">= 1", ">=1"`.
function readRequirements(list, where) {
  for (const [index, text] of list.entries()) {
    if (parseRequirement(text) === undefined) throw new LockfileError(`${quote(text)} is not a requirement as Bundler writes one, "op version"`, where)
    if (index > 0 && text > list[index - 1]) throw new LockfileError(`${quote(text)} after ${quote(list[index - 1])}, where Bundler sorts them backwards`, where)
  }
  const [only] = list
  if (list.length === 1 && only.startsWith('>= ') && compareVersions(only.slice(3), '0') === 0) throw new LockfileError(`${quote(only)}, which Bundler leaves out, as any version`, where)
  return list
}

export function readNamed(list, where, what, read, isSecond = () => false) {
  const named = Object.create(null)
  let prior
  for (const item of list) {
    const here = at(where, item.name)
    checkGemName(item.name, here)
    if (prior !== undefined && item.name <= prior.name && !isSecond(item, prior)) throw new LockfileError(`${item.name === prior.name ? 'listed twice' : `after ${quote(prior.name)}`}, where Bundler sorts ${what} by name`, here)
    prior = item
    named[item.name] = read(readRequirements(item.requirements, here), item, named[item.name])
  }
  return named
}

const written = (requirements) => requirements.join(', ') || '>= 0'

// A gem may depend on one name twice, by two requirements: `polyglot` and
// `polyglot (>= 0.3.1)`, as treetop 1.4.15 does. Bundler sorts the two by
// their requirements in the gem's order, which the lockfile does not keep: so
// they are out of order only where every order of theirs has them so.
function isSecondOf(item, prior) {
  const [before, after] = [prior.requirements, item.requirements]
  return item.name === prior.name && written(before) !== written(after) && written(before.toReversed()) < written(after)
}

// A version must meet both.
function addRequirements(requirements, item, before) {
  if (before === undefined) return requirements
  for (const text of requirements) before.push(text)
  return before
}

export function readSpecs(raw, local) {
  const specs = Object.create(null)
  for (const [index, { specs: list }] of raw.entries()) {
    let prior
    for (const item of list) {
      const key = fullName(item)
      const where = at('specs', key)
      const { name, version, platform } = readLockName(item, where)
      if (name === 'bundler') throw new LockfileError('Bundler itself, which Bundler leaves out of the sources', where)
      if (key in specs) throw new LockfileError(`listed twice, of which Bundler keeps the last alone, at line ${item.number + 1}`, where)
      if (prior !== undefined && key < prior) throw new LockfileError(`after ${quote(prior)}, where Bundler sorts a source's gems by full name`, where)
      prior = key
      if (index === local) throw new LockfileError(`from sources[${index}], which has no remote: Bundler takes it from the gems installed where it runs`, where)
      specs[key] = { name, version, platform, source: index, dependencies: readNamed(item.dependencies, at(where, 'dependencies'), 'a gem\'s dependencies', addRequirements, isSecondOf), checksum: undefined }
    }
  }
  return specs
}

const readChecksum = checker((value) => /^sha256=[\da-f]{64}$/u.test(value), 'a checksum as Bundler writes one, "sha256=" and the hex digest')

// Bundler 4 adds a line of its own gem.
export function readChecksums(lines, specs, sources) {
  let bundler
  let prior
  const listed = new Set()
  for (const { text: line, number } of lines) {
    if (prior !== undefined && line <= prior) throw fail(`${quote(line)} after ${quote(prior)}, where Bundler sorts the checksums, each once`, number)
    prior = line
    const item = splitLockName(line, number, true)
    if (item.name === 'bundler' && item.platform === undefined && bundler === undefined) {
      const { version } = readLockName(item, 'bundlerChecksum')
      if (item.checksum === undefined) throw fail('Bundler itself, without the checksum Bundler writes it with', number)
      bundler = { version, checksum: readChecksum(item.checksum, at('bundlerChecksum', 'checksum')) }
      continue
    }
    const key = fullName(item)
    const named = () => quote(line.split(' ', 2).join(' '))
    if (!(key in specs)) throw fail(`${named()} is no gem of the sources`, number)
    if (listed.has(key)) throw fail(`${named()} a second time, where Bundler lists each gem once`, number)
    listed.add(key)
    const spec = specs[key]
    if (item.checksum === undefined) continue
    const here = at(at('specs', key), 'checksum')
    if (sources[spec.source].type !== 'gem') throw new LockfileError(`a checksum of a gem from a ${sources[spec.source].type} source, which has no .gem to check`, here)
    spec.checksum = readChecksum(item.checksum, here)
  }
  const missing = Object.keys(specs).find((key) => !listed.has(key))
  if (missing !== undefined) throw new LockfileError('not in CHECKSUMS, where Bundler lists every gem', at('specs', missing))
  return bundler
}
