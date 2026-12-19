// What npm ci holds the tree to (Arborist's buildIdealTree from the lockfile): each dependency of each node reached
// from the project, through links into its directories, met where npm looks by what it asks for, else npm resolves it
// anew or refuses. An optional peer is taken as it is, a bundled one as its tarball has it; none out of the project.

import { LockfileError, attempt, placed, quote } from '../error.js'
import { sshOf } from './hosted.js'
import { overrideOf } from './overrides.js'
import { readResolved, readSpec } from './spec.js'
import { directoryOf, edgeAt, fromPath, packageOf } from './tree.js'

const COMMIT = /^[\dA-Fa-f]{40,64}$/u

const describe = (node) => quote(node.location)

// `unread`: of a lockfile of version 1, which has no package.json of a tarball, a repository or a directory.
const satisfied = (pkg, range, semver) => pkg.unread || semver.satisfies(pkg.version ?? '', range, true)

// What is in the folder of the name is what npm takes, an alias among them.
function registryValid(child, { fetchSpec, kind }, semver) {
  if (kind === undefined || (kind === 'range' && fetchSpec === '*')) return undefined
  if (kind === 'tag') return child.kind === 'link' || !/^https?:/u.test(child.resolution?.tarball ?? '') ? `is a tag, which npm holds met by a tarball from a URL alone, and ${describe(child)} is none` : undefined
  const pkg = packageOf(child)
  return satisfied(pkg, fetchSpec, semver) ? undefined : `is not satisfied by ${describe(child)}, ${pkg.version ?? 'of no version'}`
}

function gitValid(child, requested, semver) {
  const { resolution, version } = child
  if (child.kind === 'link' || resolution?.type !== 'git') return `asks for a git repository, and ${describe(child)} is from none`
  const resolved = readResolved(`${resolution.repo}#${resolution.commit}`)
  const commit = COMMIT.test(requested.committish ?? '')
  const same = requested.hosted === undefined
    ? resolved.hosted === undefined && resolved.fetchSpec === requested.fetchSpec
    : resolved.hosted !== undefined && sshOf(requested.hosted, commit) === sshOf(resolved.hosted, commit)
  if (!same) return `asks for another repository than ${describe(child)} is from${commit ? ', or another commit' : ''}`
  if (requested.range === null || semver === undefined || satisfied(child, requested.range, semver)) return undefined
  return `asks for a version of the repository ${describe(child)} is not, ${version ?? 'of no version'}`
}

// depValid.
function depValid(child, requested, semver) {
  switch (requested.type) {
    case 'registry':
      return registryValid(child, requested, semver)
    case 'alias':
      return registryValid(child, requested.sub, semver)
    case 'directory':
      if (child.kind === 'link' && directoryOf(child.target) === requested.path) return undefined
      return `asks for a link to ${quote(requested.path)}, and ${describe(child)} is ${child.kind === 'link' ? `one to ${quote(directoryOf(child.target))}` : 'no link'}`
    case 'file':
    case 'remote': {
      const tarball = requested.type === 'file' ? `file:${requested.path}` : requested.url
      if (child.kind !== 'link' && child.resolution?.tarball === tarball) return undefined
      return `asks for the tarball ${quote(tarball)}, and ${describe(child)} is from another`
    }
    default:
      return gitValid(child, requested, semver)
  }
}

// What npm passes over of a node that meets a spec, and this holds it to.
function passedOver(child, requested) {
  const { name, unread } = packageOf(child)
  if (requested.type === 'alias' && !unread && name !== requested.sub.name) return `asks for ${quote(requested.sub.name)}, and ${describe(child)} is ${quote(name)}, which npm does not check`
  const { committish } = requested
  if (requested.type === 'git' && COMMIT.test(committish ?? '') && committish.toLowerCase() !== child.resolution.commit) {
    return `asks for another commit than ${describe(child)} is of, which npm does not check of a repository on no host it knows`
  }
  return undefined
}

// Edge#satisfiedBy of one candidate: met by the override's spec, or by the edge's own and not the override's range.
// A bundled package takes no override.
function verdict(edge, candidate, whyNot, accepts) {
  const { spec, keySpec, key } = overrideOf(edge, edge.to.inBundle ? undefined : candidate)
  const why = whyNot(spec)
  if (why === undefined || accepts()) return undefined
  if (keySpec === undefined) return `${quote(spec)} ${why}`
  const detail = `${quote(edge.spec)}, overridden by ${quote(key)} as ${quote(spec)}, ${why}`
  if (whyNot(edge.spec) !== undefined) return detail
  return whyNot(keySpec, false) === undefined ? `${detail}, which is within the override's range ${quote(keySpec)}` : undefined
}

const describeOverride = (candidate) => (candidate === undefined ? 'without an override' : `by the override ${quote(candidate.key)}`)

// Edge#valid, of the edge's spec or else acceptDependencies', by each override npm may apply.
function problem(edge, semver, strict) {
  const { from, to, spec } = edge
  if (edge.type.startsWith('peer') && to.parent === from && from.parent !== undefined) {
    return `${quote(spec)} is met in the node_modules of the package that asks for it, which npm holds a peer not to be`
  }
  if (to.folder !== edge.name) return `is met by ${describe(to)}, which npm takes for it, though the names are in other cases`
  // Arborist's fromPath: where an override applies to the edge, the project's directory, so that an override may name
  // a tarball from there; its own spec too, and a bundled package's.
  const checkFrom = (base) => {
    const whyNot = (asked, own = strict) => {
      const requested = readSpec(edge.name, asked, base, semver)
      return depValid(to, requested, semver) ?? (own ? passedOver(to, requested) : undefined)
    }
    return { whyNot, accepts: () => edge.accept !== undefined && whyNot(edge.accept) === undefined }
  }
  const candidates = edge.overrides ?? [undefined]
  // Of none met, the refusal is what npm fails on, if anything.
  const verdicts = candidates.map((candidate) => attempt(() => {
    const { whyNot, accepts } = checkFrom(candidate === undefined ? fromPath(from) : '.')
    return verdict(edge, candidate, whyNot, accepts)
  }, (error) => {
    if (!(error instanceof LockfileError)) throw error
    return { fails: error.message }
  }))
  const met = verdicts.indexOf(undefined)
  if (met === -1) return verdicts.find((why) => why.fails !== undefined)?.fails ?? `${verdicts[0]}, so npm would install another`
  const unmet = verdicts.findIndex((why) => why !== undefined)
  if (unmet === -1) return undefined
  return `${quote(spec)} is met ${describeOverride(candidates[met])} and not ${describeOverride(candidates[unmet])}, either of which npm may apply by where it reaches the package from or by its release, which is not followed here`
}

// A spec this does not read is taken as not met, as npm takes one it cannot
// read; npm reads a few this does not.
export function isValid(edge, semver) {
  return attempt(() => problem(edge, semver, false) === undefined, (error) => {
    if (error instanceof LockfileError) return false
    throw error
  })
}

export function checkEdge(edge, semver, where = edgeAt(edge)) {
  if (edge.type === 'peerOptional') return
  if (edge.to === undefined) {
    throw new LockfileError(`${quote(edge.spec)} is met by nothing where npm looks for ${quote(edge.name)}, so npm would install it`, where)
  }
  const why = placed(() => problem(edge, semver, true), where)
  if (why !== undefined) throw new LockfileError(why, where)
}

export function checkEdges(nodes, semver) {
  const reached = new Set([nodes.get('')])
  for (const node of reached) {
    const bundled = new Set(node.kind === 'package' ? node.bundleDependencies : [])
    for (const edge of node.edges.values()) {
      if (!bundled.has(edge.name)) checkEdge(edge, semver)
      const next = edge.to === undefined ? undefined : packageOf(edge.to)
      if (next !== undefined && !next.location.startsWith('../')) reached.add(next)
    }
  }
}
