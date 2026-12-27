// Cargo refuses two sources for one dependency name. Without a filesystem,
// two paths are refused only where they cannot be one directory.

import { ANY_REGISTRY, sourceIdentity } from './lock.js'

// A Windows path's prefix as cargo's file URL has it: a server's share, or
// an upper-cased drive. Device paths and drive-relative ones are not read.
function windowsRoot(path) {
  const share = /^[\\/]{2}([^\\/?.][^\\/]*)[\\/]+([^\\/]+)/u.exec(path)
  if (share !== null) return { prefix: `//${share[1]}/${share[2]}`.toLowerCase(), rest: `/${path.slice(share[0].length)}` }
  const drive = /^([A-Za-z]):(?=[\\/])/u.exec(path)
  if (drive !== null) return { prefix: drive[1].toUpperCase(), rest: path.slice(2) }
  return /^(?:[\\/]{2}|[A-Za-z]:)/u.test(path) ? undefined : { prefix: undefined, rest: path }
}

// As cargo's normalize_path: `..` stops at the root; `up` counts those left.
function readPath(path, windows) {
  const from = windows ? windowsRoot(path) : { prefix: undefined, rest: path }
  if (from === undefined) return undefined
  const parts = []
  let up = 0
  for (const part of from.rest.split(windows ? /[\\/]/u : '/')) {
    if (part === '..' && parts.length > 0) parts.pop()
    else if (part === '..') up++
    else if (part !== '' && part !== '.') parts.push(part)
  }
  const absolute = windows ? /^[\\/]/u.test(from.rest) : from.rest.startsWith('/')
  return { prefix: from.prefix, absolute, up: absolute ? 0 : up, down: parts.length, names: parts.map((part) => `/${part}`).join('') }
}

// An `inherited` path is relative to the workspace root, not the manifest.
function sourceOf(source, inherited) {
  if (source.type !== 'path') {
    const identity = sourceIdentity(source, 'path')
    return { key: identity === ANY_REGISTRY ? `${identity} ${source.registry}` : identity }
  }
  const readings = [false, true].map((windows) => {
    const read = readPath(source.path, windows)
    return read && { ...read, inherited, key: JSON.stringify([inherited, ...Object.values(read)]) }
  })
  return { key: 'path', readings }
}

// Whether two paths cannot be one directory, whatever the directories are named. From one directory, the one
// climbing further must come back down through no more names than it climbed further, then go on as the other;
// from unrelated directories, they must end alike.
function apart(a, b) {
  if (a.absolute && b.absolute) return (a.prefix !== undefined && b.prefix !== undefined && a.prefix !== b.prefix) || a.names !== b.names
  if (a.absolute || b.absolute) return !(a.absolute ? a : b).names.endsWith((a.absolute ? b : a).names)
  if (a.inherited !== b.inherited) return !a.names.endsWith(b.names) && !b.names.endsWith(a.names)
  const [far, near] = a.up >= b.up ? [a, b] : [b, a]
  const down = far.down - near.down
  return down < 0 || down > far.up - near.up || !far.names.endsWith(near.names)
}

// The sources given for one dependency name. Each has to agree with every one
// before it, and not with the first alone: `a` agrees with `../x/a` and with
// `../y/a`, which differ. Two paths differ where they are apart by both readings.
// So that not each two are compared, a reading that comes again keeps the other
// readings of the paths it is apart from, each once, and only those are compared.
// A path of two new readings is compared with all, and such are few: no two that
// agree climb as far as each other by both readings.
export class Sources {
  #key
  #inherited = false
  #met = new Set()
  #paths = []
  #kept = [new Map(), new Map()]

  // Takes one more, or returns false where it differs from one before it.
  add(source, inherited) {
    // A name inherits but one source, however often.
    if (inherited && this.#inherited) return true
    this.#inherited ||= inherited
    const { key, readings } = sourceOf(source, inherited)
    this.#key ??= key
    if (key !== this.#key) return false
    // A path not read as Windows has it may be any.
    return readings === undefined || readings.includes(undefined) || this.#addPath(readings)
  }

  #addPath(readings) {
    const both = readings.map(({ key }) => key).join('\n')
    if (this.#met.has(both)) return true
    this.#met.add(both)
    if (!readings.some(({ key }, index) => this.#kept[index].has(key))) {
      for (const [index, { key }] of readings.entries()) this.#kept[index].set(key, { read: 0, others: new Map() })
    }
    const by = this.#kept.findIndex((kept, index) => kept.has(readings[index].key))
    const [mine, other] = [readings[by], readings[1 - by]]
    const kept = this.#kept[by].get(mine.key)
    for (; kept.read < this.#paths.length; kept.read++) {
      const path = this.#paths[kept.read]
      if (apart(path[by], mine)) kept.others.set(path[1 - by].key, path[1 - by])
    }
    if (kept.others.values().some((reading) => apart(reading, other))) return false
    this.#paths.push(readings)
    return true
  }
}
