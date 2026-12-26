import assert from 'node:assert/strict'
import { cpuUsage } from 'node:process'
import { describe, it } from 'node:test'
import { applyChangeSet, applyRecords } from '../src/apply.js'
import { splitRecords } from '../src/compare.js'
import { formatContext, formatNormal, formatUnified } from '../src/format.js'
import { DiffError, diffLines } from '../src/myers.js'
import { diff } from '../src/diff.js'
import { PatchError, parseDiff } from '../src/parse.js'
import { FILES, RECORDINGS } from './fixtures/gnu-diff.js'

// Reading is held to writing: whatever this package prints, it reads back
// into the change set it printed. That closes the one thing the search's own
// guarantee never covered — the search promises the change set reconstructs
// the second file, but nothing promised the bytes said so.

const positions = (blocks) => blocks.map(({ a0, a1, b0, b1 }) => [a0, a1, b0, b1].join(','))

const STYLES = [
  ['normal', (a, b, bl) => formatNormal(a, b, bl)],
  ['unified', (a, b, bl) => formatUnified(a, b, bl, { context: 3, header: '--- x\n+++ y\n', label: null })],
  ['unified, no context', (a, b, bl) => formatUnified(a, b, bl, { context: 0, header: '--- x\n+++ y\n', label: null })],
  ['context', (a, b, bl) => formatContext(a, b, bl, { context: 3, header: '*** x\n--- y\n', label: null })],
]

describe('what is printed is read back', () => {
  for (const [name, render] of STYLES) {
    it(`${name}, on a file with a change of every shape`, () => {
      const a = splitRecords('keep\ndrop\nkeep2\nsame\nold\n\nblank\ntail\n')
      const b = splitRecords('keep\nkeep2\nsame\nnew1\nnew2\n\nblank\ntail\nadded\n')
      const blocks = diffLines(a, b)
      const [file] = parseDiff(render(a, b, blocks))
      assert.deepEqual(positions(file.blocks), positions(blocks))
      assert.deepEqual(applyRecords(a, file.blocks), b, 'the lines the diff carries rebuild the second file')
    })
  }

  it('a last line with no terminator, in both directions', () => {
    for (const [a, b] of [[splitRecords('x\n'), splitRecords('x')], [splitRecords('x'), splitRecords('x\n')]]) {
      for (const [name, render] of STYLES) {
        const blocks = diffLines(a, b)
        const [file] = parseDiff(render(a, b, blocks))
        assert.deepEqual(positions(file.blocks), positions(blocks), name)
        assert.deepEqual(applyRecords(a, file.blocks), b, name)
      }
    }
  })
})

// A small seeded generator (a 32-bit LCG), so a failing case can be replayed.
function random(seed) {
  let state = seed
  return () => {
    state = Math.imul(state, 1664525) + 1013904223
    return ((state >>> 8) & 0xFFFFFF) / 0x1000000
  }
}

describe('what is printed is read back, on thousands of diffs', () => {
  // Blank lines and a missing last terminator are in the alphabet because
  // both are written with markers of their own, and both are where a reader
  // that only handles ordinary lines comes apart.
  const draw = (next) => {
    const length = Math.floor(next() * 10)
    return Array.from({ length }, (_, i) => {
      const pick = Math.floor(next() * 5)
      if (pick === 4) return i === length - 1 ? 'z' : 'z\n'
      return ['a\n', 'b\n', '\n', 'c\n'][pick]
    })
  }
  for (const [name, render] of STYLES) {
    it(name, () => {
      const next = random(20260915)
      let checked = 0
      for (let round = 0; round < 1500; round++) {
        const a = draw(next), b = draw(next)
        const blocks = diffLines(a, b)
        if (blocks.length === 0) continue
        const text = render(a, b, blocks)
        const replay = `round ${round}: ${JSON.stringify([a.join(''), b.join('')])}`
        const files = parseDiff(text)
        assert.equal(files.length, 1, replay)
        assert.deepEqual(positions(files[0].blocks), positions(blocks), replay)
        assert.deepEqual(applyRecords(a, files[0].blocks), b, replay)
        checked++
      }
      assert.ok(checked > 1000, `only ${checked} of the rounds had a change to print`)
    })
  }
})

describe("diff's own output reads back the same, whatever format it is in", () => {
  // The same recordings format.test.js renders against, read the other way:
  // every format a pair was recorded in has to yield that pair's change set.
  const byPair = new Map()
  for (const recording of RECORDINGS) {
    const [a, b] = recording.names.map((name) => splitRecords(FILES[name]))
    it(recording.command, () => {
      const files = parseDiff(recording.stdout)
      assert.equal(files.length, 1)
      const { blocks } = files[0]
      assert.equal(files[0].format, recording.format)
      assert.deepEqual(applyRecords(a, blocks), b, 'the lines the diff carries rebuild the second file')
      const seen = byPair.get(recording.names.join(' '))
      if (seen) assert.deepEqual(positions(blocks), seen, `differs from what ${recording.command} read back`)
      byPair.set(recording.names.join(' '), positions(blocks))
    })
  }
})

// A patch saved with a blank line after it, or mailed with a signature under
// it, is still that patch. A unified or normal hunk counts its lines, and a
// context hunk does too, by its ranges: read until something stopped it, a
// blank line under a hunk with no context once read as a kept line of it, and
// moved the insertion a line up.
describe('text after the last hunk is not read into it', () => {
  const TRAILERS = ['\n', '\n\nThanks!\n', '-- \n2.43.0\n']
  for (const recording of RECORDINGS) {
    if (recording.stdout === '') continue
    it(recording.command, () => {
      const [a, b] = recording.names.map((name) => FILES[name])
      const { blocks } = parseDiff(recording.stdout)[0]
      for (const trailer of TRAILERS) {
        const files = parseDiff(recording.stdout + trailer)
        assert.equal(files.length, 1, JSON.stringify(trailer))
        assert.deepEqual(files[0].blocks, blocks, JSON.stringify(trailer))
        assert.equal(applyChangeSet(a, files[0].blocks), b, JSON.stringify(trailer))
      }
    })
  }
  it('an insertion with no context, then a blank line', () => {
    // diff -C0 of x y z against x y NEW z
    const [file] = parseDiff('***************\n*** 2 ****\n--- 3 ----\n+ NEW\n\n')
    assert.deepEqual(positions(file.blocks), ['2,2,2,3'])
    assert.equal(applyChangeSet('x\ny\nz\n', file.blocks), 'x\ny\nNEW\nz\n')
  })
  it('a deletion with no context, then a signature', () => {
    // diff -C0 of x y z against x z: the second side is left out
    const [file] = parseDiff('***************\n*** 2 ****\n- y\n--- 1 ----\n-- \nsomeone\n')
    assert.deepEqual(positions(file.blocks), ['1,2,1,1'])
    assert.equal(applyChangeSet('x\ny\nz\n', file.blocks), 'x\nz\n')
  })
})

// diff ends its markers with a bare newline, so a patch whose markers end in
// CRLF was converted whole, and whether a CR before a line's newline in it is
// the line's or the conversion's, nothing in it says: converted, a patch that
// makes `one\n` and one that makes `one\r\n` are the same bytes. Written as
// either, it would change one of those files wrong, so it is not read, in any
// format. A normal patch of `a` and `d` commands was once read, and wrote CRs.
describe('a patch with CRLF line ends is not read', () => {
  const crlf = (text) => text.replace(/\r?\n/gu, '\r\n')
  for (const format of ['unified', 'context', 'normal']) {
    it(format, () => {
      for (const [a, b] of [['one\ntwo\n', 'one\nTWO\n'], ['', 'one\n'], ['', 'one\r\n'], ['one\ntwo\n', 'two\n']]) {
        const patch = crlf(diff(a, b, { format }))
        assert.deepEqual(parseDiff(patch), [], JSON.stringify(patch))
      }
      assert.equal(crlf(diff('', 'one\n', { format })), crlf(diff('', 'one\r\n', { format })), 'the two patches are one')
    })
  }
})

// Recorded from GNU diff 3.10 with --suppress-blank-empty, which writes no blank
// before the text of an empty line. A mark alone on its line once read as a line
// with no newline, so the empty lines a patch adds were lost.
describe('a mark with no blank after it marks an empty line', () => {
  for (const [name, a, b, patch] of [
    ['normal', 'x\n\nz\n', 'x\nz\n\n\n', '2d1\n<\n3a3,4\n>\n>\n'],
    ['context', 'x\n\nz\n', 'x\nz\n\n\n', '***************\n*** 1,3 ****\n  x\n-\n  z\n--- 1,4 ----\n  x\n  z\n+\n+\n'],
    ['context, no lines around', 'x\n\nz\n', 'x\nz\n\n\n', '***************\n*** 2 ****\n-\n--- 1 ----\n***************\n*** 3 ****\n--- 3,4 ----\n+\n+\n'],
    ['context, a line changed to or from an empty one', 'x\n\n\nq\ny\n', 'x\nw\n\nq\n\n', '***************\n*** 1,5 ****\n  x\n!\n\n  q\n! y\n--- 1,5 ----\n  x\n! w\n\n  q\n!\n'],
    ['unified', 'x\n\nz\n', 'x\nz\n\n\n', '@@ -1,3 +1,4 @@\n x\n-\n z\n+\n+\n'],
  ]) {
    it(name, () => {
      const [file] = parseDiff(patch)
      assert.equal(applyChangeSet(a, file.blocks), b)
      assert.deepEqual(file.blocks.map((block) => block.remove.join('')), file.blocks.map((block) => splitRecords(a).slice(block.a0, block.a1).join('')))
    })
  }
  it('context, where the next line alone says the second side is there', () => {
    // diff would write `!` for this change, and patch takes either
    const [file] = parseDiff('***************\n*** 2 ****\n- y\n--- 2 ----\n+\n')
    assert.equal(applyChangeSet('x\ny\nz\n', file.blocks), 'x\n\nz\n')
  })
})

// A CR before a line's newline is that line's text, as diff writes it and as a
// pnpm patch of a file with CRLF line ends carries it, and so it is written.
describe('a CR in a line is its content', () => {
  for (const [name, a, b] of [
    ['on lines ending CRLF', 'one\r\ntwo\r\n', 'one\r\nTWO\r\nthree\r\n'],
    ['on a last line ending in a lone CR, with no newline', 'one\ntwo\r', 'one\nTWO\r'],
  ]) {
    it(name, () => {
      for (const format of ['unified', 'context', 'normal']) {
        const files = parseDiff(diff(a, b, { format }))
        assert.equal(applyChangeSet(a, files[0].blocks), b, format)
      }
    })
  }
})

// diff and git name a hunk after a line of the file, cut short, so the name holds
// whatever that line does. A header passed over for it took the hunk with it,
// and the rest of the file's hunks.
describe('a name is read to the end of its line, whatever is in it', () => {
  for (const [what, name] of [['a U+2028', "const LS = '\u2028'"], ['a U+2029', "const PS = '\u2029'"], ['a CR', 'f() {\r  return 1']]) {
    it(`${what} in a function's name`, () => {
      const a = 'x\n1\n2\n3\n4\n5\n6\n7\ny\n', b = 'X\n1\n2\n3\n4\n5\n6\n7\nY\n'
      for (const format of ['unified', 'context']) {
        const [file] = parseDiff(diff(a, b, { format, label: () => name }))
        assert.deepEqual(file.hunks.map((hunk) => hunk.label), [name, name], format)
        assert.equal(applyChangeSet(a, file.blocks), b, format)
      }
    })
    it(`${what} in a file's name`, () => {
      const [file] = parseDiff(`--- ${name}\t2026\n+++ ${name}\n@@ -1 +1 @@\n-a\n+b\n`)
      assert.deepEqual([file.old, file.new], [name, name])
    })
  }
  it('but not one ending in a CR, as a converted patch has it', () => {
    const [file] = parseDiff('--- a\r\n+++ b\t2026\r\n@@ -1 +1 @@\n-a\n+b\n')
    assert.deepEqual([file.old, file.new], [null, null])
    assert.deepEqual(parseDiff('@@ -1 +1 @@ f() {\r\n-a\n+b\n'), [])
    assert.deepEqual(parseDiff('*************** f() {\r\n*** 1 ****\n! a\n--- 1 ----\n! b\n'), [])
  })
  it('in time linear in the line', () => {
    const start = cpuUsage()
    for (const mark of ['--- ', '@@ -1 +1 @@', '***************']) assert.deepEqual(parseDiff(`${mark}${'\t'.repeat(80_000)}\r\n`), [])
    const { user, system } = cpuUsage(start)
    assert.ok(user + system < 500_000, `${(user + system) / 1000} ms`)
  })
})

describe('the header names the files, when it is there to', () => {
  it('reads a unified header', () => {
    const [file] = parseDiff('--- old.txt\n+++ new.txt\n@@ -1 +1 @@\n-a\n+b\n')
    assert.deepEqual([file.old, file.new, file.format], ['old.txt', 'new.txt', 'unified'])
  })
  it('reads a context header, and does not take the range lines for it', () => {
    const [file] = parseDiff('*** old.txt\n--- new.txt\n***************\n*** 1 ****\n! a\n--- 1 ----\n! b\n')
    assert.deepEqual([file.old, file.new, file.format], ['old.txt', 'new.txt', 'context'])
  })
  it('drops a trailing timestamp, which is not part of the name', () => {
    const [file] = parseDiff('--- old.txt\t2026-09-15 00:00:00\n+++ new.txt\t2026-09-15 00:00:01\n@@ -1 +1 @@\n-a\n+b\n')
    assert.deepEqual([file.old, file.new], ['old.txt', 'new.txt'])
  })
  it('reads a git header', () => {
    const [file] = parseDiff('diff --git a/src/x.js b/src/x.js\n--- a/src/x.js\n+++ b/src/x.js\n@@ -1 +1 @@\n-a\n+b\n')
    assert.deepEqual([file.old, file.new], ['a/src/x.js', 'b/src/x.js'])
  })
  it('reads a git header that names both files on its own', () => {
    // Some patches carry no `---`/`+++` pair at all, and the git line is the
    // only thing that names the second file.
    const [file] = parseDiff('diff --git a/old.txt b/new.txt\n@@ -1 +1 @@\n-a\n+b\n')
    assert.deepEqual([file.old, file.new], ['a/old.txt', 'b/new.txt'])
  })
  it('leaves them null for a normal diff, which carries none', () => {
    const [file] = parseDiff('1c1\n< a\n---\n> b\n')
    assert.deepEqual([file.old, file.new, file.format], [null, null, 'normal'])
  })
  it('reads a patch that covers several files', () => {
    const files = parseDiff('--- a1\n+++ b1\n@@ -1 +1 @@\n-a\n+b\n--- a2\n+++ b2\n@@ -1 +1 @@\n-c\n+d\n')
    assert.deepEqual(files.map((f) => [f.old, f.new]), [['a1', 'b1'], ['a2', 'b2']])
    assert.deepEqual(files.map((f) => f.blocks[0].insert), [['b\n'], ['d\n']])
  })
})

describe('what cannot be read is refused, and says where', () => {
  for (const [name, text] of [
    ['a hunk that ends early', '--- x\n+++ y\n@@ -1,3 +1,3 @@\n a\n'],
    ['a hunk line with no tag', '--- x\n+++ y\n@@ -1,2 +1,2 @@\n a\n?b\n'],
    ['more lines than the header says', '--- x\n+++ y\n@@ -1 +1 @@\n-a\n-b\n+c\n'],
    ['a normal hunk missing its separator', '1c1\n< a\n> b\n'],
    ['a normal hunk whose range counts backwards', '5,2c1\n< a\n---\n> b\n'],
    ['a context hunk with no new-side range', '***************\n*** 1 ****\n! a\n'],
    ['a context side opening with a no-newline marker', '***************\n*** 1 ****\n\\ No newline at end of file\n--- 1 ----\n'],
    ['a context side shorter than its range', '***************\n*** 1,3 ****\n! a\n  b\n--- 1,3 ----\n! c\n  b\n  d\n'],
    ['a context side that ends with the patch', '***************\n*** 1,2 ****\n  a\n! b\n--- 1,2 ----\n  a\n'],
  ]) {
    it(name, () => {
      assert.throws(() => parseDiff(text), PatchError, name)
    })
  }
  it('names the line it stopped at', () => {
    let thrown = null
    try { parseDiff('--- x\n+++ y\n@@ -1,2 +1,2 @@\n a\n?b\n') } catch (e) { thrown = e }
    assert.ok(thrown instanceof PatchError)
    // Counted from zero on the error, from one in the message, as an editor
    // would show it.
    assert.equal(thrown.line, 4)
    assert.match(thrown.message, /line 5$/u)
  })
  it('passes over a row of stars or a word like a change command in the text around a patch, as patch does', () => {
    const banner = '***************\n* Section 2  *\n***************\n\n1a2\nfoo\n\n'
    for (const format of ['unified', 'context', 'normal']) {
      const patch = diff('a\n', 'b\n', { format })
      assert.deepEqual(parseDiff(`${banner}${patch}\n${banner}`), parseDiff(patch), format)
    }
    assert.deepEqual(parseDiff(banner), [])
    assert.throws(() => parseDiff('***************\n*** 1,x ****\n! a\n--- 1 ----\n! b\n'), PatchError)
  })
  it('says nothing about text that is not a diff', () => {
    assert.deepEqual(parseDiff('just some prose\nand more of it\n'), [])
    assert.deepEqual(parseDiff(''), [])
  })
})

describe('applying a change set', () => {
  it('reads what diff -T writes, a tab after each mark', () => {
    assert.equal(applyChangeSet('a\n', parseDiff('1c1\n<\ta\n---\n>\tb\n')[0].blocks), 'b\n')
  })
  const a = splitRecords('a\nb\nc\n'), b = splitRecords('a\nX\nc\n')
  it('takes the lines each block carries', () => {
    assert.deepEqual(applyRecords(a, parseDiff('2c2\n< b\n---\n> X\n')[0].blocks), b)
    assert.deepEqual(applyRecords(a, diffLines(a, b).map((block) => ({ ...block, insert: b.slice(block.b0, block.b1) }))), b)
  })
  it('is the identity on an empty change set', () => {
    assert.deepEqual(applyRecords(a, []), a)
  })
  it('carries out a block of any size, past what a spread into push takes', () => {
    const lines = Array.from({ length: 300000 }, (_, i) => `${i}\n`)
    assert.equal(applyChangeSet('', [{ a0: 0, a1: 0, b0: 0, b1: lines.length, remove: [], insert: lines }]), lines.join(''))
  })
  it('refuses a block with no lines to insert', () => {
    assert.throws(() => applyRecords(a, [{ a0: 1, a1: 2, b0: 1, b1: 2 }]), DiffError)
  })
  it('refuses blocks out of order or out of range', () => {
    assert.throws(() => applyRecords(a, [{ a0: 2, a1: 3, b0: 0, b1: 0, insert: [] }, { a0: 0, a1: 1, b0: 0, b1: 0, insert: [] }]), DiffError)
    assert.throws(() => applyRecords(a, [{ a0: 0, a1: 9, b0: 0, b1: 0, insert: [] }]), DiffError)
  })
})
