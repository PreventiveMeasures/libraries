// Shared by the tests of what is asked over the network: a fetch each test
// stubs, put back after it.

import { afterEach } from 'node:test'

const realFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = realFetch
})

// Answers each request with `respond(url, init)`, a throw failing it.
// `calls` is every URL asked for.
export function serve(respond) {
  const calls = []
  globalThis.fetch = (url, init) => new Promise((resolve) => {
    calls.push(String(url))
    resolve(respond(String(url), init))
  })
  return calls
}

// Answers `served` at `url`, as fetch does once it has followed a redirect
// there, and 404 for anything else. `calls` is every URL asked for, with
// its redirect mode.
export function serveAt(url, served) {
  const calls = []
  serve((asked, init) => {
    calls.push([asked, init?.redirect])
    return asked === url ? new Response(served) : new Response('Not Found', { status: 404 })
  })
  return calls
}

// For a test that must not reach the network at all.
export function forbidRequests() {
  return serve((url) => {
    throw new Error(`unexpected request: ${url}`)
  })
}
