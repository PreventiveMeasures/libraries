// Watches the directories of the files a build read and those above them up to the project root, so added files,
// package.json edits and installs are seen. inotify (Linux) gets a watch per directory, as node_modules would exhaust
// it; FSEvents and ReadDirectoryChangesW get one recursive watch of the root, plus one per directory outside it.

import { watch as fsWatch, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

import { inside } from './dev-bundler.js'
import { attempt, memo } from './fingerprint.js'

const RECURSIVE = process.platform === 'darwin' || process.platform === 'win32'
// What a file's mtime may lag the clock by: a tick of the kernel's coarse clock. Not more, as an edit just before a
// build would then count as one it missed.
const SLACK_MS = 20

// Null where there is none.
const mtimeOf = (path) => attempt(() => statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? null)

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
  // Each path a build read, and since when it is known as one, as Date.now(): 0 once told of, which each build under way
  // hears.
  let read = new Map()
  const tell = (path, event) => {
    if (read.has(path)) read.set(path, 0)
    onChange(path, event)
  }
  // Each directory they are in, and since when it is known as one.
  let dirs = new Map()
  // Those watched each on its own.
  let wanted = new Set()
  // The recursive watch of the root has the directories inside it.
  const watchedBy = (dir) => (recursive && inside(projectRoot, dir) ? projectRoot : dir)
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
        if (event !== 'change' || read.has(path)) tell(path, event)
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
  // What a build read or looked up may have changed as it ran, unseen: before its directory was known, or its watch began
  // (`watched`, those begun just now); or, an edit, before a build done had read the path, then taken for that of a file
  // none reads. So has a path whose mtime is no earlier than the build's start (`since`, as Date.now()), or one missing
  // from such a directory changed since (a lookup of a path never there, in one unchanged, is no change). Told of as
  // fs.watch() tells of a path added, removed or saved over, for the build's lookups of it to be checked.
  const unseen = (watched, since) => {
    const dirTimes = new Map()
    for (const [path, known] of read) {
      const dir = dirname(path)
      const anew = watched.size > 0 && watched.has(watchedBy(dir))
      if (known < since && !anew) continue
      const mtime = mtimeOf(path) ?? (anew || dirs.get(dir) >= since ? memo(dirTimes, dir, () => mtimeOf(dir)) : null)
      if (mtime !== null && mtime >= since - SLACK_MS) tell(path, 'rename')
    }
  }
  return {
    // `since`: when the build that read `files` started, as Date.now(); null to look for no change made as it ran.
    update(files, since = null) {
      const now = Date.now()
      const knownOf = (was, keys) => new Map(keys.values().map((key) => [key, was.get(key) ?? now]))
      read = knownOf(read, new Set(files))
      dirs = knownOf(dirs, dirsOf(projectRoot, read.keys()))
      wanted = new Set(dirs.keys().map(watchedBy))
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
      if (since !== null) unseen(watched, since)
    },
    close() {
      for (const watcher of watchers.values()) watcher.close()
      watchers.clear()
    },
  }
}
