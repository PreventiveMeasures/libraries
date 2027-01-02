// Shared by the tests of what is downloaded and kept: bytes, their hashes,
// and directories of a test file's own.

import { hash } from 'node:crypto'
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, beforeEach } from 'node:test'

// Not valid UTF-8, so bytes that went through a string anywhere would
// come back different; and the same with a byte more, which no hash of
// them matches.
export const BYTES = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xfe, 0x80, 0x00, 0x42])
export const LONGER = new Uint8Array([...BYTES, 0])

export const sha1 = (bytes) => hash('sha1', bytes)
export const sha256 = (bytes) => hash('sha256', bytes)
// An integrity, as npm's registry writes one.
export const sri = (bytes, algorithm = 'sha512') => `${algorithm}-${hash(algorithm, bytes, 'base64')}`

export const clear = (dir) => rm(dir, { recursive: true, force: true })

// A directory no other test file or process has, cleared before each test
// and after the last.
export function ownDir(name) {
  const dir = join(tmpdir(), `upstream-${name}-test-${process.pid}`)
  beforeEach(() => clear(dir))
  after(() => clear(dir))
  return dir
}

// Writes a file, making the directories above it.
export async function plant(path, bytes) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, bytes)
}

// The names in a directory, none where it was never made.
export const namesIn = (dir) => readdir(dir).catch(() => [])
