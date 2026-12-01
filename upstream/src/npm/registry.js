import assert from 'node:assert/strict'

import { show } from '../args.js'
import { NPM_REGISTRY, buildUrl, request } from '../http.js'

// @acme-corp/x is read with ACME_CORP_NPM_TOKEN, else NPM_TOKEN_ACME_CORP, where
// set. PREVENTIVE_MEASURES_NPM_TOKEN and STASIS_NPM_TOKEN are for every scope,
// never @preventive-measures's or @stasis's own.
const SHARED = new Set(['PREVENTIVE_MEASURES', 'STASIS'])
function scopeToken(name) {
  const org = name.slice(1, name.indexOf('/')).toUpperCase().replaceAll(/[.-]/gu, '_')
  return (SHARED.has(org) ? undefined : process.env[`${org}_NPM_TOKEN`]) || process.env[`NPM_TOKEN_${org}`]
}

const npmToken = (name) => scopeToken(name) || process.env.PREVENTIVE_MEASURES_NPM_TOKEN || process.env.STASIS_NPM_TOKEN || process.env.NPM_TOKEN

// Private packages are always scoped.
export function withNpmToken(name, url, options = {}) {
  const method = options.method ?? 'GET'
  const own = url === `${NPM_REGISTRY}/${name}` || url.startsWith(`${NPM_REGISTRY}/${name}/`)
  assert.ok(method === 'GET' && `${new URL(url)}` === url && own, `Unexpected request for ${name}: ${method} ${url}`)
  const token = name.startsWith('@') && npmToken(name)
  return token ? { ...options, method, headers: { ...options.headers, Authorization: `Bearer ${token}` } } : options
}

// A version's document, or with no `spec` the whole package's, every
// version's and `time`.
export async function getDocument(method, name, ...spec) {
  const url = buildUrl(NPM_REGISTRY, [...name.split('/'), ...spec])
  const json = await request(url, withNpmToken(name, url, { as: 'json' }))
  assert.ok(json?.name === name, `${method}: the registry answered for ${show(json?.name)}, not ${name}`)
  return json
}
