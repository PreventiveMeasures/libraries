// What the recorders share: a project's files, and the archives some keep
// their fixtures in, each one JSON object compressed with brotli.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib'

export function write(dir, name, content) {
  mkdirSync(dirname(join(dir, name)), { recursive: true })
  writeFileSync(join(dir, name), typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`)
}

export const readArchive = (file) => (existsSync(file) ? JSON.parse(brotliDecompressSync(readFileSync(file)).toString('utf8')) : {})

// By name, at brotli's best, with a window wide enough to take the
// lockfiles of one project as the near copies they are.
export function saveArchive(file, fixtures) {
  const text = JSON.stringify(Object.fromEntries(Object.entries(fixtures).sort(([a], [b]) => (a < b ? -1 : 1))))
  const params = { [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT, [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: text.length }
  writeFileSync(file, brotliCompressSync(text, { params }))
}
