// Watches the directories of the files a build read and those above them up to the project root, so added files,
// package.json edits and installs are seen. inotify (Linux) gets a watch per directory, as node_modules would exhaust
// it; FSEvents and ReadDirectoryChangesW get one recursive watch of the root, plus one per directory outside it.

import { watch as fsWatch, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

import { inside } from './dev-bundler.js'

const RECURSIVE = process.platform === 'darwin' || process.platform === 'win32'
// What a file's mtime may lag the clock by: a tick of the kernel's coarse clock. Not more, as an edit just before a
// build would then count as one it missed.
const SLACK_MS = 20

// Null where there is none.
const mtimeOf = (path) => {
  try {
    return statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? null
  } catch {
    return null
  }
}

function dirsOf(projectRoot, files) {
  const found = new Set([projectRoot])
  for (const file of files) {
    for (let dir = dirname(file); !found.has(dir); dir = dirname(dir)) {
      found.add(dir)
      if (!inside(projectRoot, dir)) break
    }
  }
  return found
}

// `event` is fs.watch()'s: 'change' of a file's contents, 'rename' of one added, removed or renamed.
export function createWatcher(projectRoot, onChange, { watch = fsWatch, recursive = RECURSIVE, onError = () => {} } = {}) {
  const watchers = new Map()
  let read = new Set()
  let dirs = new Set()
  // Those watched each on its own.
  let wanted = new Set()
  // A watched directory removed or replaced (a checkout, a regenerated folder) is watched anew, as inotify then ends its
  // watch without an error. Missing, it is left for its parent's next event, or the next update(), to watch.
  const rewatch = (dir) => {
    watchers.get(dir)?.close()
    watchers.delete(dir)
    add(dir)
  }
  const add = (dir) => {
    try {
      const watcher = watch(dir, { persistent: false, recursive: recursive && dir === projectRoot }, (event, name) => {
        const path = name === null ? dir : join(dir, name)
        // Its parent sees it added, removed or renamed; its own watch, by its own name.
        if (event === 'rename') {
          if (wanted.has(path)) rewatch(path)
          if (name === basename(dir) && watchers.get(dir) === watcher) rewatch(dir)
        }
        // Only the build's directories count, of all the recursive watch sees. There, edits count only to files a build
        // read (a log written beside them mustn't rebuild); adds, removes and renames count for any, as they may change resolution.
        if (!dirs.has(dirname(path)) && !dirs.has(path)) return
        if (event !== 'change' || read.has(path)) onChange(path, event)
      })
      // A watch that fails (its directory removed, say) counts as a change.
      watcher.on('error', () => {
        watcher.close()
        if (watchers.get(dir) === watcher) watchers.delete(dir)
        onChange(dir, 'rename')
      })
      watchers.set(dir, watcher)
    } catch (error) {
      if (error.code !== 'ENOENT') onError(error)
    }
  }
  // What a build read or looked up in a directory just now watched may have changed before its watch began: a path
  // whose mtime is no earlier than the build's start (`since`, as Date.now()), or one missing from a directory changed
  // since (a lookup of a path never there, in one unchanged, is no change). Told of as fs.watch() tells of a path
  // added, removed or saved over, for the build's lookups of it to be checked.
  const unseen = (watched, since) => {
    const dirTimes = new Map()
    for (const path of read) {
      const dir = dirname(path)
      if (!watched.has(recursive && (dir === projectRoot || inside(projectRoot, dir)) ? projectRoot : dir)) continue
      if (!dirTimes.has(dir)) dirTimes.set(dir, mtimeOf(dir))
      const mtime = mtimeOf(path) ?? dirTimes.get(dir)
      if (mtime !== null && mtime >= since - SLACK_MS) onChange(path, 'rename')
    }
  }
  return {
    // `since`: when the build that read `files` started, as Date.now(); null to look for no change made as it ran.
    update(files, since = null) {
      read = new Set(files)
      dirs = dirsOf(projectRoot, read)
      // The recursive watch of the root has the directories inside it.
      wanted = recursive ? new Set(dirs.values().filter((dir) => !inside(projectRoot, dir))) : dirs
      for (const [dir, watcher] of watchers) {
        if (wanted.has(dir)) continue
        watcher.close()
        watchers.delete(dir)
      }
      const watched = new Set()
      for (const dir of wanted) {
        if (watchers.has(dir)) continue
        add(dir)
        if (watchers.has(dir)) watched.add(dir)
      }
      if (since !== null && watched.size > 0) unseen(watched, since)
    },
    close() {
      for (const watcher of watchers.values()) watcher.close()
      watchers.clear()
    },
  }
}
