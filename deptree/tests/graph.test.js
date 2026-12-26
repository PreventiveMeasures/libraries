import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parsePnpmLockfile } from '@preventive/lockfile/pnpm.js'
import { buildGraph } from '../src/pnpm/graph.js'
import { hoist } from '../src/pnpm/hoist.js'
import { skippedSnapshots } from '../src/pnpm/install.js'
import { HOST } from './registry.js'

// What is checked here is the order pnpm walks a lockfile in, which
// decides what is left out and what is hoisted.

const I = 'sha512-z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg/SpIdNs6c5H0NE8XYXysP+DGNKHfuwvY7kxvUdBeoGlODJ6+SfaPg=='

// A key as pnpm writes it, quoted where it starts with a scope.
const yaml = (key) => (key.startsWith('@') ? `'${key}'` : key)

// `graph` maps a key to its dependencies; `meta` to YAML for its package.
async function lockfile({ root, graph, meta = {}, snapshotMeta = {} }) {
  const importer = Object.entries(root).map(([kind, aliases]) => `    ${kind}:\n${aliases.map((alias) => `      ${yaml(alias)}:\n        specifier: 1.0.0\n        version: 1.0.0\n`).join('')}`).join('')
  const packages = Object.keys(graph).map((key) => `  ${yaml(key)}:\n    resolution: {integrity: ${I}}\n${meta[key] ?? ''}`).join('\n')
  const snapshots = Object.entries(graph).map(([key, deps]) => {
    const list = Object.entries(deps).map(([alias, version]) => `      ${yaml(alias)}: ${version}\n`).join('')
    const body = `${list === '' ? '' : `    dependencies:\n${list}`}${snapshotMeta[key] ?? ''}`
    return body === '' ? `  ${yaml(key)}: {}\n` : `  ${yaml(key)}:\n${body}`
  }).join('\n')
  return (await parsePnpmLockfile(`lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n${importer}\npackages:\n\n${packages}\nsnapshots:\n\n${snapshots}`)).lockfile
}

const settings = { hoistPattern: ['*'], publicHoistPattern: [] }
const on10 = { host: HOST, settings: {} }
// m cannot run here; k is reached through m before n; all are optional.
const THROUGH_M = {
  graph: { 'k@1.0.0': {}, 'm@1.0.0': { k: '1.0.0' }, 'n@1.0.0': { k: '1.0.0' } },
  meta: { 'm@1.0.0': '    os: [darwin]\n' },
  snapshotMeta: { 'k@1.0.0': '    optional: true\n', 'm@1.0.0': '    optional: true\n', 'n@1.0.0': '    optional: true\n' },
}
const PNPM = { 10: HOST.pnpm, 11: '11.28.2', 12: '12.8.1' }
const hoisted = async (lock, { skipped = new Set(), major = 10, pnpm = PNPM[major] } = {}) => {
  const { nodes, direct, hoisting } = await buildGraph(lock, skipped, 120, pnpm)
  const links = hoist(new Map([...nodes.values()].map((node) => [node.dir, node])), direct, settings, new Map(), pnpm, hoisting)
  return Object.fromEntries([...links].map(([path, dir]) => [path.slice('node_modules/.pnpm/node_modules/'.length), dir.split('/')[2]]))
}

describe('skippedSnapshots', () => {
  it('leaves out an optional package first reached through one left out, as pnpm does', async () => {
    const lock = await lockfile({ root: { optionalDependencies: ['m', 'n'] }, ...THROUGH_M })
    assert.deepEqual([...skippedSnapshots(lock, on10).skipped], ['m@1.0.0', 'k@1.0.0'])
  })

  it('keeps it where it is first reached through one kept', async () => {
    const lock = await lockfile({ root: { dependencies: ['n'], optionalDependencies: ['m'] }, ...THROUGH_M })
    assert.deepEqual([...skippedSnapshots(lock, on10).skipped], ['m@1.0.0'])
  })

  it('installs a package that is not optional, whatever the host', async () => {
    const lock = await lockfile({ root: { dependencies: ['m'] }, graph: { 'm@1.0.0': {} }, meta: THROUGH_M.meta })
    assert.deepEqual([...skippedSnapshots(lock, on10).skipped], [])
    const strict = { host: HOST, settings: { engineStrict: true } }
    assert.throws(() => skippedSnapshots(lock, strict), /^DeptreeError: "m@1\.0\.0": the host does not take its os, cpu or libc/u)
  })

  it('leaves out an optional package whose engines.node the host\'s Node does not take', async () => {
    const lock = await lockfile({ root: { optionalDependencies: ['m'] }, graph: { 'm@1.0.0': {} }, meta: { 'm@1.0.0': '    engines: {node: \'>=99\'}\n' }, snapshotMeta: { 'm@1.0.0': '    optional: true\n' } })
    assert.deepEqual([...skippedSnapshots(lock, on10).skipped], ['m@1.0.0'])
    const newer = { host: HOST, settings: { nodeVersion: '99.0.0' } }
    assert.deepEqual([...skippedSnapshots(lock, newer).skipped], [])
  })
})

// pnpm 11 walks by edges from 11.18.0: an optional one to what the host cannot
// run is not taken, and what a taken package requires is taken whatever the host.
describe('skippedSnapshots for pnpm 11', () => {
  const on = (pnpm) => ({ host: { ...HOST, pnpm, major: 11 }, settings: {} })
  const on11 = on(PNPM[11])
  const skipped11 = (lock, context = on11) => [...skippedSnapshots(lock, context).skipped]

  it('keeps what an installed package reaches, whichever way is walked first', async () => {
    const lock = await lockfile({ root: { optionalDependencies: ['m', 'n'] }, ...THROUGH_M })
    assert.deepEqual(skipped11(lock), ['m@1.0.0'])
    assert.deepEqual(skipped11(lock, on('11.18.0')), ['m@1.0.0'])
    for (const pnpm of ['11.0.0', '11.17.0']) assert.deepEqual(skipped11(lock, on(pnpm)), ['m@1.0.0', 'k@1.0.0'], pnpm)
  })

  it('installs what an installed optional package requires, whatever the host', async () => {
    const lock = await lockfile({ root: { optionalDependencies: ['p'] }, graph: { 'p@1.0.0': { c: '1.0.0' }, 'c@1.0.0': {} }, meta: { 'c@1.0.0': '    os: [darwin]\n' }, snapshotMeta: { 'p@1.0.0': '    optional: true\n', 'c@1.0.0': '    optional: true\n' } })
    assert.deepEqual(skipped11(lock), [])
    assert.deepEqual([...skippedSnapshots(lock, on10).skipped], ['c@1.0.0'], 'pnpm 10 leaves it out')
    assert.deepEqual(skipped11(lock, on('11.18.0')), [])
    for (const pnpm of ['11.0.0', '11.17.0']) assert.deepEqual(skipped11(lock, on(pnpm)), ['c@1.0.0'], pnpm)
    assert.deepEqual([...skippedSnapshots(lock, on11).incompatible], ['c@1.0.0'])
  })

  // As each pnpm here installs: 11 infers one from 11.6.0, and an os named
  // alone is one before 11.28.12 and 12.19, and for a package that declares one.
  it('infers an optional package\'s platform from its name', async () => {
    const names = ['bin-win32-x64', 'bin-linux-x64', 'bin-x64', 'get-windows', 'arm64-tool-darwin']
    const meta = { 'arm64-tool-darwin@1.0.0': '    libc: [glibc]\n' }
    const lock = await lockfile({ root: { optionalDependencies: names }, graph: Object.fromEntries(names.map((name) => [`${name}@1.0.0`, {}])), meta, snapshotMeta: Object.fromEntries(names.map((name) => [`${name}@1.0.0`, '    optional: true\n'])) })
    const later = ['arm64-tool-darwin@1.0.0', 'bin-win32-x64@1.0.0']
    const left = { '11.5.3': [], '11.6.0': [...later, 'get-windows@1.0.0'], '11.28.11': [...later, 'get-windows@1.0.0'], '11.28.12': later, '12.0.0': [...later, 'get-windows@1.0.0'], '12.18.0': [...later, 'get-windows@1.0.0'], '12.19.0': later }
    for (const [pnpm, expected] of Object.entries(left)) assert.deepEqual(skipped11(lock, { host: { ...HOST, pnpm, major: Number(pnpm.slice(0, 2)) }, settings: {} }).sort(), expected, pnpm)
    assert.deepEqual([...skippedSnapshots(lock, on10).skipped], [], 'pnpm 10 infers nothing')
  })

  it('takes a list of exclusions where the host is taken to be more than one thing', async () => {
    const lock = await lockfile({ root: { optionalDependencies: ['m'] }, graph: { 'm@1.0.0': {} }, meta: { 'm@1.0.0': '    os: [\'!win32\']\n' }, snapshotMeta: { 'm@1.0.0': '    optional: true\n' } })
    const wider = { supportedArchitectures: { os: ['current', 'darwin'] } }
    assert.deepEqual(skipped11(lock, { host: { ...HOST, pnpm: PNPM[11], major: 11 }, settings: wider }), [])
    assert.deepEqual([...skippedSnapshots(lock, { host: HOST, settings: wider }).skipped], ['m@1.0.0'], 'pnpm 10 counts the exclusions twice')
  })
})

describe('skippedSnapshots for pnpm 12', () => {
  const on12 = (given = {}) => ({ host: { ...HOST, pnpm: PNPM[12], major: 12 }, settings: given })
  const on11 = (given = {}) => ({ host: { ...HOST, pnpm: PNPM[11], major: 11 }, settings: given })
  const optional = { 'opt@1.0.0': '    optional: true\n', 'bad@1.0.0': '    optional: true\n' }

  it('refuses with engineStrict what an installed package requires that the host cannot run', async () => {
    const lock = await lockfile({ root: { optionalDependencies: ['opt'] }, graph: { 'opt@1.0.0': { bad: '1.0.0' }, 'bad@1.0.0': {} }, meta: { 'bad@1.0.0': "    engines: {node: '>=99'}\n" }, snapshotMeta: optional })
    assert.deepEqual([...skippedSnapshots(lock, on11({ engineStrict: true })).incompatible], ['bad@1.0.0'])
    assert.throws(() => skippedSnapshots(lock, on12({ engineStrict: true })), /^DeptreeError: "bad@1\.0\.0": the host does not take its engines\.node, which engineStrict refuses$/u)
    assert.deepEqual([...skippedSnapshots(lock, on12()).incompatible], ['bad@1.0.0'])
  })

  // As pnpm 12.29.0 and 12.30.0 install.
  it('takes the first entry of a list that names the host\'s, before 12.30', async () => {
    const lock = await lockfile({ root: { optionalDependencies: ['c'] }, graph: { 'c@1.0.0': {} }, meta: { 'c@1.0.0': "    cpu: [x64, '!x64']\n" }, snapshotMeta: { 'c@1.0.0': '    optional: true\n' } })
    const by = (pnpm) => [...skippedSnapshots(lock, { host: { ...HOST, pnpm, major: 12 }, settings: {} }).skipped]
    assert.deepEqual(by('12.29.0'), [])
    assert.deepEqual(by('12.30.0'), ['c@1.0.0'])
    assert.deepEqual([...skippedSnapshots(lock, on11()).skipped], ['c@1.0.0'])
  })

  it('refuses an engines.node npm\'s semver does not read where it decides what is installed', async () => {
    for (const range of ['node >= 0.8', '1.2.3 - x']) {
      const lock = await lockfile({ root: { optionalDependencies: ['e'] }, graph: { 'e@1.0.0': {} }, meta: { 'e@1.0.0': `    engines: {node: '${range}'}\n` }, snapshotMeta: { 'e@1.0.0': '    optional: true\n' } })
      assert.throws(() => skippedSnapshots(lock, on12()), /^DeptreeError: "e@1\.0\.0": its engines\.node, ".+", pnpm 12 reads otherwise than npm's semver, which is not supported$/u, range)
      skippedSnapshots(lock, on11())
    }
    const required = await lockfile({ root: { dependencies: ['e'] }, graph: { 'e@1.0.0': {} }, meta: { 'e@1.0.0': "    engines: {node: 'node >= 0.8'}\n" } })
    assert.deepEqual([...skippedSnapshots(required, on12()).incompatible], ['e@1.0.0'], 'it only warns of one installed anyway')
  })

  // As pnpm 10.34.10, 11.6.0, 11.7.0, 11.29.1, 12.17.0, 12.27.0, 12.28.0, 12.29.0 and 12.30.0 install.
  it('reads a wildcard in engines.node as each pnpm does', async () => {
    const skips = async (pnpm, range, node = HOST.node) => {
      const lock = await lockfile({ root: { optionalDependencies: ['e'] }, graph: { 'e@1.0.0': {} }, meta: { 'e@1.0.0': `    engines: {node: '${range}'}\n` }, snapshotMeta: { 'e@1.0.0': '    optional: true\n' } })
      return skippedSnapshots(lock, { host: { ...HOST, node, pnpm, major: Number(pnpm.split('.')[0]) }, settings: {} }).skipped.size === 1
    }
    for (const range of ['>=10.x.0', 'x.1', '24.x.0', '=24.x.0']) {
      for (const pnpm of ['10.34.10', '11.6.0', '12.17.0', '12.29.0']) assert.equal(await skips(pnpm, range), false, `${pnpm} ${range}`)
      for (const pnpm of ['11.7.0', '11.29.1', '12.30.0']) assert.equal(await skips(pnpm, range), true, `${pnpm} ${range}`)
    }
    for (const range of ['^24.x.0', '~x.1', '>*', '20 - 24.x', '>24.x.0', '<9 || <=24.x.0']) {
      for (const pnpm of ['12.17.0', '12.27.0']) await assert.rejects(skips(pnpm, range), /reads otherwise than npm's semver, which is not supported$/u, range)
      const taken = ['^24.x.0', '~x.1', '>*'].includes(range)
      for (const pnpm of ['12.28.0', '12.29.0']) await (taken ? skips(pnpm, range).then((skipped) => assert.equal(skipped, range === '>*', range)) : assert.rejects(skips(pnpm, range), /reads otherwise/u, range))
      assert.equal(await skips('12.30.0', range), ['>*', '>24.x.0'].includes(range) || range.endsWith('<=24.x.0'), range)
    }
    for (const [pnpm, node, skipped] of [['12.17.0', '24.0.4', true], ['12.29.0', '24.0.4', true], ['12.17.0', '24.0.5', false], ['12.17.0', '24.1.0', false], ['11.6.0', '24.0.4', false], ['12.30.0', '24.0.5', true]]) {
      assert.equal(await skips(pnpm, '>=24.x.5', node), skipped, `${pnpm} on ${node}`)
    }
    for (const range of ['^24.15.x', '^24.x.x', '>=20.x', '*', '<25.x || ~24']) for (const pnpm of ['10.34.10', '11.7.0', '12.0.0', '12.30.0']) assert.equal(await skips(pnpm, range), false, `${pnpm} ${range}`)
    assert.equal(await skips('12.30.0', 'node >= 0.8'), true)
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

  // pnpm recurses down each, and would run out of stack; these do not.
  it('walks, and leaves out of, a chain longer than a stack takes', async () => {
    const N = 20_000
    const graph = Object.fromEntries(Array.from({ length: N }, (_, i) => [`p${i}@1.0.0`, i + 1 < N ? { [`p${i + 1}`]: '1.0.0' } : {}]))
    const lock = await lockfile({ root: { dependencies: ['p0'] }, graph, meta: { [`p${N - 1}@1.0.0`]: '    os: [darwin]\n' }, snapshotMeta: { [`p${N - 1}@1.0.0`]: '    optional: true\n' } })
    assert.deepEqual([...skippedSnapshots(lock, on10).skipped], [`p${N - 1}@1.0.0`])
    for (const major of [10, 11, 12]) assert.equal(Object.keys(await hoisted(lock, { major, skipped: new Set([`p${N - 1}@1.0.0`]) })).length, N - 2, `pnpm ${major}`)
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
    assert.throws(() => hoist(nodes, direct, settings, projects, '12.0.0', hoisting), /^DeptreeError: manifests\["packages\/b"\]\.name: its name and "packages\/a"'s are one with their case folded, of which pnpm 12 hoists one by an order not known here$/u)
    // Where its patterns leave one out, pnpm 12 hoists the other.
    const one = hoist(nodes, direct, { ...settings, hoistPattern: ['*', '!tool'] }, new Map([['packages/a', 'tool'], ['packages/b', 'Tool']]), '12.0.0', hoisting)
    assert.equal(one.get('node_modules/.pnpm/node_modules/Tool'), 'packages/b')
    assert.equal(one.has('node_modules/.pnpm/node_modules/tool'), false)
  })
})

describe('hoist by the graph', () => {
  const links = async (lock, { skipped = new Set(), projects = new Map(), major = 10, pnpm = PNPM[major] } = {}) => {
    const { nodes, direct, hoisting } = await buildGraph(lock, skipped, 120, pnpm)
    const hoistedLinks = hoist(new Map([...nodes.values()].map((node) => [node.dir, node])), direct, settings, projects, pnpm, hoisting)
    return Object.fromEntries([...hoistedLinks].map(([path, dir]) => [path.slice('node_modules/.pnpm/node_modules/'.length), dir.startsWith('node_modules/') ? dir.split('/')[2] : dir]))
  }

  // `@a-c/d@1.0.0` sorts before `@a/b@1.0.0`, and its directory,
  // `@a-c+d@1.0.0`, after `@a+b@1.0.0`.
  it('takes the snapshots of one depth in the order of their directories', async () => {
    const lock = await lockfile({ root: { dependencies: ['@a/b', '@a-c/d'] }, graph: { '@a/b@1.0.0': { q: '1.0.0' }, '@a-c/d@1.0.0': { q: '2.0.0' }, 'q@1.0.0': {}, 'q@2.0.0': {} } })
    assert.equal((await links(lock, { major: 10 })).q, 'q@1.0.0')
  })

  it('takes no alias by a child left out', async () => {
    const graph = {
      'a@1.0.0': { o: '1.0.0', l: 'link:../l' }, 'b@1.0.0': { o: '2.0.0', l: '1.0.0', q: '1.0.0' },
      'o@1.0.0': {}, 'o@2.0.0': {}, 'l@1.0.0': {}, 'q@1.0.0': {}, 's@1.0.0': {}, 's@2.0.0': {}, 'u@1.0.0': { s: '2.0.0' },
    }
    const lock = await lockfile({ root: { dependencies: ['a', 'b', 'u'], optionalDependencies: ['s'] }, graph, snapshotMeta: { 's@1.0.0': '    optional: true\n' } })
    const options = { skipped: new Set(['o@1.0.0', 's@1.0.0']), projects: new Map([['packages/x', 'Q']]) }
    assert.deepEqual(await links(lock, { ...options, major: 10 }), { Q: 'packages/x', l: 'l@1.0.0', o: 'o@2.0.0', q: 'q@1.0.0', s: 's@2.0.0' })
  })

  // As pnpm 10.0.0 to 10.12.1 hoist: by snapshot key, each alias taken by the first child of that name, left out or
  // not, a project's name too, and by whatever the root lists.
  it('hoists from the lockfile for pnpm 10 before 10.12.2', async () => {
    const graph = {
      '@a/b@1.0.0': { o: '1.0.0', x: '1.0.0', l: 'link:../l' }, '@a-c/d@1.0.0': { x: '2.0.0' }, 'b@1.0.0': { o: '2.0.0', l: '1.0.0', q: '1.0.0', s: '2.0.0', y: '1.0.0' },
      'o@1.0.0': {}, 'o@2.0.0': {}, 'l@1.0.0': {}, 'q@1.0.0': {}, 's@1.0.0': {}, 's@2.0.0': {}, 'x@1.0.0': {}, 'x@2.0.0': {}, 'y@1.0.0': {},
    }
    const lock = await lockfile({ root: { dependencies: ['@a/b', '@a-c/d', 'b'], optionalDependencies: ['s'] }, graph, snapshotMeta: { 's@1.0.0': '    optional: true\n' } })
    const options = { skipped: new Set(['o@1.0.0', 's@1.0.0']), projects: new Map([['packages/x', 'Q']]) }
    assert.deepEqual(await links(lock, { ...options, pnpm: '10.12.1' }), { Q: 'packages/x', x: 'x@2.0.0', y: 'y@1.0.0' })
    assert.deepEqual(await links(lock, { ...options, pnpm: '10.12.2' }), { Q: 'packages/x', q: 'q@1.0.0', x: 'x@1.0.0', y: 'y@1.0.0', o: 'o@2.0.0', l: 'l@1.0.0', s: 's@2.0.0' })
  })

  // As pnpm 11.27.1 and 11.28.0 install it.
  it('hoists a package of a project\'s name in another case for pnpm 11 before 11.28', async () => {
    const lock = await lockfile({ root: { dependencies: ['a'] }, graph: { 'a@1.0.0': { q: '1.0.0' }, 'q@1.0.0': {} } })
    const projects = new Map([['packages/x', 'Q']])
    assert.deepEqual(await links(lock, { projects, pnpm: '11.27.1' }), { Q: 'packages/x', q: 'q@1.0.0' })
    assert.deepEqual(await links(lock, { projects, pnpm: '11.28.0' }), { Q: 'packages/x' })
  })
})
