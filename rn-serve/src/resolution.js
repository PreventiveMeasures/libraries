import { basename, dirname } from 'node:path'

import { lookups, metroResolverOf } from '@preventive/rn/src/build-host.js'

const plainFile = (entry) => entry != null && entry.isFile() && !entry.isSymbolicLink()

// keeps(changes): not after a change of a package.json, a directory it looked under, or a path it looked up, but a
// plain file's edit or save by rename, or one that isn't there still (the watcher tells of it where its directory
// changed as a build ran, as a home directory above the project may: watch.js).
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
  // `listed`: the directories read anew for the changes before, each once.
  const keeps = ({ path, event }, listed) => {
    if (basename(path) === 'package.json') return false
    if (event === 'change') return true
    if (under.has(path)) return false
    const before = made.entry(path)
    const dir = dirname(path)
    if (!listed.has(dir)) made.forget(dir)
    listed.add(dir)
    if (!seen.has(path)) return true
    const now = made.entry(path)
    // By what it was told, as `before` may be read since: of two changes in a directory.
    if (now === null) return made.known('isFile', path) !== true && made.known('isDirectory', path) !== true
    return plainFile(before) && plainFile(now) && made.known('isFile', path) === true && (made.known('realpath', path) ?? path) === path
  }
  return {
    host: made.host,
    attach(buildRead) {
      read = buildRead
      for (const path of seen) buildRead.add(path)
    },
    keeps: (changes) => {
      const listed = new Set()
      return changes.every((change) => keeps(change, listed))
    },
  }
}

// Made anew of a full build (`changes` null: a bundle's first, or one `b` asks for) or of changes after which
// what it looked up no longer holds.
export function resolutionOf(run) {
  let kept = null
  return (changes, read) => {
    if (kept === null || changes === null || !kept.lookups.keeps(changes)) {
      const keptLooked = keptLookups(run.host)
      // It keeps each resolution itself.
      kept = { lookups: keptLooked, resolveModule: metroResolverOf({ ...run, host: keptLooked.host }) }
    }
    kept.lookups.attach(read)
    return kept.resolveModule
  }
}
