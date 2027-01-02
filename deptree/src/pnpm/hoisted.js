// The hoisted linker: pnpm's tree of the lockfile, every project under the root, hoisted by @yarnpkg/nm
// (nm-hoist.js; pnpm 11's 4.0.7 to 4.1.1 differs only with hoistingLimits, not supported), as pnpm 12 ports it
// from 12.23.0, each package copied to node_modules/<alias> where it lands; `link:`s linked

import { packageKeyOf } from '@preventive/lockfile/pnpm.js'
import { valid } from '@preventive/upstream/semver.js'
import { compareNames, relative } from '@preventive/vfs/path.js'
import { DeptreeError, quote } from '../error.js'
import { createMatcher } from '../matcher.js'
import { isInside } from '../mount.js'
import { REGULAR, WORKSPACE, depthFirst, hoist, reachable } from './nm-hoist.js'
import { peerGroupsOf, reachedInProd } from './production.js'

// pnpm's name@version of a snapshot, by which it takes every snapshot of a package for the first. A
// directory has no version, so all of one name are one; from pnpm 11.24 (`directories`) each is its own.
export function packageIdOf(key, pkg, directories = false) {
  if (directories && pkg.resolution.type === 'directory') return key
  const base = packageKeyOf(key)
  const name = base.slice(0, base.indexOf('@', 1))
  const version = pkg.resolution.type === 'directory' ? undefined : valid(base.slice(name.length + 1)) ?? undefined
  return `${name}@${version}`
}

// pnpm 12's pkg_id: the key with its peers and patch hash cut, from the
// first `(` of a key that ends in `)`; but a `file:` directory's, each
// variant of which is a copy of its own, unlike a tarball's, is the key.
export function pkgId12(key) {
  const sep = key.indexOf('@', 1)
  const open = key.endsWith(')') ? key.indexOf('(', sep) : -1
  const base = open === -1 ? key : key.slice(0, open)
  const version = base.slice(sep + 1).replace(/^runtime:/u, '')
  if (!version.startsWith('file:')) return base
  const lower = version.replace(/[A-Z]/gu, (char) => char.toLowerCase())
  return ['.tgz', '.tar.gz', '.tar'].some((ext) => lower.endsWith(ext)) ? base : key
}

export const modulesOf = (id) => (id === '.' ? 'node_modules' : `${id}/node_modules`)

// A project's dependencies as pnpm reads them from the lockfile, a link
// spelled from the project, as pnpm writes it.
function asWritten(id, deps) {
  return Object.fromEntries(Object.entries(deps).map(([alias, target]) => [alias, target.startsWith('link:') ? `link:${relative(`/${id}`, `/${target.slice(5)}`)}` : target]))
}

// A link pnpm from 11.28.1 takes for one into the package that asks for it,
// which it does not hoist: `link:<root>/` and a plain path.
const rootLink = (ref) => /^link:<root>\/[^\\:]*$/u.test(ref) && isInside(ref.slice('link:<root>/'.length))

// pnpm 12 reads each key, the name to the first `@` past its first character, `runtime:` or nothing, then the
// version to the first `(` of a key that ends in `)`, and fails on one it cannot
export function readable(key) {
  const sep = key.indexOf('@', 1)
  const [name, suffix] = [key.slice(0, sep), key.slice(sep + 1)]
  if (sep === -1 || name === '@' || name === '@/' || (name.startsWith('@') && !name.includes('/')) || suffix === '') return false
  const body = suffix.replace(/^runtime:/u, '')
  const open = body.endsWith(')') ? body.indexOf('(') : body.length
  return !(body !== suffix && body.startsWith('file:')) && open !== -1 && !/[()]/u.test(body.slice(0, open)) && !['', 'file:'].includes(body.slice(0, open))
}

const nameOf = (key) => key.slice(0, key.indexOf('@', 1))

// The providers a key's peers record, as pnpm 12's PeerBindings reads them: each group that is a key, but none
// where one hash stands for them all, `hashed`
function bindingsOf(key) {
  const groups = peerGroupsOf(key)
  const hashed = groups.length === 1 && /^[\da-f]{32}$/iu.test(groups[0])
  return { hashed, providers: hashed ? [] : groups.filter(readable) }
}

// A snapshot's dependency of a name, the optional one where it has both.
const ownKey = (pkg, name) => (Object.hasOwn(pkg.optionalDependencies, name) ? pkg.optionalDependencies[name] : pkg.dependencies[name])

// base_peer_names (tree/peers.rs): the peers, by name, then the transitive ones, but a peer its own dependency
// gives, of a package its key binds none of, unless a hash stands for what its key binds
function peerNamesOf(key, pkg) {
  const { hashed, providers } = bindingsOf(key)
  const bound = new Set(providers.map((provider) => packageKeyOf(provider)))
  const declared = Object.keys(pkg.peerDependencies).sort(compareNames)
  const own = new Set(declared.filter((name) => !hashed && ownKey(pkg, name) !== undefined && !bound.has(packageKeyOf(ownKey(pkg, name)))))
  return new Set([...declared, ...pkg.transitivePeerDependencies].filter((name) => !own.has(name)))
}

// claimed_by_other_peers (tree/peers.rs): whether a snapshot's other peers hold what it has for `peer` as often as
// its key records it, so that it may be a dependency of its own.
function claimedByOthers(key, pkg, peer) {
  const { hashed, providers } = bindingsOf(key)
  const full = ownKey(pkg, peer)
  const others = [...peerNamesOf(key, pkg)].filter((name) => name !== peer && ownKey(pkg, name) === full).length
  return others > 0 && !hashed && providers.filter((provider) => provider === full || provider === packageKeyOf(full)).length <= others
}

// ProviderSearch (tree/peers.rs): the key the nearest dependencies taking the peer give it, a level of them at a
// time, the least of a level's: one of the package of `recorded`, or where that is not given one claimed by other
// peers only where no level has another
function boundKeyOf(packages, pkg, peer, recorded) {
  const seen = new Set()
  let fallback
  for (let level = [pkg]; level.length > 0;) {
    const [bound, claimed, carriers] = [[], [], []]
    for (const target of level.flatMap((snapshot) => [...Object.values(snapshot.dependencies), ...Object.values(snapshot.optionalDependencies)])) {
      const dependency = packages[target]
      const full = dependency === undefined ? undefined : ownKey(dependency, peer)
      const binds = full !== undefined && (recorded === undefined || packageKeyOf(full) === packageKeyOf(recorded)) && peerNamesOf(target, dependency).has(peer)
      const isClaimed = binds && recorded === undefined && claimedByOthers(target, dependency, peer)
      if (binds) (isClaimed ? claimed : bound).push(full)
      if ((!binds || isClaimed) && dependency?.transitivePeerDependencies.includes(peer) && !seen.has(target)) {
        seen.add(target)
        carriers.push(target)
      }
    }
    if (bound.length > 0) return bound.sort(compareNames)[0]
    fallback ??= claimed.sort(compareNames)[0]
    level = carriers.sort(compareNames).map((target) => packages[target])
  }
  return fallback
}

// link_transitive_peer_providers (tree.rs): each peer its key records a provider of its name for, and it has no
// dependency of that name for, as a dependency on the recorded provider its dependencies bind the peer to, of
// whatever name, else the first of its own; by its full key where the record leaves it out (dedupePeers)
function providerEdges(packages, key, pkg, names) {
  const { providers } = bindingsOf(key)
  const peers = providers.length === 0 ? new Set() : peerNamesOf(key, pkg)
  const unlinked = Map.groupBy(providers.filter((provider) => peers.has(nameOf(provider)) && !names.has(nameOf(provider))), nameOf)
  return [...unlinked].map(([name, [first]]) => {
    const bound = boundKeyOf(packages, pkg, name) ?? first
    const provider = providers.includes(bound) ? bound : providers.find((each) => packageKeyOf(each) === packageKeyOf(bound)) ?? first
    return [name, provider in packages ? provider : boundKeyOf(packages, pkg, name, provider) ?? provider]
  })
}

// percent_encode_path (tree.rs): encodeURIComponent's, but past ASCII.
const percentEncodePath = (id) => [...id].map((char) => (char.codePointAt(0) < 0x80 ? encodeURIComponent(char) : char)).join('')

// The projects `ids`, put in `tree`, the root's, or where `nested` in the nearest one each is in.
function addProjects(tree, ids, nodeOf, nested) {
  const projects = new Map(ids.map((id) => [id, nodeOf(id)]))
  for (const [id, project] of projects) {
    const enclosing = nested && id.split('/').map((_, i, parts) => parts.slice(0, i).join('/')).findLast((prefix) => projects.has(prefix))
    ;(projects.get(enclosing) ?? tree).dependencies.add(project)
  }
}

// The nodes of `edges`, a tree depth first: each, by alias and target, made once, by `nodeOf`, and gone into
// as it is made, by the edges `childrenOf` gives its target, where it gives any.
function treeOf(nodes, edges, nodeOf, childrenOf) {
  const top = new Set()
  depthFirst({ items: edges.values(), into: top }, ([alias, ref], { into }) => {
    const key = `${alias}:${ref}`
    const made = !nodes.has(key)
    if (made) nodes.set(key, nodeOf(alias, ref))
    const node = nodes.get(key)
    into.add(node)
    const children = made ? childrenOf(ref) : undefined
    return children === undefined ? undefined : { items: children.values(), into: node.dependencies }
  })
  return top
}

// pnpm 12's tree (real-hoist's tree.rs): a project's dependencies, devDependencies and optional ones,
// a snapshot's dependencies, optional ones and its peers' providers, each kind by alias, one of an earlier kind in
// its place; a project's `link:`s left out; each node of its own key; a project in the one it is nested in
function tree12({ importers, packages }) {
  const spread = (...kinds) => {
    const merged = new Map()
    for (const deps of kinds) for (const [alias, target] of Object.entries(deps).sort(([a], [b]) => compareNames(a, b))) merged.set(alias, target)
    return [...merged].filter(([, target]) => target in packages)
  }
  const childrenOf = (key) => {
    const edges = spread(packages[key].dependencies, packages[key].optionalDependencies)
    const providers = providerEdges(packages, key, packages[key], new Set(edges.map(([alias]) => alias)))
    return [...edges, ...providers.filter(([, target]) => target in packages)]
  }
  const nodes = new Map()
  const nodeOf = (alias, key) => ({ name: alias, identName: nameOf(key), reference: key, identity: pkgId12(key), dependencyKind: REGULAR, dependencies: new Set(), peerNames: new Set() })
  const projectNode = (id, name, reference) => {
    const { dependencies, devDependencies, optionalDependencies } = importers[id]
    return { name, identName: name, reference, identity: reference, peerNames: new Set(), dependencyKind: WORKSPACE, dependencies: treeOf(nodes, spread(dependencies, devDependencies, optionalDependencies), nodeOf, childrenOf) }
  }
  const tree = projectNode('.', '.', '')
  const ids = Object.keys(importers).filter((each) => each !== '.' && !importers[each].made).sort(compareNames)
  addProjects(tree, ids, (id) => projectNode(id, percentEncodePath(id), `workspace:${id}`), true)
  return tree
}

// pnpm 10's and 11's tree hoisted, a node by alias and snapshot, each made once, its dependencies before the
// next, depth first. Importers made for projects pnpm has none for are not in it
function hoisterTree(lockfile, autoInstallPeers, { directories, rootLinks, nested }) {
  const nodes = new Map()
  const referenceById = new Map()
  const nodeOf = (alias, ref) => {
    if (ref.startsWith('link:')) return { name: alias, identName: alias, reference: ref, dependencyKind: rootLinks && rootLink(ref) ? WORKSPACE : REGULAR, dependencies: new Set(), peerNames: new Set() }
    const pkg = lockfile.packages[ref]
    const id = packageIdOf(ref, pkg, directories)
    if (!referenceById.has(id)) referenceById.set(id, ref)
    const peerNames = new Set(autoInstallPeers ? [] : nested ? peerNamesOf(ref, pkg) : [...Object.keys(pkg.peerDependencies), ...pkg.transitivePeerDependencies])
    return { name: alias, identName: pkg.name, reference: referenceById.get(id), dependencyKind: REGULAR, dependencies: new Set(), peerNames }
  }
  const childrenOf = (ref) => (ref.startsWith('link:') ? undefined : Object.entries({ ...lockfile.packages[ref].dependencies, ...lockfile.packages[ref].optionalDependencies }))
  const projectNode = (id, name, reference) => {
    const { dependencies, devDependencies, optionalDependencies } = lockfile.importers[id]
    return { name, identName: name, reference, peerNames: new Set(), dependencyKind: WORKSPACE, dependencies: treeOf(nodes, Object.entries(asWritten(id, { ...dependencies, ...devDependencies, ...optionalDependencies })), nodeOf, childrenOf) }
  }
  const tree = projectNode('.', '.', '')
  const ids = Object.keys(lockfile.importers).filter((id) => id !== '.' && !lockfile.importers[id].made)
  addProjects(tree, ids, (id) => projectNode(id, encodeURIComponent(id), `workspace:${id}`), nested)
  return tree
}

// pnpm reads a package's link as its writer left it, which the lockfile
// reader does not keep; pnpm 12 links one nowhere, or one into the package.
function checkNoPackageLinks(lockfile) {
  for (const [key, pkg] of Object.entries(lockfile.packages)) {
    for (const [alias, target] of Object.entries({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
      if (target.startsWith('link:')) throw new DeptreeError('a package\'s `link:` dependency is not supported with the hoisted linker', `packages[${quote(key)}].dependencies[${quote(alias)}]`)
    }
  }
}

// lift_nested_projects (lib.rs): each project nested in another moved to
// the root, where the walk looks for it, the last project's first.
function liftProjects(tree) {
  const projectsIn = (node) => [...node.dependencies].filter((dep) => dep.references.values().some((reference) => reference.startsWith('workspace:')))
  const pending = projectsIn(tree)
  for (let project = pending.pop(); project !== undefined; project = pending.pop()) {
    const nested = projectsIn(project)
    for (const dep of nested) project.dependencies.delete(dep)
    for (const dep of nested) {
      tree.dependencies.add(dep)
      pending.push(dep)
    }
  }
  return tree
}

// The tree as hoisted, of nodes with a name, references and dependencies; with
// `directories` from pnpm 11.24, `rootLinks` from 11.28.1, `nested` as pnpm 11
// and 12, and `pnpm12` as pnpm 12.
export function hoistedTree(lockfile, autoInstallPeers, bounds, options = {}) {
  checkNoPackageLinks(lockfile)
  const { pnpm12, nested = pnpm12 } = options
  const tree = hoist(pnpm12 ? tree12(lockfile) : hoisterTree(lockfile, autoInstallPeers, options), { ...bounds, pnpm12, nested })
  return nested ? liftProjects(tree) : tree
}

// Each copy pnpm makes, a parent before what lands in its node_modules, with the other keys of its package it is
// for (`served`, pnpm 12's); the projects' `link:`s and node_modules; what is left out, `skipped` (hoisted all the
// same) and what `leftOut` takes. pnpm 10 and 11 walk the root's packages first, 12 a project where the root has it.
// A package that depends on its own snapshot, by its name or another alias, stays its own dependency as hoisted
// but by pnpm 12, and pnpm 10 and 11's fetchDeps recurse into it with no end: refused where they reach it.
export function hoistedLayout(lockfile, { autoInstallPeers, skipped, leftOut = () => false, checkAlias, ...options }) {
  const tree = hoistedTree(lockfile, autoInstallPeers, undefined, options)
  const isProject = (dep) => dep.references.values().next().value.startsWith('workspace:')
  const top = options.pnpm12 ? [...tree.dependencies] : [...tree.dependencies].sort((a, b) => (isProject(a) ? 1 : 0) - (isProject(b) ? 1 : 0))
  const placed = new Map()
  const left = new Set(skipped)
  const projects = ['node_modules']
  depthFirst({ modules: 'node_modules', top: true, items: top.values() }, (dep, frame) => {
    const [key, ...served] = dep.references
    if (key.startsWith('workspace:')) {
      if (!frame.top) return undefined
      const modules = modulesOf(key.slice('workspace:'.length))
      projects.push(modules)
      return { modules, items: dep.dependencies.values() }
    }
    if (left.has(key) || !(key in lockfile.packages)) return undefined
    const pkg = lockfile.packages[key]
    if (leftOut(key, pkg)) {
      left.add(key)
      return undefined
    }
    checkAlias?.(dep.name, frame.modules)
    const dir = `${frame.modules}/${dep.name}`
    if (dep.dependencies.has(dep)) throw new DeptreeError(`depends on itself at ${quote(dir)} as hoisted, where pnpm 10 and 11 copy it into its own node_modules over and over until their stack overflows, which is not supported`, `snapshots[${quote(key)}]`)
    placed.set(dir, { key, pkg, name: pkg.name, dir, modules: frame.modules, alias: dep.name, served })
    return { modules: `${dir}/node_modules`, items: dep.dependencies.values() }
  })
  return { placed, links: projectLinks(lockfile), projects, skipped: left }
}

// Each project's `link:` dependencies, by where each goes in its
// node_modules, to the directory from the lockfile's.
function projectLinks(lockfile) {
  const links = new Map()
  for (const [id, importer] of Object.entries(lockfile.importers)) {
    for (const [alias, target] of Object.entries({ ...importer.devDependencies, ...importer.dependencies, ...importer.optionalDependencies })) {
      if (target.startsWith('link:')) links.set(`${modulesOf(id)}/${alias}`, target.slice('link:'.length))
    }
  }
  return links
}

// From pnpm 11.28, each project in `names` linked into the root's node_modules by its name where a hoist
// pattern matches it, unless the root depends on that name or a package landed there by it, case folded
export function workspaceHoists(placed, lockfile, { hoistPattern, publicHoistPattern }, names) {
  const isPublic = createMatcher(publicHoistPattern ?? [])
  const isPrivate = createMatcher(hoistPattern ?? [])
  const { dependencies, devDependencies, optionalDependencies } = lockfile.importers['.']
  const taken = new Set(Object.keys({ ...dependencies, ...devDependencies, ...optionalDependencies }).map((alias) => alias.toLowerCase()))
  for (const { modules, alias } of placed.values()) if (modules === 'node_modules') taken.add(alias.toLowerCase())
  const links = new Map()
  for (const [id, name] of names) {
    if ((!isPublic(name) && !isPrivate(name)) || taken.has(name.toLowerCase())) continue
    taken.add(name.toLowerCase())
    links.set(`node_modules/${name}`, id)
  }
  return links
}

// pnpm's build pass where any patch is configured, scripts ignored or not: each package patched or with an
// install script built at the first reached copy (of its snapshot, or from 11.23 its package: `idOf`), its
// files then linked into the others as the refusals say. Which copy it builds turns on an order not followed.
// `dropping` is mayDrop's, needed where `hardlinks` and not `keepsModules`.
export function hoistedBuilds(byDir, projects, builds, { hardlinks, keepsModules = false, dropping, idOf = (key) => key, changesOf, pnpm }) {
  const first = new Map()
  for (const node of byDir.values()) if (!first.has(idOf(node.key))) first.set(idOf(node.key), node.dir)
  const childrenOf = (node) => Object.entries({ ...node.pkg.dependencies, ...node.pkg.optionalDependencies }).map(([alias, key]) => [alias, first.get(idOf(key))]).filter(([, dir]) => dir !== undefined)
  const tops = byDir.values().filter((node) => projects.has(node.modules)).map((node) => node.dir)
  const reached = reachable(tops, (dir) => childrenOf(byDir.get(dir)).map(([, child]) => child))
  const built = []
  for (const [key, copies] of Map.groupBy(byDir.values(), (node) => node.key)) {
    const [node] = copies
    if (!builds(node)) continue
    const candidates = copies.filter((copy) => reached.has(copy.dir)).map((copy) => copy.dir)
    const patched = node.pkg.patchHash !== undefined
    if (candidates.length === 0) {
      if (patched) throw new DeptreeError(`pnpm ${pnpm} reaches none of its copies through the dependencies it builds by, and leaves it unpatched, which is not supported`, quote(key))
      continue
    }
    if (copies.length > 1 && keepsModules) {
      for (const { path, from, change, oldMode } of patched ? changesOf(node) : []) {
        if (oldMode !== undefined) throw new DeptreeError(`pnpm ${pnpm} patches one of its copies, and links its files into the others, which may keep the mode of ${quote(path)} the patch changes, which is not supported`, quote(key))
        if (change === 'delete' || change === 'rename') throw new DeptreeError(`pnpm ${pnpm} patches one of its copies, and links its files into the others, which keep ${quote(from ?? path)} the patch ${change === 'delete' ? 'deletes' : 'renames'}, which is not supported`, quote(key))
        if (path.split('/').includes('node_modules')) throw new DeptreeError(`pnpm ${pnpm} patches one of its copies, and links its files but those under a node_modules into the others, which leaves ${quote(path)} unpatched there, which is not supported`, quote(key))
      }
    } else if (copies.length > 1 && hardlinks) {
      const own = node.files.keys().find((path) => path.split('/').includes('node_modules'))
      if (own !== undefined) throw new DeptreeError(`pnpm ${pnpm} builds one of its copies where any patch is configured, and makes the others hardlinks of it, with no ${quote(own)}, which is not supported`, quote(key))
      const nested = dropping.get(key)
      if (nested !== undefined) throw new DeptreeError(`pnpm ${pnpm} builds one of its copies where any patch is configured, and makes the others hardlinks of it, dropping their node_modules: ${quote(`${nested.dir}/node_modules`)} may be dropped, which is not supported`, quote(key))
    }
    built.push({ key, copies: copies.map((copy) => copy.dir), candidates, children: childrenOf(node) })
  }
  return built
}

// The packages of several copies, by key, with the copy whose node_modules pnpm 10.21 to before 11.25 may
// drop where any patch is configured: it puts hardlinks of one built copy in place of the others
export function mayDrop(placed) {
  const placedIn = new Set(placed.values().map((node) => node.modules))
  const dropping = new Map()
  for (const [key, copies] of Map.groupBy(placed.values(), (node) => node.key)) {
    const nested = copies.length > 1 ? copies.find((copy) => placedIn.has(`${copy.dir}/node_modules`)) : undefined
    if (nested !== undefined) dropping.set(key, nested)
  }
  return dropping
}

// For a tree's layout alone, which fetches nothing, any of `dropping` is
// refused, as which pnpm builds is not known.
export function checkNoneDropped(dropping, pnpm) {
  const [first] = dropping
  if (first === undefined) return
  const [key, nested] = first
  throw new DeptreeError(`pnpm ${pnpm} builds one of its copies where any patch is configured, if it is patched or has an install script, and makes the others hardlinks of it, dropping their node_modules: ${quote(`${nested.dir}/node_modules`)} may be dropped, which with sizeEstimateOnly is not known, and is not supported`, quote(key))
}

// What linkBins reads to link bins (bins.js): each node_modules pnpm fills,
// with what it put there, the projects' first, then each project's with its
// links too.
export function hoistedModules(byDir, links, projects, manifests, lockfile) {
  const placedIn = new Map()
  const add = (modules, alias, dir) => {
    if (!placedIn.has(modules)) placedIn.set(modules, [])
    placedIn.get(modules).push([alias, dir])
  }
  for (const { dir, modules, alias } of byDir.values()) add(modules, alias, dir)
  const filled = [...projects, ...byDir.keys().map((dir) => `${dir}/node_modules`)]
  // A copy: the links added below are a project's second pass alone.
  const all = filled.filter((dir) => placedIn.has(dir)).map((dir) => ({ dir, entries: [...placedIn.get(dir)] }))
  for (const [path, target] of links) {
    const end = path.lastIndexOf('/node_modules/') + '/node_modules'.length
    add(path.slice(0, end), path.slice(end + 1), target)
  }
  for (const id of Object.keys(lockfile.importers)) {
    const dir = modulesOf(id)
    if (placedIn.has(dir)) all.push({ dir, entries: placedIn.get(dir), manifest: manifests.get(id) })
  }
  return all
}

// The snapshots `pnpm install --prod` would install, by pnpm's name@version.
export function prodPackages(lockfile, skipped, directories, unwalked) {
  return new Set(reachedInProd(lockfile, skipped, unwalked).values().map((key) => packageIdOf(key, lockfile.packages[key], directories)))
}

