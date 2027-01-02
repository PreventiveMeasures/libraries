import assert from 'node:assert/strict'
import { cpuUsage } from 'node:process'
import { HOST, sha256, sri } from './registry.js'

// Runs `run` in less than a second of CPU: what the work cost, which a
// machine busy with other tests stretches on the clock and not here.
export function inTime(run) {
  const start = cpuUsage()
  run()
  const { user, system } = cpuUsage(start)
  assert.ok(user + system < 1e6, `${Math.round((user + system) / 1000)} ms`)
}

export const HOST_11 = { ...HOST, pnpm: '11.28.2' }
export const HOST_12 = { ...HOST, pnpm: '12.8.1' }

// The integrity of no bytes, where none is fetched.
export const I = sri('')

export const PATCH = `diff --git a/index.js b/index.js
index 0000000..1111111 100644
--- a/index.js
+++ b/index.js
@@ -1 +1 @@
-module.exports = 1
+module.exports = 2
`

// A pnpm-lock.yaml: `importers` by directory, each its `dep`s by kind, or the
// root's dependencies alone; `packages`, an `entry` each, with more of its
// fields as YAML; `graph` by key each snapshot's dependencies by alias, or
// all its fields as YAML; and more top-level `fields`, as YAML too.
export const dep = (name, version = '1.0.0', specifier = version) => `      ${name}:\n        specifier: ${specifier}\n        version: ${version}\n`
export const HAS_BIN = '    hasBin: true\n'
export const entry = (t, fields = '') => `  ${t.name}@${t.version}:\n    resolution: {integrity: ${t.integrity}}\n${fields}`
export function lockfileOf(importers, packages, graph, { fields = '', autoInstallPeers = true } = {}) {
  const listed = (kind, lines) => (lines.length === 0 ? '' : `    ${kind}:\n${lines.join('')}`)
  const keyed = (key, body) => (body === '' ? `  ${key}: {}\n` : `  ${key}:\n${body}`)
  const section = (name, entries) => (entries.length === 0 ? `${name}: {}\n` : `${name}:\n\n${entries.join('\n')}`)
  const projects = Array.isArray(importers) ? { '.': { dependencies: importers } } : importers
  return [
    "lockfileVersion: '9.0'\n",
    `settings:\n  autoInstallPeers: ${autoInstallPeers}\n  excludeLinksFromLockfile: false\n`,
    ...fields === '' ? [] : [fields],
    section('importers', Object.entries(projects).map(([id, kinds]) => keyed(id, Object.entries(kinds).map(([kind, deps]) => listed(kind, deps)).join('')))),
    section('packages', packages),
    section('snapshots', Object.entries(graph).map(([key, given]) => keyed(key, typeof given === 'string' ? given : listed('dependencies', Object.entries(given).map(([alias, version]) => `      ${alias}: ${version}\n`))))),
  ].join('\n')
}

// The package.json of a root with these dependencies.
export const rootOf = (dependencies, fields) => JSON.stringify({ name: 'root', dependencies, ...fields })

export const tgzs = (calls) => calls.filter((called) => called.endsWith('.tgz'))

// Each path the tree has, with its mode, a file's bytes and a link's target,
// in order, as a lazy tree's are written in another.
export const contents = (vfs, under = '/') => [...vfs.walk('/')].filter(({ path }) => path.startsWith(under)).map(({ path, type }) => {
  if (type === 'symlink') return `${path} -> ${vfs.readlink(path)}`
  return `${path} ${type} ${vfs.lstat(path).mode.toString(8)}${type === 'file' ? ` ${sha256(vfs.readFile(path))}` : ''}`
}).toSorted()

// Each path the tree has, a link with its target, but what is in a copy's own
// files: its node_modules alone.
export const layoutOf = ({ vfs, installed }) => [...vfs.walk('/')]
  .filter(({ path }) => !installed.some((copy) => path.startsWith(`/${copy.path}/`) && !path.startsWith(`/${copy.path}/node_modules/`) && path !== `/${copy.path}/node_modules`))
  .map(({ path, type }) => (type === 'symlink' ? `${path} -> ${vfs.readlink(path)}` : `${path} ${type}`))
