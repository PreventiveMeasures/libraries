import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { compareTrees, formatPatch } from '../compare.js'
import { entriesOf, liveSkip, moduleOf as module, rawOf, readRaw, repository } from './git.js'

const summary = (old, fresh, options) => compareTrees(entriesOf(old), entriesOf(fresh), { lines: false, renamesFromRewrites: true, ...options })
  .map(({ status, old: from, new: to, similarity }) => (status === 'renamed' ? `${from.path} -> ${to.path} ${similarity}%` : `${status} ${(to ?? from).path}`))

const CODE = module('curve')
const ALIAS = "export * from './curve.native.mjs'\n"

describe('renamesFromRewrites', () => {
  it('renames a file moved and left an alias at its path, which is added again', () => {
    const fresh = { 'curve.mjs': ALIAS, 'curve.native.mjs': CODE.replace("'curve-3'", "'curve-three'") }, old = { 'curve.mjs': CODE }
    assert.deepEqual(summary(old, fresh, { renamesFromRewrites: false }), ['modified curve.mjs', 'added curve.native.mjs'], 'off')
    assert.deepEqual(summary(old, fresh), ['added curve.mjs', 'curve.mjs -> curve.native.mjs 95%'])
    assert.deepEqual(summary(old, { ...fresh, 'curve.native.mjs': CODE }), ['added curve.mjs', 'curve.mjs -> curve.native.mjs 100%'], 'unchanged')
    const [added, renamed] = compareTrees(entriesOf(old), entriesOf(fresh), { renamesFromRewrites: true })
    assert.deepEqual([added.insertions, added.deletions, renamed.insertions, renamed.deletions], [1, 0, 1, 1], 'each with its own lines')
  })

  it('leaves a rewrite changed where its old content went nowhere, or in a file deleted', () => {
    const old = { 'a.mjs': CODE, 'b.mjs': module('other') }
    assert.deepEqual(summary(old, { 'a.mjs': ALIAS, 'b.mjs': module('other'), 'c.mjs': module('unlike') }), ['modified a.mjs', 'added c.mjs'])
    assert.deepEqual(summary(old, { 'a.mjs': ALIAS, 'c.mjs': module('other') }), ['modified a.mjs', 'b.mjs -> c.mjs 100%'])
  })

  it('takes no rewrite that keeps 40% of its bytes, nor a pair under 400 bytes', () => {
    // Half its functions kept, the other half moved.
    const half = module('curve', 6), kept = CODE.slice(half.length)
    assert.deepEqual(summary({ 'curve.mjs': CODE }, { 'curve.mjs': kept, 'curve.native.mjs': half }), ['modified curve.mjs', 'added curve.native.mjs'])
    const small = module('curve', 4)
    assert.ok(small.length < 400)
    assert.deepEqual(summary({ 'curve.mjs': small }, { 'curve.mjs': ALIAS, 'curve.native.mjs': small }), ['modified curve.mjs', 'added curve.native.mjs'])
    assert.deepEqual(summary({ 'curve.mjs': CODE }, { 'curve.mjs': '', 'curve.native.mjs': CODE }), ['added curve.mjs', 'curve.mjs -> curve.native.mjs 100%'], 'emptied')
  })

  it('pairs a rewrite by content alone, never by its path', () => {
    const fresh = { 'lib/a.js': ALIAS, 'src/a.js': module('unlike') }, old = { 'lib/a.js': CODE }
    assert.deepEqual(summary({ 'lib/a.js': CODE }, { 'src/a.js': module('unlike') }), ['lib/a.js -> src/a.js 2%'], 'deleted, its path pairs it')
    assert.deepEqual(summary(old, fresh), ['modified lib/a.js', 'added src/a.js'])
    assert.deepEqual(summary({ 'index-CyWAfh-p.js': CODE }, { 'index-CyWAfh-p.js': ALIAS, 'index-hRvO4yU2.js': module('unlike') }),
      ['modified index-CyWAfh-p.js', 'added index-hRvO4yU2.js'], 'nor as a chunk')
    assert.deepEqual(summary(old, { ...fresh, 'src/a.js': CODE }), ['added lib/a.js', 'lib/a.js -> src/a.js 100%'], 'by content')
  })

  it('pairs a file deleted before a rewrite as alike', () => {
    assert.deepEqual(summary({ 'a.mjs': CODE, 'b.mjs': CODE }, { 'a.mjs': ALIAS, 'c.mjs': CODE }), ['modified a.mjs', 'b.mjs -> c.mjs 100%'], 'the deleted one first')
  })

  it('pairs the first by path of rewrites alike, as git -B -M does, whatever order the entries come in', () => {
    const fresh = { 'b.mjs': `${ALIAS}//\n`, 'a.mjs': ALIAS, 'c.mjs': CODE }, old = { 'b.mjs': CODE, 'a.mjs': CODE }
    const reversed = (tree) => Object.fromEntries(Object.entries(tree).toReversed())
    for (const [from, to] of [[old, fresh], [reversed(old), reversed(fresh)]]) assert.deepEqual(summary(from, to), ['added a.mjs', 'modified b.mjs', 'a.mjs -> c.mjs 100%'])
  })

  it('takes a file turned into a link to where it went', () => {
    assert.deepEqual(summary({ 'curve.mjs': CODE }, { 'curve.mjs': { link: 'curve.native.mjs' }, 'curve.native.mjs': CODE }), ['added curve.mjs', 'curve.mjs -> curve.native.mjs 100%'])
    assert.deepEqual(summary({ 'curve.mjs': CODE }, { 'curve.mjs': { link: 'elsewhere.mjs' } }), ['type-changed curve.mjs'], 'nowhere')
  })

  it('keeps renames within a group', () => {
    const fresh = { 'node_modules/x/a.js': ALIAS, 'node_modules/y/a.js': CODE }, old = { 'node_modules/x/a.js': CODE }
    assert.deepEqual(summary(old, fresh, { renameGroup: (path) => path.split('/')[1] }), ['modified node_modules/x/a.js', 'added node_modules/y/a.js'])
  })

  it('takes a boolean', () => {
    assert.throws(() => compareTrees([], [], { renamesFromRewrites: 1 }), TypeError)
  })
})

describe('renamesFromRewrites: git agrees', { skip: liveSkip() }, () => {
  const CASES = [
    { old: { 'curve.mjs': CODE }, new: { 'curve.mjs': ALIAS, 'curve.native.mjs': CODE.replace("'curve-3'", "'curve-three'") } },
    { old: { 'a.mjs': CODE, 'b.mjs': module('other') }, new: { 'a.mjs': ALIAS, 'b.mjs': module('changed'), 'c/a.mjs': CODE, 'd.mjs': module('other') } },
    { old: { 'curve.mjs': CODE }, new: { 'curve.mjs': { link: 'curve.native.mjs' }, 'curve.native.mjs': CODE } },
  ]
  // git -B -M has a rewrite whose old content moved copied there, and rewritten in place: M, or T, with its score.
  const asGit = (raw) => {
    const rewritten = new Set(raw.filter(({ status }) => /^[MT]\d/u.test(status)).map(({ paths }) => paths[0]))
    return raw.map((change) => (rewritten.has(change.paths[0]) && change.status.startsWith('C') ? { ...change, status: `R${change.status.slice(1)}` }
      : rewritten.has(change.paths[0]) && change.paths.length === 1 ? { ...change, status: 'A', oldMode: '000000' } : change))
  }
  const byPaths = (list) => list.toSorted((a, b) => (a.paths.join('\0') < b.paths.join('\0') ? -1 : 1))

  for (const [i, { old, new: fresh }] of CASES.entries()) {
    it(`finds git -B -M's pairs at its scores, and writes a patch git applies, case ${i + 1}`, (t) => {
      const repo = repository(old, fresh)
      t.after(repo.close)
      const changes = compareTrees(entriesOf(old), entriesOf(fresh), { renamesByPath: false, renamesFromRewrites: true })
      assert.ok(changes.some(({ status }) => status === 'renamed'))
      assert.deepEqual(byPaths(rawOf(changes)), byPaths(asGit(readRaw(repo.diff(['-B', '-M', '--raw', '-z'])))))
      assert.ok(repo.applies(formatPatch(changes)), 'git apply carries the old tree to the new one')
    })
  }
})
