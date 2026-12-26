// package-lock.json exactly as npm writes it: JSON.stringify with the indentation and line ends npm takes from the
// project's package.json, and a line end after the last `}`. JSON.parse takes more, a key given twice as the last
// where other readers may take the first, so a file is read only where it is the one npm would write back.

import { LockfileError } from '../error.js'
import { checkConflict, checkWritten, jsonLayout, parseJson } from '../lines.js'

// Deeper than any lockfile npm writes but one whose tree for npm 6 nests
// packages more than 30 deep, two levels a node_modules; and shallow
// enough to walk.
const DEPTH = 64

// npm takes all line ends after the "{" of package.json as one, so with an empty line there it writes one after every
// line. A longer run is not read, as the text to compare grows by it for each line.
const LAYOUT = /^\{((?:\r?\n){1,2})([\t ]+)"/u

// Objects as mappings with a null prototype, so a key is only ever a key.
function toRecords(value, depth) {
  if (typeof value !== 'object' || value === null) return value
  if (depth > DEPTH) throw new LockfileError(`nested more than ${DEPTH} deep, as npm writes nothing`)
  if (Array.isArray(value)) return value.map((item) => toRecords(item, depth + 1))
  const record = Object.create(null)
  for (const [key, item] of Object.entries(value)) record[key] = toRecords(item, depth + 1)
  return record
}

// npm reads the lockfile with parse-conflict-json.
export function readJson(text) {
  checkConflict(text, 'npm')
  const [eol, indent] = jsonLayout(text, 'npm', LAYOUT)
  const value = parseJson(text)
  const records = toRecords(value, 0)
  const written = `${JSON.stringify(value, null, indent)}\n`.replaceAll('\n', eol)
  checkWritten(text, written, 'npm')
  return records
}
