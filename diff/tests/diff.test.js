import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import { applyChangeSet } from '../src/apply.js'
import { changeSet, diff, formatChangeSet } from '../src/diff.js'
import { DiffError } from '../src/myers.js'
import { parseDiff } from '../src/parse.js'
import { FILES, RECORDINGS } from './fixtures/gnu-diff.js'
import { PAIRS, RECORDINGS as PLACEMENT } from './fixtures/gnu-placement.js'

// The one call, held to the same recordings the pieces are: whatever the
// parts produce in the order they are meant to be used, this produces in
// one step, byte for byte.

describe('one call produces what the parts produce', () => {
  for (const recording of RECORDINGS) {
    // The -p cases need a name for each hunk, which is the caller's to
    // choose; that `label` reaches the formatter is checked on its own below.
    if (recording.showFunction) continue
    it(recording.command, () => {
      const header = recording.format === 'normal' ? '' : recording.stdout.split('\n').slice(0, 2).join('\n') + '\n'
      const [from, to] = recording.names.map((name) => FILES[name])
      assert.equal(header + diff(from, to, { format: recording.format, context: recording.context }), recording.stdout)
    })
  }
})

describe('what it does with the options', () => {
  it('takes -b and -Z in time linear in a line, however many blanks it holds short of its end', () => {
    // A trailing-blanks pattern retried at every blank of a run took seconds on a line like this one
    const line = `a${' '.repeat(200000)}b\n`
    const started = performance.now()
    for (const whitespace of ['change', 'trailing']) assert.equal(diff(line, line.replace(/ +/u, ' '), { whitespace }), whitespace === 'change' ? '' : diff(line, line.replace(/ +/u, ' ')))
    assert.ok(performance.now() - started < 1000, 'a line of 200,000 blanks took a second or more')
  })
  it('defaults to unified with three lines of context', () => {
    const a = 'a\nb\nc\nd\ne\nf\ng\nh\n', b = 'a\nb\nc\nX\ne\nf\ng\nh\n'
    assert.equal(diff(a, b), '@@ -1,7 +1,7 @@\n a\n b\n c\n-d\n+X\n e\n f\n g\n')
  })
  it('writes no label lines, which are the caller\'s to put in front', () => {
    // Keeping them out is what lets everything returned here be read back:
    // a label that read like diff content would not be, and nothing in the
    // package could have told the caller so.
    assert.equal(diff('x\n', 'y\n'), '@@ -1 +1 @@\n-x\n+y\n')
  })
  it('passes label through to name a hunk', () => {
    assert.match(diff('a\nb\n', 'a\nX\n', { label: () => 'in here' }), /^@@ -1,2 \+1,2 @@ in here\n/u)
  })
  it('carries the comparison options to the search', () => {
    assert.equal(diff('A  b\n', 'a b\n', { ignoreCase: true, whitespace: 'all' }), '')
    assert.notEqual(diff('A  b\n', 'a b\n'), '')
  })
  it('renders the other two formats', () => {
    assert.equal(diff('a\n', 'b\n', { format: 'normal' }), '1c1\n< a\n---\n> b\n')
    assert.equal(diff('a\n', 'b\n', { format: 'context' }), '***************\n*** 1 ****\n! a\n--- 1 ----\n! b\n')
  })
})

// diff settles a run that could sit in more than one place in every format,
// but lets it into the lines the two files share at either end only as far as
// the context it prints there. So where a run is free to move into the shared
// end, its normal output and its -u output describe different change sets,
// and -U0, printing no context, agrees with normal rather than with -u. These
// are the strings GNU diff 3.10 prints for one pair where a run is free: two
// trailing blank lines, one of which goes, and the last of which both files
// end with.
describe('a free run goes into the shared end as far as diff lets it', () => {
  const a = '\na\n\n\n', b = 'a\n\n'
  for (const [name, options, expected] of [
    ['normal prints no context, so the run stays out', { format: 'normal' }, '1d0\n< \n3d1\n< \n'],
    ['-U0 prints none either, and agrees with normal', { context: 0 }, '@@ -1 +0,0 @@\n-\n@@ -3 +1,0 @@\n-\n'],
    ['-C0 likewise', { format: 'context', context: 0 }, '***************\n*** 1 ****\n- \n--- 0 ----\n***************\n*** 3 ****\n- \n--- 1 ----\n'],
    ['-U1 prints one, and the run goes into it', { context: 1 }, '@@ -1,4 +1,2 @@\n-\n a\n \n-\n'],
    ['-u likewise', {}, '@@ -1,4 +1,2 @@\n-\n a\n \n-\n'],
    ['-c likewise', { format: 'context' }, '***************\n*** 1,4 ****\n- \n  a\n  \n- \n--- 1,2 ----\n'],
    ['--horizon-lines lets it in with no context printed', { format: 'normal', horizon: 1 }, '1d0\n< \n4d2\n< \n'],
  ]) {
    it(name, () => assert.equal(diff(a, b, options), expected))
  }
  it('leaves the search\'s placement when told not to slide', () => {
    assert.equal(diff(a, b, { slide: false }), '@@ -1,4 +1,2 @@\n-\n a\n-\n \n')
  })
  it('takes a horizon of whole lines', () => {
    for (const horizon of [-1, 1.5, NaN, '1']) {
      assert.throws(() => diff(a, b, { horizon }), RangeError, String(horizon))
      assert.throws(() => changeSet(a, b, { horizon }), RangeError, String(horizon))
    }
  })
  it('takes a context of whole lines, since the horizon comes from it', () => {
    // A fraction or NaN would reach the search's bounds, which would never close.
    for (const context of [-1, 1.5, NaN, '1', null]) {
      assert.throws(() => diff(a, b, { context }), RangeError, String(context))
      assert.throws(() => diff(a, b, { format: 'context', context }), RangeError, String(context))
    }
    assert.equal(diff(a, b, { context: Infinity }), diff(a, b, { context: 4 }))
    // The normal format prints none, and does not read it.
    assert.equal(diff(a, b, { format: 'normal', context: NaN }), '1d0\n< \n3d1\n< \n')
  })
})

// Every format settles a free run as GNU does, diff and -U0 included and under
// -w and -b too, and lets it into the shared end as far as its horizon.
describe('a free run sits where GNU puts it, in every format', () => {
  for (const { command, pair, options, body } of PLACEMENT) {
    it(command + ' # ' + pair, () => {
      const [a, b] = PAIRS[pair]
      assert.equal(diff(a, b, options), body)
      // changeSet finds the same blocks, given the horizon the format has.
      const { format = 'unified', context = 3, horizon = 0, ...comparison } = options
      const blocks = changeSet(a, b, { ...comparison, horizon: format === 'normal' ? horizon : Math.max(horizon, context) })
      assert.equal(formatChangeSet(a, b, blocks, { format, context, ...comparison }), body)
    })
  }
})

// Two files too far apart for a shortest change set to be worth its search:
// past a cost about the root of their size, and 4096 at least since diffutils
// 3.4, diff splits the search at the furthest point it reached. Split sooner
// and the change set is a different one, and longer. The pair is 2000 lines
// each of four kinds drawn by the seeded generator below; what GNU diff 3.10
// prints for it is held by its count of changed lines and its SHA-256.
describe('a costly search gives up where GNU does', () => {
  function random(seed) {
    let state = seed
    return () => {
      state = Math.imul(state, 1664525) + 1013904223
      return ((state >>> 8) & 0xFFFFFF) / 0x1000000
    }
  }
  it('prints the change set diff 3.10 prints', () => {
    const next = random(20261219)
    const draw = () => Array.from({ length: 2000 }, () => `${Math.floor(next() * 4)}\n`).join('')
    const a = draw(), b = draw()
    const body = diff(a, b, { format: 'normal' })
    assert.equal(body.split('\n').filter((line) => line.startsWith('< ') || line.startsWith('> ')).length, 1400)
    assert.equal(createHash('sha256').update(body).digest('hex'), '3aa6396daa263c97b314ceec87e2781f9d1d294c07e7c717b6149d2629b02e64')
  })
})

// A context hunk prints each file's side, and leaves out a side with no
// changes of its own. Under -w, -b or -i the lines both keep can differ in
// text, so a hunk that only adds lines prints the second file's kept lines,
// not the first's. These are the strings GNU diff 3.10 prints with -c.
describe('the context format prints each side as that file has it', () => {
  for (const [name, a, b, options, expected] of [
    ['-w, adding only', ' y\n', 'y\nz\n', { whitespace: 'all' }, '***************\n*** 1 ****\n--- 1,2 ----\n  y\n+ z\n'],
    ['-w, removing only', 'y\nz\n', ' y\n', { whitespace: 'all' }, '***************\n*** 1,2 ****\n  y\n- z\n--- 1 ----\n'],
    ['-w, both', ' y\nq\n', 'y\nQ\n', { whitespace: 'all' }, '***************\n*** 1,2 ****\n   y\n! q\n--- 1,2 ----\n  y\n! Q\n'],
    ['-i, adding only', 'Y\n', 'y\nz\n', { ignoreCase: true }, '***************\n*** 1 ****\n--- 1,2 ----\n  y\n+ z\n'],
    ['-b, adding only', 'a  b\n', 'a b\nc\n', { whitespace: 'change' }, '***************\n*** 1 ****\n--- 1,2 ----\n  a b\n+ c\n'],
  ]) {
    it(name, () => {
      assert.equal(diff(a, b, { format: 'context', ...options }), expected)
      assert.equal(formatChangeSet(a, b, changeSet(a, b, options), { format: 'context', ...options }), expected)
    })
  }
})

describe('brief answers whether they differ, and stops there', () => {
  it('says nothing when they are the same', () => {
    assert.equal(diff('a\nb\n', 'a\nb\n', { format: 'brief' }), '')
    assert.equal(diff('', '', { format: 'brief' }), '')
  })
  it('says so when they are not', () => {
    assert.equal(diff('a\nb\n', 'a\nX\n', { format: 'brief' }), 'Files differ\n')
    assert.equal(diff('', 'a\n', { format: 'brief' }), 'Files differ\n')
  })
  it('names no files, having never been told any', () => {
    // Which two they were is the caller's to say, as the label lines are.
    assert.equal(diff('a\n', 'b\n', { format: 'brief' }), 'Files differ\n')
  })
  it('answers under the comparison, not under the bytes', () => {
    assert.equal(diff('A  b\n', 'a b\n', { format: 'brief', ignoreCase: true, whitespace: 'all' }), '')
    assert.equal(diff('A  b\n', 'a c\n', { format: 'brief', ignoreCase: true, whitespace: 'all' }), 'Files differ\n')
    // And a trailing-newline difference is a difference, as it is to a diff.
    assert.equal(diff('a\n', 'a', { format: 'brief' }), 'Files differ\n')
  })
  it('agrees with what the other formats print', () => {
    for (const [a, b] of [['x\n', 'x\n'], ['x\n', 'y\n'], ['', 'a\n'], ['a\nb\n', 'a\n'], ['x\n', 'x']]) {
      const differs = diff(a, b, { format: 'brief' }) !== ''
      assert.equal(differs, diff(a, b) !== '', JSON.stringify([a, b]))
      assert.equal(differs, diff(a, b, { format: 'normal' }) !== '', JSON.stringify([a, b]))
    }
  })
})

describe('two files the comparison calls the same', () => {
  it('are no diff at all, not an empty one under a header', () => {
    assert.equal(diff('a\nb\n', 'a\nb\n'), '')
    assert.equal(diff('', ''), '')
    assert.equal(diff('a  b\n', 'a b\n', { whitespace: 'all' }), '')
  })
})

// The three public calls are one circle: what diff says of two files, read
// back and carried out over the first, is the second.
describe('a diff describes what it takes to get from one file to the other', () => {
  for (const [name, a, b] of [
    ['a change, a deletion and an insertion', 'one\ntwo\nthree\nfour\n', 'one\nTWO\nfour\nfive\n'],
    ['a file that starts empty', '', 'added\n'],
    ['a file that ends empty', 'gone\n', ''],
    ['a last line that loses its terminator', 'x\n', 'x'],
    ['a last line that gains one', 'x', 'x\n'],
    ['blank lines around the change', 'a\n\n\nb\n', 'a\n\nc\n\nb\n'],
  ]) {
    for (const format of ['unified', 'context', 'normal']) {
      it(`${name}, in ${format}`, () => {
        const text = diff(a, b, { format })
        assert.equal(applyChangeSet(a, parseDiff(text)[0].blocks), b)
      })
    }
  }
})

// The change set unprinted is the one a unified diff prints: whatever parseDiff
// reads back out of GNU's recorded -u output, changeSet gives without the
// text, and carrying it out over the first file gives the second.
describe('changeSet is the change set a unified diff prints', () => {
  for (const recording of RECORDINGS) {
    if (recording.format !== 'unified' || recording.context === 0) continue
    it(recording.command, () => {
      const [from, to] = recording.names.map((name) => FILES[name])
      assert.deepEqual(changeSet(from, to), parseDiff(recording.stdout)[0]?.blocks ?? [])
      assert.equal(applyChangeSet(from, changeSet(from, to)), to)
    })
  }

  it('holds the lines each block removes and inserts, terminators and all', () => {
    assert.deepEqual(changeSet('a\nb\nc', 'a\nB\nc\nd\n'), [
      { a0: 1, a1: 3, b0: 1, b1: 4, remove: ['b\n', 'c'], insert: ['B\n', 'c\n', 'd\n'] },
    ])
    assert.deepEqual(changeSet('', 'x\n'), [{ a0: 0, a1: 0, b0: 0, b1: 1, remove: [], insert: ['x\n'] }])
    assert.deepEqual(changeSet('same\n', 'same\n'), [])
  })

  it('settles a free run where -u does, or where the search left it on request', () => {
    const a = '\na\n\n\n', b = 'a\n\n'
    assert.deepEqual(changeSet(a, b).map(({ a0, a1 }) => [a0, a1]), [[0, 1], [3, 4]])
    assert.deepEqual(changeSet(a, b, { slide: false }).map(({ a0, a1 }) => [a0, a1]), [[0, 1], [2, 3]])
  })

  it('lets a run into the shared end as far as its horizon, three lines unless told', () => {
    const [a, b] = PAIRS['trailing-blanks']
    const deleted = (options) => changeSet(a, b, options).map(({ a0, a1 }) => [a0, a1])
    assert.deepEqual(deleted(), [[0, 1], [5, 6]])
    assert.deepEqual(deleted({ horizon: 0 }), [[0, 1], [2, 3]])
    assert.deepEqual(deleted({ horizon: Infinity }), [[0, 1], [6, 7]])
  })

  it('carries the comparison options to the search', () => {
    assert.deepEqual(changeSet('A  b\n', 'a b\n', { ignoreCase: true, whitespace: 'all' }), [])
    assert.equal(changeSet('A  b\n', 'a b\n').length, 1)
  })
})

// The change set in hand, printed: what `diff` prints of the two files is what
// formatChangeSet prints of the change set `diff` finds, recording for
// recording, and a change set read back out of a diff prints as that diff.
describe('formatChangeSet prints a change set as diff prints it', () => {
  for (const recording of RECORDINGS) {
    if (recording.showFunction) continue
    it(recording.command, () => {
      const [from, to] = recording.names.map((name) => FILES[name])
      const { format, context } = recording
      const blocks = changeSet(from, to, { horizon: format === 'normal' ? 0 : context })
      assert.equal(formatChangeSet(from, to, blocks, { format, context }), diff(from, to, { format, context }))
      const body = format === 'normal' ? recording.stdout : recording.stdout.split('\n').slice(2).join('\n')
      if (body !== '') assert.equal(formatChangeSet(from, to, parseDiff(body)[0].blocks, { format, context }), body)
    })
  }

  it('prints nothing for no changes, and names hunks as it is told', () => {
    assert.equal(formatChangeSet('a\n', 'a\n', []), '')
    assert.equal(formatChangeSet('a\nb\n', 'a\nX\n', changeSet('a\nb\n', 'a\nX\n'), { label: () => 'here' }), '@@ -1,2 +1,2 @@ here\n a\n-b\n+X\n')
  })

  it('refuses a change set that does not carry the first file to the second', () => {
    const a = 'one\ntwo\nthree\n', b = 'one\nTWO\nthree\n'
    assert.throws(() => formatChangeSet(a, b, []), DiffError)
    assert.throws(() => formatChangeSet(a, b, [{ a0: 0, a1: 1, b0: 0, b1: 1 }]), DiffError)
    assert.throws(() => formatChangeSet(a, b + 'four\n', changeSet(a, b)), DiffError)
  })

  it('holds the change set to the comparison it was found under', () => {
    const a = 'A  b\nc\n', b = 'a b\nC\n'
    const blocks = changeSet(a, b, { ignoreCase: true, whitespace: 'all' })
    assert.equal(formatChangeSet(a, b, blocks, { ignoreCase: true, whitespace: 'all' }), '')
    assert.throws(() => formatChangeSet(a, b, blocks), DiffError)
  })

  it('takes a context of whole lines, as diff does', () => {
    // A context of '2' added as text once grouped hunks that overlapped, the
    // first keeping a line the second removed, and that still read back.
    const a = 'a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n', b = 'a\nb\nX\nd\ne\nf\ng\nh\nY\nj\n'
    const blocks = changeSet(a, b)
    for (const format of ['unified', 'context']) {
      for (const context of [-1, 1.5, NaN, '2', null]) assert.throws(() => formatChangeSet(a, b, blocks, { format, context }), RangeError, `${format}, ${String(context)}`)
    }
    assert.equal(formatChangeSet(a, b, blocks, { context: Infinity }), diff(a, b, { context: Infinity }))
    // The normal format prints none, and does not read it.
    assert.equal(formatChangeSet(a, b, blocks, { format: 'normal', context: NaN }), diff(a, b, { format: 'normal' }))
  })
  it('prints as unified, context or normal alone', () => {
    for (const format of ['brief', 'git', 'toString']) assert.throws(() => formatChangeSet('a\n', 'b\n', changeSet('a\n', 'b\n'), { format }), RangeError, format)
  })
  it('refuses a format diff does not have, whether or not the files differ', () => {
    for (const [a, b] of [['a\n', 'a\n'], ['a\n', 'b\n']]) {
      for (const format of ['git', 'toString']) assert.throws(() => diff(a, b, { format }), RangeError, format)
    }
  })
})
