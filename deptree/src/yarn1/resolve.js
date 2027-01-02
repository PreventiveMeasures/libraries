// yarn 1's resolver (package-resolver.js, package-request.js) on a frozen
// lockfile. Which request makes a reference, and so whose names its requests
// carry, turns on yarn's order: top-level requests run one after another.

import { satisfies, validRange } from '@preventive/upstream/semver.js'
import { DeptreeError, quote } from '../error.js'
import { matchesGlob, placesOf } from '../glob.js'
import { checkDepth } from './hoist.js'

// The microtask turns each request beneath a top-level one takes, all at once, before it checks for a
// package of its version, a tarball URL as many as the registry. A directory is read at the top level
// alone; beneath, only one read already, which yarn reads once all else has run, taking the first's.
const TURNS = { registry: 5, workspace: 3, directory: 1 }

// The most names and requests kept for the references made again (see check): two aliases of one package in
// each of n packages in a row make 2^n, which yarn runs out of memory on, though some way past this.
const MOST_AGAIN = 2_000_000

// yarn's normalizePattern.
export function splitPattern(pattern) {
  const scoped = pattern.startsWith('@')
  const [name, ...parts] = (scoped ? pattern.slice(1) : pattern).split('@')
  const version = parts.join('@')
  return { name: scoped ? `@${name}` : name, range: parts.length === 0 ? 'latest' : version || '*', hasVersion: version !== '' }
}

// yarn's normalizeRange: a range neither semver nor with a `:`, as an `npm:` alias has, is a tag. Of
// getExoticResolver's sources, in its order: a tarball where a path ends in .tgz, the registry's own
// alone, then a directory by `file:` or a path.
const TAG = /^[\w~-][\w.~-]*$/u
const TARBALL = /^https?:\/\/|^[^@]*\.(?:tgz|tar\.gz)$/u
const REGISTRY_TARBALL = /^https:\/\/registry\.(?:npmjs\.org|yarnpkg\.com)\/[^#?]+\.tgz$/u
const DIRECTORY = /^(?:file:|\.{1,2}\/|\/)/u
export function kindOf(range, where) {
  if (validRange(range)) return 'range'
  if (range.startsWith('npm:')) return 'alias'
  if (TARBALL.test(range)) {
    if (REGISTRY_TARBALL.test(range)) return 'tarball'
  } else if (DIRECTORY.test(range)) return 'directory'
  else if (TAG.test(range)) return 'tag'
  throw new DeptreeError('only a semver range, an npm: alias, a tag, a file: directory or the registry\'s own tarball URL is supported', where)
}

// The directory a `file:` range names, as yarn resolves it from the
// lockfile's: one within the project, which it is read from.
function directoryOf(range, where) {
  const path = range.replace(/^file:/u, '')
  const segments = []
  for (const segment of path.split('/')) {
    if (segment === '..') {
      if (segments.pop() === undefined) throw new DeptreeError(`${quote(path)} is outside the project, which is not supported`, where)
    } else if (segment !== '' && segment !== '.') segments.push(segment)
  }
  if (path.startsWith('/')) throw new DeptreeError(`${quote(path)} is an absolute path, which is not supported`, where)
  if (segments.length === 0) throw new DeptreeError('the project\'s own directory is not supported', where)
  return segments.join('/')
}

// What a package asks for, in yarn's order. A lockfile entry's are patterns;
// one the lockfile reader links to a workspace has lost its range. A
// workspace's devDependencies are asked for, but with --production.
function asked(info, where, production) {
  const workspace = info.kind === 'workspace'
  const lists = workspace ? info.workspace.manifest : info.entry
  const kinds = [['dependencies', false, false], ['optionalDependencies', true, false], ...workspace && !production ? [['devDependencies', false, true]] : []]
  return kinds.flatMap(([kind, optional, dev]) => Object.entries(lists[kind] ?? {}).map(([name, value]) => {
    if (!workspace && value.startsWith('link:')) throw new DeptreeError(`its dependency on ${quote(name)} is a workspace, which is not supported`, where)
    return { pattern: workspace ? `${name}@${value}` : value, optional, dev }
  }))
}

// Where yarn's cache keeps a package (generateModuleCachePath), which is
// what its hoister tells two references apart by: two of one package, as
// a tag or an alias asked for twice makes, are one there.
function locOf({ kind, name, version, entry, dir }) {
  if (kind === 'workspace') return `workspace\n${name}`
  if (kind === 'directory') return `copy\n${dir}`
  const { uid } = entry
  const { sha1, integrity } = entry.resolution ?? {}
  return `npm\n${name}\n${version}\n${uid !== undefined && uid !== version ? uid : sha1 ?? ''}\n${integrity ? 'integrity' : ''}`
}

class Resolver {
  constructor({ lockfile, workspaces, rules, isDirectory, production }) {
    Object.assign(this, { lockfile, workspaces, rules, isDirectory, production })
    this.patterns = new Map()
    this.byName = new Map()
    this.delayed = []
    this.late = []
    this.diverted = []
    this.again = 0
  }

  // yarn asks for a workspace at the top, where no resolution applies, and beneath, where one of its name does.
  addPattern(pattern, ref) {
    const other = this.patterns.get(pattern)
    if (other !== undefined && other.loc !== ref.loc) throw new DeptreeError(`yarn installs either the workspace or ${quote((ref.kind === 'workspace' ? other : ref).patterns[0])}, which a resolution gives it, by the order it fetches them in, which is not set`, quote(pattern))
    ref.patterns.push(pattern)
    this.patterns.set(pattern, ref)
    if (!this.byName.has(ref.name)) this.byName.set(ref.name, [])
    const list = this.byName.get(ref.name)
    if (!list.includes(pattern)) list.push(pattern)
  }

  // isLockfileEntryOutdated: yarn resolves anew an entry out of its pattern's
  // range, which --frozen-lockfile fails on only at the top level.
  infoOf(request) {
    const { name, range, hasVersion } = splitPattern(request.pattern)
    const workspace = this.workspaces.get(name)
    if (workspace !== undefined && satisfies(workspace.version, range, { loose: true })) return { kind: 'workspace', name: workspace.name, version: workspace.version, workspace, finds: true }
    const where = quote(request.pattern)
    const kind = kindOf(range, where)
    const entry = this.lockfile.packages[request.pattern]
    if (entry === undefined) throw new DeptreeError('yarn would resolve this pattern anew: the lockfile has no entry for it', where)
    if (hasVersion && kind === 'range' && !satisfies(entry.version, range)) {
      throw new DeptreeError(`yarn would resolve this pattern anew: the lockfile has ${entry.version}, which the range does not take`, where)
    }
    if (kind !== 'directory') return { kind: 'registry', name, version: entry.version, entry, tag: kind === 'tag', finds: kind === 'range' }
    const dir = directoryOf(range, where)
    if (request.parentNames !== undefined && this.copyOf(name, dir) === undefined) {
      throw new DeptreeError('a file: directory asked for beneath the top level, and not by the root or a resolution first, is not supported', where)
    }
    return { kind, name, version: entry.version, entry, dir, finds: true }
  }

  refsOf(name) {
    return (this.byName.get(name) ?? []).map((pattern) => this.patterns.get(pattern))
  }

  // exoticRangeMatch: the package of `name` copied from `dir` already.
  copyOf(name, dir) {
    return this.refsOf(name).find((ref) => ref.kind === 'directory' && ref.dir === dir)
  }

  // No resolution applies to a top-level request.
  ruleOf({ pattern, parentNames }) {
    if (parentNames === undefined) return undefined
    const { name } = splitPattern(pattern)
    const path = [...parentNames, name].join('/')
    return this.rules.find((rule) => rule.name === name && matchesGlob(rule.glob, path))
  }

  // The package a request finds resolved already; one of a tag, an alias or a tarball URL never `finds` one.
  resolvedOf(name, info) {
    if (!info.finds) return undefined
    if (info.kind === 'directory') return this.copyOf(name, info.dir)
    return this.refsOf(name).find((ref) => ref.version === info.version)
  }

  // How far each resolution's glob has got along the names a request comes by, and its own.
  standingOf(request) {
    if (request.standing === undefined) {
      const path = [...request.parentNames ?? [], splitPattern(request.pattern).name].join('/')
      request.standing = this.rules.map(({ glob }) => placesOf(glob, path).join()).join('\n')
    }
    return request.standing
  }

  // Refuses a request beneath one of its own pattern through none but those that never find a package, each
  // `above` the next, which comes again without end; but where a resolution's glob has got further along
  // the names since, it may yet divert one of them.
  checkEnds(request) {
    for (let { above } = request; above !== undefined; above = above.above) {
      if (above.pattern !== request.pattern || this.standingOf(above) !== this.standingOf(request)) continue
      throw new DeptreeError('it depends on itself through tags, aliases or tarball URLs alone, each of which yarn resolves anew wherever it is asked for, without end, until it runs out of memory', quote(request.pattern))
    }
  }

  // Waits where a package of its name and version is resolved already; else makes the reference and hands
  // back its own requests. Each request that never finds one makes a reference of its own, the last of which
  // its pattern names.
  check(request, info) {
    const { name } = splitPattern(request.pattern)
    if (this.resolvedOf(name, info) !== undefined) {
      this.delayed.push(request)
      return []
    }
    if (!info.finds) this.checkEnds(request)
    checkDepth(request.parentNames?.length ?? 0, request.pattern)
    const ref = {
      name: info.name,
      version: info.version,
      loc: locOf(info),
      kind: info.kind,
      entry: info.entry,
      workspace: info.workspace,
      dir: info.dir,
      patterns: [],
      requests: [request],
      asked: asked(info, quote(request.pattern), this.production),
      optional: request.optional,
    }
    const parentNames = [...request.parentNames ?? [], name]
    if (this.patterns.has(request.pattern)) this.again += parentNames.length + ref.asked.length
    if (this.again > MOST_AGAIN) throw new DeptreeError('yarn resolves a tag, an alias or a tarball URL anew wherever it is asked for, which here is more often than is supported', quote(request.pattern))
    this.addPattern(request.pattern, ref)
    return ref.asked.map((dep) => ({ pattern: dep.pattern, parentNames, optional: dep.optional || (!dep.dev && request.optional), above: info.finds ? undefined : request }))
  }

  divert(request, rule) {
    const target = this.patterns.get(rule.pattern)
    if (target === undefined) throw new DeptreeError(`the resolution ${quote(rule.path)} applies to it, and yarn never resolves ${quote(rule.pattern)}`, quote(request.pattern))
    this.addPattern(request.pattern, target)
  }

  // Given the resolution's package where one applies, or else timed for its
  // check; a tag's request waits, never counting down, for answer().
  start(request) {
    const rule = this.ruleOf(request)
    if (rule !== undefined) {
      if (this.patterns.has(rule.pattern)) {
        this.divert(request, rule)
      } else {
        this.diverted.push([request, rule])
      }
      return undefined
    }
    const info = this.infoOf(request)
    if (info.kind === 'directory' && request.parentNames !== undefined) {
      this.late.push(request)
      return undefined
    }
    return { request, info, left: info.tag ? Infinity : TURNS[info.kind] }
  }

  // The names a request would add a package or a pattern under, through all
  // it would resolve that is not resolved already; undefined where a
  // resolution or a directory may come in, or something is refused.
  namesOf(request) {
    const names = new Set()
    const seen = new Set()
    const queue = [request]
    try {
      while (queue.length > 0) {
        const next = queue.pop()
        if (seen.has(next.pattern)) continue
        seen.add(next.pattern)
        const { name } = splitPattern(next.pattern)
        if (this.rules.some((rule) => rule.name === name)) return undefined
        const info = this.infoOf(next)
        const deps = asked(info, quote(next.pattern))
        if (info.kind === 'directory') return undefined
        names.add(name).add(info.name)
        if (this.resolvedOf(name, info) !== undefined) continue
        for (const dep of deps) queue.push(dep)
      }
    } catch (error) {
      if (error instanceof DeptreeError) return undefined
      throw error
    }
    return names
  }

  // A tag waits on the filesystem, and each it answers resolves all beneath
  // it before the next: in an order not set, which changes nothing where no
  // two would add under one name, and no resolution or directory comes in.
  apart(waiting) {
    if (this.late.length > 0) return false
    const taken = new Set()
    for (const { request } of waiting) {
      const names = this.namesOf(request)
      if (names === undefined || !names.isDisjointFrom(taken)) return false
      for (const name of names) taken.add(name)
    }
    return true
  }

  // Where none is a directory of the project, the first goes on.
  answer(waiting) {
    const reading = [...waiting.map(({ request }) => request), ...this.late]
    if (reading.length > 1 && !this.apart(waiting)) throw new DeptreeError(`yarn resolves these in the order the filesystem answers it, which is not set: ${reading.map(({ pattern }) => quote(pattern)).join(', ')}`)
    for (const { request } of waiting) {
      const where = quote(request.pattern)
      const { range } = splitPattern(request.pattern)
      const found = this.isDirectory(range)
      if (found === undefined) throw new DeptreeError(`yarn installs the directory ${quote(range)} for it where the project has one, which is known only with the project read`, where)
      if (found) throw new DeptreeError(`yarn installs the directory ${quote(range)} for it, which is not supported`, where)
    }
    waiting[0].left = 1
  }

  // A microtask turn: the requests a check makes start where it stood.
  turn(strands) {
    const next = []
    for (const strand of strands) {
      if (--strand.left > 0) {
        next.push(strand)
        continue
      }
      for (const child of this.check(strand.request, strand.info)) {
        const started = this.start(child)
        if (started !== undefined) next.push(started)
      }
    }
    return next
  }

  run(request) {
    let strands = [this.start(request)].filter(Boolean)
    while (strands.length > 0) {
      if (strands.every((strand) => strand.left === Infinity)) this.answer(strands)
      strands = this.turn(strands)
    }
    for (const late of this.late) this.delayed.push(late)
    this.late = []
  }

  // yarn's resolveToExistingVersion for the delayed, then the diverted.
  settle() {
    for (const request of this.delayed) {
      const { name } = splitPattern(request.pattern)
      const ref = this.resolvedOf(name, this.infoOf(request))
      ref.requests.push(request)
      this.addPattern(request.pattern, ref)
      if (!request.optional) ref.optional = false
    }
    for (const [request, rule] of this.diverted) this.divert(request, rule)
  }
}

export function resolve({ top, ...options }) {
  const resolver = new Resolver(options)
  for (const request of top) resolver.run(request)
  resolver.settle()
  return { patterns: resolver.patterns, byName: resolver.byName }
}
