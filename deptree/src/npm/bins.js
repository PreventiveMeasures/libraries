// What bin-links does to the packages' files, the .bin links aside: in a node_modules, the first package
// by Intl.Collator('en') on paths claims a lockfile bin's name, even where its target is missing; a
// linked target is made 0o755, and a CRLF shebang in its first 2048 bytes LF

import { basename, dirname, join } from '@preventive/vfs/path.js'
import { DeptreeError, quote } from '../error.js'
import { fold, parentsOf } from '../mount.js'
import { fixShebang, isModules } from '../tarball.js'

const collator = new Intl.Collator('en')

// npm-normalize-package-bin.
function binsOf(bin) {
  const bins = new Map()
  for (const [key, target] of Object.entries(bin)) {
    const name = join('/', basename(key.replace(/[\\:]/gu, '/'))).slice(1)
    const path = join('/', target.replace(/\\/gu, '/')).slice(1)
    if (name !== '' && path !== '') bins.set(name, path.replace(/\/$/u, ''))
  }
  return bins
}

function modulesOf(location) {
  const parent = dirname(location)
  return basename(parent) === 'node_modules' ? parent : dirname(parent)
}

export function claimedBins(nodes) {
  const seen = new Set()
  const claimed = new Map()
  for (const node of nodes.toSorted((a, b) => collator.compare(a.location, b.location))) {
    for (const [name, path] of binsOf(node.pkg.bin)) {
      const link = `${modulesOf(node.location)}/.bin/${name}`
      if (seen.has(link)) continue
      seen.add(link)
      claimed.set(node, [...claimed.get(node) ?? [], path])
    }
  }
  return claimed
}

// The file or directory a file system blind to case and Unicode normalization, as macOS's, has for a path.
function spelledIn({ files, dirs }) {
  const spelled = new Map([...files.keys(), ...dirs].map((path) => [fold(path), path]))
  return (path) => spelled.get(fold(path)) ?? path
}

export function fixClaimed(location, paths, { files, dirs }, folded) {
  const where = `packages[${quote(location)}].bin`
  const changed = new Map()
  const spell = folded ? spelledIn({ files, dirs }) : (path) => path
  for (const path of paths.map(spell)) {
    if (isModules(path.split('/')[0])) throw new DeptreeError(`${quote(path)} is in the package's own node_modules, where npm installs its dependencies, which is not supported`, where)
    if (parentsOf(path).some((dir) => files.has(spell(dir)))) throw new DeptreeError(`${quote(path)} runs through a file, which npm fails on`, where)
    const file = files.get(path)
    if (file === undefined) {
      if (!dirs.has(path)) continue
      throw new DeptreeError(`${quote(path)} is a directory, which is not supported`, where)
    }
    changed.set(path, { data: fixShebang(file.data, 'a bin with a CRLF shebang that is not UTF-8, which npm rewrites with replacement characters, is not supported', where), mode: 0o755 })
  }
  return changed
}

export function fixBins(nodes, fetched, folded) {
  const changed = new Map()
  for (const [node, paths] of claimedBins(nodes)) {
    const fixed = fixClaimed(node.location, paths, fetched.get(node), folded)
    if (fixed.size > 0) changed.set(node.location, fixed)
  }
  return changed
}
