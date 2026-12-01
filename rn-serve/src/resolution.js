import { basename, dirname } from 'node:path'

import { lookups, metroResolverOf } from '@preventive/rn/src/build-host.js'
import { memo } from './fingerprint.js'

const plainFile = (entry) => entry != null && entry.isFile() && !entry.isSymbolicLink()

// keeps(changes): not after a change of a package.json, a directory it looked under, or a path it looked up, but a
// plain file's edit or save by rename.
export function keptLookups(host) {
  const seen = new Set()
  const under = new Set()
  let read = null
  const made = lookups(host, {
    add(path) {
      if (!seen.has(path)) {
        seen.add(path)
        for (let dir = dirname(path); !under.has(dir); dir = dirname(dir)) {
          under.add(dir)
          if (dirname(dir) === dir) break
        }
      }
      read?.add(path)
    },
  })
  const keeps = ({ path, event }) => {
    if (basename(path) === 'package.json') return false
    if (event === 'change') return true
    if (under.has(path)) return false
    const before = made.entry(path)
    made.forget(dirname(path))
    if (!seen.has(path)) return true
    return plainFile(before) && plainFile(made.entry(path)) && made.known('isFile', path) === true && (made.known('realpath', path) ?? path) === path
  }
  return {
    host: made.host,
    attach(buildRead) {
      read = buildRead
      for (const path of seen) buildRead.add(path)
    },
    keeps: (changes) => changes.every(keeps),
  }
}

// Made anew of a full build (`changes` null: a bundle's first, or one `b` asks for) or of changes after which
// what it looked up no longer holds.
export function resolutionOf(run) {
  let kept = null
  return (changes, read) => {
    if (kept === null || changes === null || !kept.lookups.keeps(changes)) {
      const keptLooked = keptLookups(run.host)
      const resolveModule = metroResolverOf({ ...run, host: keptLooked.host })
      const made = new Map()
      kept = {
        lookups: keptLooked,
        resolveModule: (importer, specifier, options) => {
          return memo(made, `${importer}\0${specifier}\0${JSON.stringify(options ?? null)}`, () => resolveModule(importer, specifier, options))
        },
      }
    }
    kept.lookups.attach(read)
    return kept.resolveModule
  }
}
