// Links are names like any other, never followed in either tree, so nothing lands outside the directory merged
// into. Only a directory's entries are read here: the rest of an inode, or its copy, is the Vfs's.

import { VfsError, wrongType } from './error.js'
import { compareNames } from './path.js'

export const namesOf = (dir) => [...dir.entries.keys()].sort(compareNames)

export const spell = (base, name) => (name === '' ? base : base === '/' ? `/${name}` : `${base}/${name}`)

// A directory is gone into if `within` says so once what it yielded is taken.
export function* descend(top, shape = (entry) => entry, within = () => true) {
  const stack = [{ name: '', node: top, depth: 0 }]
  while (stack.length > 0) {
    const entry = stack.pop()
    yield shape(entry)
    if (entry.node.type !== 'directory' || !within(entry)) continue
    for (const leaf of namesOf(entry.node).toReversed()) {
      const name = entry.name === '' ? leaf : `${entry.name}/${leaf}`
      stack.push({ name, leaf, parent: entry.node, node: entry.node.entries.get(leaf), depth: entry.depth + 1 })
    }
  }
}

const CLASHES = new Set(['error', 'keep', 'replace'])

function settled(clash, what, expected = "'error', 'keep' or 'replace'") {
  if (typeof clash !== 'string') throw wrongType(what, clash, expected)
  if (!CLASHES.has(clash)) throw new RangeError(`${what} must be ${expected}, not ${JSON.stringify(clash)}`)
  return clash
}

export function checkMount({ clash = 'error', fold }) {
  if (typeof clash !== 'function') settled(clash, 'clash', "'error', 'keep', 'replace' or a function")
  if (fold !== undefined && typeof fold !== 'function') throw wrongType('fold', fold, 'a function')
  return { fold, settle: typeof clash === 'function' ? (path, there) => settled(clash(path, there), 'what clash returns') : () => clash }
}

// The copy is made first: it is the tree as it was whatever a function given does to it, a tree merged into itself
// among them, and no one else holds what is put in place.
export function merge(into, from, base, { settle, fold }, inodes) {
  const tree = copy(from, inodes.copy)
  // Each directory of the tree merged into one there, the only ones the
  // walk goes into, with the keys `fold` takes the names there to, once asked.
  const merged = new Map([[tree, { into }]])
  const plan = []
  for (const { name, leaf, parent, node } of descend(tree, undefined, (entry) => merged.has(entry.node))) {
    if (parent === undefined) continue
    const pair = merged.get(parent)
    const there = pair.into.entries.get(leaf)
    if (there?.type === 'directory' && node.type === 'directory') {
      merged.set(node, { into: there })
      continue
    }
    const taken = there === undefined ? folded(pair, parent, leaf, fold) : [leaf]
    if (taken.length > 0) {
      const path = spell(base, name)
      const how = settle(path, taken.map((other) => path.slice(0, -leaf.length) + other))
      if (how === 'error') throw new VfsError('EEXIST', path)
      if (how === 'keep') continue
    }
    plan.push({ dir: pair.into, name: leaf, node, taken })
  }
  for (const { dir, name, node, taken } of plan) {
    for (const each of descend(node)) inodes.number(each.node)
    for (const other of taken) dir.entries.delete(other)
    dir.entries.set(name, node)
  }
}

export function* collisionsIn(top, base, fold) {
  for (const { name, node } of descend(top)) {
    if (node.type !== 'directory') continue
    for (const names of Map.groupBy(namesOf(node), (other) => fold(other)).values()) {
      if (names.length > 1) yield { path: spell(base, name), names }
    }
  }
}

// One inode for each of the tree's, so two names of one file are two names of
// one copy; made in walk order, so a directory's copy is there for what is under it.
function copy(top, copyOf) {
  const copies = new Map()
  for (const { node, parent, leaf } of descend(top)) {
    if (!copies.has(node)) copies.set(node, copyOf(node))
    if (parent !== undefined) copies.get(parent).entries.set(leaf, copies.get(node))
  }
  return copies.get(top)
}

// Those the tree spells there too are left out: each of those is judged
// against the tree's entry of its own spelling.
function folded(pair, from, name, fold) {
  if (fold === undefined) return []
  pair.keys ??= Map.groupBy(namesOf(pair.into).filter((other) => !from.entries.has(other)), (other) => fold(other))
  return pair.keys.get(fold(name)) ?? []
}
