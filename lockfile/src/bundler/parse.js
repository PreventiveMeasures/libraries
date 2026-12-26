import { LockfileError, at, quote } from '../error.js'
import { fail } from '../lines.js'
import { platformServed, platformSet } from '../rubygems/gem.js'
import { parseRequirement, satisfiedByAll, satisfies, versionSet } from '../rubygems/version.js'
import { readSources } from './sources.js'
import { checkPlatform, checkVersion, readChecksums, readNamed, readSpecs } from './specs.js'
import { readSections, splitDependency } from './syntax.js'

function required(sections, name) {
  const section = sections.get(name)
  if (section === undefined) throw new LockfileError(`no ${name}, which Bundler always writes`)
  return section
}

function readPlatforms(section) {
  const platforms = section.lines.map(({ text }) => text)
  if (platforms.length === 0) throw fail('no platform under PLATFORMS', section.number)
  for (const [index, platform] of platforms.entries()) {
    const where = `platforms[${index}]`
    if (platform !== 'ruby') checkPlatform(platform, where)
    if (index > 0 && platform <= platforms[index - 1]) throw new LockfileError(`${quote(platform)} after ${quote(platforms[index - 1])}, where Bundler sorts the platforms, each once`, where)
  }
  return platforms
}

function checkPlatforms(specs, platforms) {
  const set = platformSet(platforms)
  for (const [key, { platform }] of Object.entries(specs)) {
    if (platform !== 'ruby' && !platformServed(set, platform)) throw new LockfileError(`of the platform ${quote(platform)}, which no platform of PLATFORMS takes, where Bundler locks a gem for one`, at('specs', key))
  }
}

function readDependencies(section) {
  const list = section.lines.map(({ text, number }) => splitDependency(text, number, true))
  return readNamed(list, 'dependencies', 'the dependencies', (requirements, { pinned }) => ({ requirements, pinned }))
}

// RubyVersion#to_s, of which Bundler 4 leaves out the patchlevel.
const RUBY = /^ruby \d+\.\d+\.\d+(?:\.[\dA-Za-z]+)*(?:p(?:-1|0|[1-9]\d*))?(?: \((?!ruby )[\w.-]+ [\w.-]+\))?$/u

function readOne(section, name) {
  if (section.lines.length !== 1) throw fail(`expected one line under ${name}, found ${section.lines.length}`, section.number)
  return section.lines[0].text
}

// There is no Bundler 3.
const BUNDLERS = /^(?:2\.[2-7]|4\.0)\./u

function readVersions(sections) {
  const [ruby, bundled] = ['RUBY VERSION', 'BUNDLED WITH'].map((name) => (sections.has(name) ? readOne(sections.get(name), name) : undefined))
  if (ruby !== undefined && !RUBY.test(ruby)) throw new LockfileError(`${quote(ruby)} is not a Ruby as Bundler writes one, "ruby 3.3.6p108"`, 'rubyVersion')
  if (bundled !== undefined) checkVersion(bundled, 'bundledWith')
  if (bundled !== undefined && !BUNDLERS.test(bundled)) throw new LockfileError(`${quote(bundled)} is not a version of Bundler from 2.2 to 4.0, which this reader reads`, 'bundledWith')
  return { rubyVersion: ruby, bundledWith: bundled }
}

function readGems(specs) {
  const gems = Object.create(null)
  const byPlatform = new Map()
  for (const [key, spec] of Object.entries(specs)) {
    const keys = (gems[spec.name] ??= [])
    const [prior] = keys
    if (prior !== undefined && specs[prior].source !== spec.source) throw new LockfileError(`from sources[${spec.source}], and ${quote(prior)} from sources[${specs[prior].source}], where Bundler takes a gem from one source`, at('specs', key))
    const twin = byPlatform.get(`${spec.name} ${spec.platform}`)
    if (twin !== undefined) throw new LockfileError(`for the platform of ${quote(twin)}, where Bundler locks one version of a gem for each`, at('specs', key))
    byPlatform.set(`${spec.name} ${spec.platform}`, key)
    keys.push(key)
  }
  return gems
}

// Bundler 2 takes what the Gemfile names no source of from one default: a
// lone `path`'s directory, else the Gemfile's own GEM source, never a git one.
function checkDefaultSource({ specs, gems, dependencies, sources, local }) {
  let first
  for (const [name, { pinned }] of Object.entries(dependencies)) {
    if (pinned || gems[name] === undefined) continue
    const where = at('dependencies', name)
    const index = specs[gems[name][0]].source
    const { type } = sources[index]
    if (type === 'git') throw new LockfileError('from a git source, without the "!" Bundler writes of it', where)
    if (type === 'gem' && local !== -1) throw new LockfileError(`from sources[${index}], where Bundler takes what the Gemfile names no source of from its default, sources[${local}], of no remote`, where)
    first ??= { name, index }
    if (index !== first.index) throw new LockfileError(`from sources[${index}], and ${quote(first.name)} from sources[${first.index}], where Bundler takes what the Gemfile names no source of from its default alone`, where)
  }
}

// Every gem locked under a name must meet it, as Bundler may install any of
// them, by its platform.
function isMet(name, requirements, { versions }) {
  const set = versions.get(name)
  return set === undefined || requirements.every((text) => satisfiedByAll(set, parseRequirement(text)))
}

function checkMet(name, requirements, lock, where) {
  if (isMet(name, requirements, lock)) return
  const { specs, gems } = lock
  for (const key of gems[name]) {
    const unmet = requirements.find((text) => !satisfies(specs[key].version, parseRequirement(text)))
    if (unmet !== undefined) throw new LockfileError(`${quote(unmet)} is not met by ${quote(key)}`, where)
  }
}

// Bundler leaves out the Gemfile's for a platform not locked: one may name no
// gem, or one another gem asks for, at a version the Gemfile's does not take.
function checkGraph({ specs, gems, dependencies }) {
  const versions = new Map(Object.entries(gems).map(([name, keys]) => [name, versionSet(keys.map((key) => specs[key].version))]))
  const lock = { specs, gems, versions }
  const reached = new Set()
  const queue = []
  const visit = (name) => {
    if (name in gems && !reached.has(name)) queue.push(name)
    reached.add(name)
  }
  const unmet = []
  for (const [name, { requirements }] of Object.entries(dependencies)) {
    if (isMet(name, requirements, lock)) visit(name)
    else unmet.push(name)
  }
  while (queue.length > 0) {
    for (const key of gems[queue.pop()]) {
      const from = at(at('specs', key), 'dependencies')
      for (const [name, requirements] of Object.entries(specs[key].dependencies)) {
        const where = at(from, name)
        // Bundler, which the sources leave out, it meets with whichever
        // Bundler runs.
        if (name !== 'bundler' && !(name in gems)) throw new LockfileError('names no gem of the sources', where)
        checkMet(name, requirements, lock, where)
        visit(name)
      }
    }
  }
  for (const name of unmet) {
    if (!reached.has(name)) checkMet(name, dependencies[name].requirements, lock, at('dependencies', name))
  }
  const stray = Object.keys(gems).find((name) => !reached.has(name))
  if (stray !== undefined) throw new LockfileError('nothing depends on it, and Bundler locks what it resolves alone', at('specs', gems[stray][0]))
}

export function parseGemfileLock(text) {
  if (typeof text !== 'string') throw new TypeError('expected a string')
  const { sources: raw, sections } = readSections(text)
  const { sources, local } = readSources(raw)
  const specs = readSpecs(raw, local)
  const platforms = readPlatforms(required(sections, 'PLATFORMS'))
  checkPlatforms(specs, platforms)
  const dependencies = readDependencies(required(sections, 'DEPENDENCIES'))
  const gems = readGems(specs)
  checkDefaultSource({ sources, local, specs, gems, dependencies })
  checkGraph({ specs, gems, dependencies })
  const checksums = sections.get('CHECKSUMS')
  const bundlerChecksum = checksums === undefined ? undefined : readChecksums(checksums.lines, specs, sources)
  return { sources, specs, gems, platforms, dependencies, checksums: checksums !== undefined, bundlerChecksum, ...readVersions(sections) }
}
