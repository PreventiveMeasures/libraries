import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { LockfileError, parseNpmLockfile } from '../../npm.js'
import { random } from '../random.js'
import { semver } from '../yarn1/semver.js'
import { BASE, BASE_V2, fixture, published, registry, write } from './base.js'
import { Arborist, npmVersion } from './reference.js'

// The project's overrides, given; then the cases, and lockfiles edited and given overrides at random, held to what
// Arborist, of the npm beside node, makes of them.

const parse = (lock, overrides, options) => parseNpmLockfile(write(lock), { semver, overrides, ...options })

function refusalOf(lock, overrides, options) {
  try {
    parse(lock, overrides, options)
    return undefined
  } catch (error) {
    if (!(error instanceof LockfileError)) throw error
    return error
  }
}

const refuses = (lock, overrides, message, where) => assert.equal(refusalOf(lock, overrides)?.message, `${where}: ${message}`)
const at = (location) => `packages["${location}"].dependencies.b`

const lockOf = (dependencies, packages) => ({ name: 'p', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'p', version: '1.0.0', dependencies }, ...packages } })
const pkg = (name, version, dependencies) => published(name, version, dependencies && { dependencies })

// `a` asks for `b` 2.2.3 and gets 2.6.6 beneath it; `c` asks for `b` ^1.10.0 and gets the one on top.
const project = ({ nested = '2.6.6', top = '1.11.13', asks = '^1.10.0', root = {} } = {}) => lockOf({ a: '^1.0.0', c: '^1.0.0', ...root }, {
  'node_modules/a': pkg('a', '1.0.0', { b: '2.2.3' }),
  'node_modules/a/node_modules/b': pkg('b', nested),
  'node_modules/b': pkg('b', top),
  'node_modules/c': pkg('c', '1.0.0', { b: asks }),
})
const OVERRIDES = { 'b@2': '^2.6.5', 'b@<1.11.4': '1.11.4' }

// `a` asks for `b` as `spec`, and gets 2.0.0.
const asking = (spec) => lockOf({ a: '1.0.0' }, { 'node_modules/a': pkg('a', '1.0.0', { b: spec }), 'node_modules/b': pkg('b', '2.0.0') })

// `x` 2.0.0, which `a` gets for 1.0.0, asks for `x` 3.0.0, and gets `nested`.
const selfAsking = (nested) => lockOf({ a: '1.0.0' }, {
  'node_modules/a': pkg('a', '1.0.0', { x: '1.0.0' }),
  'node_modules/x': pkg('x', '2.0.0', { x: '3.0.0' }),
  'node_modules/x/node_modules/x': pkg('x', nested, { x: '3.0.0' }),
})

function accepting() {
  const lock = project()
  lock.packages['node_modules/a'].acceptDependencies = { b: '^2.6.0' }
  return lock
}

// `x`, reached through both `a` and `b`, which the overrides may apply to alike.
const SIBLINGS = lockOf({ a: '1.0.0', b: '1.0.0' }, {
  'node_modules/a': pkg('a', '1.0.0', { x: '1.0.0' }),
  'node_modules/b': pkg('b', '1.0.0', { x: '1.0.0' }),
  'node_modules/x': pkg('x', '1.0.0', { y: '^1.0.0' }),
  'node_modules/y': pkg('y', '1.0.0'),
})

describe('a dependency an override makes ask for another spec', () => {
  it('read with the override, and refused without', () => {
    assert.equal(parse(project(), OVERRIDES).packages['node_modules/a/node_modules/b'].version, '2.6.6')
    refuses(project(), {}, '"2.2.3" is not satisfied by "node_modules/a/node_modules/b", 2.6.6, so npm would install another', at('node_modules/a'))
  })

  it('a tarball on disk, from the project\'s directory, as Arborist\'s fromPath has an overridden edge ask from', () => {
    const lock = asking('^1.0.0')
    lock.packages['node_modules/b'].resolved = 'file:vendor/b-2.0.0.tgz'
    assert.equal(parse(lock, { b: 'file:vendor/b-2.0.0.tgz' }).packages['node_modules/b'].resolution.tarball, 'file:vendor/b-2.0.0.tgz')
    refuses(lock, {}, '"^1.0.0" is not satisfied by "node_modules/b", 2.0.0, so npm would install another', at('node_modules/a'))
  })

  it('held to the override\'s spec, or to its own by a package out of the override\'s range', () => {
    refuses(project({ nested: '2.5.0' }), OVERRIDES, '"2.2.3", overridden by "b@2" as "^2.6.5", is not satisfied by "node_modules/a/node_modules/b", 2.5.0, so npm would install another', at('node_modules/a'))
    assert.ok(parse(project({ top: '1.11.4' }), OVERRIDES))
    refuses(project({ top: '1.11.3' }), OVERRIDES, '"^1.10.0", overridden by "b@<1.11.4" as "1.11.4", is not satisfied by "node_modules/b", 1.11.3, which is within the override\'s range "<1.11.4", so npm would install another', at('node_modules/c'))
  })

  it('by the first rule that applies, each before it compared', () => {
    assert.ok(parse(project({ nested: '2.2.3', top: '1.11.4' }), { 'b@1': '1.11.4', 'b@>=3': '3.0.0' }))
    refuses(project({ nested: '3.0.0' }), { b: '3.0.0', 'b@1': '1.0.0' }, '"^1.10.0", overridden by "b" as "3.0.0", is not satisfied by "node_modules/b", 1.11.13, which is within the override\'s range "*", so npm would install another', at('node_modules/c'))
    assert.ok(parse(asking('01.0.0'), { b: '2.0.0', 'b@1': '3.0.0' }))
    refuses(asking('01.0.0'), { 'b@1': '3.0.0', b: '2.0.0' }, '"01.0.0" is a range npm cannot compare with the override\'s "1", and it fails', at('node_modules/a'))
  })

  it('by the override\'s spec, and the edge\'s own only where that is not met', () => {
    assert.ok(parse(asking('workspace:*'), { b: '2.0.0' }))
    refuses(asking('workspace:*'), { b: '3.0.0' }, '"workspace:*" is of a protocol npm does not read, "workspace:"', at('node_modules/a'))
    refuses(asking('workspace:*'), { 'b@2': '2.0.0' }, '"workspace:*" is of a protocol npm does not read, "workspace:"', at('node_modules/a'))
  })

  it('`*` and an empty spec leave the spec as it is; `.` at the top is no rule', () => {
    refuses(project(), { b: '*' }, '"2.2.3", overridden by "b" as "2.2.3", is not satisfied by "node_modules/a/node_modules/b", 2.6.6, so npm would install another', at('node_modules/a'))
    refuses(project(), { 'b@2': '' }, '"2.2.3", overridden by "b@2" as "2.2.3", is not satisfied by "node_modules/a/node_modules/b", 2.6.6, so npm would install another', at('node_modules/a'))
    refuses(project(), { '.': '^2.6.5' }, '"2.2.3" is not satisfied by "node_modules/a/node_modules/b", 2.6.6, so npm would install another', at('node_modules/a'))
  })

  it('by the rule of the package npm reaches the asker through', () => {
    assert.ok(parse(selfAsking('3.0.0'), { 'x@1': '2.0.0' }))
    refuses(selfAsking('4.0.0'), { 'x@1': '2.0.0' }, '"3.0.0", overridden by "x@1" as "2.0.0", is not satisfied by "node_modules/x/node_modules/x", 4.0.0, so npm would install another', 'packages["node_modules/x"].dependencies.x')
    assert.ok(parse(project({ asks: '*' }), OVERRIDES))
    refuses(project({ asks: '*', top: '2.2.3' }), OVERRIDES, '"*", overridden by "b@2" as "^2.6.5", is not satisfied by "node_modules/b", 2.2.3, which is within the override\'s range "2", so npm would install another', at('node_modules/c'))
    // `y` asks for `x` back, reached through `x` 1.0.0 by `x@1`, and with `b` through `x` 1.1.0 by `x@>=1` too.
    const cycle = (withB) => lockOf(withB ? { a: '^1.0.0', b: '^1.0.0' } : { a: '^1.0.0' }, {
      'node_modules/a': pkg('a', '1.0.0', { x: '^1.0.0' }),
      ...withB && { 'node_modules/b': pkg('b', '1.0.0', { x: '2.0.0' }), 'node_modules/b/node_modules/x': pkg('x', '1.1.0', { y: '1.0.0' }) },
      'node_modules/x': pkg('x', '1.0.0', { y: '1.0.0' }),
      'node_modules/y': pkg('y', '1.0.0', { x: '*' }),
    })
    const rules = { 'x@1': '1.0.0', 'x@>=1': '1.1.0' }
    assert.ok(parse(cycle(false), rules))
    refuses(cycle(true), rules, '"*" is met by the override "x@1" and not by the override "x@>=1", either of which npm may apply by where it reaches the package from or by its release, which is not followed here', 'packages["node_modules/y"].dependencies.x')
  })
})

describe('what the project asks for itself', () => {
  it('npm fails to override, but to what it is', () => {
    refuses(project({ root: { b: '^1.10.0' } }), OVERRIDES, '"^1.10.0" is overridden by "b@<1.11.4" as "1.11.4", and npm refuses to override what the project asks for itself', 'packages[""].dependencies.b')
    assert.ok(parse(project({ root: { b: '^1.10.0' } }), { 'b@<1.11.4': '^1.10.0', 'b@2': '^2.6.5' }))
  })

  it('is what `$name` asks for, and else what asks has', () => {
    refuses(project({ root: { b: '^1.10.0' } }), { b: '$b' }, '"2.2.3", overridden by "b" as "^1.10.0", is not satisfied by "node_modules/a/node_modules/b", 2.6.6, so npm would install another', at('node_modules/a'))
    const root = project({ root: { x: '^2.6.0' } })
    root.packages['node_modules/x'] = pkg('x', '2.6.0')
    assert.ok(parse(root, { 'b@2': '$x' }))
    const own = project()
    own.packages['node_modules/a'].dependencies.x = '^2.6.0'
    own.packages['node_modules/a/node_modules/x'] = pkg('x', '2.6.0')
    assert.ok(parse(own, { 'b@2': '$x' }))
    const message = 'the override "b@2" asks for the spec of "x", which neither the project nor what asks has, and npm fails on it'
    refuses(project(), { 'b@2': '$x' }, message, at('node_modules/a'))
    refuses(accepting(), { 'b@2': '$x' }, message, at('node_modules/a'))
    assert.ok(parse(accepting(), { 'b@2': '9.0.0' }))
  })
})

describe('a directory a link leads to', () => {
  // BASE's workspace asks for `b` ^2.0.0, which 2.0.0 beneath it meets.
  it('held with the override and without, as npm 11.14 and later pass it on at times', () => {
    assert.ok(parse(BASE, { 'b@2': '^2.0.0' }))
    const message = '"^2.0.0" is met without an override and not by the override "b@2", either of which npm may apply by where it reaches the package from or by its release, which is not followed here'
    refuses(BASE, { 'b@2': '2.1.0' }, message, 'packages["packages/ws"].dependencies.b')
    assert.equal(refusalOf(BASE, { 'b@2': '2.1.0' }, { npm: '11.14.0' })?.message, `packages["packages/ws"].dependencies.b: ${message}`)
    assert.ok(parse(BASE, { 'b@2': '2.1.0' }, { npm: '11.13.0' }))
  })
})

describe('a bundled package', () => {
  // As npm 11.12.1 and 12.2.3 do of what `npm ci` is given.
  it('the project\'s own, overridden by npm 12 and not by npm 11, so by neither where it is not known which', () => {
    const bundling = (nested) => {
      const lock = project({ nested })
      lock.packages[''].bundleDependencies = ['a']
      for (const name of ['node_modules/a', 'node_modules/a/node_modules/b']) lock.packages[name].inBundle = true
      return lock
    }
    const lock = bundling('2.6.6')
    assert.equal(parse(lock, OVERRIDES, { npm: '12.0.0' }).packages['node_modules/a/node_modules/b'].version, '2.6.6')
    const why = (npm, of = lock) => refusalOf(of, OVERRIDES, { npm })?.message
    assert.equal(why('11.21.3'), `${at('node_modules/a')}: "2.2.3" is not satisfied by "node_modules/a/node_modules/b", 2.6.6, so npm would install another`)
    assert.equal(why(undefined), `${at('node_modules/a')}: "2.2.3" is met by the override "b@2" and not without an override, either of which npm may apply by where it reaches the package from or by its release, which is not followed here`)
    const own = bundling('2.2.3')
    assert.equal(why('11.21.3', own), undefined)
    assert.match(why('12.0.0', own), /, overridden by "b@2" as "\^2\.6\.5", is not satisfied by /u)
  })

  it('a dependency\'s, by neither', () => {
    const lock = (b) => lockOf({ t: '1.0.0' }, {
      'node_modules/t': { ...pkg('t', '1.0.0', { b: '*', x: '1.0.0' }), bundleDependencies: ['b', 'x'] },
      'node_modules/t/node_modules/b': { version: b, inBundle: true },
      'node_modules/t/node_modules/x': { version: '1.0.0', inBundle: true, dependencies: { b: '2.2.3' } },
    })
    for (const npm of ['11.21.3', '12.0.0', undefined]) {
      assert.ok(parse(lock('2.2.3'), OVERRIDES, { npm }))
      assert.equal(refusalOf(lock('2.6.6'), OVERRIDES, { npm })?.message, `${at('node_modules/t/node_modules/x')}: "2.2.3" is not satisfied by "node_modules/t/node_modules/b", 2.6.6, so npm would install another`)
    }
  })
})

describe('of version 2, the tree for npm 6', () => {
  it('asks for what the override makes a package ask for', () => {
    const lock = structuredClone(BASE_V2)
    delete lock.packages.d.dependencies
    delete lock.dependencies.d.requires
    const overrides = { 'b@^1.0.0': '1.0.0' }
    refuses(lock, overrides, 'expected "1.0.0", as "node_modules/a" asks for it with the overrides given, found the string "^1.0.0"', 'dependencies.a.requires.b')
    lock.dependencies.a.requires.b = '1.0.0'
    assert.ok(parse(lock, overrides))
  })
})

describe('the overrides given', () => {
  it('a mapping of a name, or a name and a range, to a spec', () => {
    const throws = (overrides, message) => assert.throws(() => parse(project(), overrides), { name: 'TypeError', message })
    throws([], 'overrides: expected the project\'s package.json overrides, a mapping')
    throws({ a: { b: '2' } }, 'overrides["a"]: expected a spec; nested overrides, which npm\'s releases apply otherwise, are not read')
    throws({ b: null }, 'overrides["b"]: expected a spec; nested overrides, which npm\'s releases apply otherwise, are not read')
    throws({ 'b@latest': '1.0.0' }, 'overrides["b@latest"]: expected a range or a version after the name')
    throws({ 'B c': '1.0.0' }, 'overrides["B c"]: expected a package name, and a range after an "@"')
  })

  it('where versions are checked, as npm 11.6.4 and later apply them, and not of version 1', () => {
    const throws = (options, message) => assert.throws(() => parse(project(), OVERRIDES, options), { name: 'TypeError', message })
    throws({ checkVersions: false }, 'overrides: npm tells which apply by versions, so they need checkVersions')
    throws({ semver: { ...semver, intersects: undefined } }, 'semver: expected the semver package, with intersects, which overrides need')
    throws({ npm: '11.6.3' }, 'overrides: npm 11.6.3 applies them otherwise than npm 11.6.4 and later, as read here')
    assert.ok(parse(project(), OVERRIDES, { npm: '11.6.4' }))
    assert.ok(parse(project(), {}, { checkVersions: false, npm: '10.9.3' }))
    const v1 = { name: 'p', version: '1.0.0', lockfileVersion: 1, requires: true, dependencies: {} }
    refuses(v1, OVERRIDES, '1, as npm 6 writes it, which reads no overrides: not read with them here', 'lockfileVersion')
  })
})

const TOP = mkdtempSync(join(tmpdir(), 'npm-overrides-'))
const ROOT = join(TOP, 'project')
after(() => rmSync(TOP, { recursive: true, force: true }))

const LISTS = ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies', 'peerDependenciesMeta', 'bundleDependencies', 'workspaces']
const isImporter = (location) => !/(?:^|\/)node_modules\//u.test(location)
const folderOf = (location) => location.split('/').slice(location.split('/').at(-2)?.startsWith('@') ? -2 : -1).join('/')

// Whether npm finds every dependency met, as arborist.test.js has it; false where it fails.
async function npmMeets(lock, overrides) {
  rmSync(ROOT, { recursive: true, force: true })
  for (const [location, entry] of Object.entries(lock.packages)) {
    if (!isImporter(location)) continue
    const manifest = { name: entry.name ?? (location === '' ? 'project' : folderOf(location)), version: entry.version }
    for (const field of LISTS) if (entry[field] !== undefined) manifest[field] = entry[field]
    if (location === '') manifest.overrides = overrides
    mkdirSync(join(ROOT, location), { recursive: true })
    writeFileSync(join(ROOT, location, 'package.json'), JSON.stringify(manifest))
  }
  writeFileSync(join(ROOT, 'package-lock.json'), write(lock))
  try {
    const tree = await new Arborist({ path: ROOT }).loadVirtual()
    const seen = new Set([tree])
    for (const node of seen) {
      const bundled = node.isProjectRoot || node.isWorkspace ? [] : node.package.bundleDependencies ?? []
      for (const edge of node.edgesOut.values()) {
        if (!bundled.includes(edge.name) && edge.type !== 'peerOptional' && (edge.to === null || !edge.valid)) return false
        const to = edge.to?.target
        if (to !== undefined && to.isDescendantOf(tree)) seen.add(to)
      }
    }
    return true
  } catch {
    return false
  }
}

const SOURCES = [BASE, project(), ...['npm-11', 'npm-11-flags'].map((name) => JSON.parse(fixture(name)))]
const REGISTRY = 'https://registry.npmjs.org/'

// Half the time, one registry package given a version about its own, and a rule of it to put first.
function edited({ next, pick }, source) {
  const lock = structuredClone(source)
  if (next() < 0.5) return { lock, first: undefined }
  const locations = Object.keys(lock.packages).filter((location) => {
    const entry = lock.packages[location]
    return entry.resolved?.startsWith(REGISTRY) && entry.name === undefined && !entry.inBundle
  })
  const location = pick(locations)
  const name = folderOf(location)
  const [major, minor, patch] = lock.packages[location].version.split(/[.-]/u).map(Number)
  const version = pick([`${major}.${minor}.${patch + 1}`, `${major}.${minor + 1}.0`, `${major + 1}.0.0`])
  lock.packages[location] = { ...lock.packages[location], version, resolved: registry(name, version) }
  const first = next() < 0.7 ? [`${name}${pick(['', `@${major}`, `@^${major}.${minor}.${patch}`, `@<${version}`])}`, pick([version, `^${version}`, `~${major}.${minor}`])] : undefined
  return { lock, first }
}

const LISTED = ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies']
const listed = (entry) => LISTED.flatMap((list) => Object.keys(entry[list] ?? {}))

// Rules mostly of a package the project does not ask for itself, to one of its versions; now and then two of a name.
function overridesOf({ next, pick }, lock, first) {
  const own = new Set(listed(lock.packages['']))
  const asked = [...new Set(Object.values(lock.packages).flatMap(listed))]
  const installed = new Map()
  for (const [location, entry] of Object.entries(lock.packages)) {
    if (!entry.resolved?.startsWith(REGISTRY) || entry.name !== undefined) continue
    installed.set(folderOf(location), [...installed.get(folderOf(location)) ?? [], entry.version])
  }
  const names = [...installed.keys()].filter((name) => !own.has(name))
  const overrides = first === undefined ? {} : Object.fromEntries([first])
  const count = Math.floor(next() * 3) + (first === undefined ? 1 : 0)
  for (let i = 0; i < count; i++) {
    let name = next() < 0.8 && names.length > 0 ? pick(names) : pick(asked)
    if (Object.keys(overrides).length > 0 && next() < 0.3) name = Object.keys(overrides).at(-1).replace(/(?<=.)@.*/u, '')
    const v = pick(installed.get(name) ?? ['1.0.0'])
    const major = v.split('.')[0]
    const range = pick(['', '@*', `@${major}`, `@<${v}`, `@>=${v}`, `@^${v}`, `@${v}`, `@~${v}`])
    overrides[`${name}${range}`] = pick([v, v, v, `^${major}.0.0`, '*', '', `$${pick(asked)}`, '$zz-none', 'latest'])
  }
  return overrides
}

const CASES = [
  [project(), OVERRIDES], [project({ nested: '2.5.0' }), OVERRIDES], [project({ top: '1.11.3' }), OVERRIDES],
  [asking('01.0.0'), { b: '2.0.0', 'b@1': '3.0.0' }], [asking('01.0.0'), { 'b@1': '3.0.0', b: '2.0.0' }],
  [asking('workspace:*'), { b: '2.0.0' }], [asking('workspace:*'), { b: '3.0.0' }], [asking('workspace:*'), { 'b@2': '2.0.0' }],
  ...['2.0.0', '3.0.0', '4.0.0'].map((nested) => [selfAsking(nested), { 'x@1': '2.0.0' }]),
  [accepting(), { 'b@2': '9.0.0' }], [accepting(), { 'b@2': '$x' }],
  ...[{ a: '$a', b: '$b' }, { a: '1.0.0', b: '1.0.0' }, { a: '$a', b: '$b', y: '1.0.0' }].map((overrides) => [SIBLINGS, overrides]),
]

describe('read where npm installs it as the lockfile says, and refused where not', () => {
  let skip = false
  try {
    parse(project(), OVERRIDES, { npm: npmVersion })
  } catch (error) {
    skip = `npm ${npmVersion}: ${error.message}`
  }

  it('the cases', { skip }, async () => {
    for (const [index, [lock, overrides]] of CASES.entries()) {
      assert.equal(refusalOf(lock, overrides, { npm: npmVersion }) === undefined, await npmMeets(lock, overrides), `${index}: ${JSON.stringify(overrides)}`)
    }
  })

  it('lockfiles with versions edited and overrides given at random', { skip }, async () => {
    const rand = random(0x0FE5)
    const counts = { met: 0, overridden: 0, refused: 0 }
    for (let round = 0; round < 400; round++) {
      const { lock, first } = edited(rand, rand.pick(SOURCES))
      const overrides = overridesOf(rand, lock, first)
      const label = `round ${round}: ${JSON.stringify(overrides)}`
      const refusal = refusalOf(lock, overrides, { npm: npmVersion })
      if (!await npmMeets(lock, overrides)) {
        counts.refused++
        assert.ok(refusal, `${label}: npm would install another or fails, read here`)
      } else if (refusal === undefined) {
        counts.met++
        if (refusalOf(lock) !== undefined) counts.overridden++
      } else assert.match(refusal.message, /which is not followed here/u, `${label}: npm installs it as it is, refused here`)
    }
    for (const [what, count] of Object.entries(counts)) assert.ok(count >= 10, `too few ${what}: ${JSON.stringify(counts)}`)
  })
})
