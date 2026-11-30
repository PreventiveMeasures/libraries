import assert from 'node:assert/strict'

import { assertArgs, assertBoolean, assertRepo, assertion, isIterable, optional, sameName } from '../args.js'
import { assertCache } from '../cache.js'
import { SEVERITIES, isMalware, order } from './common.js'
import { GITHUB } from './actions.js'
import { COCOAPODS, SOLDEER, assertClient } from './github.js'
import { NPM } from './npm.js'
import { CARGO, COMPOSER, GEM, PYPI, SWIFT } from './osv.js'
import { RUBY } from './rubysec.js'

const ECOSYSTEMS = { npm: NPM, cargo: CARGO, composer: COMPOSER, gem: GEM, ruby: RUBY, pypi: PYPI, swift: SWIFT, cocoapods: COCOAPODS, soldeer: SOLDEER, github: GITHUB }
const byNumbers = new Intl.Collator('en', { numeric: true }).compare
const assertEcosystem = assertion(`one of ${Object.keys(ECOSYSTEMS).join(', ')}`, (value) => typeof value === 'string' && Object.hasOwn(ECOSYSTEMS, value))
const assertVersions = assertion('a non-empty array', (value) => Array.isArray(value) && value.length > 0)

// Ecosystem -> name -> { versions, github?, internal? }, every package
// checked first. A name is internal where any of its spellings is.
function collect(packages) {
  assert.ok(isIterable(packages), 'advisories: packages must be an iterable of { ecosystem, name, github?, versions }')
  const byEcosystem = new Map()
  const spelled = new Map()
  for (const pkg of packages) {
    assertArgs('advisories', pkg, { ecosystem: assertEcosystem, name: null, github: optional(assertRepo), versions: assertVersions, internal: optional(assertBoolean) }, 'package')
    const { assertName, assertVersion, nameKey } = ECOSYSTEMS[pkg.ecosystem]
    assertName('advisories', 'package.name', pkg.name)
    for (const version of pkg.versions) assertVersion('advisories', 'package.versions', version)
    assert.ok(pkg.ecosystem !== 'github' || pkg.github === undefined, 'advisories: a github package is its own repository, and takes no package.github')
    assert.ok(pkg.ecosystem === 'github' || pkg.internal === undefined, 'advisories: only a github package takes package.internal')
    const named = byEcosystem.get(pkg.ecosystem) ?? byEcosystem.set(pkg.ecosystem, new Map()).get(pkg.ecosystem)
    // A repository's name in any case, a Python package's as PEP 503
    // normalizes it: the first spelling stands.
    const key = nameKey && `${pkg.ecosystem}\0${nameKey(pkg.name)}`
    const name = key ? spelled.get(key) ?? spelled.set(key, pkg.name).get(key) : pkg.name
    const entry = named.get(name) ?? named.set(name, { versions: new Set() }).get(name)
    assert.ok(pkg.github === undefined || entry.github === undefined || sameName(entry.github, pkg.github), `advisories: ${pkg.name} is given two repositories`)
    entry.github ??= pkg.github
    entry.internal ||= pkg.internal === true
    for (const version of pkg.versions) entry.versions.add(version)
  }
  return byEcosystem
}

// Which of an advisory's rows stands for it, first to last.
const SOURCES = ['registry', 'osv', 'packagist', 'rubysec', 'repository']
const worse = (a, b) => (b === undefined || (a !== undefined && SEVERITIES.indexOf(a) < SEVERITIES.indexOf(b)) ? a : b)

// An advisory's rows as one: the first by source, filled from the rest,
// with the worst severity, the highest CVSS, and every range, CWE and
// version. `informational` only where every row has it.
function joinRows(rows, asked) {
  const all = rows.toSorted((a, b) => SOURCES.indexOf(a.source) - SOURCES.indexOf(b.source))
  const [head, ...rest] = all
  const ranges = [...new Set(all.map((row) => row.range).filter((range) => range !== undefined))]
  const versions = new Set(all.flatMap((row) => row.versions))
  const joined = {
    ...head,
    aliases: [...new Set(all.flatMap((row) => row.aliases))].filter((id) => id !== head.id),
    related: [...new Set(all.flatMap((row) => row.related ?? []))].filter((id) => id !== head.id && !all.some((row) => row.aliases.includes(id))),
    cwe: [...new Set(all.flatMap((row) => row.cwe))],
    versions: asked.filter((version) => versions.has(version)),
  }
  if (joined.related.length === 0) delete joined.related
  if (rest.some((row) => row.informational !== head.informational)) delete joined.informational
  for (const key of ['title', 'details']) {
    const from = joined[key] === undefined && rest.find((row) => row[key] !== undefined)
    if (from) joined[key] = from[key]
  }
  const severity = all.map((row) => row.severity).reduce(worse)
  if (severity !== undefined) joined.severity = severity
  const scored = all.filter((row) => row.cvss !== undefined).toSorted((a, b) => b.cvss - a.cvss)[0] ?? all.find((row) => row.cvssVector !== undefined)
  delete joined.cvss
  delete joined.cvssVector
  if (scored?.cvss !== undefined) joined.cvss = scored.cvss
  if (scored?.cvssVector !== undefined) joined.cvssVector = scored.cvssVector
  // A range of none ('') covers every version.
  if (ranges.length > 0) joined.range = ranges.includes('') ? '' : ranges.join(' || ')
  return joined
}

// One row per advisory id; records of other ids that name it as an alias
// stay rows of their own.
function oneRowPerAdvisory(rows, asked) {
  const byId = Map.groupBy(rows, (row) => `${row.name}\0${row.id}`)
  return [...byId.values()].map((same) => (same.length === 1 ? same[0] : joinRows(same, asked.get(same[0].name))))
}

export async function advisories(packages, options = {}) {
  assertArgs('advisories', options, { github: optional(assertClient), repoAdvisories: optional(assertBoolean), details: optional(assertBoolean), osv: optional(assertBoolean), githubAliases: optional(assertBoolean), cache: optional(assertCache) })
  assert.ok(!options.repoAdvisories || options.github, 'advisories: repoAdvisories needs a github client')
  const byEcosystem = collect(packages)
  for (const ecosystem of byEcosystem.keys()) assert.ok(!ECOSYSTEMS[ecosystem].repositoryOnly || options.github, `advisories: ${ecosystem} packages need a github client`)
  const found = await Promise.all([...byEcosystem].map(async ([ecosystem, named]) => {
    const { compare = byNumbers, advisories: find } = ECOSYSTEMS[ecosystem]
    const names = [...named.keys()].toSorted()
    const asked = new Map(names.map((name) => [name, [...named.get(name).versions].toSorted(compare)]))
    const known = new Map(names.filter((name) => named.get(name).github).map((name) => [name, named.get(name).github]))
    const internal = new Set(names.filter((name) => named.get(name).internal))
    const rows = await find(asked, { github: options.github, repoAdvisories: options.repoAdvisories === true, details: options.details === true, osv: options.osv === true, githubAliases: options.githubAliases !== false, known, internal, cache: options.cache })
    return oneRowPerAdvisory(rows.filter((row) => row.versions.length > 0), asked).map((row) => ({ ecosystem, ...row, ...(isMalware(row) && { malware: true }) }))
  }))
  return found.flat().toSorted((a, b) => order(a.ecosystem, b.ecosystem) || order(a.name, b.name))
}
