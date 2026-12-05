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

// The overrides of the project's package.json, which npm does not write into
// the lockfile: given, a dependency is held to what they make it ask for, as
// npm 11.6.4 and later hold it. Then Arborist, from the npm beside node,
// against this reader, over lockfiles whose versions are edited and given
// overrides at random: where npm finds every dependency met, this reads the
// lockfile, or refuses it as npm's releases or where it reaches a package
// from decide otherwise; where it does not, or fails, this refuses it.

const parse = (lock, overrides, options) => parseNpmLockfile(write(lock), { semver, overrides, ...options })

function refuses(lock, overrides, message, where) {
  assert.throws(() => parse(lock, overrides), (error) => {
    assert.ok(error instanceof LockfileError, error.message)
    assert.equal(error.message, `${where}: ${message}`)
    return true
  })
}

// A project whose `a` asks for `b` 2.2.3 and gets 2.6.6 beneath it, and
// whose `c` asks for `b` ^1.10.0 and gets the one on top.
function project({ nested = '2.6.6', top = '1.11.13', asks = '^1.10.0', root = {} } = {}) {
  return {
    name: 'p',
    version: '1.0.0',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': { name: 'p', version: '1.0.0', dependencies: { a: '^1.0.0', c: '^1.0.0', ...root } },
      'node_modules/a': published('a', '1.0.0', { dependencies: { b: '2.2.3' } }),
      'node_modules/a/node_modules/b': published('b', nested),
      'node_modules/b': published('b', top),
      'node_modules/c': published('c', '1.0.0', { dependencies: { b: asks } }),
    },
  }
}

// `x` 2.0.0, which `x@1` puts where `a` asks for 1.0.0, asks for `x` 3.0.0, and gets `nested`.
function selfAsking(nested) {
  return {
    name: 'p',
    version: '1.0.0',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': { name: 'p', version: '1.0.0', dependencies: { a: '1.0.0' } },
      'node_modules/a': published('a', '1.0.0', { dependencies: { x: '1.0.0' } }),
      'node_modules/x': published('x', '2.0.0', { dependencies: { x: '3.0.0' } }),
      'node_modules/x/node_modules/x': published('x', nested, { dependencies: { x: '3.0.0' } }),
    },
  }
}

const OVERRIDES = { 'b@2': '^2.6.5', 'b@<1.11.4': '1.11.4' }

// Whose `a` asks for `b` by a protocol npm does not read, and gets 2.0.0.
const UNREAD = {
  name: 'p',
  version: '1.0.0',
  lockfileVersion: 3,
  requires: true,
  packages: {
    '': { name: 'p', version: '1.0.0', dependencies: { a: '1.0.0' } },
    'node_modules/a': published('a', '1.0.0', { dependencies: { b: 'workspace:*' } }),
    'node_modules/b': published('b', '2.0.0'),
  },
}

// Whose `a` asks for `b` as 01.0.0, which npm compares with no range, and gets 2.0.0.
const LEADING = {
  name: 'p',
  version: '1.0.0',
  lockfileVersion: 3,
  requires: true,
  packages: {
    '': { name: 'p', version: '1.0.0', dependencies: { a: '1.0.0' } },
    'node_modules/a': published('a', '1.0.0', { dependencies: { b: '01.0.0' } }),
    'node_modules/b': published('b', '2.0.0'),
  },
}

// Whose `a` takes `b` ^2.6.0 too, by acceptDependencies, which npm reads once
// it has read the override's spec.
function accepting() {
  const lock = project()
  lock.packages['node_modules/a'].acceptDependencies = { b: '^2.6.0' }
  return lock
}
const at = (location) => `packages["${location}"].dependencies.b`

describe('a dependency an override makes ask for another spec', () => {
  it('read where the override is given, and refused where not', () => {
    assert.equal(parse(project(), OVERRIDES).packages['node_modules/a/node_modules/b'].version, '2.6.6')
    refuses(project(), undefined, '"2.2.3" is not satisfied by "node_modules/a/node_modules/b", 2.6.6, so npm would install another', at('node_modules/a'))
    refuses(project(), {}, '"2.2.3" is not satisfied by "node_modules/a/node_modules/b", 2.6.6, so npm would install another', at('node_modules/a'))
  })

  it('held to the override\'s spec', () => {
    refuses(project({ nested: '2.5.0' }), OVERRIDES, '"2.2.3", overridden by "b@2" as "^2.6.5", is not satisfied by "node_modules/a/node_modules/b", 2.5.0, so npm would install another', at('node_modules/a'))
    assert.ok(parse(project({ top: '1.11.4' }), OVERRIDES))
  })

  it('or to its own, by a package out of the override\'s range', () => {
    assert.ok(parse(project({ top: '1.11.13' }), OVERRIDES))
    refuses(project({ top: '1.11.3' }), OVERRIDES, '"^1.10.0", overridden by "b@<1.11.4" as "1.11.4", is not satisfied by "node_modules/b", 1.11.3, which is within the override\'s range "<1.11.4", so npm would install another', at('node_modules/c'))
  })

  it('by the first rule of its name, of none whose range its own spec does not meet', () => {
    assert.ok(parse(project({ nested: '2.2.3', top: '1.11.4' }), { 'b@1': '1.11.4', 'b@>=3': '3.0.0' }))
    refuses(project({ nested: '3.0.0' }), { b: '3.0.0', 'b@1': '1.0.0' }, '"^1.10.0", overridden by "b" as "3.0.0", is not satisfied by "node_modules/b", 1.11.13, which is within the override\'s range "*", so npm would install another', at('node_modules/c'))
  })

  it('by the override\'s spec, which npm reads before the edge\'s own, and that only where it is not met', () => {
    assert.ok(parse(UNREAD, { b: '2.0.0' }))
    refuses(UNREAD, { b: '3.0.0' }, '"workspace:*" is of a protocol npm does not read, "workspace:"', at('node_modules/a'))
    refuses(UNREAD, { 'b@2': '2.0.0' }, '"workspace:*" is of a protocol npm does not read, "workspace:"', at('node_modules/a'))
  })

  it('of the rules before the one that applies, each compared, and none after, as npm compares them', () => {
    assert.ok(parse(LEADING, { b: '2.0.0', 'b@1': '3.0.0' }))
    refuses(LEADING, { 'b@1': '3.0.0', b: '2.0.0' }, '"01.0.0" is a range npm cannot compare with the override\'s "1", and it fails', at('node_modules/a'))
  })

  it('of two rules, the first, or that of a package of the name npm reaches the asker through', () => {
    assert.ok(parse(project({ asks: '*' }), OVERRIDES))
    refuses(project({ asks: '*', top: '2.2.3' }), OVERRIDES, '"*", overridden by "b@2" as "^2.6.5", is not satisfied by "node_modules/b", 2.2.3, which is within the override\'s range "2", so npm would install another', at('node_modules/c'))
    // `y` asks for `x` back, reached through `x` 1.0.0, by `x@1`, and, with
    // `b`, through `x` 1.1.0 too, by `x@>=1`.
    const cycle = (withB) => ({
      name: 'p',
      version: '1.0.0',
      lockfileVersion: 3,
      requires: true,
      packages: {
        '': { name: 'p', version: '1.0.0', dependencies: withB ? { a: '^1.0.0', b: '^1.0.0' } : { a: '^1.0.0' } },
        'node_modules/a': published('a', '1.0.0', { dependencies: { x: '^1.0.0' } }),
        ...withB ? {
          'node_modules/b': published('b', '1.0.0', { dependencies: { x: '2.0.0' } }),
          'node_modules/b/node_modules/x': published('x', '1.1.0', { dependencies: { y: '1.0.0' } }),
        } : {},
        'node_modules/x': published('x', '1.0.0', { dependencies: { y: '1.0.0' } }),
        'node_modules/y': published('y', '1.0.0', { dependencies: { x: '*' } }),
      },
    })
    const rules = { 'x@1': '1.0.0', 'x@>=1': '1.1.0' }
    assert.ok(parse(cycle(false), rules))
    refuses(cycle(true), rules, '"*" is met by the override "x@1" and not by the override "x@>=1", either of which npm may apply by where it reaches the package from or by its release, which is not followed here', 'packages["node_modules/y"].dependencies.x')
  })

  it('`*` and an empty spec leave the spec as it is; `.` at the top is no rule', () => {
    refuses(project(), { b: '*' }, '"2.2.3", overridden by "b" as "2.2.3", is not satisfied by "node_modules/a/node_modules/b", 2.6.6, so npm would install another', at('node_modules/a'))
    refuses(project(), { 'b@2': '' }, '"2.2.3", overridden by "b@2" as "2.2.3", is not satisfied by "node_modules/a/node_modules/b", 2.6.6, so npm would install another', at('node_modules/a'))
    refuses(project(), { '.': '^2.6.5' }, '"2.2.3" is not satisfied by "node_modules/a/node_modules/b", 2.6.6, so npm would install another', at('node_modules/a'))
  })

  it('by the rule npm reaches the asker through, of its name, whose range its own spec does not meet', () => {
    const rules = { 'x@1': '2.0.0' }
    assert.ok(parse(selfAsking('2.0.0'), rules))
    assert.ok(parse(selfAsking('3.0.0'), rules))
    refuses(selfAsking('4.0.0'), rules, '"3.0.0", overridden by "x@1" as "2.0.0", is not satisfied by "node_modules/x/node_modules/x", 4.0.0, so npm would install another', 'packages["node_modules/x"].dependencies.x')
  })
})

describe('what the project asks for itself', () => {
  it('npm fails to override, and takes an override that leaves it as it is', () => {
    refuses(project({ root: { b: '^1.10.0' } }), OVERRIDES, '"^1.10.0" is overridden by "b@<1.11.4" as "1.11.4", and npm refuses to override what the project asks for itself', 'packages[""].dependencies.b')
    assert.ok(parse(project({ root: { b: '^1.10.0' } }), { 'b@<1.11.4': '^1.10.0', 'b@2': '^2.6.5' }))
  })

  it('is what `$name` asks for, and else what asks has', () => {
    refuses(project({ root: { b: '^1.10.0' } }), { b: '$b' }, '"2.2.3", overridden by "b" as "^1.10.0", is not satisfied by "node_modules/a/node_modules/b", 2.6.6, so npm would install another', at('node_modules/a'))
    const root = project({ root: { x: '^2.6.0' } })
    root.packages['node_modules/x'] = published('x', '2.6.0')
    assert.ok(parse(root, { 'b@2': '$x' }))
    const own = project()
    own.packages['node_modules/a'].dependencies.x = '^2.6.0'
    own.packages['node_modules/a/node_modules/x'] = published('x', '2.6.0')
    assert.ok(parse(own, { 'b@2': '$x' }))
    refuses(project(), { 'b@2': '$x' }, 'the override "b@2" asks for the spec of "x", which neither the project nor what asks has, and npm fails on it', at('node_modules/a'))
    refuses(accepting(), { 'b@2': '$x' }, 'the override "b@2" asks for the spec of "x", which neither the project nor what asks has, and npm fails on it', at('node_modules/a'))
    assert.ok(parse(accepting(), { 'b@2': '9.0.0' }))
  })
})

describe('a directory a link leads to', () => {
  // BASE's workspace asks for `b` ^2.0.0, which 2.0.0 beneath it meets.
  it('held both with the override and without it, as npm 11.14 and later pass the overrides on through a link at times', () => {
    assert.ok(parse(BASE, { 'b@2': '^2.0.0' }))
    const message = '"^2.0.0" is met without an override and not by the override "b@2", either of which npm may apply by where it reaches the package from or by its release, which is not followed here'
    refuses(BASE, { 'b@2': '2.1.0' }, message, 'packages["packages/ws"].dependencies.b')
    assert.throws(() => parse(BASE, { 'b@2': '2.1.0' }, { npm: '11.14.0' }), { message: `packages["packages/ws"].dependencies.b: ${message}` })
    assert.ok(parse(BASE, { 'b@2': '2.1.0' }, { npm: '11.13.0' }))
  })
})

describe('of version 2, the tree for npm 6', () => {
  it('asks for what the override makes a package ask for', () => {
    const lock = structuredClone(BASE_V2)
    delete lock.packages.d.dependencies
    delete lock.dependencies.d.requires
    const overrides = { 'b@^1.0.0': '1.0.0' }
    refuses(lock, overrides, 'expected "1.0.0", as an override makes what "node_modules/a" asks for, found the string "^1.0.0"', 'dependencies.a.requires.b')
    lock.dependencies.a.requires.b = '1.0.0'
    assert.ok(parse(lock, overrides))
  })
})

describe('the overrides given', () => {
  it('a mapping of a name, or a name and a range, to a spec', () => {
    const throws = (overrides, message, options) => assert.throws(() => parse(project(), overrides, options), { name: 'TypeError', message })
    throws([], 'overrides: expected the project\'s package.json overrides, a mapping')
    throws({ a: { b: '2' } }, 'overrides["a"]: expected a spec; nested overrides, which npm\'s releases apply otherwise, are not read')
    throws({ b: null }, 'overrides["b"]: expected a spec; nested overrides, which npm\'s releases apply otherwise, are not read')
    throws({ 'b@latest': '1.0.0' }, 'overrides["b@latest"]: expected a range or a version after the name')
    throws({ 'B c': '1.0.0' }, 'overrides["B c"]: expected a package name, and a range after an "@"')
  })

  it('where versions are checked, as npm 11.6.4 and later apply them', () => {
    const throws = (options, message) => assert.throws(() => parse(project(), OVERRIDES, options), { name: 'TypeError', message })
    throws({ checkVersions: false }, 'overrides: npm tells which apply by versions, so they need checkVersions')
    throws({ semver: { ...semver, intersects: undefined } }, 'semver: expected the semver package, with intersects, which overrides need')
    throws({ npm: '10.9.3' }, 'overrides: npm 10.9.3 applies them otherwise than npm 11.6.4 and later, as read here')
    throws({ npm: '11.6.3' }, 'overrides: npm 11.6.3 applies them otherwise than npm 11.6.4 and later, as read here')
    assert.ok(parse(project(), OVERRIDES, { npm: '11.6.4' }))
    assert.ok(parse(project(), {}, { checkVersions: false, npm: '10.9.3' }))
  })

  it('not read of version 1', () => {
    const v1 = { name: 'p', version: '1.0.0', lockfileVersion: 1, requires: true, dependencies: {} }
    refuses(v1, OVERRIDES, '1, as npm 6 writes it, which reads no overrides: not read with them here', 'lockfileVersion')
  })
})

// The differential half.
const TOP = mkdtempSync(join(tmpdir(), 'npm-overrides-'))
const ROOT = join(TOP, 'project')
after(() => rmSync(TOP, { recursive: true, force: true }))

const LISTS = ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies', 'peerDependenciesMeta', 'bundleDependencies', 'workspaces']
const isImporter = (location) => !/(?:^|\/)node_modules\//u.test(location)
const folderOf = (location) => location.split('/').slice(location.split('/').at(-2)?.startsWith('@') ? -2 : -1).join('/')

// The package.json npm reads for each directory, the project's with the overrides.
function lay(lock, overrides) {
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
}

// Whether npm finds every dependency met, as arborist.test.js has it, or fails.
async function npmOf(lock, overrides) {
  lay(lock, overrides)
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
}

const SOURCES = [BASE, project(), ...['npm-11', 'npm-11-flags'].map((name) => JSON.parse(fixture(name)))]
const REGISTRY = 'https://registry.npmjs.org/'

// Half the time, one registry package of its folder's name given a version
// about its own, and the rule to put first, of its name and that version.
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

// Rules mostly of a package the project does not ask for itself, which npm
// refuses to override, to one of its versions in the lockfile; now and then
// two of one name.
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

describe('whatever npm installs with the overrides as the lockfile says, is read here', () => {
  // As the npm beside node, if it applies them as read here.
  let skip = false
  try {
    parse(project(), { 'b@2': '^2.6.5' }, { npm: npmVersion })
  } catch (error) {
    skip = `npm ${npmVersion}: ${error.message}`
  }
  it('the lockfiles with versions edited and overrides given', { skip }, async () => {
    const rand = random(0x0FE5)
    const counts = { met: 0, overridden: 0, refused: 0, failed: 0 }
    for (let round = 0; round < 400; round++) {
      const source = rand.pick(SOURCES)
      const { lock, first } = edited(rand, source)
      const overrides = overridesOf(rand, lock, first)
      const label = `round ${round}: ${JSON.stringify(overrides)}`
      let met
      try {
        met = await npmOf(lock, overrides)
      } catch (error) {
        met = error
      }
      let read
      try {
        read = parse(lock, overrides, { npm: npmVersion })
      } catch (error) {
        if (!(error instanceof LockfileError)) throw error
        read = error
      }
      if (met instanceof Error) {
        counts.failed++
        assert.ok(read instanceof LockfileError, `${label}: npm fails (${met.message}), read here`)
      } else if (met) {
        if (read instanceof LockfileError) assert.match(read.message, /which is not followed here/u, `${label}: npm installs it as it is, refused here`)
        else {
          counts.met++
          if (!attemptRead(lock)) counts.overridden++
        }
      } else {
        counts.refused++
        assert.ok(read instanceof LockfileError, `${label}: npm would install another, read here`)
      }
    }
    for (const [what, count] of Object.entries(counts)) assert.ok(count >= 10, `too few ${what}: ${JSON.stringify(counts)}`)
  })

  // npm gives `x` the set of `a`'s rule or `b`'s, and holds the other edge
  // to it: sets of flat overrides never conflict, though `x` asks for more.
  it('a package reached through two the overrides apply to, of each one\'s set', { skip }, async () => {
    const lock = {
      name: 'p',
      version: '1.0.0',
      lockfileVersion: 3,
      requires: true,
      packages: {
        '': { name: 'p', version: '1.0.0', dependencies: { a: '1.0.0', b: '1.0.0' } },
        'node_modules/a': published('a', '1.0.0', { dependencies: { x: '1.0.0' } }),
        'node_modules/b': published('b', '1.0.0', { dependencies: { x: '1.0.0' } }),
        'node_modules/x': published('x', '1.0.0', { dependencies: { y: '^1.0.0' } }),
        'node_modules/y': published('y', '1.0.0'),
      },
    }
    for (const overrides of [{ a: '$a', b: '$b' }, { a: '1.0.0', b: '1.0.0' }, { a: '$a', b: '$b', y: '1.0.0' }]) {
      assert.equal(await npmOf(lock, overrides), true, JSON.stringify(overrides))
      assert.ok(parse(lock, overrides, { npm: npmVersion }))
    }
  })

  // Edge#spec applies `x@1` where `x` 2.0.0 asks for 3.0.0, out of its range.
  it('a package asking for one of the name of the rule npm reaches it by', { skip }, async () => {
    for (const [nested, met] of [['2.0.0', true], ['3.0.0', true], ['4.0.0', false]]) {
      const lock = selfAsking(nested)
      assert.equal(await npmOf(lock, { 'x@1': '2.0.0' }), met, nested)
      assert.equal(attemptRead(lock, { 'x@1': '2.0.0' }, { npm: npmVersion }), met, nested)
    }
  })

  it('a package acceptDependencies takes, of an override npm reads or fails to', { skip }, async () => {
    assert.equal(await npmOf(accepting(), { 'b@2': '9.0.0' }), true)
    assert.ok(parse(accepting(), { 'b@2': '9.0.0' }, { npm: npmVersion }))
    await assert.rejects(npmOf(accepting(), { 'b@2': '$x' }), /Unable to resolve reference \$x/u)
    assert.equal(attemptRead(accepting(), { 'b@2': '$x' }, { npm: npmVersion }), false)
  })

  it('a spec npm compares with no range, by the rules before the one that applies', { skip }, async () => {
    assert.equal(await npmOf(LEADING, { b: '2.0.0', 'b@1': '3.0.0' }), true)
    assert.ok(parse(LEADING, { b: '2.0.0', 'b@1': '3.0.0' }, { npm: npmVersion }))
    await assert.rejects(npmOf(LEADING, { 'b@1': '3.0.0', b: '2.0.0' }), /Invalid comparator: 01\.0\.0/u)
    assert.equal(attemptRead(LEADING, { 'b@1': '3.0.0', b: '2.0.0' }, { npm: npmVersion }), false)
  })

  it('a spec npm does not read, by an override npm needs it for or not', { skip }, async () => {
    assert.equal(await npmOf(UNREAD, { b: '2.0.0' }), true)
    assert.ok(parse(UNREAD, { b: '2.0.0' }, { npm: npmVersion }))
    await assert.rejects(npmOf(UNREAD, { 'b@2': '2.0.0' }), { code: 'EUNSUPPORTEDPROTOCOL' })
    assert.equal(attemptRead(UNREAD, { 'b@2': '2.0.0' }, { npm: npmVersion }), false)
  })
})

function attemptRead(lock, overrides, options) {
  try {
    parse(lock, overrides, options)
    return true
  } catch (error) {
    if (!(error instanceof LockfileError)) throw error
    return false
  }
}
