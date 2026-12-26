import { LockfileError, at } from './error.js'

export const KINDS = ['dependencies', 'devDependencies', 'optionalDependencies']

export function readLists(holder, where, read) {
  const [dependencies, optionalDependencies] = ['dependencies', 'optionalDependencies'].map((kind) => read(holder[kind], at(where, kind), kind))
  const both = Object.keys(optionalDependencies).find((alias) => alias in dependencies)
  if (both !== undefined) throw new LockfileError('listed under dependencies too', at(at(where, 'optionalDependencies'), both))
  return { dependencies, optionalDependencies }
}

export function unreached(starts, packages) {
  const reached = new Set()
  const visit = (targets) => {
    for (const key of Object.values(targets)) if (!key.startsWith('link:')) reached.add(key)
  }
  for (const targets of starts) visit(targets)
  for (const key of reached) {
    visit(packages[key].dependencies)
    visit(packages[key].optionalDependencies)
  }
  return Object.keys(packages).filter((key) => !reached.has(key))
}

// The flags npm writes. A `link:` is no package, its importer reached as one; by package, so that its keys
// share them.
export function flagsOf(packages, importers, { required = ['dependencies'], dev = ['devDependencies'], optional = ['optionalDependencies'] } = {}) {
  const reach = (kinds, through) => {
    const reached = new Set()
    const visit = (targets) => {
      for (const key of Object.values(targets)) if (!key.startsWith('link:')) reached.add(packages[key])
    }
    for (const importer of Object.values(importers)) for (const kind of kinds) visit(importer[kind])
    for (const pkg of reached) for (const kind of through) visit(pkg[kind])
    return reached
  }
  const prod = reach([...required, ...optional], ['dependencies', 'optionalDependencies'])
  const plain = reach([...required, ...dev], ['dependencies'])
  const needed = reach(required, ['dependencies'])
  return (pkg) => ({ dev: !prod.has(pkg), optional: !plain.has(pkg), devOptional: !needed.has(pkg) })
}
