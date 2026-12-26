// @yarnpkg/nm 4.0.5's hoist, which pnpm 10 bundles: each package moved as near the root as it goes without
// shadowing another of its name that a package needs. Step for step, recursions on stacks, debug output and
// checks left out; pnpm sets no limits, priorities or external links, so only the root is a border.

import { DeptreeError } from '../error.js'
import { REGULAR, WORKSPACE, buildPreferenceMap, depthFirst, getHoistIdentMap, getUsedDependencies, getZeroRoundUsedDependencies, hoistGraph, regularDependencies, walk } from './nm-hoist-graph.js'

export { REGULAR, WORKSPACE, depthFirst, reachable } from './nm-hoist-graph.js'

const makeLocator = (name, reference) => `${name}@${reference}`
const makeIdent = (name, reference) => {
  const hash = reference.indexOf('#')
  return makeLocator(name, hash >= 0 ? reference.slice(hash + 1) : reference)
}

// Refused past these: on a graph made to defeat it, the hoist walks every path through what it cannot hoist,
// and the tree holds a copy of a package for each
const MAX_STEPS = 50_000_000
const MAX_NODES = 100_000

function counter(limit, what) {
  let steps = 0
  return (count = 1) => {
    steps += count
    if (steps > limit) throw new DeptreeError(`hoisting it ${what}, which is not supported`, 'lockfile')
  }
}

// hoistTo of one node: its hoisting, until no name has another ident to try,
// and whether it changed the graph.
function hoistToNode(rootNodePath, options, step) {
  const rootNode = rootNodePath.at(-1)
  step(rootNodePath.length)
  const preferenceMap = buildPreferenceMap(rootNode, step)
  step(preferenceMap.size)
  const hoistIdentMap = getHoistIdentMap(rootNode, preferenceMap)
  const usedDependencies = rootNodePath.length === 1 ? new Map() : options.fastLookupPossible ? getZeroRoundUsedDependencies(rootNodePath, step) : getUsedDependencies(rootNodePath, step)
  let changed = false
  let wasStateChanged
  do {
    const state = { rootNode, rootNodePath, usedDependencies, hoistIdentMap, options, step, seenNodes: new Set(), isGraphChanged: false }
    hoistGraph(state)
    changed ||= state.isGraphChanged
    wasStateChanged = false
    step(hoistIdentMap.size)
    for (const [name, idents] of hoistIdentMap) {
      if (idents.length > 1 && !rootNode.dependencies.has(name)) {
        idents.shift()
        wasStateChanged = true
      }
    }
  } while (wasStateChanged)
  return changed
}

// hoistTo: each node of the tree in turn becomes the root hoisted to, depth
// first along every path that does not come back to a package on it, and
// whether any changed the graph. The locators on the path are read by
// nothing else but the debug output.
function hoistTo(tree, options, step) {
  let changed = false
  const locators = new Set([tree.locator])
  const enter = (path) => {
    changed = hoistToNode(path, options, step) || changed
    return { path, items: regularDependencies(path.at(-1)) }
  }
  depthFirst(enter([tree]), (dependency, frame) => {
    if (locators.has(dependency.locator)) return undefined
    locators.add(dependency.locator)
    return enter([...frame.path, dependency])
  }, ({ path }) => locators.delete(path.at(-1).locator))
  return changed
}

// The working copy of the tree: a node per package node of the tree, shared where the tree shares it, and
// coupled then, so that hoisting copies it before it changes it. A node's `identity`, where it has one, is its
// ident and locator, as pnpm 12 has its peer variants one package by it
function cloneTree(tree, step) {
  const workNodeOf = (node, dependencyKind) => ({
    name: node.name,
    references: new Set([node.reference]),
    locator: makeLocator(node.identName, node.identity ?? node.reference),
    ident: node.identity === undefined ? makeIdent(node.identName, node.reference) : makeLocator(node.identName, node.identity),
    dependencies: new Map(),
    originalDependencies: new Map(),
    hoistedDependencies: new Map(),
    peerNames: new Set(node.peerNames),
    decoupled: true,
    dependencyKind,
  })
  const treeCopy = workNodeOf(tree, WORKSPACE)
  const seenNodes = new Map([[tree, treeCopy]])
  // A finished node has all its dependencies. Where marking from a node reaches only such, marking from it
  // again would do the same and change nothing: the steps it took are kept, and counted instead.
  const finished = new Set()
  const marked = new Map()
  const markNodeCoupled = (start) => {
    let steps = marked.get(start)
    if (steps === undefined) {
      steps = 0
      let allFinished = true
      walk(start, undefined, function* (node) {
        node.decoupled = false
        allFinished &&= finished.has(node)
        for (const dep of regularDependencies(node)) yield [dep]
      }, () => steps++)
      if (allFinished) marked.set(start, steps)
    }
    step(steps)
  }
  depthFirst({ workNode: treeCopy, items: tree.dependencies.values() }, (node, { workNode: parentNode }) => {
    step()
    const isSeen = seenNodes.has(node)
    if (!isSeen) seenNodes.set(node, workNodeOf(node, node.dependencyKind || REGULAR))
    const workNode = seenNodes.get(node)
    parentNode.dependencies.set(node.name, workNode)
    parentNode.originalDependencies.set(node.name, workNode)
    if (!isSeen) return { workNode, items: node.dependencies.values() }
    markNodeCoupled(workNode)
    return undefined
  }, ({ workNode }) => finished.add(workNode))
  return treeCopy
}

// The hoisted tree, unfolded along each path into one of nodes with a name, references and dependencies, a
// node's peers left out. A package that depends on itself is its own dependency, but pnpm 12's.
function shrinkTree(tree, maxNodes, pnpm12) {
  const step = counter(maxNodes, `makes a tree of more than ${maxNodes} packages`)
  const treeCopy = { name: tree.name, references: new Set(tree.references), dependencies: new Set() }
  const onPath = new Set([tree])
  depthFirst({ node: tree, result: treeCopy, items: regularDependencies(tree) }, (node, { node: parentWorkNode, result: parentNode }) => {
    if (pnpm12 && parentWorkNode === node) return undefined
    step()
    const resultNode = parentWorkNode === node ? parentNode : { name: node.name, references: node.references, dependencies: new Set() }
    parentNode.dependencies.add(resultNode)
    if (onPath.has(node)) return undefined
    onPath.add(node)
    return { node, result: resultNode, items: regularDependencies(node) }
  }, ({ node }) => node !== tree && onPath.delete(node))
  return treeCopy
}

// `tree` is a node of `name`, `identName`, `reference`, `peerNames`, `dependencyKind`, a Set of `dependencies`
// and maybe an `identity`, as pnpm's real-hoist makes it. `nested` is pnpm's patch of it from 11.29.0, for a project
// nested in another; `pnpm12`, given with it, is pnpm 12's port of the hoist from 12.23.0 (real-hoist's engine/),
// as far as it differs where no package has peers.
export function hoist(tree, { maxSteps = MAX_STEPS, maxNodes = MAX_NODES, pnpm12 = false, nested = pnpm12 } = {}) {
  const step = counter(maxSteps, `takes more than ${maxSteps} steps`)
  const treeCopy = cloneTree(tree, step)
  const options = { fastLookupPossible: true, pnpm12, nested }
  // Another round follows any that changed the graph. Yarn's asks for one too where a package moves under a name
  // that hoisting to the root above found shadowed, which it records for that, but such a move changes the graph
  // as well, so the record is left out.
  let anotherRoundNeeded
  do {
    anotherRoundNeeded = hoistTo(treeCopy, options, step)
    options.fastLookupPossible = false
  } while (anotherRoundNeeded)
  return shrinkTree(treeCopy, maxNodes, pnpm12)
}
