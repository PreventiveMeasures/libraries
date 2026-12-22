import assert from 'node:assert/strict'

import { assertArgs, assertBoolean, assertOneOf, assertRepo, assertVersions, isIterable, optional, sameName } from '../args.js'
import { assertCache } from '../cache.js'
import { CVSS_TAKEN, earliest, isMalware, order, worst } from './common.js'
import { dosOnly } from './dos-only.js'
import { GITHUB } from './actions.js'
import { COCOAPODS, SOLDEER, assertClient, withRepositories } from './github.js'
import { NPM } from './npm.js'
import { CARGO, COMPOSER, GEM, PYPI, SWIFT } from './osv.js'
import { RUBY } from './rubysec.js'

const ECOSYSTEMS = { npm: NPM, cargo: CARGO, composer: COMPOSER, gem: GEM, ruby: RUBY, pypi: PYPI, swift: SWIFT, cocoapods: COCOAPODS, soldeer: SOLDEER, github: GITHUB }
const byNumbers = new Intl.Collator('en', { numeric: true }).compare
const assertEcosystem = assertOneOf(new Set(Object.keys(ECOSYSTEMS)))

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
  for (const key of ['title', 'details', 'statedVector']) {
    const from = joined[key] === undefined && rest.find((row) => row[key] !== undefined)
    if (from) joined[key] = from[key]
  }
  const published = earliest(all.map((row) => row.published))
  if (published !== undefined) joined.published = published
  const severity = worst(all.map((row) => row.severity))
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

// RustSec's `unmaintained` is `info`, if still that once joined, where no source gives a severity. A severity
// no source gives stays unknown, an `unsound` or `notice` one's too.
const withInfo = (row) => (row.informational === 'unmaintained' && row.severity === undefined ? { ...row, severity: 'info' } : row)

// A row as answered, without what absorbing weighed: malware, or else whether it is a denial of service alone,
// where that is told.
function answered(ecosystem, { categories, statedVector, ...row }) {
  const answer = { ecosystem, ...withInfo(row) }
  delete answer[CVSS_TAKEN]
  if (isMalware(answer)) return { ...answer, malware: true }
  const told = dosOnly({ ...answer, categories, statedVector })
  return told === undefined ? answer : { ...answer, dosOnly: told }
}

// Records of other ids that name one as an alias stay rows of their own.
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
    const context = { github: options.github, repoAdvisories: options.repoAdvisories === true, details: options.details === true, osv: options.osv === true, githubAliases: options.githubAliases !== false, known, internal, cache: options.cache }
    const rows = await withRepositories(await find(asked, context), asked, context, ECOSYSTEMS[ecosystem])
    return oneRowPerAdvisory(rows.filter((row) => row.versions.length > 0), asked).map((row) => answered(ecosystem, row))
  }))
  return withEarliestTimes(found.flat()).toSorted((a, b) => order(a.ecosystem, b.ecosystem) || order(a.name, b.name))
}

// A GHSA was published once: each row of it takes the earliest time any gives, of a row kept apart, another package or
// another ecosystem too.
function withEarliestTimes(rows) {
  const times = new Map()
  for (const { ghsa, published } of rows) if (ghsa !== undefined && published !== undefined && !(times.get(ghsa) <= published)) times.set(ghsa, published)
  return rows.map((row) => (times.has(row.ghsa) ? { ...row, published: times.get(row.ghsa) } : row))
}
