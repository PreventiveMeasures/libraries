import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parsePnpmLockfile } from '@preventive/lockfile/pnpm.js'
import { buildGraph } from '../src/pnpm/graph.js'
import { hoist } from '../src/pnpm/hoist.js'
import { skippedSnapshots } from '../src/pnpm/install.js'
import { I } from './helpers.js'
import { HOST } from './registry.js'

// What is checked here is the order pnpm walks a lockfile in, which
// decides what is left out and what is hoisted.

// A key as pnpm writes it, quoted where it starts with a scope.
const yaml = (key) => (key.startsWith('@') ? `'${key}'` : key)

// `graph` maps a key to its dependencies; `meta` to YAML for its package;
// `optional` lists the keys only optional dependencies reach.
async function lockfile({ root, graph, meta = {}, optional = [] }) {
  const importer = Object.entries(root).map(([kind, aliases]) => `    ${kind}:\n${aliases.map((alias) => `      ${yaml(alias)}:\n        specifier: 1.0.0\n        version: 1.0.0\n`).join('')}`).join('')
  const packages = Object.keys(graph).map((key) => `  ${yaml(key)}:\n    resolution: {integrity: ${I}}\n${meta[key] ?? ''}`).join('\n')
  const snapshots = Object.entries(graph).map(([key, deps]) => {
    const list = Object.entries(deps).map(([alias, version]) => `      ${yaml(alias)}: ${version}\n`).join('')
    const body = `${list === '' ? '' : `    dependencies:\n${list}`}${optional.includes(key) ? '    optional: true\n' : ''}`
    return body === '' ? `  ${yaml(key)}: {}\n` : `  ${yaml(key)}:\n${body}`
  }).join('\n')
  return (await parsePnpmLockfile(`lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n${importer}\npackages:\n\n${packages}\nsnapshots:\n\n${snapshots}`)).lockfile
}

// What pnpm `major` leaves out, and what it installs that the host cannot run.
const checked = (lock, major, settings = {}, node = HOST.node) => {
  const { skipped, incompatible } = skippedSnapshots(lock, { host: { ...HOST, major, node }, settings })
  return { skipped: [...skipped], incompatible: [...incompatible] }
}

// m cannot run here; k is reached through m before n; all are optional.
const THROUGH_M = {
  graph: { 'k@1.0.0': {}, 'm@1.0.0': { k: '1.0.0' }, 'n@1.0.0': { k: '1.0.0' } },
  meta: { 'm@1.0.0': '    os: [darwin]\n' },
  optional: ['k@1.0.0', 'm@1.0.0', 'n@1.0.0'],
}
// A root with m alone, optional, and what the lockfile says of it.
const optionalM = (fields) => lockfile({ root: { optionalDependencies: ['m'] }, graph: { 'm@1.0.0': {} }, meta: { 'm@1.0.0': fields }, optional: ['m@1.0.0'] })
const TAKEN = { skipped: [], incompatible: [] }
const LEFT_OUT = { skipped: ['m@1.0.0'], incompatible: [] }

describe('skippedSnapshots', () => {
  it('leaves out an optional package first reached through one left out, as pnpm does', async () => {
    const lock = await lockfile({ root: { optionalDependencies: ['m', 'n'] }, ...THROUGH_M })
    assert.deepEqual(checked(lock, 10), { skipped: ['m@1.0.0', 'k@1.0.0'], incompatible: [] })
  })

  it('keeps it where it is first reached through one kept', async () => {
    const lock = await lockfile({ root: { dependencies: ['n'], optionalDependencies: ['m'] }, ...THROUGH_M })
    assert.deepEqual(checked(lock, 10), LEFT_OUT)
  })

  it('installs a package that is not optional, whatever the host', async () => {
    const lock = await lockfile({ root: { dependencies: ['m'] }, graph: { 'm@1.0.0': {} }, meta: THROUGH_M.meta })
    assert.deepEqual(checked(lock, 10), { skipped: [], incompatible: ['m@1.0.0'] })
    assert.throws(() => checked(lock, 10, { engineStrict: true }), /^DeptreeError: "m@1\.0\.0": the host does not take its os, cpu or libc/u)
  })

  it('leaves out an optional package whose engines.node the host\'s Node does not take', async () => {
    const lock = await optionalM("    engines: {node: '>=99'}\n")
    assert.deepEqual(checked(lock, 10), LEFT_OUT)
    assert.deepEqual(checked(lock, 10, { nodeVersion: '99.0.0' }), TAKEN)
  })
})

// pnpm 11 walks by edges: an optional one to what the host cannot run is
// not taken, and what a taken package requires is taken whatever the host.
describe('skippedSnapshots for pnpm 11', () => {
  it('keeps what an installed package reaches, whichever way is walked first', async () => {
    const lock = await lockfile({ root: { optionalDependencies: ['m', 'n'] }, ...THROUGH_M })
    assert.deepEqual(checked(lock, 11), LEFT_OUT)
  })

  it('installs what an installed optional package requires, whatever the host', async () => {
    const lock = await lockfile({ root: { optionalDependencies: ['p'] }, graph: { 'p@1.0.0': { c: '1.0.0' }, 'c@1.0.0': {} }, meta: { 'c@1.0.0': '    os: [darwin]\n' }, optional: ['p@1.0.0', 'c@1.0.0'] })
    assert.deepEqual(checked(lock, 11), { skipped: [], incompatible: ['c@1.0.0'] })
    assert.deepEqual(checked(lock, 10), { skipped: ['c@1.0.0'], incompatible: [] }, 'pnpm 10 leaves it out')
  })

  // As pnpm 11.29.0 and 12.25.1 install: an os named alone is no platform,
  // as from 11.28.12 and 12.19, but for a package that declares one.
  it('infers an optional package\'s platform from its name', async () => {
    const names = ['bin-win32-x64', 'bin-linux-x64', 'bin-x64', 'get-windows', 'arm64-tool-darwin']
    const keys = names.map((name) => `${name}@1.0.0`)
    const lock = await lockfile({ root: { optionalDependencies: names }, graph: Object.fromEntries(keys.map((key) => [key, {}])), meta: { 'arm64-tool-darwin@1.0.0': '    libc: [glibc]\n' }, optional: keys })
    assert.deepEqual(checked(lock, 11), { skipped: ['bin-win32-x64@1.0.0', 'arm64-tool-darwin@1.0.0'], incompatible: [] })
    assert.deepEqual(checked(lock, 10), TAKEN, 'pnpm 10 infers nothing')
  })

  it('takes a list of exclusions where the host is taken to be more than one thing', async () => {
    const lock = await optionalM("    os: ['!win32']\n")
    const wider = { supportedArchitectures: { os: ['current', 'darwin'] } }
    assert.deepEqual(checked(lock, 11, wider), TAKEN)
    assert.deepEqual(checked(lock, 10, wider), LEFT_OUT, 'pnpm 10 counts the exclusions twice')
  })
})

describe('skippedSnapshots for pnpm 12', () => {
  it('refuses with engineStrict what an installed package requires that the host cannot run', async () => {
    const lock = await lockfile({ root: { optionalDependencies: ['opt'] }, graph: { 'opt@1.0.0': { bad: '1.0.0' }, 'bad@1.0.0': {} }, meta: { 'bad@1.0.0': "    engines: {node: '>=99'}\n" }, optional: ['opt@1.0.0', 'bad@1.0.0'] })
    const installed = { skipped: [], incompatible: ['bad@1.0.0'] }
    assert.deepEqual(checked(lock, 11, { engineStrict: true }), installed)
    assert.throws(() => checked(lock, 12, { engineStrict: true }), /^DeptreeError: "bad@1\.0\.0": the host does not take its engines\.node, which engineStrict refuses$/u)
    assert.deepEqual(checked(lock, 12), installed)
  })

  it('leaves out what a list excludes, though it names the host\'s first', async () => {
    const lock = await optionalM("    cpu: [x64, '!x64']\n")
    for (const major of [11, 12]) assert.deepEqual(checked(lock, major), LEFT_OUT, String(major))
  })

  // The semver of pnpm 11 and 12 takes no number after a wildcard.
  it('reads engines.node as each pnpm does', async () => {
    for (const [range, node, ten, later] of [
      ['node >= 0.8', '24.15.0', LEFT_OUT, LEFT_OUT], ['1.2.3 - x', '24.15.0', TAKEN, TAKEN], ['^24.x.x', '24.15.0', TAKEN, TAKEN],
      ['>=10.x.0', '24.15.0', TAKEN, LEFT_OUT], ['>=24.x.5', '24.0.4', TAKEN, LEFT_OUT],
    ]) {
      const lock = await optionalM(`    engines: {node: '${range}'}\n`)
      for (const major of [10, 11, 12]) assert.deepEqual(checked(lock, major, {}, node), major === 10 ? ten : later, `${major} ${range}`)
    }
  })
})

// `file:a:b` and `file:a?b` are one directory, `:` and `?` both made `+`,
// until pnpm 11.28.5 and 12.10.0 hash each by its key; pnpm 10 and 11 place
// no snapshot they skip; pnpm 12 hoists from those.
describe('buildGraph', () => {
  it('holds to one directory each only the snapshots pnpm places', async () => {
    const lock = { packages: { 'a@file:a:b': { name: 'a' }, 'a@file:a?b': { name: 'a' } }, importers: { '.': {} } }
    const skipped = new Set(['a@file:a?b'])
    for (const pnpm of ['10.0.0', '11.0.0']) assert.deepEqual([...(await buildGraph(lock, skipped, 120, pnpm)).nodes.keys()], ['a@file:a:b'], pnpm)
    await assert.rejects(buildGraph(lock, skipped, 120, '12.9.1'), /^DeptreeError: "node_modules\/\.pnpm\/a@file\+a\+b\/node_modules\/a": "a@file:a:b" and "a@file:a\?b" would be installed in one directory$/u)
    await assert.rejects(buildGraph(lock, new Set(), 120, '11.28.4'), /would be installed in one directory/u)
    for (const pnpm of ['11.28.5', '12.10.0', '12.25.1', 'v12.25.1']) assert.equal((await buildGraph(lock, new Set(), 120, pnpm)).nodes.size, 2, pnpm)
    assert.ok((await buildGraph(lock, new Set(), 120, 'v12.25.1')).hoisting, 'v12.25.1, as host.pnpm may give it')
  })
})

const PATTERNS = { hoistPattern: ['*'], publicHoistPattern: [] }
// Each alias hoisted, and the store directory, or the project, it links to.
const hoisted = async (lock, { major = 10, skipped = new Set(), projects = new Map() } = {}) => {
  const { nodes, direct, hoisting } = await buildGraph(lock, skipped, 120, `${major}.0.0`)
  const links = hoist(new Map([...nodes.values()].map((node) => [node.dir, node])), direct, PATTERNS, projects, major, hoisting)
  return Object.fromEntries([...links].map(([path, dir]) => [path.slice('node_modules/.pnpm/node_modules/'.length), dir.startsWith('node_modules/') ? dir.split('/')[2] : dir]))
}

describe('hoist', () => {
  it('takes an alias for the shallowest parent first, then by directory', async () => {
    const lock = await lockfile({ root: { dependencies: ['a', 'b'] }, graph: { 'a@1.0.0': { q: '1.0.0' }, 'b@1.0.0': { r: '1.0.0' }, 'r@1.0.0': { q: '2.0.0' }, 'q@1.0.0': {}, 'q@2.0.0': {} } })
    assert.deepEqual(await hoisted(lock), { q: 'q@1.0.0', r: 'r@1.0.0' })
  })

  // pnpm walks each level's next out to the bottom before the level's next
  // node's: `at` is reached under x2 at depth 3 before under y at depth 2,
  // so zs, at depth 2, hoists its q first, though `at` sorts before it.
  it('puts a node at the depth pnpm\'s walk first reaches it at', async () => {
    const graph = {
      'a@1.0.0': { x: '1.0.0' }, 'x@1.0.0': { x2: '1.0.0' }, 'x2@1.0.0': { at: '1.0.0' },
      'b@1.0.0': { y: '1.0.0' }, 'y@1.0.0': { at: '1.0.0', zs: '1.0.0' },
      'at@1.0.0': { q: '1.0.0' }, 'zs@1.0.0': { q: '2.0.0' }, 'q@1.0.0': {}, 'q@2.0.0': {},
    }
    const links = await hoisted(await lockfile({ root: { dependencies: ['a', 'b'] }, graph }))
    assert.equal(links.q, 'q@2.0.0')
  })

  // `@a-c/d@1.0.0` sorts before `@a/b@1.0.0`, and its directory,
  // `@a-c+d@1.0.0`, after `@a+b@1.0.0`.
  it('takes the snapshots of one depth in the order of their directories', async () => {
    const lock = await lockfile({ root: { dependencies: ['@a/b', '@a-c/d'] }, graph: { '@a/b@1.0.0': { q: '1.0.0' }, '@a-c/d@1.0.0': { q: '2.0.0' }, 'q@1.0.0': {}, 'q@2.0.0': {} } })
    assert.deepEqual(await hoisted(lock), { q: 'q@1.0.0' })
  })

  it('takes no alias by a child left out', async () => {
    const graph = {
      'a@1.0.0': { o: '1.0.0', l: 'link:../l' }, 'b@1.0.0': { o: '2.0.0', l: '1.0.0', q: '1.0.0' },
      'o@1.0.0': {}, 'o@2.0.0': {}, 'l@1.0.0': {}, 'q@1.0.0': {}, 's@1.0.0': {}, 's@2.0.0': {}, 'u@1.0.0': { s: '2.0.0' },
    }
    const lock = await lockfile({ root: { dependencies: ['a', 'b', 'u'], optionalDependencies: ['s'] }, graph, optional: ['s@1.0.0'] })
    const links = await hoisted(lock, { skipped: new Set(['o@1.0.0', 's@1.0.0']), projects: new Map([['packages/x', 'Q']]) })
    assert.deepEqual(links, { Q: 'packages/x', l: 'l@1.0.0', o: 'o@2.0.0', q: 'q@1.0.0', s: 's@2.0.0' })
  })

  it('hoists no project for pnpm 10 where no package is installed', async () => {
    const lock = await optionalM('')
    const [skipped, projects] = [new Set(['m@1.0.0']), new Map([['packages/x', 'x']])]
    for (const major of [10, 11, 12]) assert.deepEqual(await hoisted(lock, { major, skipped, projects }), major === 10 ? {} : { x: 'packages/x' }, String(major))
  })

  // pnpm recurses down each, and would run out of stack; these do not.
  it('walks, and leaves out of, a chain longer than a stack takes', async () => {
    const N = 20_000
    const last = `p${N - 1}@1.0.0`
    const graph = Object.fromEntries(Array.from({ length: N }, (_, i) => [`p${i}@1.0.0`, i + 1 < N ? { [`p${i + 1}`]: '1.0.0' } : {}]))
    const lock = await lockfile({ root: { dependencies: ['p0'] }, graph, meta: { [last]: '    os: [darwin]\n' }, optional: [last] })
    assert.deepEqual(checked(lock, 10), { skipped: [last], incompatible: [] })
    for (const major of [10, 11, 12]) assert.equal(Object.keys(await hoisted(lock, { major, skipped: new Set([last]) })).length, N - 2, `pnpm ${major}`)
  })
})

// More than a call takes as arguments, some 125,000, all aliases of one package.
describe('skippedSnapshots of a package with 150,000 dependencies', () => {
  it('walks them, whichever pnpm installs', async () => {
    const aliases = Object.fromEntries(Array.from({ length: 150_000 }, (_, i) => [`z${i}`, 'm@1.0.0']))
    const lock = await lockfile({ root: { dependencies: ['big'] }, graph: { 'big@1.0.0': aliases, 'm@1.0.0': {} }, meta: { 'm@1.0.0': '    os: [darwin]\n' } })
    for (const major of [10, 11, 12]) assert.deepEqual(checked(lock, major), { skipped: [], incompatible: ['m@1.0.0'] }, `pnpm ${major}`)
  })
})

// pnpm 12 hoists from a graph of every snapshot: it walks through opt,
// left out, though it hoists nothing of it, so opt's d@1 comes at depth 0,
// before g's d@2; holds back the root's s, left out, from u's s@2; and
// takes the nodes of one depth in the order of their directories' names,
// foo@1.0.0's before foo@1.0.0-rc.1's, which pnpm 11 has the other way.
describe('hoist for pnpm 12', async () => {
  const graph = {
    'a@1.0.0': { z: '1.0.0' }, 'z@1.0.0': { d: '1.0.0' }, 'f@1.0.0': { g: '1.0.0' }, 'g@1.0.0': { d: '2.0.0' },
    'd@1.0.0': {}, 'd@2.0.0': {}, 'opt@1.0.0': { d: '1.0.0' }, 's@1.0.0': {}, 's@2.0.0': {}, 'u@1.0.0': { s: '2.0.0' },
    'p@1.0.0': { foo: '1.0.0' }, 'q@1.0.0': { foo: '1.0.0-rc.1' }, 'foo@1.0.0': { x: '1.0.0' }, 'foo@1.0.0-rc.1': { x: '2.0.0' }, 'x@1.0.0': {}, 'x@2.0.0': {},
  }
  const lock = await lockfile({ root: { dependencies: ['a', 'f', 'u', 'p', 'q'], optionalDependencies: ['opt', 's'] }, graph })
  const skipped = new Set(['opt@1.0.0', 's@1.0.0'])

  it('hoists as pnpm 12 does, and pnpm 11 otherwise', async () => {
    const both = { z: 'z@1.0.0', g: 'g@1.0.0', foo: 'foo@1.0.0' }
    assert.deepEqual(await hoisted(lock, { skipped, major: 12 }), { ...both, d: 'd@1.0.0', x: 'x@1.0.0' })
    assert.deepEqual(await hoisted(lock, { skipped, major: 11 }), { ...both, d: 'd@2.0.0', x: 'x@2.0.0', s: 's@2.0.0' })
  })

  it('refuses two projects whose names are one folded, both hoisted', async () => {
    const { nodes, direct, hoisting } = await buildGraph(lock, new Set(), 120, '12.0.0')
    const projects = new Map([['packages/a', 'Tool'], ['packages/b', 'tool']])
    assert.throws(() => hoist(nodes, direct, PATTERNS, projects, 12, hoisting), /^DeptreeError: manifests\["packages\/b"\]\.name: its name and "packages\/a"'s are one with their case folded, of which pnpm 12 hoists one by an order not known here$/u)
    // Where its patterns leave one out, pnpm 12 hoists the other.
    const one = hoist(nodes, direct, { ...PATTERNS, hoistPattern: ['*', '!tool'] }, new Map([['packages/a', 'tool'], ['packages/b', 'Tool']]), 12, hoisting)
    assert.equal(one.get('node_modules/.pnpm/node_modules/Tool'), 'packages/b')
    assert.equal(one.has('node_modules/.pnpm/node_modules/tool'), false)
  })
})
