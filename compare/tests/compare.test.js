import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { applyChangeSet, parseDiff } from '@preventive/diff'
import { compareTrees, formatPatch, lineBlocks } from '../compare.js'
import { entriesOf } from './git.js'
import { treePair } from './random.js'

// What each change holds. Which files git calls changed or renamed, and the
// patch it writes, are git.test.js's; this is the rest of the record.

const decode = (data) => new TextDecoder().decode(data)

describe('each change says what became of one file', () => {
  it('says nothing of trees that are the same', () => {
    const tree = [{ name: 'a', data: 'a\n' }, { name: 'l', type: 'symlink', linkname: 'a' }]
    assert.deepEqual(compareTrees(tree, tree), [])
    assert.deepEqual(compareTrees([], []), [])
  })

  it('holds both sides, the change set between them, and its counts', () => {
    const [change] = compareTrees([{ name: 'src/a.js', data: 'one\ntwo\nthree\nfour\nfive\n' }], [{ name: 'lib/a.js', data: 'one\nTWO\nthree\nfour\nfive\nsix\n' }])
    assert.deepEqual(change, {
      status: 'renamed',
      old: { path: 'src/a.js', type: 'file', mode: 0o644, data: 'one\ntwo\nthree\nfour\nfive\n' },
      new: { path: 'lib/a.js', type: 'file', mode: 0o644, data: 'one\nTWO\nthree\nfour\nfive\nsix\n' },
      similarity: 71,
      binary: false,
      blocks: [
        { a0: 1, a1: 2, b0: 1, b1: 2, remove: ['two\n'], insert: ['TWO\n'] },
        { a0: 5, a1: 5, b0: 5, b1: 6, remove: [], insert: ['six\n'] },
      ],
      insertions: 2,
      deletions: 1,
    })
  })

  it('counts an added file against nothing, and a deleted one likewise', () => {
    const changes = compareTrees([{ name: 'gone', data: 'a\nb\n' }], [{ name: 'here', data: 'x\n' }, { name: 'empty' }], { renames: false })
    assert.deepEqual(changes.map(({ status, similarity, blocks, insertions, deletions }) => ({ status, similarity, blocks, insertions, deletions })), [
      { status: 'added', similarity: null, blocks: [], insertions: 0, deletions: 0 },
      { status: 'deleted', similarity: null, blocks: [{ a0: 0, a1: 2, b0: 0, b1: 0, remove: ['a\n', 'b\n'], insert: [] }], insertions: 0, deletions: 2 },
      { status: 'added', similarity: null, blocks: [{ a0: 0, a1: 0, b0: 0, b1: 1, remove: [], insert: ['x\n'] }], insertions: 1, deletions: 0 },
    ])
  })

  it('takes a link for its target, and a type change for one content becoming the other', () => {
    const changes = compareTrees(
      [{ name: 'l', type: 'symlink', linkname: 'a' }, { name: 't', data: 'text\n' }],
      [{ name: 'l', type: 'symlink', linkname: 'b' }, { name: 't', type: 'symlink', linkname: 'elsewhere' }],
    )
    assert.deepEqual(changes.map(({ status, old, new: fresh, blocks }) => ({ status, old, new: fresh, blocks })), [
      { status: 'modified', old: { path: 'l', type: 'symlink', target: 'a' }, new: { path: 'l', type: 'symlink', target: 'b' }, blocks: [{ a0: 0, a1: 1, b0: 0, b1: 1, remove: ['a'], insert: ['b'] }] },
      { status: 'type-changed', old: { path: 't', type: 'file', mode: 0o644, data: 'text\n' }, new: { path: 't', type: 'symlink', target: 'elsewhere' }, blocks: [{ a0: 0, a1: 1, b0: 0, b1: 1, remove: ['text\n'], insert: ['elsewhere'] }] },
    ])
  })

  it('has no lines for binary content, and no counts, as numstat has none', () => {
    const changes = compareTrees(
      [{ name: 'nul', data: 'a\0b\n' }, { name: 'latin1', data: Uint8Array.of(0x63, 0x61, 0x66, 0xE9, 0x0A) }, { name: 'same', data: 'x\0', mode: 0o644 }],
      [{ name: 'nul', data: 'a\0c\n' }, { name: 'latin1', data: Uint8Array.of(0x63, 0x61, 0x66, 0xE8, 0x0A) }, { name: 'same', data: 'x\0', mode: 0o755 }],
    )
    for (const change of changes) assert.deepEqual([change.binary, change.blocks, change.insertions, change.deletions], [true, [], null, null], change.old.path)
  })

  it('compares every permission bit of a file, where git keeps only the one', () => {
    const [change] = compareTrees([{ name: 'tool', data: 'x\n', mode: 0o755 }], [{ name: 'tool', data: 'x\n', mode: 0o4755 }])
    assert.deepEqual([change.status, change.old.mode, change.new.mode, change.blocks], ['modified', 0o755, 0o4755, []])
    assert.equal(formatPatch([change]), 'diff --git a/tool b/tool\nold mode 100755\nnew mode 104755\n')
  })

  it('goes in code point order, which is the UTF-8 byte order git sorts by', () => {
    const names = ['b', 'a0', 'a/b', 'a.c', 'a-b', '\u{E000}', '\u{10000}', 'B']
    const changes = compareTrees([], names.map((name) => ({ name, data: name })), { renames: false })
    assert.deepEqual(changes.map((change) => change.new.path), ['B', 'a-b', 'a.c', 'a/b', 'a0', 'b', '\u{E000}', '\u{10000}'])
  })

  it('stands a rename where its new path is', () => {
    const changes = compareTrees([{ name: 'z', data: 'moved\n' }, { name: 'm', data: 'kept\n' }], [{ name: 'a', data: 'moved\n' }, { name: 'm', data: 'kept!\n' }])
    assert.deepEqual(changes.map(({ status, new: fresh }) => [status, fresh.path]), [['renamed', 'a'], ['modified', 'm']])
  })
})

describe('the change set is the one that rebuilds the new file', () => {
  // Over the random pairs git-live.test.js holds to git: every text change's
  // blocks carry its old content to its new one, and are the blocks its own
  // section of the patch says.
  for (let seed = 1; seed <= 60; seed++) {
    it(`seed ${seed}`, () => {
      const pair = treePair(seed)
      for (const change of compareTrees(entriesOf(pair.old), entriesOf(pair.new))) {
        if (change.binary) continue
        const text = (side) => (side === null ? '' : side.type === 'symlink' ? side.target : typeof side.data === 'string' ? side.data : decode(side.data))
        assert.equal(applyChangeSet(text(change.old), change.blocks), text(change.new))
        if (change.status === 'type-changed') continue
        const read = parseDiff(formatPatch([change]))
        assert.deepEqual(read.flatMap((file) => file.blocks), change.blocks)
      }
    })
  }
})

// Two texts' lines as tokens, where git's search, stopping early, changes a line more on each side than the shortest:
// the lines that are equal in a declaration file's two versions, each a number.
const tokens = (list) => list.split(' ').map((token) => `${token}\n`).join('')
const early = [{ name: 'a', data: tokens('0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15') }]
const late = [{ name: 'a', data: tokens('16 17 18 12 19 17 20 21 12 22 17 23 24 25 26 12 27 28 29 30 31 32 33 34 35 36 37 38 32 39 40 41 42 43 44 45 46 47 48 49 32 50 51 32 52 53 54 55 56 57 58 32 59 32 52 53 54 60 56 61 58 32 62 32 52 53 63 64 65 66 67 56 68 69 70 71 72 73 58 74 75 76 77 78 79 29 80 81 82 32 52 83 84 85 32 86 32 87 32 88 89 90 32 91 32 92 32 93 94 95 96 97 98 99 100 101 102 58 103 77 104 105 106 28 107 108 109 110 111 112 113 114 115 29 116 117 118 32 119 120 121 122 77 123 124 17 125 12 126 17 127 12 128 17 129 12 130 28 131 17 132 12 133 17 134 12 135 17 136 137 12 138 17 139 12 13 28 29 140 141 142 143 144 145 146 77 147 148 149 150 151 152 153 154 155 17 125 12 126 17 156 12 157 17 127 12 128 28 158 159 17 136 137 12 138 17 160 12 161 28 29 162 163 164 77 165 166 167 168 169 170 171 172 29 173 174 175 176 77 177 178 17 179 12 180 28 181 182 183 184 185 186 187 188 28 189 190 191 192 193 194 28 195 17 196 12 197 17 198 12 199 17 200 12 201 17 202 12 203 28 29 175 77 204 205 17 206 12 207 17 208 209 210 15 211 15 212 213 214 215 15 216 217 218 219 220 12 221 17 222 223 15 224 225 226 227 12 228 28 229 230 28 231 232 233 234 235 236 237 233 238 239 240 235 236 241 233 242 235 236 243 233 244 245 235 236 246 233 247 248 249 236 250 233 251 252 235 236 253 233 254 255 256 235 257 236 258 233 259 260 261 236 262 233 263 264 236 265 233 266 267 268 236 269 270 271 233 272 273 236 274 233 275 276 277 278 279 280 236 281 233 282 280 283 236 284 233 285 286 287 288 236 289 233 280 236 290 270 291 292 293 294 295 270 296 233 297 298 299 300 301 302 303 304 305 236 306 270 307 233 308 309 310 311 280 312 236 313 233 314 315 316 305 317 236 318 270 28 29 319 320 321 77 322 29 323 324 32 325 326 327 77 328 29 329 330 331 77 332 29 333 331 77 334 29 335 77 336 337 338 339 340 341 342 343 344 8 345 346 347 348 349 346') }]

describe('`shortest` finds the shortest change set where its cost allows, as lineBlocks does', () => {
  const counts = (options) => compareTrees(early, late, options).map(({ insertions, deletions }) => [insertions, deletions])
  it('changes fewer lines than git\'s search, which stays the default', () => {
    assert.deepEqual(counts(), [[501, 14]])
    assert.deepEqual(counts({ shortest: true }), [[500, 13]])
  })
  it('carries the old text to the new, as its patch does', () => {
    const [change] = compareTrees(early, late, { shortest: true })
    assert.equal(applyChangeSet(early[0].data, change.blocks), late[0].data)
    assert.deepEqual(parseDiff(formatPatch([change], { shortest: true })).flatMap((file) => file.blocks), change.blocks)
  })
  it('is what lineBlocks gives, unless told false', () => {
    const ranges = (blocks) => blocks.map(({ a0, a1, b0, b1 }) => ({ a0, a1, b0, b1 }))
    assert.deepEqual(lineBlocks(early[0].data, late[0].data, { horizon: Infinity }), ranges(compareTrees(early, late, { shortest: true })[0].blocks))
    assert.deepEqual(lineBlocks(early[0].data, late[0].data, { shortest: false }), ranges(compareTrees(early, late)[0].blocks))
  })
  it('is a boolean', () => {
    assert.throws(() => compareTrees(early, late, { shortest: 1 }), TypeError)
  })
  // Over the random pairs: never more lines than git's search, and the new file rebuilt.
  for (let seed = 1; seed <= 30; seed++) {
    it(`seed ${seed}`, () => {
      const pair = treePair(seed), size = (change) => change.insertions + change.deletions
      const git = compareTrees(entriesOf(pair.old), entriesOf(pair.new)), shortest = compareTrees(entriesOf(pair.old), entriesOf(pair.new), { shortest: true })
      for (const [i, change] of shortest.entries()) {
        if (change.binary) continue
        assert.ok(size(change) <= size(git[i]))
        const text = (side) => (side === null ? '' : side.type === 'symlink' ? side.target : typeof side.data === 'string' ? side.data : decode(side.data))
        assert.equal(applyChangeSet(text(change.old), change.blocks), text(change.new))
      }
    })
  }
})

describe('the options are git diff\'s', () => {
  const old = [{ name: 'a', data: 'one\ntwo\nthree\nfour\n' }]
  const fresh = [{ name: 'b', data: 'one\ntwo\nthree\nFOUR\n' }]
  const statuses = (options) => compareTrees(old, fresh, options).map((change) => change.status)

  it('finds renames at 50% unless told otherwise', () => {
    assert.deepEqual(statuses(), ['renamed'])
    assert.deepEqual(statuses({ renames: true }), ['renamed'])
    assert.deepEqual(statuses({ renames: 70 }), ['renamed'])
    assert.deepEqual(statuses({ renames: 75.5 }), ['deleted', 'added'])
    assert.deepEqual(statuses({ renames: false }), ['deleted', 'added'])
    assert.deepEqual(statuses({ renames: 100 }), ['deleted', 'added'])
  })

  it('looks for scored renames under the limit alone', () => {
    assert.deepEqual(statuses({ renameLimit: 0 }), ['deleted', 'added'])
    assert.deepEqual(statuses({ renameLimit: 1 }), ['renamed'])
    assert.deepEqual(statuses({ renameLimit: Infinity }), ['renamed'])
  })

  it('takes a percentage, or a whole number of files', () => {
    assert.throws(() => compareTrees([], [], { renames: 'yes' }), TypeError)
    for (const renames of [0, -1, 101, Number.NaN]) assert.throws(() => compareTrees([], [], { renames }), RangeError, String(renames))
    for (const renameLimit of [-1, 1.5, Number.NaN, '10']) assert.throws(() => compareTrees([], [], { renameLimit }), RangeError, String(renameLimit))
  })
})
