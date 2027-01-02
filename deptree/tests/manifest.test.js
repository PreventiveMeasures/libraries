import assert from 'node:assert/strict'
import { cpuUsage } from 'node:process'
import { describe, it } from 'node:test'
import { createVfs } from '@preventive/vfs'
import { DeptreeError } from '../src/error.js'
import { own, readManifest, readManifests } from '../src/manifest.js'
import { createMatcher } from '../src/matcher.js'
import { matchesGlob } from '../src/glob.js'
import { findWorkspace } from '../src/cargo/workspace.js'
import { PodTree } from '../src/cocoapods/podtree.js'
import { binTargets } from '../src/pnpm/bins.js'
import { reachable } from '../src/pnpm/nm-hoist-graph.js'
import { checkWorkspace } from '../src/pnpm/workspace.js'
import { Hoister } from '../src/yarn1/hoist.js'
import { resolvePeers } from '../src/yarn1/peers.js'
import { resolve } from '../src/yarn1/resolve.js'
import { cpuMs } from './helpers.js'

// What a project's own files may make of a builder, held to bounds: no
// path out of the project, no nesting or chain that runs a recursion out of
// stack, no name read from Object.prototype, no glob that takes a regexp's
// time to backtrack.

const nested = (depth) => `${'{"x":'.repeat(depth)}{}${'}'.repeat(depth)}`

describe('package.json', () => {
  it('given only for the project and directories under it', () => {
    for (const dir of ['../w', 'a/../../w', '', './a', '/a', 'a/', 'a//b']) {
      assert.throws(() => readManifests({ '.': '{}', [dir]: '{}' }), (error) => error instanceof DeptreeError && error.where === `manifests[${JSON.stringify(dir)}]`)
    }
    assert.deepEqual([...readManifests(new Map([['.', '{}'], ['packages/w', '{}']])).keys()], ['.', 'packages/w'])
  })

  it('nested no deeper than any is', () => {
    assert.throws(() => readManifest(nested(20_000), 'm'), /^DeptreeError: m: nested more than 100 deep, which is not supported$/u)
    assert.throws(() => readManifest(`{"a":${'['.repeat(100)}${']'.repeat(100)}}`, 'm'), /nested more than 100 deep/u)
    readManifest(nested(99), 'm')
  })

  it('read for its own names alone', () => {
    const { dependencies } = readManifest('{"dependencies":{"a":"1.0.0"}}', 'm')
    assert.equal(own(dependencies, 'a'), '1.0.0')
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) assert.equal(own(dependencies, name), undefined)
    assert.equal(own(readManifest('{"__proto__":"x"}', 'm'), '__proto__'), 'x')
    assert.equal(own(undefined, 'a'), undefined)
  })
})

describe('a glob or a name pattern', () => {
  // As a regexp, each of these takes hours.
  it('matched in time linear in the name', () => {
    const glob = '*a*a*a*a*a*a*a*a*b'
    const start = cpuUsage()
    assert.equal(createMatcher([glob])('a'.repeat(214)), false)
    assert.equal(matchesGlob(glob, 'a'.repeat(255)), false)
    assert.throws(() => checkWorkspace(['a'.repeat(255)], [glob]), /do not take this directory/u)
    assert.ok(cpuMs(start) < 1000)
  })

  it('matched as pnpm matches a name, and npm and yarn a path', () => {
    const name = createMatcher(['@s/*', 'a*b', '!a-b'])
    assert.deepEqual(['@s/x', '@s/', 'axb', 'a-b', 'ab', 'a\nb', 'a?b'].map(name), [true, true, true, false, true, false, true])
    assert.equal(createMatcher(['a?b'])('axb'), false)
    assert.deepEqual(['x', '.x', 'xy'].map((path) => matchesGlob('?', path)), [true, false, false])
    assert.deepEqual(['a', '.a', 'b/.c', 'b/c'].map((path) => matchesGlob('**/*', path)), [true, false, false, true])
    assert.deepEqual(['.a', 'a.b'].map((path) => matchesGlob('.*', path)), [true, false])
  })
})

describe('a chain of dependencies', () => {
  const chain = (length) => new Map(Array.from({ length }, (_, i) => [`p${i}@1.0.0`, { name: `p${i}`, version: '1.0.0', dependencies: i + 1 < length ? [`p${i + 1}@1.0.0`] : [] }]))

  // yarn's prepass recurses down each, keeping its ancestry.
  it('hoisted by yarn up to a depth no package graph has', () => {
    new Hoister(chain(1000), () => []).prepass(['p0@1.0.0'])
    assert.throws(() => new Hoister(chain(20_000), () => []).prepass(['p0@1.0.0']), /^DeptreeError: "p1000@1\.0\.0": a chain of more than 1000 dependencies is not supported$/u)
  })
})

// Spread into a call, some 125,000 items run it out of stack.
describe('a list of 150,000', () => {
  const N = 150_000
  const all = Array.from({ length: N }, (_, i) => `p${i}`)

  it('of what a package leads to', () => {
    assert.equal(reachable(['a'], (name) => (name === 'a' ? all : [])).size, N + 1)
  })

  it('of the dependencies of a package yarn resolves', () => {
    const packages = Object.fromEntries(all.map((name) => [`${name}@1.0.0`, { name, version: '1.0.0', dependencies: {} }]))
    packages['a@1.0.0'] = { name: 'a', version: '1.0.0', dependencies: Object.fromEntries(all.map((name) => [name, `${name}@1.0.0`])) }
    const { patterns } = resolve({ lockfile: { packages }, workspaces: new Map(), rules: [], isDirectory: () => false, top: [{ pattern: 'a@1.0.0', optional: false }] })
    assert.equal(patterns.size, N + 1)
  })

  it('of the patterns yarn finds a peer by', () => {
    const peer = { name: 'b', version: '1.0.0', patterns: all.map((_, i) => `b@<=${i + 1}`), requests: [{}], asked: [] }
    const ref = { requests: [{}], asked: [] }
    resolvePeers({ patterns: new Map([['b@<=1', peer]]), byName: new Map([['b', ['b@<=1']]]) }, new Map([[ref, { peerDependencies: { b: '*' } }]]))
    assert.equal(ref.asked.length, N)
  })

  it('of the bins of a package, and of one it bundles, pnpm 12 links', () => {
    const dir = 'node_modules/.pnpm/x@1.0.0/node_modules/x'
    const manifestOf = (name, prefix) => ({ name, version: '1.0.0', bin: Object.fromEntries(all.map((bin) => [`${prefix}${bin}`, './cli.js'])) })
    const manifest = manifestOf('x', 'x')
    const read = { 'package.json': manifest, 'cli.js': 'x', 'node_modules/y/package.json': manifestOf('y', 'y'), 'node_modules/y/cli.js': 'y' }
    const files = new Map(Object.entries(read).map(([path, value]) => [path, { data: new TextEncoder().encode(JSON.stringify(value)), mode: 0o644 }]))
    const node = { key: 'x@1.0.0', dir, modules: 'node_modules/.pnpm/x@1.0.0/node_modules', pkg: { hasBin: true, bundledDependencies: ['y'], dependencies: {}, optionalDependencies: {} }, children: new Map(), manifest, files }
    const fixed = binTargets({ nodes: new Map([[dir, node]]), projects: new Map(), direct: new Map(), links: new Map(), publicHoist: new Map(), building: false, peers: true, major: 12 })
    assert.deepEqual([...fixed.get(dir)].sort(), ['cli.js', 'node_modules/y/cli.js'])
  })

  it('of the segments of a link\'s target in a pod', () => {
    const links = new Map([['link', `${'./'.repeat(N)}file`]])
    const tree = new PodTree({ dirs: [], files: new Map([['file', { data: new Uint8Array(), mode: 0o644 }]]), links }, false, 'p')
    assert.equal(tree.exists('link'), true)
  })

  it('of the path dependencies, and of the patches, of a Cargo.toml', () => {
    const crate = (name) => `[package]\nname = "${name}"\nversion = "1.0.0"\n`
    const listed = all.map((name) => `${name} = { path = "../b", package = "b" }\n`).join('')
    const files = { 'Cargo.toml': `${crate('r')}[dependencies]\na = { path = "a" }\n[patch.crates-io]\n${listed.replaceAll('../b', 'b')}`, 'a/Cargo.toml': `${crate('a')}[dependencies]\n${listed}`, 'b/Cargo.toml': crate('b') }
    const { packages } = findWorkspace(createVfs(files), { patch: {}, file: '.cargo/config.toml' }, false)
    assert.deepEqual([...packages.keys()], ['.', 'a', 'b'])
  })
})
