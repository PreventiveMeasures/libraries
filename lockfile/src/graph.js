import { LockfileError, at } from './error.js'

export const KINDS = ['dependencies', 'devDependencies', 'optionalDependencies']

export function readLists(holder, where, read) {
  const [dependencies, optionalDependencies] = ['dependencies', 'optionalDependencies'].map((kind) => read(holder[kind], at(where, kind)))
  const both = Object.keys(optionalDependencies).find((alias) => alias in dependencies)
  if (both !== undefined) throw new LockfileError('listed under dependencies too', at(at(where, 'optionalDependencies'), both))
  return { dependencies, optionalDependencies }
}

// What the importers list, by each of `kinds`.
export const listsOf = (importers, kinds) => Object.values(importers).flatMap((importer) => kinds.map((kind) => importer[kind]))

// What `starts` lead to, by the lists of `through` of each package: the keys, and the packages, each followed once
// though several keys share it. A `link:` is no package, its importer reached as one.
function reach(packages, starts, through) {
  const keys = new Set()
  const reached = new Set()
  const visit = (targets) => {
    for (const key of Object.values(targets)) {
      if (key.startsWith('link:')) continue
      keys.add(key)
      reached.add(packages[key])
    }
  }
  for (const targets of starts) visit(targets)
  for (const pkg of reached) for (const kind of through) visit(pkg[kind])
  return { keys, packages: reached }
}

export function unreached(starts, packages) {
  const { keys } = reach(packages, starts, ['dependencies', 'optionalDependencies'])
  return Object.keys(packages).filter((key) => !keys.has(key))
}

// The flags npm writes; by package, so that its keys share them.
export function flagsOf(packages, importers, { required = ['dependencies'], dev = ['devDependencies'], optional = ['optionalDependencies'] } = {}) {
  const reachedBy = (kinds, through) => reach(packages, listsOf(importers, kinds), through).packages
  const prod = reachedBy([...required, ...optional], ['dependencies', 'optionalDependencies'])
  const plain = reachedBy([...required, ...dev], ['dependencies'])
  const needed = reachedBy(required, ['dependencies'])
  return (pkg) => ({ dev: !prod.has(pkg), optional: !plain.has(pkg), devOptional: !needed.has(pkg) })
}
