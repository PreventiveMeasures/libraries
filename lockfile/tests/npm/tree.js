// A lockfile loaded into npm's tree by Arborist, from the npm beside node,
// with the package.json files npm reads beside it.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'
import { write } from './base.js'
import { Arborist } from './reference.js'

// A directory above the project's, for those a lockfile has out of it.
const TOP = mkdtempSync(join(tmpdir(), 'npm-tree-'))
export const ROOT = join(TOP, 'project')
after(() => rmSync(TOP, { recursive: true, force: true }))

const FIELDS = ['workspaces', 'dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta', 'bundleDependencies']

export const isImporter = (location) => !/(?:^|\/)node_modules\//u.test(location)
export const folderOf = (location) => location.split('/').slice(location.split('/').at(-2)?.startsWith('@') ? -2 : -1).join('/')

// `overrides` are the project's, which its lockfile does not record.
export function loadTree(lock, overrides) {
  rmSync(TOP, { recursive: true, force: true })
  for (const [location, entry] of Object.entries(lock.packages)) {
    if (!isImporter(location)) continue
    const manifest = { name: entry.name ?? (location === '' ? 'project' : folderOf(location)), version: entry.version }
    for (const field of FIELDS) manifest[field] = entry[field]
    if (location === '') manifest.overrides = overrides
    mkdirSync(join(ROOT, location), { recursive: true })
    writeFileSync(join(ROOT, location, 'package.json'), JSON.stringify(manifest))
  }
  writeFileSync(join(ROOT, 'package-lock.json'), write(lock))
  return new Arborist({ path: ROOT }).loadVirtual()
}

// Whether npm finds every dependency met. It looks for one that is not from
// every node the project reaches (buildIdealTree's initTree), a bundled one
// too, and through links into the directories in the project (its
// resolveLinks), but for one a package bundles, and for an optional peer,
// which npm ci takes as it is.
export function isMet(tree) {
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
