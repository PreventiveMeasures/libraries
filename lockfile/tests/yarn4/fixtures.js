// The fixtures, in one file, fixtures.json.br, as scripts/record-yarn4.js
// records them: by name, the yarn.lock yarn 4 wrote for a public project,
// as `lock`, its text, beside the `repository`, the `commit` and the `yarn`
// that wrote it.
import { readFileSync } from 'node:fs'
import { brotliDecompressSync } from 'node:zlib'

export const FIXTURES = JSON.parse(brotliDecompressSync(readFileSync(new URL('fixtures.json.br', import.meta.url))).toString('utf8'))
