// What a key asks for, a descriptor, against what its entry resolves to: yarn 4 trusts the lockfile, so installs
// whatever an entry says, whatever its keys ask for.

import { LockfileError, quote } from '../error.js'
import { isCommit, resolvePath } from '../names.js'
import { isGit, isRelativePatch, isTarballUrl, normalizeRepo } from './references.js'
import { bindRange, matchStruct, parseRange, splitStruct } from './structs.js'

// The npm tags yarn's tag resolver takes; a version is one too, to this.
const TAG = /^(?!v)[\d.a-z_-]+$/iu

// yarn's semverUtils.validRange: a range semver reads, of no `:`. Without
// semver, a guess: no protocol, path or name in it, and not a word.
export const isRange = (range, semver) => {
  if (semver !== undefined) return !range.includes(':') && semver.validRange(range) !== null
  return !/[:/@#]/u.test(range) && (!TAG.test(range) || /^[\d*Xx]/u.test(range))
}

// yarn's normalizeDependency, of the default protocol, npm:: a range or a tag
// is the registry's.
export const normalizeRange = (range, semver) => (isRange(range, semver) || TAG.test(range) ? `npm:${range}` : range)

// The file resolvers take a path as file:.
const PATH = /^(?:[A-Za-z]:[/\\]|\.{0,2}\/)/u

// bindDescriptor, as the resolver for the range has it: to what asks for it.
export function bind(range, parent, where) {
  if (PATH.test(range)) return bindRange(`file:${range}`, parent)
  if (/^(?:file|exec|link|portal):/u.test(range)) return bindRange(range, parent)
  if (range.startsWith('patch:') && parseRange(range, where).selector.split('&').some(isRelativePatch)) return bindRange(range, parent)
  return range
}

const refuse = (descriptor, detail, where) => new LockfileError(`${quote(descriptor)} ${detail}`, where)

// Each check below takes what a key asks for, `asked`: the descriptor, its
// name, its range and the range parsed, which a git or a tarball URL is not.

function checkNpm({ descriptor, name: asked, range: requested }, pkg, { semver, where }) {
  const { source } = pkg
  let [name, range] = [asked, requested.slice('npm:'.length)]
  // yarn's remap resolver, of an alias, `npm:name@range`.
  const alias = matchStruct(range) && splitStruct(range, where, 'descriptor')
  if (alias) {
    const inner = normalizeRange(alias.range, semver)
    if (!inner.startsWith('npm:')) throw refuse(descriptor, `aliases ${quote(alias.range)}, which is neither a range nor a tag`, where)
    ;[name, range] = [alias.name, inner.slice('npm:'.length)]
  }
  if (pkg.name !== name) throw refuse(descriptor, `asks for ${quote(name)}, and resolves to ${quote(pkg.name)}`, where)
  const ranged = isRange(range, semver)
  if (!ranged && !TAG.test(range)) throw refuse(descriptor, 'is neither a range nor a tag, which yarn reads from the registry', where)
  // A workspace of the name, which yarn links for a range it satisfies.
  if (source.type === 'workspace' && !alias && ranged) return
  if (source.type !== 'npm') throw refuse(descriptor, `asks for the registry, and resolves to a ${source.type} package`, where)
  if (ranged && semver !== undefined && !semver.satisfies(source.version, range)) {
    throw refuse(descriptor, `resolves to ${source.version}, which does not satisfy ${quote(range)}`, where)
  }
}

// yarn's parseGitUrl: what a git range asks for after "#", a commit among
// the rest.
function requestedCommit(range) {
  const hash = range.indexOf('#')
  if (hash === -1) return undefined
  const treeish = range.slice(hash + 1)
  if (/^[a-z]+=/u.test(treeish)) return new URLSearchParams(treeish).get('commit') ?? undefined
  return /^(?:commit:)?([\da-f]{40})$/u.exec(treeish)?.[1]
}

function checkGit({ descriptor, range }, { source }, { where }) {
  if (source.type !== 'git') throw refuse(descriptor, `asks for a git repository, and resolves to a ${source.type} package`, where)
  const normal = normalizeRepo(range)
  const repo = normal.split('#')[0]
  if (repo !== source.repo) throw refuse(descriptor, `asks for ${quote(repo)}, and resolves to ${quote(source.repo)}`, where)
  const commit = requestedCommit(normal)
  if (commit !== undefined && isCommit(commit) && commit !== source.commit) throw refuse(descriptor, `asks for the commit ${commit}, and resolves to ${source.commit}`, where)
}

// A patch asks for the same patches of what its source resolves to, which
// patchSourceOf finds. yarn reads no param of the descriptor but the package
// it is bound to.
function checkPatch({ descriptor, parsed }, { source }, { where }) {
  if (source.type !== 'patch') throw refuse(descriptor, `asks for a patch, and resolves to a ${source.type} package`, where)
  if (parsed.selector !== source.patches.join('&')) throw refuse(descriptor, `asks for the patches ${quote(parsed.selector)}, and resolves to ${quote(source.patches.join('&'))}`, where)
  if (parsed.params?.locator !== source.parent) throw refuse(descriptor, `is bound otherwise than it resolves, to ${source.parent === undefined ? 'nothing' : quote(source.parent)}`, where)
}

// yarn's tryWorkspaceByDescriptor: by its directory from the project's, for
// what is neither `^`, `~`, `*` nor a range, whatever the name; and else by
// name, for a range its version satisfies, which the lockfile does not say.
function checkWorkspace({ descriptor, name, parsed: { selector } }, pkg, { semver, where }) {
  if (pkg.source.type !== 'workspace') throw refuse(descriptor, `asks for a workspace, and resolves to a ${pkg.source.type} package`, where)
  if (/^[*^~]$/u.test(selector) || isRange(selector, semver)) {
    if (name !== pkg.name) throw refuse(descriptor, `asks for the workspace ${quote(name)}, and resolves to ${quote(pkg.name)}`, where)
    return
  }
  if (selector.startsWith('/') || resolvePath('.', selector) !== pkg.source.directory) throw refuse(descriptor, `resolves to the workspace ${quote(pkg.source.directory)}, another directory`, where)
}

// Each resolver of a path keeps the range, bound, as its locator's reference;
// file: and exec: the path twice, and a hash of what they found.
function checkLocal({ descriptor, parsed }, pkg, { where }) {
  if (parsed.protocol !== `${pkg.source.type}:` || parsed.source !== null || parsed.selector !== pkg.source.path || Object.keys(parsed.params ?? {}).join() !== 'locator' || parsed.params.locator !== pkg.source.parent) {
    throw refuse(descriptor, `resolves to ${quote(pkg.resolution)}, which is not what it asks for`, where)
  }
}

// A tarball URL, which yarn keeps as the reference.
function checkUrl({ descriptor, range }, pkg, { where }) {
  const reference = pkg.resolution.slice(pkg.name.length + 1)
  if (range !== reference) throw refuse(descriptor, `resolves to ${quote(reference)}, another URL`, where)
}

const CHECKS = { 'npm:': checkNpm, 'patch:': checkPatch, 'link:': checkLocal, 'portal:': checkLocal, 'file:': checkLocal, 'exec:': checkLocal }

// What a key asks for of its entry.
export function checkDescriptor(descriptor, pkg, context) {
  const { name, range } = splitStruct(descriptor, context.where, 'descriptor')
  const git = isGit(range)
  const parsed = git || isTarballUrl(range) ? undefined : parseRange(range, context.where)
  const asked = { descriptor, name, range, parsed }
  if (parsed?.protocol === 'workspace:') return checkWorkspace(asked, pkg, context)
  // Only an npm: alias, and a workspace by its directory, ask for a package
  // under a name of its own.
  if (name !== pkg.name && parsed?.protocol !== 'npm:') throw refuse(descriptor, `resolves to a package of another name, ${quote(pkg.name)}`, context.where)
  if (git) return checkGit(asked, pkg, context)
  if (parsed === undefined) return checkUrl(asked, pkg, context)
  const check = Object.hasOwn(CHECKS, parsed.protocol) ? CHECKS[parsed.protocol] : undefined
  if (check === undefined) throw refuse(descriptor, 'asks for what no resolver of yarn 4 locks', context.where)
  return check(asked, pkg, context)
}

// What a patch's key patches: its source, normalized and bound to the root,
// as yarn's patch resolver binds it.
export function patchSourceOf(descriptor, root, { semver, where }) {
  const { range } = splitStruct(descriptor, where, 'descriptor')
  const inner = splitStruct(parseRange(range, where).source ?? '', where, 'descriptor')
  return `${inner.name}@${bind(normalizeRange(inner.range, semver), root, where)}`
}
