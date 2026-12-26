// Ported from Metro's HmrServer (hmrJSBundle; MIT, Copyright (c) Meta Platforms, Inc. and affiliates).

import { toJscSafeUrl } from './bundle-url.js'
import { memo } from './fingerprint.js'
import { defineCall } from './modules.js'

// A URL drops `..` segments, so a parent is written `[..]`, which moduleName() reads back.
const PARENT = '[..]'
const urlPath = (name) => name.split('/').map((segment) => (segment === '..' ? PARENT : encodeURIComponent(segment))).join('/')

// `entryFile` as bundleRequest() reads it.
export const moduleName = (entryFile) => entryFile.replace(/^\.\//u, '').split('/').map((segment) => (segment === PARENT ? '..' : segment)).join('/')

// As Metro has them, but keeping the module's extension, as config.js and config.json are two modules.
export function moduleUrls(clientUrl, name) {
  const url = new URL(clientUrl)
  url.protocol = 'http:'
  const query = url.searchParams
  query.delete('bundleEntry')
  query.delete('excludeSource')
  query.set('dev', query.get('dev') || 'true')
  query.set('minify', query.get('minify') || 'false')
  query.set('modulesOnly', 'true')
  query.set('runModule', query.get('runModule') || 'false')
  query.set('shallow', 'true')
  const path = (ext) => `/${urlPath(name)}.${ext}`
  url.pathname = path('map')
  const sourceMappingURL = url.toString()
  url.pathname = path('bundle')
  return { sourceURL: toJscSafeUrl(url.toString()), sourceMappingURL }
}

// As Metro's getInverseDependencies.
function inverseDependencies(id, dependents) {
  const out = {}
  const queue = [id]
  while (queue.length > 0) {
    const next = queue.pop()
    if (Object.hasOwn(out, next)) continue
    out[next] = [...(dependents.get(next) ?? [])]
    queue.push(...out[next])
  }
  return out
}

const same = (a, b) => a === b || (a.factory === b.factory && a.name === b.name && a.deps.length === b.deps.length && a.deps.every((id, i) => id === b.deps[i]))

// The body of Metro's `update` message. `always` gives an empty one where nothing changed, to tell a build
// failed no more; `initial`, of what an app that has just connected misses.
export function hotUpdate(before, after, clientUrl, { always = false, initial = false } = {}) {
  const added = []
  const modified = []
  for (const [id, record] of after.modules) {
    const was = before.modules.get(id)
    if (was === undefined) added.push(record)
    else if (!same(was, record)) modified.push(record)
  }
  const deleted = before.modules.keys().filter((id) => !after.modules.has(id)).toArray()
  if (added.length + modified.length + deleted.length === 0 && !always) return null
  const dependents = new Map()
  for (const record of after.modules.values()) {
    for (const dep of record.deps) memo(dependents, dep, () => new Set()).add(record.id)
  }
  const update = (record) => {
    const { sourceURL, sourceMappingURL } = moduleUrls(clientUrl, record.name)
    const code = `${defineCall(record, inverseDependencies(record.id, dependents))}//# sourceMappingURL=${sourceMappingURL}\n//# sourceURL=${sourceURL}\n`
    return { module: [record.id, code], sourceMappingURL, sourceURL }
  }
  return { revisionId: String(after.version), isInitialUpdate: initial, added: added.map(update), modified: modified.map(update), deleted }
}
