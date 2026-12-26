// The names esbuild is given files by, where they are not their own, and what it says of them by those they have.

import { Buffer } from 'node:buffer'

import { REQUIRED } from './metro-calls.js'

// esbuild treats .mjs/.mts as Node's ES modules whatever their code (a default import of CommonJS is all of
// module.exports, not Babel's exports.default), so they're renamed for it and mapped back in messages and maps.
export const esbuildPath = (path) => path.replace(/\.m([jt])s$/u, '.m$1s.rn.$1s')
export const realPath = (path) => path.replace(/(\.m[jt]s)\.rn\.[jt]s$/u, '$1')
const unmarked = (text) => text.replaceAll(REQUIRED, '')
const realText = (text) => unmarked(text.replaceAll(/(\.m[jt]s)\.rn\.[jt]s\b/gu, '$1'))
// Its column and length, in bytes, are those of the line without the suffixes: another require's may come before it.
const realLocation = (location) => {
  if (!location.lineText?.includes(REQUIRED)) return location
  const line = Buffer.from(location.lineText)
  const lengthOf = (start, end) => Buffer.byteLength(unmarked(line.toString('utf8', start, end)))
  return { ...location, column: lengthOf(0, location.column), length: lengthOf(location.column, location.column + location.length), lineText: unmarked(location.lineText) }
}
const realNote = ({ location, ...note }) => ({ ...note, text: realText(note.text), location: location?.file === undefined ? location : { ...realLocation(location), file: realPath(location.file) } })
export const realMessage = (message) => ({ ...realNote(message), ...(message.notes && { notes: message.notes.map(realNote) }) })
const encoder = new TextEncoder()
export const realSources = (file) => {
  if (!file.path.endsWith('.map')) return file
  const map = JSON.parse(file.text)
  if (!map.sources.some((source) => realPath(source) !== source)) return file
  const text = JSON.stringify({ ...map, sources: map.sources.map(realPath) })
  return { path: file.path, text, contents: encoder.encode(text) }
}
