// Records each project's yarn.lock, as the yarn its package.json names wrote it at the pinned commit, into
// tests/yarn4/fixtures.json.br. Needs raw.githubusercontent.com:
//     node lockfile/scripts/record-yarn4.js

import { writeFileSync } from 'node:fs'
import { brotliCompressSync } from 'node:zlib'

const ARCHIVE = new URL('../tests/yarn4/fixtures.json.br', import.meta.url)

const RUNS = {
  corepack: { repository: 'nodejs/corepack', commit: 'd4dcb1f89741603e776bba9d457425750fa26987', yarn: '4.18.0' },
  clipanion: { repository: 'arcanis/clipanion', commit: '434b5a6e0063c58b5e2f0a62498a7de0b308308f', yarn: '4.4.1' },
}

async function fetchText(repository, commit, path) {
  const url = `https://raw.githubusercontent.com/${repository}/${commit}/${path}`
  const response = await fetch(url)
  if (!response.ok) throw new Error(`${url}: ${response.status}`)
  return response.text()
}

const runs = {}
for (const [name, { repository, commit, yarn }] of Object.entries(RUNS)) {
  const { packageManager } = JSON.parse(await fetchText(repository, commit, 'package.json'))
  if (packageManager?.split('+')[0] !== `yarn@${yarn}`) throw new Error(`${name}: written by ${packageManager}, not yarn ${yarn}`)
  runs[name] = { repository, commit, yarn, lock: await fetchText(repository, commit, 'yarn.lock') }
}

writeFileSync(ARCHIVE, brotliCompressSync(`${JSON.stringify(runs, null, 2)}\n`))
