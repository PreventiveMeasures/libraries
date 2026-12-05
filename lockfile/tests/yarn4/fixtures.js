// By name: `lock`, the yarn.lock, and the `repository`, `commit` and `yarn` that wrote it.
import { readFileSync } from 'node:fs'
import { brotliDecompressSync } from 'node:zlib'

export const FIXTURES = JSON.parse(brotliDecompressSync(readFileSync(new URL('fixtures.json.br', import.meta.url))).toString('utf8'))
