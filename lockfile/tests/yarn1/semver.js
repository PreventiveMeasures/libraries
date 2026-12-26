import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'

// npm's own packages, from the npm beside node: POSIX keeps npm in
// <prefix>/lib beside <prefix>/bin/node; Windows, beside node.exe. semver
// among them, as the readers' callers pass it.
const NPM = ['../lib', '.'].map((prefix) => resolve(dirname(process.execPath), prefix, 'node_modules/npm')).find((dir) => existsSync(dir))
if (NPM === undefined) throw new Error('no npm beside node to borrow semver from')

const require = createRequire(import.meta.url)
export const requireOfNpm = (path) => require(`${NPM}/${path}`)

export const semver = requireOfNpm('node_modules/semver')
