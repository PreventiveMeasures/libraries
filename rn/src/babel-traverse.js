// The traversal of the app's Babel, about a third of its work, in leaner code that does the same: each node is
// visited by the same visitors in the same order, with the same paths, scopes and contexts.

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

// The files of @babel/traverse this stands in for or reaches into, and the hashes of those it was checked against.
// Any other Babel traverses by its own code.
const FILES = ['cache.js', 'context.js', 'path/context.js', 'path/index.js', 'traverse-node.js']
const KNOWN = new Set([
  '7d9a9469a3c75d21ec77990ca21f03137d43fc65318c4e3d69f3cd989c44f230', // 7.27.1 to 7.28.4
  'e3a56ff8bcc16fa451b969d2b02f9a11e1ff129f707935b906c55dc761dc005d', // 7.28.5
  '4c7bdb5679875d7fddc05fa6ac7fec5bf14098db85d833c3b8398371835bc336', // 7.28.6
  '245606681e53197766ffd98e719533388b067bf93b8138cb668fa138f25794f6', // 7.29.0 to 7.29.20
])
const LEAN = new WeakSet()

// Whether the app's Babel traverses by this code. Not where DEBUG may have it log each visit.
export function leanTraversal(corePath) {
  if (process.env.DEBUG) return false
  const lib = knownLib(corePath)
  if (lib === null) return false
  const load = createRequire(join(lib, 'index.js'))
  const [cache, { default: TraversalContext }, contexts, { default: NodePath }, { traverseNode }] = FILES.map((file) => load(join(lib, file)))
  if (LEAN.has(NodePath)) return true
  const visitor = scopeVisitorOf(load(join(lib, 'scope', 'index.js')).default)
  if (visitor === null) return false
  LEAN.add(NodePath)
  const babel = { cache, contexts, TraversalContext, NodePath, traverseNode, VISITOR_KEYS: load('@babel/types').VISITOR_KEYS }
  const paths = pathsOf(babel)
  Object.assign(TraversalContext.prototype, queuesOf(babel, paths))
  const { traverse } = NodePath.prototype
  const walk = scopeWalkOf(babel, paths, visitor)
  Object.assign(NodePath.prototype, {
    visit: visitOf(babel),
    // Scope#crawl()'s is the most of what is traversed: plugins crawl a program's scopes anew as they change it.
    traverse(given, state) {
      if (given !== visitor || !this.node) return traverse.call(this, given, state)
      walk(this, state, new TraversalContext(this.scope, visitor, state, this))
    },
  })
  return true
}

function pathsOf({ cache, NodePath }) {
  // NodePath#setContext(), making no Scope to find the one the path has.
  const setContext = (path, context) => {
    if (path.skipKeys != null) path.skipKeys = {}
    path._traverseFlags = 0
    if (context) {
      path.context = context
      path.state = context.state
      path.opts = context.opts
    }
    if (path.opts?.noScope) return
    let from = path.parentPath
    if (((path.key === 'key' || path.listKey === 'decorators') && from.isMethod()) || (path.key === 'discriminant' && from.isSwitchStatement())) from = from.parentPath
    let scope
    while (from && !scope) {
      if (from.opts?.noScope) return
      scope = from.scope
      from = from.parentPath
    }
    if (path.isScope()) {
      const known = cache.scope.get(path.node)
      scope = known?.path === path ? known : path.getScope(scope)
    }
    path.scope = scope
    if (scope && !scope.inited) scope.init()
  }

  // NodePath.get() of a child, given the paths of its parent's children.
  const childOf = (paths, parentPath, parent, container, key, listKey) => {
    const node = container[key]
    let path = paths.get(node)
    if (path === undefined) {
      path = new NodePath(parentPath.hub, parent)
      paths.set(node, path)
    }
    path.listKey = listKey
    path.container = container
    path.parentPath = parentPath
    path.key = key
    path.node = node
    path.type = node.type
    return path
  }

  return { setContext, childOf }
}

// TraversalContext's methods.
function queuesOf({ cache, contexts, TraversalContext }, { setContext, childOf }) {
  const resync = (path) => {
    if (path.removed) return
    if (path.parentPath) path.parent = path.parentPath.node
    if (path.parent && path.listKey) path.container = path.parent[path.listKey] || null
    if (path.container && path.container[path.key] !== path.node) contexts._resyncKey.call(path)
  }

  const visitQueue = (context, queue) => {
    context.queue = queue
    context.priorityQueue = []
    const visited = listFor(queue)
    let stop = false
    let index = 0
    while (!stop && index < queue.length) {
      const path = queue[index++]
      resync(path)
      if (path.contexts.at(-1) !== context) {
        path.contexts.push(context)
        setContext(path, context)
      }
      if (path.key === null || !added(visited, path.node)) continue
      stop = path.visit()
      if (stop || context.priorityQueue.length === 0) continue
      stop = visitQueue(context, context.priorityQueue)
      context.priorityQueue = []
      context.queue = queue
    }
    for (let i = 0; i < index; i++) {
      queue[i].contexts.pop()
      setContext(queue[i], queue[i].contexts.at(-1))
    }
    context.queue = null
    return stop
  }

  const { create } = TraversalContext.prototype
  return {
    visitQueue(queue) {
      return visitQueue(this, queue)
    },
    visitSingle(parent, key) {
      if (!this.shouldVisit(parent[key])) return false
      const { parentPath } = this
      return visitQueue(this, [parentPath == null ? create.call(this, parent, parent, key) : childOf(cache.getOrCreateCachedPaths(parent, parentPath), parentPath, parent, parent, key)])
    },
    visitMultiple(container, parent, listKey) {
      const { parentPath } = this
      const paths = parentPath == null || container.length === 0 ? null : cache.getOrCreateCachedPaths(parent, parentPath)
      const queue = []
      for (let key = 0; key < container.length; key++) {
        if (!container[key] || !this.shouldVisit(container[key])) continue
        queue.push(paths === null ? create.call(this, parent, container, key, listKey) : childOf(paths, parentPath, parent, container, key, listKey))
      }
      return queue.length > 0 && visitQueue(this, queue)
    },
  }
}

// NodePath#visit().
function visitOf({ contexts, traverseNode }) {
  const call = (path, phase) => {
    const { opts } = path
    if (path.node && opts[phase] && contexts._call.call(path, opts[phase])) return true
    const own = path.node && opts[path.node.type]?.[phase]
    return own ? contexts._call.call(path, own) : false
  }
  const restore = (path, context) => {
    if (path.context === context) return
    path.context = context
    path.state = context.state
    path.opts = context.opts
  }
  return function () {
    const { node, opts } = this
    if (!node || (opts.denylist ?? opts.blacklist)?.includes(node.type) || opts.shouldSkip?.(this)) return false
    const { context } = this
    if (this.shouldSkip || call(this, 'enter')) return this.shouldStop
    restore(this, context)
    this.shouldStop = traverseNode(this.node, this.opts, this.scope, this.state, this, this.skipKeys)
    restore(this, context)
    call(this, 'exit')
    return this.shouldStop
  }
}

// A traversal by the scopes' own visitor, which moves, adds and stops at nothing: no path needs a queue.
function scopeWalkOf({ cache, VISITOR_KEYS }, { setContext, childOf }, visitor) {
  // Up to Babel 7.28.4, it asks of every node whether it is block-scoped; from then on, of declarations alone.
  const each = visitor.enter ?? []
  const visits = (node) => each.length > 0 || visitor[node.type] !== undefined || (VISITOR_KEYS[node.type]?.some((key) => node[key]) ?? false)
  const walk = (parentPath, state, context) => {
    const parent = parentPath.node
    let paths = null
    for (const key of VISITOR_KEYS[parent.type] ?? []) {
      const child = parent[key]
      if (!child) continue
      if (!Array.isArray(child)) {
        if (visits(child)) enter(childOf((paths ??= cache.getOrCreateCachedPaths(parent, parentPath)), parentPath, parent, parent, key), state, context)
        continue
      }
      const queue = []
      for (let i = 0; i < child.length; i++) if (child[i] && visits(child[i])) queue.push(childOf((paths ??= cache.getOrCreateCachedPaths(parent, parentPath)), parentPath, parent, child, i, key))
      const entered = listFor(queue)
      for (const path of queue) {
        if (added(entered, path)) enter(path, state, context)
        else {
          // A node in the list twice is of one path: Babel visits it once, and pops a context of it for each.
          path.contexts.pop()
          leave(path)
        }
      }
    }
  }
  // Back to the context it was in, if any; else its scope is still the one it was entered with.
  const leave = (path) => {
    if (path.contexts.length > 0) setContext(path, path.contexts.at(-1))
    else path._traverseFlags = 0
  }
  const enter = (path, state, context) => {
    if (!path.removed) path.parent = path.parentPath.node
    setContext(path, context)
    for (const visit of each) visit.call(state, path, state)
    const own = visitor[path.node.type]
    if (own?.enter) for (const visit of own.enter) visit.call(state, path, state)
    if (!path.shouldSkip) {
      walk(path, state, context)
      if (own?.exit) for (const visit of own.exit) visit.call(state, path, state)
    }
    leave(path)
  }
  return walk
}

// What was visited of a queue: most are of a few nodes, where a list takes less than a set.
const listFor = (queue) => (queue.length > 16 ? new Set() : [])
const added = (known, item) => {
  if (Array.isArray(known) ? known.includes(item) : known.has(item)) return false
  if (Array.isArray(known)) known.push(item)
  else known.add(item)
  return true
}

// Where the app's @babel/traverse is, if one this knows.
function knownLib(corePath) {
  try {
    const lib = dirname(createRequire(corePath).resolve('@babel/traverse'))
    const hash = createHash('sha256')
    for (const file of FILES) hash.update(readFileSync(join(lib, file)))
    return KNOWN.has(hash.digest('hex')) ? lib : null
  } catch {
    return null
  }
}

// The visitor Scope#crawl() traverses a program by, which it makes the first time and keeps.
function scopeVisitorOf(Scope) {
  let visitor = null
  Scope.prototype.crawl.call({ path: { type: 'Program', isProgram: () => true, traverse: (given) => (visitor = given) } })
  return visitor?._exploded && !visitor.exit ? visitor : null
}
