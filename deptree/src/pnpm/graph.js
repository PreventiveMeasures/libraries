// The graph a pnpm install links, as @pnpm/deps.graph-builder builds it from a frozen lockfile.

import { compareVersions, major as majorOf } from '@preventive/upstream/semver.js'
import { compareNames } from '@preventive/vfs/path.js'
import { DeptreeError, quote } from '../error.js'
import { depPathToFilename } from './filename.js'

const VIRTUAL_STORE = 'node_modules/.pnpm'

// Where pnpm 10 from 10.12.0 and 11 link a `file:` package they do not install, as the host cannot run it: to the
// path of its reference, any peers it is resolved with included, which an alias of another name has not.
const referencedDir = (alias, target) => (target.startsWith(`${alias}@file:`) ? target.slice(alias.length + '@file:'.length) || '.' : undefined)

// Every target but a `link:` is a snapshot, as the lockfile reader ensures.
const childrenOf = (targets, nodes, missing = () => undefined) => new Map(Object.entries(targets)
  .map(([alias, target]) => [alias, target.startsWith('link:') ? target.slice(5) : nodes.get(target)?.dir ?? missing(alias, target)])
  .filter(([, dir]) => dir !== undefined))

// The graph pnpm 12 hoists from, of every snapshot, skipped or not.
function hoistingOf(lockfile, all) {
  const nodes = new Map(all.values().map((node) => [node.dir, { modules: node.modules, children: childrenOf({ ...node.pkg.dependencies, ...node.pkg.optionalDependencies }, all) }]))
  const direct = new Map(Object.keys(lockfile.importers).sort(compareNames).map((id) => {
    const { devDependencies, dependencies, optionalDependencies } = lockfile.importers[id]
    return [id, new Map([...childrenOf({ ...devDependencies, ...dependencies, ...optionalDependencies }, all)].filter(([, dir]) => nodes.has(dir)))]
  }))
  return { nodes, direct }
}

// What pnpm 10 before 10.12.2 hoists from: the references of the lockfile, here those to no installed package too.
function earlyHoistingOf(lockfile, nodes) {
  const referencesOf = (targets) => Object.entries(targets).map(([alias, target]) => [alias, nodes.get(target)?.dir ?? target])
  return {
    nodes: new Map(nodes.values().map((node) => [node.dir, { key: node.key, children: new Map(referencesOf({ ...node.pkg.dependencies, ...node.pkg.optionalDependencies })) }])),
    starts: Object.values(lockfile.importers).flatMap(({ devDependencies, dependencies, optionalDependencies }) => referencesOf({ ...devDependencies, ...dependencies, ...optionalDependencies }).filter(([, to]) => !to.startsWith('link:'))),
    specifiers: Object.keys(lockfile.importers['.']?.specifiers ?? {}),
  }
}

// `direct` has devDependencies first, as pnpm spreads them, for hoisting to
// walk. pnpm 12 hoists from the snapshots instead, where skipped ones hold
// directories too.
export async function buildGraph(lockfile, skipped, maxLength, pnpm) {
  const major = majorOf(pnpm)
  const all = new Map()
  const keyByDir = new Map()
  for (const [key, pkg] of Object.entries(lockfile.packages)) {
    if (major < 12 && skipped.has(key)) continue
    const store = `${VIRTUAL_STORE}/${await depPathToFilename(key, maxLength, pnpm)}`
    const dir = `${store}/node_modules/${pkg.name}`
    if (keyByDir.has(dir)) throw new DeptreeError(`${quote(keyByDir.get(dir))} and ${quote(key)} would be installed in one directory`, quote(dir))
    keyByDir.set(dir, key)
    all.set(key, { key, pkg, name: pkg.name, dir, modules: `${store}/node_modules` })
  }
  const nodes = new Map(all.entries().filter(([key]) => !skipped.has(key)))
  const missing = major < 12 && compareVersions(pnpm, '10.12.0') >= 0 ? referencedDir : undefined
  for (const node of nodes.values()) {
    node.children = childrenOf({ ...node.pkg.dependencies, ...node.pkg.optionalDependencies }, nodes, missing)
  }
  const direct = new Map(Object.entries(lockfile.importers).map(([id, importer]) => [id, childrenOf({ ...importer.devDependencies, ...importer.dependencies, ...importer.optionalDependencies }, nodes, missing)]))
  const hoisting = major >= 12 ? hoistingOf(lockfile, all) : compareVersions(pnpm, '10.12.2') < 0 ? earlyHoistingOf(lockfile, nodes) : undefined
  return { nodes, direct, hoisting }
}
