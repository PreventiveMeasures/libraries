// Where yarn 1 fails as it links bins (package-linker.js). The one change
// linking makes to the tree, each target made executable, package.js has
// made. A dependency deduplicated into another's reference links no bins.

import { dirname, join } from '@preventive/vfs/path.js'
import { DeptreeError, quote } from '../error.js'

// As yarn's findNearestInstalledVersionOfPackage looks; paths are from the
// lockfile's directory, `.`.
function finds(name, loc, dir) {
  for (;; dir = dirname(dir)) {
    if (join(dir, name) === loc || join(dir, `node_modules/${name}`) === loc) return true
    if (dir === '.') return false
  }
}

export function checkBinLinks({ placed, patterns, locations, copies, realOf }) {
  for (const { loc, info } of placed) {
    const binLoc = `${loc}/node_modules`
    const realBinLoc = realOf(binLoc)
    for (const pattern of info.ref.dependencies) {
      const dep = patterns.get(pattern)
      if (!locations.has(dep) || !dep.hasBins) continue
      // A workspace is at its links and, as their path resolves, where it is itself.
      const places = dep.kind === 'workspace' ? [...locations.get(dep), dep.workspace.dir] : locations.get(dep)
      // One it has deleted since to make a workspace's link there, whose path it cannot resolve.
      const gone = dep.kind === 'workspace' ? undefined : places.find((at) => !copies.has(at))
      if (gone !== undefined) throw new DeptreeError(`yarn fails on finding no copy of ${quote(dep.name)} at ${quote(gone)} to link the bins of`, quote(loc))
      const found = places.some((at) => finds(dep.name, at, binLoc) || finds(dep.name, at, realBinLoc))
      if (!found) throw new DeptreeError(`yarn finds no copy of ${quote(dep.name)} to link the bins of`, quote(loc))
    }
  }
}
