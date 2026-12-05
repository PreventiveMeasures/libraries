// yarn 4 installs what an entry resolves to, whatever its keys ask for, so each key is checked here.

import { LockfileError, quote } from '../error.js'
import { isCommit, resolvePath } from '../names.js'
import { isGit, isRelativePatch, isTarballUrl, normalizeRepo } from './references.js'
import { bindRange, matchStruct, parseRange, splitStruct } from './structs.js'

// The npm tags yarn's tag resolver takes; versions match too.
const TAG = /^(?!v)[\d.a-z_-]+$/iu

// yarn's semverUtils.validRange, which refuses `:`. Without semver, an approximation.
export const isRange = (range, semver) => {
  if (semver !== undefined) return !range.includes(':') && semver.validRange(range) !== null
  return !/[:/@#]/u.test(range) && (!TAG.test(range) || /^[\d*Xx]/u.test(range))
}

// yarn's normalizeDependency: a bare range or tag is the registry's.
export const normalizeRange = (range, semver) => (isRange(range, semver) || TAG.test(range) ? `npm:${range}` : range)

const PATH = /^(?:[A-Za-z]:[/\\]|\.{0,2}\/)/u

// yarn's bindDescriptor: each resolver of a relative path binds it to the package that asks.
export function bind(range, parent, where) {
  if (PATH.test(range)) return bindRange(`file:${range}`, parent)
  if (/^(?:file|exec|link|portal):/u.test(range)) return bindRange(range, parent)
  if (range.startsWith('patch:') && parseRange(range, where).selector.split('&').some(isRelativePatch)) return bindRange(range, parent)
  return range
}

const refuse = (descriptor, detail, where) => new LockfileError(`${quote(descriptor)} ${detail}`, where)

function checkNpm({ descriptor, name: asked, range: requested }, pkg, { semver, where }) {
  const { source } = pkg
  let [name, range] = [asked, requested.slice('npm:'.length)]
  // An alias, `npm:name@range`, for yarn's remap resolver.
  const alias = matchStruct(range) && splitStruct(range, where, 'descriptor')
  if (alias) {
    const inner = normalizeRange(alias.range, semver)
    if (!inner.startsWith('npm:')) throw refuse(descriptor, `aliases ${quote(alias.range)}, which is neither a range nor a tag`, where)
    ;[name, range] = [alias.name, inner.slice('npm:'.length)]
  }
  if (pkg.name !== name) throw refuse(descriptor, `asks for ${quote(name)}, and resolves to ${quote(pkg.name)}`, where)
  const ranged = isRange(range, semver)
  if (!ranged && !TAG.test(range)) throw refuse(descriptor, 'is neither a range nor a tag, which yarn reads from the registry', where)
  // yarn links a workspace of the name for a range it satisfies; its version is not locked.
  if (source.type === 'workspace' && !alias && ranged) return
  if (source.type !== 'npm') throw refuse(descriptor, `asks for the registry, and resolves to a ${source.type} package`, where)
  if (ranged && semver !== undefined && !semver.satisfies(source.version, range)) {
    throw refuse(descriptor, `resolves to ${source.version}, which does not satisfy ${quote(range)}`, where)
  }
}

// yarn's parseGitUrl: the commit a git range pins, if any.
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

// yarn reads no param of a patch descriptor but `locator`; its source is checked by patchSourceOf.
function checkPatch({ descriptor, parsed }, { source }, { where }) {
  if (source.type !== 'patch') throw refuse(descriptor, `asks for a patch, and resolves to a ${source.type} package`, where)
  if (parsed.selector !== source.patches.join('&')) throw refuse(descriptor, `asks for the patches ${quote(parsed.selector)}, and resolves to ${quote(source.patches.join('&'))}`, where)
  if (parsed.params?.locator !== source.parent) throw refuse(descriptor, `is bound otherwise than it resolves, to ${source.parent === undefined ? 'nothing' : quote(source.parent)}`, where)
}

// yarn's tryWorkspaceByDescriptor: `^`, `~`, `*` and ranges select by name, anything else by directory,
// whatever the name.
function checkWorkspace({ descriptor, name, parsed: { selector } }, pkg, { semver, where }) {
  if (pkg.source.type !== 'workspace') throw refuse(descriptor, `asks for a workspace, and resolves to a ${pkg.source.type} package`, where)
  if (/^[*^~]$/u.test(selector) || isRange(selector, semver)) {
    if (name !== pkg.name) throw refuse(descriptor, `asks for the workspace ${quote(name)}, and resolves to ${quote(pkg.name)}`, where)
    return
  }
  if (selector.startsWith('/') || resolvePath('.', selector) !== pkg.source.directory) throw refuse(descriptor, `resolves to the workspace ${quote(pkg.source.directory)}, another directory`, where)
}

// Each path resolver keeps the bound range as its locator's reference.
function checkLocal({ descriptor, parsed }, pkg, { where }) {
  if (parsed.protocol !== `${pkg.source.type}:` || parsed.source !== null || parsed.selector !== pkg.source.path || Object.keys(parsed.params ?? {}).join() !== 'locator' || parsed.params.locator !== pkg.source.parent) {
    throw refuse(descriptor, `resolves to ${quote(pkg.resolution)}, which is not what it asks for`, where)
  }
}

// yarn keeps a tarball URL as the reference.
function checkUrl({ descriptor, range }, pkg, { where }) {
  const reference = pkg.resolution.slice(pkg.name.length + 1)
  if (range !== reference) throw refuse(descriptor, `resolves to ${quote(reference)}, another URL`, where)
}

const CHECKS = { 'npm:': checkNpm, 'patch:': checkPatch, 'link:': checkLocal, 'portal:': checkLocal, 'file:': checkLocal, 'exec:': checkLocal }

export function checkDescriptor(descriptor, pkg, context) {
  const { name, range } = splitStruct(descriptor, context.where, 'descriptor')
  const git = isGit(range)
  const parsed = git || isTarballUrl(range) ? undefined : parseRange(range, context.where)
  const asked = { descriptor, name, range, parsed }
  if (parsed?.protocol === 'workspace:') return checkWorkspace(asked, pkg, context)
  // Only an npm: alias and a workspace by directory may name another package.
  if (name !== pkg.name && parsed?.protocol !== 'npm:') throw refuse(descriptor, `resolves to a package of another name, ${quote(pkg.name)}`, context.where)
  if (git) return checkGit(asked, pkg, context)
  if (parsed === undefined) return checkUrl(asked, pkg, context)
  const check = Object.hasOwn(CHECKS, parsed.protocol) ? CHECKS[parsed.protocol] : undefined
  if (check === undefined) throw refuse(descriptor, 'asks for what no resolver of yarn 4 locks', context.where)
  return check(asked, pkg, context)
}

// The source a patch key patches, normalized and bound to the root as yarn's patch resolver does.
export function patchSourceOf(descriptor, root, { semver, where }) {
  const { range } = splitStruct(descriptor, where, 'descriptor')
  const inner = splitStruct(parseRange(range, where).source ?? '', where, 'descriptor')
  return `${inner.name}@${bind(normalizeRange(inner.range, semver), root, where)}`
}
