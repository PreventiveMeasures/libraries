import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { compareTrees, formatPatch } from '../compare.js'
import { entriesOf, gitVersion, repository } from './git.js'

const version = gitVersion()
const recent = version !== null && (version[0] > 2 || (version[0] === 2 && version[1] >= 44))

const changesOf = (old, fresh, options) => compareTrees(entriesOf(old), entriesOf(fresh), { copies: true, ...options })
const summary = (old, fresh, options) => changesOf(old, fresh, options).map(({ status, old: from, new: to, similarity, insertions, deletions }) =>
  `${status} ${from && to && from.path !== to.path ? `${from.path} -> ${to.path} ${similarity}%` : (to ?? from).path} +${insertions} -${deletions}`)

// A module of `n` functions from the `from`th, each line its own, and its two halves.
const module = (name, n = 12, from = 0) => Array.from({ length: n }, (_, k) => from + k)
  .map((i) => `export function ${name}${i}(input, options) {\n  return run${i}(input, options, '${name}-${i}')\n}\n`).join('')
const CODE = module('curve'), FIRST = module('curve', 6), SECOND = CODE.slice(FIRST.length)

const CASES = {
  'half kept, half copied': [{ 'x.mjs': CODE }, { 'x.mjs': FIRST, 'y.mjs': SECOND }],
  'split in two, deleted': [{ 'x.mjs': CODE }, { 'a.mjs': FIRST, 'b.mjs': SECOND }],
  'split in two, an alias left': [{ 'x.mjs': CODE }, { 'x.mjs': "export * from './a.mjs'\nexport * from './b.mjs'\n", 'a.mjs': FIRST, 'b.mjs': SECOND }],
}

describe('copies', () => {
  it('copies a part of a file another keeps, each removing the rest', () => {
    const [old, fresh] = CASES['half kept, half copied']
    assert.deepEqual(summary(old, fresh, { copies: false }), ['modified x.mjs +0 -18', 'added y.mjs +18 -0'], 'off')
    assert.deepEqual(summary(old, fresh), ['modified x.mjs +0 -18', 'copied x.mjs -> y.mjs 50% +0 -18'])
    assert.deepEqual(summary(old, { ...fresh, 'y.mjs': `${SECOND}export const added = 1\n` }), ['modified x.mjs +0 -18', 'copied x.mjs -> y.mjs 50% +1 -18'], 'with a line added')
  })

  it('renames a file split in two to one half and copies it to the other, deleted or an alias left', () => {
    assert.deepEqual(summary(...CASES['split in two, deleted']), ['copied x.mjs -> a.mjs 49% +0 -18', 'renamed x.mjs -> b.mjs 50% +0 -18'])
    assert.deepEqual(summary(...CASES['split in two, an alias left']), ['copied x.mjs -> a.mjs 49% +0 -18', 'copied x.mjs -> b.mjs 50% +0 -18', 'modified x.mjs +2 -36'],
      'the alias changed, as no rewrite is renamed but with renamesFromRewrites')
    assert.deepEqual(summary(...CASES['split in two, an alias left'], { renamesFromRewrites: true }),
      ['copied x.mjs -> a.mjs 49% +0 -18', 'renamed x.mjs -> b.mjs 50% +0 -18', 'added x.mjs +2 -0'])
    assert.deepEqual(summary({ 'x.mjs': module('curve', 24) }, { 'a.mjs': module('curve', 8), 'b.mjs': module('curve', 8, 8), 'c.mjs': module('curve', 8, 16) }),
      ['copied x.mjs -> a.mjs 32% +0 -48', 'copied x.mjs -> b.mjs 33% +0 -48', 'renamed x.mjs -> c.mjs 33% +0 -48'], 'in three')
  })

  it('leaves a rename as it was, copying from its source what else it holds', () => {
    assert.deepEqual(summary({ 'x.mjs': CODE }, { 'y.mjs': CODE, 'z.mjs': SECOND }), ['renamed x.mjs -> y.mjs 100% +0 -0', 'copied x.mjs -> z.mjs 50% +0 -18'])
  })

  it('copies only most of a file, 400 bytes or more, from a file changed or deleted', () => {
    const half = module('other', 6)
    assert.deepEqual(summary({ 'x.mjs': CODE }, { 'x.mjs': FIRST, 'y.mjs': `${SECOND}${half}` }), ['modified x.mjs +0 -18', 'added y.mjs +36 -0'], 'half of it')
    const small = module('curve', 3)
    assert.ok(small.length < 400)
    assert.deepEqual(summary({ 'x.mjs': CODE }, { 'x.mjs': CODE.slice(small.length), 'y.mjs': small }), ['modified x.mjs +0 -9', 'added y.mjs +9 -0'], 'too small')
    assert.deepEqual(summary({ 'x.mjs': CODE }, { 'x.mjs': CODE, 'y.mjs': SECOND }), ['added y.mjs +18 -0'], 'from a file unchanged')
  })

  it('copies from the file holding the most of it', () => {
    // Both hold its first half; w.mjs its second too.
    const copy = `${SECOND}${module('other', 2)}`, old = { 'w.mjs': `${SECOND}${module('other', 8)}`, 'x.mjs': CODE }
    assert.deepEqual(summary(old, { 'w.mjs': 'w\n', 'x.mjs': FIRST, 'y.mjs': copy }), ['modified w.mjs +1 -42', 'modified x.mjs +0 -18', 'copied w.mjs -> y.mjs 57% +0 -18'])
    assert.deepEqual(summary(old, { 'x.mjs': FIRST, 'y.mjs': copy }), ['modified x.mjs +0 -18', 'renamed w.mjs -> y.mjs 57% +0 -18'], 'one deleted renamed to it, as its only copy')
  })

  it('keeps copies within a group', () => {
    const [old, fresh] = CASES['half kept, half copied']
    const after = { 'p/x.mjs': fresh['x.mjs'], 'q/y.mjs': fresh['y.mjs'] }, moved = { 'p/x.mjs': old['x.mjs'] }
    assert.deepEqual(summary(moved, after, { renameGroup: (path) => path.split('/')[0] }), ['modified p/x.mjs +0 -18', 'added q/y.mjs +18 -0'])
  })

  it('takes a boolean', () => {
    assert.throws(() => compareTrees([], [], { copies: 'yes' }), TypeError)
  })
})

describe('copies: git agrees', { skip: recent ? false : 'git 2.44 or later is not on the PATH' }, () => {
  for (const [name, [old, fresh]] of Object.entries(CASES)) {
    it(`writes a patch git applies: ${name}`, (t) => {
      const repo = repository(old, fresh)
      t.after(repo.close)
      for (const renamesFromRewrites of [false, true]) {
        const patch = formatPatch(changesOf(old, fresh, { renamesFromRewrites }))
        assert.match(patch, /^copy from /mu)
        assert.ok(repo.applies(patch), 'git apply carries the old tree to the new one')
      }
    })
  }
})
