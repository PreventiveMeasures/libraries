// Checks pnpm does not make, of what a lockfile pnpm writes always holds to or
// a tree it installs always is.

import { DeptreeError, quote } from '../error.js'

// A snapshot marked otherwise than pnpm writes would be left out, or kept, where it should not be.
export function checkOptional(lockfile) {
  const required = new Set()
  const reach = (targets) => {
    for (const target of Object.values(targets)) if (!target.startsWith('link:')) required.add(target)
  }
  for (const importer of Object.values(lockfile.importers)) {
    reach(importer.dependencies)
    reach(importer.devDependencies)
  }
  for (const key of required) reach(lockfile.packages[key].dependencies)
  for (const [key, pkg] of Object.entries(lockfile.packages)) {
    if (pkg.optional === required.has(key)) {
      throw new DeptreeError(`marked ${pkg.optional ? 'optional where an importer requires it' : 'required where only optional dependencies reach it'}, which pnpm never writes`, `snapshots[${quote(key)}]`)
    }
  }
}

// A link out of node_modules leads to a project or a `link:` directory, which the tree does not hold.
export function checkLinks(vfs, links) {
  for (const [path, target] of links) {
    if (!target.startsWith('node_modules/') && !target.includes('/node_modules/')) continue
    if (!vfs.isDirectory(`/${path}`)) throw new DeptreeError(`leads to ${quote(target)}, which the tree does not hold`, quote(path))
  }
}
