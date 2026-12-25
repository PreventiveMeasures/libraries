// Source map `mappings`, indexed by line as Metro's LineIndexedMappings does: one pass notes where each line
// starts and the state its segments start from, and a lookup decodes only its line.

import { memo } from './fingerprint.js'

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const DIGITS = new Int8Array(128).fill(-1)
for (let i = 0; i < BASE64.length; i++) DIGITS[BASE64.codePointAt(i)] = i
const COMMA = 44
const SEMICOLON = 59

// Fills `fields`, their number as fields.count (0 at a separator).
function readSegment(mappings, from, fields) {
  let at = from
  let count = 0
  while (at < mappings.length) {
    const code = mappings.codePointAt(at)
    if (code === COMMA || code === SEMICOLON) break
    let value = 0
    let shift = 0
    let digit
    do {
      digit = DIGITS[mappings.codePointAt(at)] ?? -1
      if (digit === -1) throw new SyntaxError(`mappings: bad VLQ at ${at}`)
      value += (digit & 31) * 2 ** shift
      shift += 5
      at++
    } while (digit & 32)
    if (count < fields.length) fields[count] = value % 2 === 1 ? -(value - 1) / 2 : value / 2
    count++
  }
  fields.count = count
  return at
}

// Moves a state's source, line and column by a segment's, where it has them.
const advance = (state, fields) => {
  if (fields.count < 4) return
  for (let i = 0; i < 3; i++) state[i] += fields[i + 1]
}

// `states`: the source, line and column each line starts from, three a line; `end`: the state where it ends,
// its name too.
function scan(mappings) {
  const fields = [0, 0, 0, 0, 0]
  const end = [0, 0, 0, 0]
  const starts = [0]
  const states = [0, 0, 0]
  let first = null
  let named = null
  let at = 0
  while (at < mappings.length) {
    const start = at
    at = readSegment(mappings, at, fields)
    advance(end, fields)
    if (fields.count >= 4) first ??= { start, end: at, fields: fields.slice(0, fields.count) }
    if (fields.count >= 5) {
      end[3] += fields[4]
      named ??= { start, end: at, fields: fields.slice(0, 5) }
    }
    if (mappings.codePointAt(at) === SEMICOLON) {
      starts.push(at + 1)
      states.push(end[0], end[1], end[2])
    }
    at++
  }
  return { starts, states, end, first, named }
}

// By the segment at or before the position on its line.
export function indexMappings(mappings) {
  const { starts, states } = scan(mappings)
  const fields = [0, 0, 0, 0, 0]
  return {
    originalPositionFor(line1, column0) {
      const index = line1 - 1
      if (!Number.isInteger(index) || index < 0 || index >= starts.length) return null
      const end = index + 1 < starts.length ? starts[index + 1] - 1 : mappings.length
      const position = states.slice(index * 3, index * 3 + 3)
      let generated = 0
      let found = null
      let at = starts[index]
      while (at < end) {
        at = readSegment(mappings, at, fields) + 1
        if (fields.count === 0) continue
        generated += fields[0]
        advance(position, fields)
        if (generated > column0) break
        found = fields.count >= 4 ? { source: position[0], line1: position[1] + 1, column0: position[2] } : null
      }
      return found
    },
  }
}

const INDEXED = new WeakMap()

// indexMappings() of concatMaps(pieces), with its sources, without making that map: a lookup decodes a line of its
// own piece's, of which alone the lines are found (once a piece).
export function indexPieces(pieces) {
  const sources = []
  // The mapped pieces, each with the line it starts at and how many sources those before have.
  const mapped = []
  let start = 0
  for (const { lines, piece } of pieces) {
    if (lines > 0 && piece !== null && piece.first !== null) {
      mapped.push({ start, lines, piece, sourceAt: sources.length })
      for (const source of piece.sources) sources.push(source)
    }
    start += lines
  }
  return {
    sources,
    originalPositionFor(line1, column0) {
      const index = line1 - 1
      if (!Number.isInteger(index)) return null
      // The last that starts at or before the line.
      let [low, high] = [0, mapped.length]
      while (low < high) {
        const middle = (low + high) >> 1
        if (mapped[middle].start <= index) low = middle + 1
        else high = middle
      }
      if (low === 0) return null
      const { start: from, lines, piece, sourceAt } = mapped[low - 1]
      if (index >= from + lines) return null
      const found = memo(INDEXED, piece, () => indexMappings(piece.mappings)).originalPositionFor(index - from + 1, column0)
      return found === null ? null : { ...found, source: sourceAt + found.source }
    },
  }
}

const vlq = (value) => {
  let rest = value < 0 ? -value * 2 + 1 : value * 2
  let out = ''
  do {
    const digit = rest % 32
    rest = Math.floor(rest / 32)
    out += BASE64[rest > 0 ? digit + 32 : digit]
  } while (rest > 0)
  return out
}

// concatMaps() rewrites the fields of its first segment with a source and its first with a name relative to
// the map before.
export function pieceOf({ sources, sourcesContent, names, mappings }) {
  const { starts, end, first, named } = scan(mappings)
  return { sources, sourcesContent: sourcesContent ?? sources.map(() => null), names: names ?? [], mappings, first, named, end: first === null ? null : end, lines: starts.length }
}

// `mappings` but its last `count` lines.
function withoutLines(mappings, count) {
  let end = mappings.length
  for (let i = 0; i < count; i++) end = mappings.lastIndexOf(';', end - 1)
  return mappings.slice(0, end)
}

function rebased(piece, segment, { sourceAt, nameAt, source, line, column, name }) {
  const fields = [...segment.fields]
  if (segment.start === piece.first.start) [fields[1], fields[2], fields[3]] = [sourceAt + fields[1] - source, fields[2] - line, fields[3] - column]
  if (segment.start === piece.named?.start) fields[4] = nameAt + fields[4] - name
  return fields.map(vlq).join('')
}

// `pieces`: [{ lines, piece }], each on lines of its own, `piece` pieceOf() its map, or null.
function mappingsOf(pieces, each) {
  const out = []
  // Where the last segment with a source, and the last with a name, left the fields; and how many sources
  // and names the pieces before have.
  let [source, line, column, name] = [0, 0, 0, 0]
  let [sourceAt, nameAt] = [0, 0]
  for (const { lines, piece } of pieces) {
    if (lines === 0) continue
    if (piece === null || piece.first === null) {
      out.push(';'.repeat(lines - 1))
      continue
    }
    each(piece)
    const { mappings, first, named } = piece
    const from = { sourceAt, nameAt, source, line, column, name }
    let text = mappings.slice(0, first.start) + rebased(piece, first, from)
    if (named === null || named.start === first.start) text += mappings.slice(first.end)
    else text += mappings.slice(first.end, named.start) + rebased(piece, named, from) + mappings.slice(named.end)
    // Exactly its lines: those it maps, and the rest.
    out.push(piece.lines >= lines ? withoutLines(text, piece.lines - lines) : text + ';'.repeat(lines - piece.lines))
    ;[source, line, column] = [sourceAt + piece.end[0], piece.end[1], piece.end[2]]
    if (named !== null) name = nameAt + piece.end[3]
    sourceAt += piece.sources.length
    nameAt += piece.names.length
  }
  return out.join(';')
}

export function concatMaps(pieces) {
  const sources = []
  const sourcesContent = []
  const names = []
  const mappings = mappingsOf(pieces, (piece) => {
    sources.push(...piece.sources)
    sourcesContent.push(...piece.sourcesContent)
    names.push(...piece.names)
  })
  return { version: 3, sources, sourcesContent, names, mappings }
}

// Each made once a piece, which a module's build keeps while its source is the same.
const FRAGMENTS = { sources: new WeakMap(), sourcesContent: new WeakMap(), names: new WeakMap() }
const fragmentOf = (piece, of) => memo(FRAGMENTS[of], piece, () => JSON.stringify(piece[of]).slice(1, -1))

// JSON.stringify(concatMaps(pieces)), each piece's sources (their whole content among them) stringified once:
// a dev bundle's, of the modules a build before had, not anew. With `remap`, its sources and ignore list are those
// remap(sources) gives as { sources, ignored } (rn's source-map.js), and with `excludeSource` it has no sourcesContent.
export function concatMapsJson(pieces, { remap = null, excludeSource = false } = {}) {
  const used = []
  const mappings = mappingsOf(pieces, (piece) => used.push(piece))
  const listOf = (of) => `[${used.map((piece) => fragmentOf(piece, of)).filter((fragment) => fragment !== '').join(',')}]`
  const { sources, ignored } = remap === null ? { sources: null, ignored: [] } : remap(used.flatMap((piece) => piece.sources))
  const content = excludeSource ? '' : `"sourcesContent":${listOf('sourcesContent')},`
  // `mappings` has no character JSON escapes.
  return `{"version":3,"sources":${sources === null ? listOf('sources') : JSON.stringify(sources)},${content}"names":${listOf('names')},"mappings":"${mappings}"${ignored.length === 0 ? '' : `,"x_google_ignoreList":${JSON.stringify(ignored)}`}}`
}
