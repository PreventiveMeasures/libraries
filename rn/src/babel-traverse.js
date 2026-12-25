// The traversals of Scope#crawl() by the app's Babel, about a sixth of its work, in leaner code that does the same:
// plugins crawl a program's scopes anew as they change it.

import { hash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

import { attempt } from './babel-shortcuts.js'

// The files of @babel/traverse this stands in for or reaches into, and the hashes of those it was checked against.
// Any other Babel crawls by its own code.
const FILES = ['context.js', 'path/context.js', 'path/index.js', 'traverse-node.js']
const KNOWN = new Set([
  '529ce0bfffd87adc7c6cadd7d04871ff6025a2d2efe56bd63a5079d88e93eeef', // 7.27.1 to 7.28.4
  'e619ae0cd037eca4dbbd9a4d5cc294947beb87f535db757a4a5b985abf78bd60', // 7.28.5
  'c5206238a72587701f19d38032cd61a4808d8793861f59ba5cee5053a402a279', // 7.28.6
  'bd484af8746e2606c8e6516905803d06aabcd84fce4593801aa451a384d25596', // 7.29.0 to 7.29.20
])
const LEAN = new WeakSet()

// Whether the app's Babel crawls by this code. Not where DEBUG may have it log each visit.
export function leanTraversal(corePath) {
  const load = process.env.DEBUG ? null : attempt(() => loaderOf(corePath))
  if (load === null) return false
  const { NodePath, Scope } = load('@babel/traverse')
  if (LEAN.has(NodePath)) return true
  // Which crawl() makes the first time, and keeps.
  let visitor = null
  Scope.prototype.crawl.call({ path: { type: 'Program', isProgram: () => true, traverse: (given) => (visitor = given) } })
  if (!visitor?._exploded || visitor.exit) return false
  LEAN.add(NodePath)
  const walk = scopeWalkOf(load('./context.js').default, load('@babel/types').VISITOR_KEYS, visitor)
  const { traverse } = NodePath.prototype
  NodePath.prototype.traverse = function (given, state) {
    if (given === visitor && this.node) walk(this, state)
    else traverse.call(this, given, state)
  }
  return true
}

// A require() of the app's @babel/traverse, if one this knows.
function loaderOf(corePath) {
  const index = createRequire(corePath).resolve('@babel/traverse')
  const files = FILES.map((file) => readFileSync(join(dirname(index), file)))
  return KNOWN.has(hash('sha256', Buffer.concat(files))) ? createRequire(index) : null
}

// A traversal by the scopes' own visitor. It moves no node, stops nowhere and has no options, so what is to be visited
// needs no queue to be found in, and no look at what was asked for between its visits.
function scopeWalkOf(TraversalContext, VISITOR_KEYS, visitor) {
  class ScopeContext extends TraversalContext {
    visitQueue(queue) {
      const entered = queue.length > 1 ? new Set() : null
      for (const path of queue) {
        // A node in the list twice is of one path: Babel pops a context of it for each.
        if (entered?.has(path)) path.contexts.pop()
        else {
          entered?.add(path)
          path.resync()
          path.setContext(this)
          visit(path, this.state)
        }
        // Back in the context of a traversal around the crawl, if in one's.
        if (path.contexts.length > 0) path.setContext(path.contexts.at(-1))
        else path._traverseFlags = 0
      }
    }
  }
  const visit = (path, state) => {
    const own = visitor[path.node.type]
    // Up to Babel 7.28.4, it asks of every node whether it is block-scoped; from then on, of declarations alone.
    for (const enter of visitor.enter ?? []) enter.call(state, path, state)
    for (const enter of own?.enter ?? []) enter.call(state, path, state)
    if (path.shouldSkip) return
    walk(path, state)
    for (const exit of own?.exit ?? []) exit.call(state, path, state)
  }
  const walk = (path, state) => {
    const context = new ScopeContext(path.scope, visitor, state, path)
    for (const key of VISITOR_KEYS[path.node.type] ?? []) context.visit(path.node, key)
  }
  return walk
}
