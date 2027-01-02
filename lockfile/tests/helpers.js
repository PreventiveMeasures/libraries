// Shared by the parsers' tests.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { cpuUsage } from 'node:process'
import { brotliDecompressSync } from 'node:zlib'
import { LockfileError } from '../src/error.js'

// What assert.throws and assert.rejects check a refusal by: a LockfileError
// of this message, with `where` before it, if it has one.
export const refusal = (message, where) => (error) => {
  assert.ok(error instanceof LockfileError, error.stack)
  assert.equal(error.message, where === undefined ? message : `${where}: ${message}`)
  assert.equal(error.where, where)
  return true
}

// A result as plain objects, to compare with a literal, as what a file names
// is kept in objects with no prototype. plainJson drops what is undefined too.
export const plain = (value) => structuredClone(value)
export const plainJson = (value) => JSON.parse(JSON.stringify(value))

// What `run` returns, or resolves to, had within `ms` of CPU, which a busy
// machine does not stretch as it does the time. `of` says which of several.
export function inTime(ms, run, of = '') {
  const start = cpuUsage()
  const checked = (result) => {
    const { user, system } = cpuUsage(start)
    assert.ok(user + system < ms * 1000, `${Math.round((user + system) / 1000)} ms${of && ` of ${of}`}`)
    return result
  }
  const result = run()
  return result instanceof Promise ? result.then(checked) : checked(result)
}

// `text` with each `[from, to]` replaced, once, in turn; `from` has to be there.
export function replaced(text, ...edits) {
  let out = text
  for (const [from, to] of edits) {
    assert.ok(out.includes(from), `no ${JSON.stringify(from)} to replace`)
    out = out.replace(from, to)
  }
  return out
}

// The fixtures of a `fixtures.json.br`: one JSON object of texts, by name,
// compressed with brotli.
export const readFixtures = (url) => JSON.parse(brotliDecompressSync(readFileSync(url)).toString('utf8'))

// What a reference makes of `cases`, given to one process of it as JSON and
// read back as JSON; undefined where it is missing or fails.
export function askReference(command, args, cases, env = process.env) {
  const run = spawnSync(command, args, { input: JSON.stringify(cases), encoding: 'utf8', env, maxBuffer: 1 << 28 })
  if (run.error !== undefined || run.status !== 0) return undefined
  return JSON.parse(run.stdout)
}

// What `read` makes of a text: its value, or the message of its refusal. It
// refuses with a LockfileError, and throws nothing else.
export function outcome(read, text) {
  try {
    return { value: read(text) }
  } catch (error) {
    if (!(error instanceof LockfileError)) assert.fail(`${JSON.stringify(text)}: ${error.stack}`)
    return { refusal: error.message }
  }
}

// The integrity of no bytes at all, and a full commit hash.
export const I = 'sha512-z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg/SpIdNs6c5H0NE8XYXysP+DGNKHfuwvY7kxvUdBeoGlODJ6+SfaPg=='
export const C = '0123456789abcdef0123456789abcdef01234567'
