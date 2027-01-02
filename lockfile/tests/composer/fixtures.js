// The fixtures scripts/record-composer.js records, in one file: a JSON
// object of each file's text by its name, compressed with brotli, as the
// lockfiles of one project are near alike and would be some ten thousand
// lines apart.
import { readFixtures } from '../helpers.js'

const FILES = readFixtures(new URL('fixtures.json.br', import.meta.url))

export const fixtureNames = Object.keys(FILES)

export function fixture(name) {
  if (!Object.hasOwn(FILES, name)) throw new Error(`no fixture ${name}`)
  return FILES[name]
}
