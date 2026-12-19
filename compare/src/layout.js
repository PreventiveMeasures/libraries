import { layoutDir, outside, throughRoot } from './root.js'

function rootPaths(base, other, root) {
  const paths = new Map(), taken = new Set()
  let moved = 0
  for (const path of base) {
    const to = throughRoot(root, path)
    if (to === null || !other.has(to)) continue
    paths.set(path, to)
    taken.add(to)
    if (to !== path) moved++
  }
  for (const path of base) {
    if (paths.has(path) || !other.has(path) || taken.has(path)) continue
    paths.set(path, path)
    taken.add(path)
  }
  const paired = paths.size
  for (const path of base) {
    if (paths.has(path)) continue
    let to = throughRoot(root, path) ?? outside(root, path)
    while (other.has(to) || taken.has(to)) to = `../${to}`
    paths.set(path, to)
    taken.add(to)
  }
  return { paths, paired, moved }
}

// The layout through the likeliest root, or through none where no root wins: detectRoot keeps its root alone.
function bestLayout(base, other) {
  const likeliest = (within, from) => {
    const counts = new Map()
    for (const path of within) {
      for (let at = path.indexOf('/'); at !== -1; at = path.indexOf('/', at + 1)) {
        const dir = path.slice(0, at + 1)
        if (from.has(path.slice(at + 1))) counts.set(dir, (counts.get(dir) ?? 0) + 1)
      }
    }
    let best = null, tied = false
    for (const [dir, count] of counts) {
      if (count > (counts.get(best) ?? 0)) [best, tied] = [dir, false]
      else if (count === counts.get(best)) tied = true
    }
    return tied ? null : best
  }
  const same = { root: null, ...rootPaths(base, other, null) }
  const found = [[{ base: '', other: likeliest(other, base) }, base], [{ base: likeliest(base, other), other: '' }, other]]
    .filter(([root]) => root.base !== null && root.other !== null)
    .map(([root, side]) => ({ root, side, ...rootPaths(base, other, root) }))
    .filter(({ side, paired, moved }) => paired > same.paired && moved * 2 >= side.size)
  if (found.length === 2 && found[0].paired === found[1].paired) return same
  return found.toSorted((a, b) => b.paired - a.paired)[0] ?? same
}

export function detectRoot(basePaths, otherPaths) {
  return bestLayout(new Set(basePaths), new Set(otherPaths)).root
}

export function treeLayout(basePaths, otherPaths) {
  // The spread refuses a basePaths that is not iterable, which new Set alone takes for empty when null.
  const { root, paths } = bestLayout(new Set([...basePaths]), new Set(otherPaths))
  return { root, paths }
}

export function layoutPackageDirs(baseDirs, otherDirs, layout) {
  if (!baseDirs && !otherDirs) return null
  const base = [...baseDirs ?? []]
  const files = Map.groupBy(base, ([, dir]) => dir)
  const dirs = new Map(files.entries().map(([dir, entries]) => [dir, layoutDir(layout, dir, entries.map(([path]) => path.slice(dir.length + 1)))]))
  return new Map([...base.map(([path, dir]) => [layout.paths.get(path) ?? path, dirs.get(dir)]), ...otherDirs ?? []])
}
