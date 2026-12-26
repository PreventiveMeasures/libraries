// yarn 4 installs what an entry resolves to, whatever its keys ask for, so each key is checked here.

import { LockfileError, quote } from '../error.js'
import { isCommit, resolvePath } from '../names.js'
import { repeated } from '../shape.js'
import { classify, isRelativePatch, normalizeRepo } from './references.js'
import { bindRange, checkStruct, matchStruct, parseRange, splitStruct } from './structs.js'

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

// A range from the project's config, as yarn reads it for the top-level workspace.
export const bindToRoot = (range, { root, semver }, where) => bind(normalizeRange(range, semver), root, where)

const refuse = (descriptor, detail, where) => new LockfileError(`${quote(descriptor)} ${detail}`, where)

// yarn's remap resolver passes an alias's target, `npm:name@range`, to every resolver, normalized but not bound:
// an alias of an alias too, taken to a depth, as each reads all the text left and calls itself.
function unalias(struct, context, left = 10) {
  const alias = struct.range.startsWith('npm:') ? matchStruct(struct.range.slice('npm:'.length)) : undefined
  if (alias === undefined) return struct
  if (left === 0) throw refuse(struct.range, 'is an alias of an alias deeper than is read here', context.where)
  checkStruct(alias, struct.range.slice('npm:'.length), context.where, 'descriptor')
  return unalias({ name: alias.name, range: normalizeRange(alias.range, context.semver) }, context, left - 1)
}

function checkNpm({ descriptor, range: requested }, { source }, { semver, where }) {
  const range = requested.slice('npm:'.length)
  const ranged = isRange(range, semver)
  if (!ranged && !TAG.test(range)) throw refuse(descriptor, 'is neither a range nor a tag, which yarn reads from the registry', where)
  // yarn links a workspace of the name for a range it satisfies; its version is not locked.
  if (source.type === 'workspace' && ranged) return
  if (source.type !== 'npm') throw refuse(descriptor, `asks for the registry, and resolves to a ${source.type} package`, where)
  // yarn's NpmSemverResolver retries `*` with prereleases where no release matches, and any version does then.
  if (ranged && semver !== undefined && range.trim() !== '*' && !semver.satisfies(source.version, range)) {
    throw refuse(descriptor, `resolves to ${source.version}, which does not satisfy ${quote(range)}`, where)
  }
}

const REFS = new Set(['commit', 'head', 'tag', 'semver'])

// yarn's splitRepoUrl: the repository, the commit it pins if any, and the params beside its ref, which
// yarn's resolveUrl keeps in the locator, before the commit.
function splitRepoUrl(url, descriptor, where) {
  const hash = url.indexOf('#')
  const [repo, treeish] = hash === -1 ? [url, ''] : [url.slice(0, hash), url.slice(hash + 1)]
  if (!/^[a-z]+=/u.test(treeish)) return { repo, commit: /^(?:commit:)?([\da-f]{40})$/u.exec(treeish)?.[1], extra: [] }
  const params = [...new URLSearchParams(treeish)]
  if (repeated(params, ([key]) => key) !== undefined) throw refuse(descriptor, 'has a param twice, which yarn refuses', where)
  const commit = params.find(([key]) => key === 'commit')?.[1]
  return { repo, commit, extra: Object.entries(Object.fromEntries(params.filter(([key]) => !REFS.has(key)))) }
}

const showParams = (entries) => (entries.length === 0 ? 'none' : quote(entries.map(([key, value]) => `${key}=${value}`).join('&')))

function checkGit({ descriptor, range }, { source }, { where }) {
  if (source.type !== 'git') throw refuse(descriptor, `asks for a git repository, and resolves to a ${source.type} package`, where)
  const { repo, commit, extra } = splitRepoUrl(normalizeRepo(range), descriptor, where)
  if (repo !== source.repo) throw refuse(descriptor, `asks for ${quote(repo)}, and resolves to ${quote(source.repo)}`, where)
  if (commit !== undefined && isCommit(commit) && commit !== source.commit) throw refuse(descriptor, `asks for the commit ${commit}, and resolves to ${source.commit}`, where)
  const resolved = Object.entries(source.extra)
  if (JSON.stringify(extra) !== JSON.stringify(resolved)) throw refuse(descriptor, `asks for the params ${showParams(extra)}, and resolves to ${showParams(resolved)}`, where)
}

// yarn reads no param of a patch descriptor but `locator`; its source is checked by patchSourceOf.
function checkPatch({ descriptor, parsed }, { source }, { where }) {
  if (source.type !== 'patch') throw refuse(descriptor, `asks for a patch, and resolves to a ${source.type} package`, where)
  if (parsed.selector !== source.patches.join('&')) throw refuse(descriptor, `asks for the patches ${quote(parsed.selector)}, and resolves to ${quote(source.patches.join('&'))}`, where)
  if (parsed.params?.locator !== source.parent) throw refuse(descriptor, `is bound otherwise than it resolves, to ${source.parent === undefined ? 'nothing' : quote(source.parent)}`, where)
}

// yarn's tryWorkspaceByDescriptor: `^`, `~`, `*` and ranges select by name, anything else by directory,
// whatever the name.
function checkWorkspace({ descriptor, name, range }, pkg, { semver, where }) {
  const selector = range.slice('workspace:'.length)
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

const CHECKS = {
  __proto__: null, git: checkGit, tarball: checkUrl, 'npm:': checkNpm, 'workspace:': checkWorkspace, 'patch:': checkPatch,
  'link:': checkLocal, 'portal:': checkLocal, 'file:': checkLocal, 'exec:': checkLocal,
}

export function checkDescriptor(descriptor, pkg, context) {
  const { name, range } = unalias(splitStruct(descriptor, context.where, 'descriptor'), context)
  const { kind, parsed } = classify(range, context.where)
  // A workspace by directory alone may have another name.
  if (name !== pkg.name && kind !== 'workspace:') throw refuse(descriptor, `asks for ${quote(name)}, and resolves to ${quote(pkg.name)}`, context.where)
  const check = CHECKS[kind]
  if (check === undefined) throw refuse(descriptor, 'asks for what no resolver of yarn 4 locks', context.where)
  return check({ descriptor, name, range, parsed }, pkg, context)
}

// The source a patch key patches, as yarn's patch resolver binds it.
export function patchSourceOf(descriptor, context) {
  const { range } = unalias(splitStruct(descriptor, context.where, 'descriptor'), context)
  const inner = splitStruct(parseRange(range, context.where).source ?? '', context.where, 'descriptor')
  return `${inner.name}@${bindToRoot(inner.range, context, context.where)}`
}
