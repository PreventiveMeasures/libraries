import { randomBytes } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe } from 'node:test'

import { setCacheDir } from '../src/cache.js'

// Sets environment variables, `undefined` unsetting one, and returns what puts the old values back.
export function setEnv(vars) {
  const saved = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]))
  const apply = (values) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  apply(vars)
  return () => apply(saved)
}

// Starts a server on a free local port, and gives its origin.
export async function listen(server) {
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  return `http://127.0.0.1:${server.address().port}`
}

// What console.warn is given until the test ends, a string a call, and printed nowhere.
export function warnings(t) {
  const lines = []
  t.mock.method(console, 'warn', (...args) => { lines.push(args.join(' ')) })
  return lines
}

// A cache root of one test file's own, gone when the file is done: the layer has no default, these
// tests write real files, and a scan that walked a real cache would count whatever it found there.
//
// `suite` is a describe that claims it. The root is one global for the whole process, and
// `--test-isolation=none` gives every test file the same process: all of their top levels run
// before any suite does, so a module-scope setCacheDir would leave whichever file was imported
// LAST holding the directory for everyone.
export function ownCacheDir(name) {
  const dir = join(tmpdir(), `ai-${name}-test-${process.pid}`)
  after(() => rm(dir, { recursive: true, force: true }))
  const suite = (title, body) => describe(title, () => {
    before(() => setCacheDir(dir))
    body()
  })
  return { dir, suite }
}

// Cache options under a type of the test's own, so its entries are nobody else's.
export function uniqueCacheOpts(extra = {}) {
  return {
    type: `_test-${randomBytes(8).toString('hex')}`,
    model: 'test/model-1.0',
    systemPrompt: 'test prompt',
    think: false,
    effort: undefined,
    ...extra,
  }
}
