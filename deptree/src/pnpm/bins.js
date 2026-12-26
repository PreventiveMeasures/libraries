// What pnpm's bin linking (@pnpm/link-bins) does to the files, as no .bin is written: each a command links
// made executable (0o755 by pnpm 10, | 0o111 by 11 and 12), a CRLF `#!` made LF but by 12. With a patch
// configured, 10 and 11 build each package patched or with an install script, linking its bins before it.

import { DeptreeError, quote } from '../error.js'
import { crlfShebang, fixShebang } from '../tarball.js'
import { UNKNOWN, binsOf, bundledCommands, commandsOf, compare, normalized, parseManifest } from './commands.js'
import { reachable } from './nm-hoist.js'

// The peers whose bins pnpm 11 links into a project's .bin.
function peersOf(children, nodes) {
  const byPath = new Map()
  for (const dir of children.values()) {
    const node = nodes.get(dir)
    if (node === undefined) continue
    const { peerDependencies, peerDependenciesMeta, dependencies, optionalDependencies } = node.pkg
    for (const name of Object.keys(peerDependencies)) {
      if (peerDependenciesMeta[name]?.optional || (dependencies[name] === undefined && optionalDependencies[name] === undefined)) continue
      const peer = name === node.name ? node.dir : node.children.get(name)
      if (peer !== undefined) byPath.set(`${node.modules}/${name}`, peer)
    }
  }
  return [...byPath.keys()].sort().map((path) => byPath.get(path))
}

// pnpm's pkgRequiresBuild.
export const requiresBuild = (manifest, files, major) => Boolean((manifest.scripts != null && (manifest.scripts.preinstall || manifest.scripts.install || manifest.scripts.postinstall))
  || (files.has('binding.gyp') && !(major >= 11 && manifest.gypfile === false)) || files.keys().some((path) => /^\.hooks[\\/]/u.test(path)))

// `contested` holds the files that may be fixed or not, and why; `ordered` is whether pnpm always comes
// to the commands in this order; `fixNode` whether pnpm 12 links again, fixing a direct `node`, or else
// why it may or may not, `twice` unless given
function linker(major, twice = false) {
  const fixed = new Map()
  const contested = new Map()
  const contest = (tied, why) => tied.filter(({ owner }) => owner !== undefined).forEach(({ target, owner }) => contested.set(target, { owner, why }))
  const link = (commands, { ordered, where, fixNode = twice }) => {
    const unknown = commands.some((command) => command.unknown)
    const best = new Map()
    for (const command of commands) {
      if (command.unknown) continue
      const tied = best.get(command.name)
      const order = tied === undefined ? 1 : compare(command, tied[0], where, major)
      if (order > 0) best.set(command.name, [command])
      else if (order === 0) tied.push(command)
    }
    for (const tied of best.values()) {
      // pnpm 11 and 12 link `node` with no fix of its file.
      if (major >= 11 && tied[0].name === 'node' && !(fixNode === true && tied.every((command) => command.direct !== false))) {
        if (typeof fixNode === 'string') contest(tied, fixNode)
        continue
      }
      const unordered = new Set(tied.map(({ target }) => target)).size > 1 && (!ordered || tied.some((command) => command.unordered))
      if (unknown) contest(tied, 'the bins of a directory outside the tree, which are not known here')
      else if (unordered) contest(tied, 'the order it reads a directory in, which varies')
      else if (tied[0].owner !== undefined) fixed.set(tied[0].target, tied[0].owner)
    }
    return { names: new Set(best.keys()), unknown }
  }
  return { fixed, contested, link }
}

// A project or `link:` target is outside the tree: its bins may take any name where its package.json is
// not given (local.js).
function commandReader(nodes, projects, major) {
  const cache = new Map()
  return (dir, { normalize = false } = {}) => {
    const node = nodes.get(dir)
    if (node !== undefined) {
      if (!cache.has(dir)) cache.set(dir, commandsOf(dir, node.manifest, node.files, dir, quote(node.key), major, node.folded))
      return cache.get(dir)
    }
    const manifest = projects.get(dir)
    if (manifest === undefined) return [UNKNOWN]
    const where = `manifests[${quote(dir)}]`
    return commandsOf(dir, normalize ? normalized(manifest, where) : manifest, undefined, undefined, where, major)
  }
}

// The lockfile has no hasBin for a directory, whose bins pnpm 12 reads.
const mayHaveBinIn = (nodes) => (dir) => nodes.get(dir)?.pkg.hasBin === true || nodes.get(dir)?.pkg.resolution.type === 'directory'

const ownNames = (manifest) => new Set(Object.keys({ ...manifest.devDependencies, ...manifest.dependencies, ...manifest.optionalDependencies }))

// A package's link in the root's node_modules, where pnpm hoists publicly.
const PUBLIC = /^node_modules\/(?:@[^/]+\/)?[^/@.][^/]*$/u

// pnpm's preferDirectCmds for a project of `manifest`: of the commands of
// `entries`, [alias, directory], those of its own dependencies, then of the
// others those whose names none of them has.
function preferOwn(entries, manifest, commandsOfDir) {
  const own = ownNames(manifest)
  const commands = entries.flatMap(([alias, dir]) => commandsOfDir(dir).map((command) => ({ ...command, direct: own.has(alias) })))
  const direct = commands.filter((command) => command.direct)
  const names = new Set(direct.map(({ name }) => name))
  return [...direct, ...commands.filter((command) => !names.has(command.name))]
}

// The files pnpm runs fixBin on, as sets of paths by package directory.
// `building` is whether any patch is configured, `peers` autoInstallPeers.
export function binTargets({ nodes, projects, direct, links, publicHoist, building, peers, major }) {
  const commandsOfDir = commandReader(nodes, projects, major)
  const mayHaveBin = mayHaveBinIn(nodes)

  const { fixed, contested, link } = linker(major, major < 12 && building && 'whether pnpm 11 links it again as it builds')
  const isPatched = (dir) => nodes.get(dir)?.pkg.patchHash !== undefined

  for (const node of nodes.values()) {
    const where = quote(node.key)
    const children = [...node.children.values()]
    if (major >= 12) {
      // The order its children come in is a map's, which varies.
      const commands = children.filter(mayHaveBin).flatMap((dir) => commandsOfDir(dir))
      if (node.pkg.bundledDependencies !== undefined) commands.push(...bundledCommands(node, where, major))
      if (mayHaveBin(node.dir)) commands.push(...commandsOfDir(node.dir))
      link(commands, { ordered: false, where, fixNode: isPatched(node.dir) || children.some(isPatched) })
      continue
    }
    const withBins = children.filter((dir) => nodes.get(dir)?.pkg.hasBin).flatMap((dir) => commandsOfDir(dir))
    if (children.every((dir) => nodes.has(dir))) link(withBins, { ordered: true, where })
    // Read from the directory of its links, where one of its own name is not.
    else link([...node.children].flatMap(([alias, dir]) => (alias === node.name ? [] : commandsOfDir(dir, { normalize: true }))), { ordered: false, where })
    if (node.pkg.bundledDependencies !== undefined) link(bundledCommands(node, where, major), { ordered: false, where })
    if (building && (node.pkg.patchHash !== undefined || requiresBuild(node.manifest, node.files, major))) {
      link([...withBins, ...commandsOfDir(node.dir)], { ordered: true, where })
    }
  }

  const PRIVATE = 'node_modules/.pnpm/node_modules/'
  const hoisted = [...links].filter(([path, dir]) => path.startsWith(PRIVATE) && nodes.get(dir)?.pkg.hasBin)
  link(hoisted.flatMap(([, dir]) => commandsOfDir(dir)), { ordered: true, where: quote(PRIVATE.slice(0, -1)) })

  const patched = nodes.keys().some(isPatched)
  for (const [id, children] of direct) {
    const where = `importers[${quote(id)}]`
    const peerDirs = major >= 11 && peers ? peersOf(children, nodes) : []
    let relink = major >= 12 && (patched || peerDirs.some(mayHaveBin))
    let linked
    if (id === '.' && publicHoist) {
      const manifest = projects.get('.')
      const own = ownNames(manifest)
      const isOwn = (path) => own.has(path.slice('node_modules/'.length))
      // pnpm 12 links what it hoists of the projects apart, before.
      const entries = [...links].filter(([path, dir]) => PUBLIC.test(path) && (major < 12 || isOwn(path) || mayHaveBin(dir)))
      relink ||= major >= 12 && entries.some(([path, dir]) => !isOwn(path) && mayHaveBin(dir))
      linked = link(preferOwn(entries.map(([path, dir]) => [path.slice('node_modules/'.length), dir]), manifest, commandsOfDir), { ordered: false, where, fixNode: relink })
    } else {
      const dirs = [...children.values()].filter((dir) => major < 11 || !nodes.has(dir) || (major >= 12 ? mayHaveBin(dir) : nodes.get(dir).pkg.hasBin))
      // pnpm 12 comes to them in the order of a map, which varies.
      linked = link(dirs.flatMap((dir) => commandsOfDir(dir)), { ordered: major < 12, where, fixNode: relink })
    }
    if (major >= 11 && peers) {
      // Where the names linked are not all known, neither are those left.
      const commands = peerDirs.flatMap((dir) => commandsOfDir(dir))
      link([...commands.filter(({ name }) => !linked.names.has(name)), ...linked.unknown ? [UNKNOWN] : []], { ordered: true, where })
    }
  }

  return fixedFiles(nodes, fixed, contested, major)
}

// The packages whose files binTargets reads, but those it reads only for a build the lockfile says
// links nothing: building one whose children are all packages fixes nothing of theirs (lazy.js)
export function binReads({ nodes, projects, direct, links, publicHoist, peers, major }) {
  const mayHaveBin = mayHaveBinIn(nodes)
  const reads = new Set()
  for (const node of nodes.values()) {
    if (mayHaveBin(node.dir) || node.pkg.bundledDependencies !== undefined) reads.add(node.dir)
    const children = [...node.children.values()]
    if (major < 12 && !children.every((dir) => nodes.has(dir))) for (const dir of [node.dir, ...children]) reads.add(dir)
  }
  for (const [id, children] of direct) {
    if (major >= 11 && peers) for (const dir of peersOf(children, nodes)) reads.add(dir)
    if (id === '.' && publicHoist) {
      const own = ownNames(projects.get('.'))
      for (const [path, dir] of links) {
        if (PUBLIC.test(path) && (major < 12 || own.has(path.slice('node_modules/'.length)))) reads.add(dir)
      }
    } else if (major < 11) {
      for (const dir of children.values()) reads.add(dir)
    }
  }
  return new Set(reads.values().filter((dir) => nodes.has(dir)))
}

// pnpm's build pass hardlinks one built copy into the others (hoisted.js), so what is fixed in any copy
// is in all, and where the copies it may build differ in what is fixed before, so may the outcome. A
// phase's marks are `before` or not, or say per build; from 11.25 files under a node_modules stay apart.
function linkCopies(builds, phases, fixed, contested, { keepsModules, major }) {
  const ownerOf = new Map()
  for (const build of builds) {
    if (build.copies.length > 1) for (const copy of build.copies) ownerOf.set(copy, build)
  }
  const groups = new Map()
  const mark = (target, owner, before, why) => {
    const build = ownerOf.get(owner)
    if (build === undefined || (keepsModules && target.slice(owner.length + 1).split('/').includes('node_modules'))) {
      if (why === undefined) fixed.set(target, owner)
      else contested.set(target, { owner, why })
      return
    }
    if (!groups.has(build)) groups.set(build, [])
    groups.get(build).push({ rel: target.slice(owner.length + 1), owner, before: typeof before === 'function' ? before(build) : before, why })
  }
  for (const { fixed: phaseFixed, contested: phaseContested, before } of phases) {
    for (const [target, owner] of phaseFixed) mark(target, owner, before, undefined)
    for (const [target, { owner, why }] of phaseContested) mark(target, owner, before, why)
  }
  for (const [build, marks] of groups) {
    for (const [rel, marked] of Map.groupBy(marks, (item) => item.rel)) {
      const mine = marked.filter((item) => !item.before || build.candidates.includes(item.owner))
      const after = mine.filter((item) => !item.before)
      const before = mine.filter((item) => item.before)
      const beforeFixed = new Set(before.filter((item) => item.why === undefined).map(({ owner }) => owner))
      let why
      if (!after.some((item) => item.why === undefined)) {
        why = after.find((item) => item.why !== undefined)?.why ?? before.find((item) => item.why !== undefined)?.why
        if (why === undefined && beforeFixed.size === 0) continue
        if (why === undefined && beforeFixed.size < build.candidates.length) why = `which of its copies pnpm ${major} builds, which turns on its build order and is not followed here`
      }
      for (const copy of build.copies) {
        if (why === undefined) fixed.set(`${copy}/${rel}`, copy)
        else contested.set(`${copy}/${rel}`, { owner: copy, why })
      }
    }
  }
}

const TWICE = (major) => `whether pnpm ${major} links it into one .bin twice`

// The packages whose files hoistedBinTargets reads, but those the lockfile says have no bins and whose
// build, where any patch is configured (`building`), links none of their dependencies' (lazy.js)
export function hoistedBinReads({ nodes, building, packages }) {
  const reads = new Set()
  for (const node of nodes.values()) {
    const { hasBin, resolution, bundledDependencies, patchHash, dependencies, optionalDependencies } = node.pkg
    if (hasBin || resolution.type === 'directory' || bundledDependencies !== undefined) reads.add(node.dir)
    else if (building && (patchHash !== undefined || Object.values({ ...dependencies, ...optionalDependencies }).some((key) => packages[key]?.hasBin))) reads.add(node.dir)
  }
  return reads
}

// pnpm's hoisted linker links each node_modules' bins as it fills it, with those of the packages the copy it is in
// came with there, listed as bundled or not; then each project's again, its own dependencies first; between, where
// a patch is configured, each of `builds` links its dependencies' and its own. `modules` are those node_modules pnpm
// put any in, with their packages by alias and a project's package.json. `node`'s file is not followed, as in
// hoistedBinTargets12.
export function hoistedBinTargets({ nodes, projects, modules, builds, hardlinks, keepsModules, idOf, major }) {
  const commandsOfDir = commandReader(nodes, projects, major)
  const [filling, projectsAgain] = [linker(major, TWICE(major)), linker(major, TWICE(major))]
  const bundled = new Map(nodes.values().map((node) => [`${node.dir}/node_modules`, bundledCommands(node, quote(node.key), major, { filling: true })]))
  for (const { dir, entries, manifest } of modules) {
    const where = quote(dir)
    if (manifest === undefined) {
      filling.link([...entries.flatMap(([, target]) => commandsOfDir(target)), ...bundled.get(dir) ?? []], { ordered: false, where })
      bundled.delete(dir)
      continue
    }
    projectsAgain.link(preferOwn(entries, manifest, commandsOfDir), { ordered: false, where })
  }
  for (const [dir, commands] of bundled) filling.link(commands, { ordered: false, where: quote(dir) })
  // A package's dependencies are built first, but where they depend on each other
  const pkgs = new Map(nodes.values().map((node) => [idOf(node.key), node.pkg]))
  const edges = (id) => Object.values({ ...pkgs.get(id)?.dependencies, ...pkgs.get(id)?.optionalDependencies }).map(idOf)
  const building = builds.map((build) => {
    const where = quote(build.key)
    const node = nodes.get(build.candidates[0])
    const { fixed, contested, link } = linker(major, TWICE(major))
    link([...build.children.filter(([, dir]) => nodes.get(dir)?.pkg.hasBin).flatMap(([, dir]) => commandsOfDir(dir)), ...commandsOfDir(node.dir)], { ordered: true, where })
    if (node.pkg.bundledDependencies !== undefined) link(bundledCommands(node, where, major), { ordered: false, where })
    // Not linked to the others, the copy built alone has its own bins fixed.
    if (!hardlinks && build.candidates.length > 1) {
      for (const [target, owner] of fixed) {
        if (owner !== node.dir) continue
        fixed.delete(target)
        for (const copy of build.candidates) contested.set(`${copy}${target.slice(owner.length)}`, { owner: copy, why: 'which of its copies pnpm 10 builds, which turns on its build order and is not followed here' })
      }
    }
    return { fixed, contested, before: (other) => other !== build && reachable(edges(idOf(other.key)), edges).has(idOf(build.key)) }
  })
  const fixed = new Map()
  const contested = new Map()
  linkCopies(hardlinks ? builds : [], [{ ...filling, before: true }, ...building, { ...projectsAgain, before: false }], fixed, contested, { keepsModules, major })
  return fixedFiles(nodes, fixed, contested, major)
}

// pnpm 12's hoisted linker links the bins of each node_modules it fills, of all it put there; then of each
// package bundling its dependencies, all in its node_modules; then each project's, as `resolved` has them.
// `node`'s file, which a second link of one package into a .bin fixes, is not followed
export function hoistedBinTargets12({ nodes, projects, resolved, major }) {
  const commandsOfDir = commandReader(nodes, projects, major)
  const mayHaveBin = mayHaveBinIn(nodes)
  const { fixed, contested, link } = linker(major, TWICE(major))
  const linking = (dirs, where, more = []) => link([...more, ...dirs.filter((at) => !nodes.has(at) || mayHaveBin(at)).flatMap((at) => commandsOfDir(at))], { ordered: false, where })
  const filled = Map.groupBy(nodes.values(), (node) => node.modules)
  for (const [modules, copies] of filled) linking(copies.map((node) => node.dir), quote(modules))
  for (const node of nodes.values()) {
    if (node.pkg.bundledDependencies !== undefined) linking((filled.get(`${node.dir}/node_modules`) ?? []).map((copy) => copy.dir), quote(node.key), bundledCommands(node, quote(node.key), major))
  }
  for (const { modules, dirs } of resolved) linking(dirs, quote(modules))
  return fixedFiles(nodes, fixed, contested, major)
}

// pnpm 12 reads each linked file's `#!` line. '' is the package.
export function failsAsDirectory(node, path, major) {
  if (major < 12) return false
  const prefix = `${path}/`
  return path === '' || node.files.keys().some((name) => name.startsWith(prefix))
}

function fixedFiles(nodes, fixed, contested, major) {
  const checkDirectory = (node, path) => {
    if (failsAsDirectory(node, path, major)) throw new DeptreeError(`its bin ${quote(path === '' ? '.' : path)} is a directory, which pnpm ${major} fails on`, quote(node.key))
  }
  for (const [target, { owner, why }] of contested) {
    const node = nodes.get(owner)
    const path = target.slice(owner.length + 1)
    checkDirectory(node, path)
    const file = node.files.get(path)
    if (fixed.has(target) || file?.data === undefined) continue
    if (!fixChanges(file, major) && (major >= 12 || node.pkg.patchHash === undefined)) continue
    throw new DeptreeError(`whether pnpm makes ${quote(path)} executable turns on ${why}`, quote(node.key))
  }
  const byNode = new Map()
  for (const [target, owner] of fixed) {
    const node = nodes.get(owner)
    const path = target.slice(owner.length + 1)
    checkDirectory(node, path)
    if (node.files.get(path)?.data === undefined) continue
    if (!byNode.has(owner)) byNode.set(owner, new Set())
    byNode.get(owner).add(path)
  }
  return byNode
}

export const executableMode = (mode, major) => (major >= 11 ? mode | 0o111 : 0o755)

export const fixChanges = (file, major) => executableMode(file.mode, major) !== file.mode || (major < 12 && crlfShebang(file.data) !== -1)

// pnpm reads and writes the file as UTF-8, which changes one that is not.
export function fixBin(file, where, major) {
  const mode = executableMode(file.mode, major)
  return { data: major >= 12 ? file.data : fixShebang(file.data, 'a bin with a CRLF `#!` line is not UTF-8, which pnpm would rewrite', where), mode }
}

const BIN_FIELDS = (manifest) => JSON.stringify([manifest.name, manifest.version, manifest.bin, manifest.directories?.bin])

// A patch is applied between two links of its package's bins, so it may not
// change what either does. It gives back the patched package.json.
export function checkPatchOfBins(node, patched, targets, where, major) {
  const file = patched.get('package.json')
  if (file?.data === undefined) throw new DeptreeError('the patch removes package.json', where)
  const manifest = file.data === node.files.get('package.json').data ? node.manifest : parseManifest(file, where)
  if (BIN_FIELDS(manifest) !== BIN_FIELDS(node.manifest)) throw new DeptreeError('the patch changes the name, version or bins package.json gives, which pnpm reads both before and after it', where)
  const was = binsOf(node, node.manifest, node.files, major)
  const is = binsOf(node, manifest, patched, major)
  for (const path of new Set([...was.keys(), ...is.keys()])) {
    if (was.has(path) !== is.has(path)) throw new DeptreeError(`the patch changes whether ${quote(path)} is a bin, which pnpm reads both before and after it`, where)
    if (JSON.stringify(was.get(path)) !== JSON.stringify(is.get(path))) throw new DeptreeError(`the patch changes the commands that name ${quote(path)}, or the name or version they are ranked by, which pnpm reads both before and after it`, where)
    if ((node.files.get(path)?.data !== undefined) !== (patched.get(path)?.data !== undefined)) {
      throw new DeptreeError(`the patch makes or removes ${quote(path)}, which a bin names, and which pnpm links before and after it`, where)
    }
    if (node.files.get(path)?.mode !== patched.get(path)?.mode) throw new DeptreeError(`the patch changes the mode of ${quote(path)}, which a bin names, and which pnpm links before and after it`, where)
  }
  if (major >= 12) return manifest
  for (const path of targets) {
    const before = node.files.get(path).data
    const after = patched.get(path).data
    if (before !== after && (crlfShebang(before) !== -1 || crlfShebang(after) !== -1)) throw new DeptreeError(`the patch changes ${quote(path)}, a bin with a CRLF \`#!\` line, which pnpm rewrites before and after it`, where)
  }
  return manifest
}
