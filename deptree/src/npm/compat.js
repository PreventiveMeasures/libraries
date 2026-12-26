// npm-install-checks' checkPlatform and checkEngine, and what npm leaves out
// for them: an optional package the host cannot run, with its optionalSet.

import { satisfies } from '@preventive/upstream/semver.js'
import { DeptreeError, quote } from '../error.js'
import { readRange } from './versions.js'

// npm-install-checks' checkList.
function takes(value, list) {
  const values = typeof list === 'string' ? [list] : list
  if (values.length === 1 && values[0] === 'any') return true
  const negated = (entry) => entry.startsWith('!')
  if (values.includes(`!${value}`)) return false
  return values.some((entry) => !negated(entry) && entry === value) || values.every(negated)
}

function listOf(pkg, key, at) {
  const list = pkg[key]
  if (!list || typeof list === 'string' || (Array.isArray(list) && list.every((entry) => typeof entry === 'string'))) return list || undefined
  throw new DeptreeError('expected a string or a sequence of strings, which npm fails without', `${at}.${key}`)
}

// A libc fails a host with none, whatever it names.
function checkPlatform(pkg, host, at) {
  for (const key of ['os', 'cpu', 'libc']) {
    const list = listOf(pkg, key, at)
    if (list !== undefined && (host[key] === undefined || !takes(host[key], list))) return `its ${key}, ${quote(JSON.stringify(list))}, is not the host's`
  }
  return undefined
}

function checkEngine(pkg, host) {
  const { engines } = pkg
  if (!engines) return undefined
  const options = { includePrerelease: true }
  if (engines.node && host.node !== undefined && !satisfies(`v${host.node}`, readRange(engines.node, host), options)) return `its engines.node, ${quote(String(engines.node))}, does not take Node ${host.node}`
  if (engines.npm && !satisfies(host.npm, readRange(engines.npm, host), options)) return `its engines.npm, ${quote(String(engines.npm))}, does not take npm ${host.npm}`
  return undefined
}

// What npm fails on of a package it does not leave out, `and` said of it.
export function checkRuns(manifest, host, where, engineStrict, and = '') {
  const platform = checkPlatform(manifest, host, where)
  if (platform !== undefined) throw new DeptreeError(`${platform}${and}, which npm fails on`, where)
  const engine = engineStrict ? checkEngine(manifest, host) : undefined
  if (engine !== undefined) throw new DeptreeError(`${engine}${and}, which npm fails on with engine-strict`, where)
}

// Arborist's gatherDepSet.
function gatherDepSet(set, follow) {
  const deps = new Set(set)
  for (const node of deps) for (const edge of node.edgesOut) if (follow(edge)) deps.add(edge.to)
  let changed = true
  while (changed && deps.size > 0) {
    changed = false
    for (const dep of deps) {
      if (dep.edgesIn.some((edge) => !deps.has(edge.from) && follow(edge))) {
        changed = true
        deps.delete(dep)
      }
    }
  }
  return deps
}

// Arborist's optionalSet: npm 10 gathers by edges that are not optional,
// npm 11 by those out of the first set, from 11.13 not from a node an
// earlier set left out.
function optionalSet(node, host, skipped) {
  const set = new Set([node])
  for (const member of set) for (const edge of member.edgesIn) if (!edge.optional) set.add(edge.from)
  return gatherDepSet(set, host.reuse ? (edge) => !edge.optional : (edge) => !set.has(edge.to) && !(host.inert && skipped.has(edge.from)))
}

const whereOf = (node) => `packages[${quote(node.location)}]`

// npm 11 checks optional packages in inventory order, passing over one an earlier set took, npm 10 all
// as it extracts; what is beneath one left out goes with it. Of those `omitted` leaves out, npm 10 checks
// only those not optional, before it extracts, and npm 11 only those optional.
export function skippedOf(nodes, host, settings, omitted) {
  const skipped = new Set()
  for (const node of nodes.values()) {
    if (node.kind !== 'package') continue
    const where = whereOf(node)
    if (!node.pkg.optional) {
      if (host.reuse || !omitted.has(node)) checkRuns(node.manifest, host, where, settings.engineStrict, ', and it is not optional')
      continue
    }
    if (host.reuse ? omitted.has(node) : skipped.has(node)) continue
    if (checkEngine(node.manifest, host) === undefined && checkPlatform(node.manifest, host, where) === undefined) continue
    for (const member of optionalSet(node, host, skipped)) skipped.add(member)
  }
  for (const node of skipped) {
    if (node.kind !== 'package') throw new DeptreeError('left out with an optional package the host cannot run, which is not supported', node.kind === 'link' ? whereOf(node) : `importers[${quote(node.location)}]`)
  }
  return withBeneath(nodes, skipped)
}

function withBeneath(nodes, set) {
  const under = (node) => node.parent !== undefined && (set.has(nodes.get(node.parent)) || under(nodes.get(node.parent)))
  return new Set(nodes.values().filter((node) => set.has(node) || under(node)))
}

// What --omit=dev leaves out: each package the lockfile's flags say only dev
// dependencies reach, and so what is beneath it, as the lockfile reader holds
// the flags to what depends on each. Arborist knows a workspace by the name in
// its package.json, and leaves out nothing nested in one that has none.
export function omittedOf(nodes) {
  const topOf = (node) => (node.kind === 'package' ? topOf(nodes.get(node.parent)) : node)
  const omits = (top) => top.kind === 'root' || Boolean(top.manifest.name)
  return new Set(nodes.values().filter((node) => node.kind === 'package' && node.pkg.dev && omits(topOf(node))))
}
