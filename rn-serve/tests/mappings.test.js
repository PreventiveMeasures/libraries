import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

import { remapped, remappedSources } from '@preventive/rn/src/source-map.js'
import { concatMaps, concatMapsJson, indexMappings, indexPieces, pieceOf } from '../src/mappings.js'

const esbuild = createRequire(import.meta.url)('esbuild')

// A piece of esbuild's map of `code`, as a file named `file`, its lines.
const pieceOfCode = (code, file) => {
  const { code: out, map } = esbuild.transformSync(code, { sourcefile: file, sourcemap: 'external', minifyIdentifiers: false })
  return { lines: out.split('\n').length - 1, piece: pieceOf(JSON.parse(map)) }
}

// Pieces with lines unmapped before, between and after them, a piece twice, one cut short of its last lines
// (which have no segment), one with no segment, one longer than its map, and one of no lines.
const piecesOf = () => {
  const greet = pieceOfCode('function greet(name) {\n  return "hi " + name\n}\n\ngreet("one"); greet("two")\n', 'node_modules/greet/index.js')
  const other = pieceOfCode('export const x = [1, 2]\nconsole.log(x)\n', 'src/x.ts')
  const twoSources = { lines: 4, piece: pieceOf({ version: 3, sources: ['a.js', 'metro-polyfill:b.js'], sourcesContent: ['a\n', null], names: ['a'], mappings: 'AAAAA,CCAA;;A;EDCA' }) }
  const none = { lines: 2, piece: pieceOf({ version: 3, sources: ['none.js'], names: [], mappings: ';' }) }
  const trailing = { lines: 2, piece: pieceOf({ version: 3, sources: ['t.js'], names: ['t'], mappings: 'AAAA;AACAA;;;' }) }
  return [{ lines: 2, piece: null }, greet, twoSources, { lines: 1, piece: null }, { lines: 0, piece: other.piece }, other, none, trailing, greet, { lines: 6, piece: twoSources.piece }, { lines: 1, piece: null }]
}

describe('indexPieces', () => {
  it('finds each position as indexMappings() of the map concatMapsJson() makes of them does', () => {
    const pieces = piecesOf()
    const map = JSON.parse(concatMapsJson(pieces))
    const [ofPieces, ofMap] = [indexPieces(pieces), indexMappings(map.mappings)]
    assert.deepEqual(ofPieces.sources, map.sources)
    const lines = pieces.reduce((sum, piece) => sum + piece.lines, 0)
    let found = 0
    for (let line1 = -1; line1 <= lines + 2; line1++) {
      for (let column0 = 0; column0 < 30; column0++) {
        const original = ofPieces.originalPositionFor(line1, column0)
        assert.deepEqual(original, ofMap.originalPositionFor(line1, column0), `${line1}:${column0}`)
        if (original !== null) found++
      }
    }
    assert.ok(found > 100, String(found))
    assert.deepEqual([ofPieces.originalPositionFor(1.5, 0), indexPieces([]).originalPositionFor(1, 0)], [null, null])
  })
})

describe('concatMapsJson', () => {
  it("is rn's remapped() of the map it makes, of remap and excludeSource", () => {
    const options = { outDir: '/app', projectRoot: '/app' }
    const sourceOf = (path) => `served:${path}`
    const pieces = piecesOf()
    for (const excludeSource of [false, true]) {
      const made = concatMapsJson(pieces, { excludeSource, remap: (sources) => remappedSources(sources, options, sourceOf) })
      assert.equal(made, remapped(concatMapsJson(pieces), { ...options, excludeSource }, sourceOf))
      const { sources, sourcesContent, x_google_ignoreList: ignored } = JSON.parse(made)
      assert.deepEqual([sources[0], sources[2], ignored, sourcesContent === undefined], ['served:/app/node_modules/greet/index.js', 'served:/app/b.js', [0, 5], excludeSource])
    }
    // None of a dependency's: no ignore list.
    assert.doesNotMatch(concatMapsJson([pieces[2]], { remap: (sources) => remappedSources(sources, options, sourceOf) }), /ignoreList/u)
  })

  it("is JSON.stringify(concatMaps(pieces)), the same, of each piece's sources once", () => {
    const named = pieceOfCode('function greet(name) {\n  return "hi " + name\n}\ngreet("a \\"quoted\\" one")\n', 'a/greet.js')
    const other = pieceOfCode('export const x = [1, 2]\nconsole.log(x)\n', 'b/x.ts')
    const unmapped = { lines: 3, piece: null }
    const cut = { lines: 1, piece: named.piece }
    // Of names, and of a source's content.
    const withNames = { lines: 2, piece: pieceOf({ version: 3, sources: ['n.js'], sourcesContent: ['let a\nlet b\n'], names: ['a', 'b'], mappings: 'AAAAA;AACAC' }) }
    const pieces = [unmapped, named, withNames, { lines: 1, piece: null }, other, cut, withNames, named, { lines: 2, piece: pieceOf({ version: 3, sources: ['c.js'], names: [], mappings: 'AAAA' }) }]
    assert.ok(concatMaps(pieces).names.length === 4 && concatMaps(pieces).sourcesContent.includes('let a\nlet b\n'))
    assert.equal(concatMapsJson(pieces), JSON.stringify(concatMaps(pieces)))
    // Again, of its fragments made: the same.
    assert.equal(concatMapsJson(pieces), JSON.stringify(concatMaps(pieces)))
    assert.equal(concatMapsJson([unmapped]), JSON.stringify(concatMaps([unmapped])))
  })
})
