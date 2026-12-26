import { LockfileError, at } from '../error.js'
import { checkName, checkRelative } from '../names.js'
import { KINDS } from '../graph.js'
import { boolean, field, mapping, orEmpty, record, string, text } from '../shape.js'
import { target } from './packages.js'

const FIELDS = [...KINDS, 'dependenciesMeta', 'publishDirectory', 'linkDirectory']
export const ENV_KINDS = ['configDependencies', 'packageManagerDependencies']

// An importer's links are written from its own directory.
function readDependencies(importer, kinds, id, where, snapshots) {
  const specifiers = Object.create(null)
  const result = { specifiers }
  const kindOf = Object.create(null)
  for (const kind of kinds) {
    result[kind] = mapping(orEmpty(importer[kind]), at(where, kind), (dependency, here, alias) => {
      checkName(alias, here)
      record(dependency, here, ['specifier', 'version'])
      if (alias in specifiers) throw new LockfileError(`listed under ${kindOf[alias]} too`, here)
      specifiers[alias] = string(dependency.specifier, at(here, 'specifier'))
      kindOf[alias] = kind
      const version = at(here, 'version')
      return target(text(dependency.version, version), alias, id, snapshots, version)
    })
  }
  return result
}

// As the manifest has it, `built` and `unplugged` too, which only Yarn reads, and a name with a version, as its
// `yarn unplug` writes one.
const readMeta = (value, where) => mapping(orEmpty(value), where, (item, here, key) => {
  record(item, here, ['injected', 'node', 'optional', 'built', 'unplugged'])
  const sep = key.indexOf('@', 1)
  checkName(sep === -1 ? key : key.slice(0, sep), here)
  return {
    injected: field(item, 'injected', here, boolean) ?? false,
    node: field(item, 'node', here, text),
    optional: field(item, 'optional', here, boolean) ?? false,
    built: field(item, 'built', here, boolean),
    unplugged: field(item, 'unplugged', here, boolean),
  }
})

// As the manifest has it, `./dist` and `dist/` too.
function readDirectory(value, where) {
  const segments = text(value, where).split('/').filter((segment) => segment !== '' && segment !== '.')
  checkRelative(value.startsWith('/') ? value : segments.join('/') || '.', where)
  return value
}

function readImporter(importer, id, where, snapshots) {
  record(importer, where, FIELDS)
  if (importer.linkDirectory !== undefined && importer.linkDirectory !== false) {
    throw new LockfileError('expected false, the only value pnpm writes', at(where, 'linkDirectory'))
  }
  return {
    ...readDependencies(importer, KINDS, id, where, snapshots),
    dependenciesMeta: readMeta(importer.dependenciesMeta, at(where, 'dependenciesMeta')),
    publishDirectory: field(importer, 'publishDirectory', where, readDirectory),
    linkDirectory: importer.linkDirectory !== false,
  }
}

export function readImporters(value, where, snapshots, env) {
  const importers = mapping(value, where, (importer, here, id) => {
    checkRelative(id, here)
    if (!env) return readImporter(importer, id, here, snapshots)
    if (id !== '.') throw new LockfileError('the env document has no importer but "."', here)
    record(importer, here, ENV_KINDS)
    return readDependencies(importer, ENV_KINDS, id, here, snapshots)
  })
  if (env && !('.' in importers)) throw new LockfileError('expected the "." importer', where)
  return importers
}
