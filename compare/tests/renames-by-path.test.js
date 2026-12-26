import assert from 'node:assert/strict'
import { cpuUsage } from 'node:process'
import { describe, it } from 'node:test'
import { compareTrees, formatPatch } from '../compare.js'

// Renames told by path, which git does not look for: `lib` for `src` and a
// TypeScript extension for its JavaScript one, and triage's extension families
// with one directory swapped, however little the content says, unless a
// candidate is far better. Lines of 20 bytes make each kept
// line 5% of a 20-line file; they differ at their ends, as git's span hash
// keeps only a span's last few bytes.

const lines = (prefix, from, to) => Array.from({ length: to - from + 1 }, (_, i) => `${'-'.repeat(16)}${prefix}${String(from + i).padStart(2, '0')}\n`).join('')
const L = (from, to) => lines('L', from, to)
const M = (from, to) => lines('M', from, to)
const N = (from, to) => lines('N', from, to)

const tree = (files) => Object.entries(files).map(([name, data]) => (typeof data === 'string' ? { name, data } : { name, ...data }))
const renames = (old, fresh, options) => compareTrees(tree(old), tree(fresh), options)
  .map(({ status, old: from, new: to, similarity }) => (status === 'renamed' ? `${from.path} -> ${to.path} ${similarity}%` : `${status} ${(to ?? from).path}`))

// 20% alike: four lines of twenty kept.
const FIFTH = L(1, 4) + N(1, 16), SOURCE = L(1, 20)

describe('renames by path', () => {
  it('pairs lib with src, and a TypeScript extension with its JavaScript one, however little alike', () => {
    for (const [from, to] of [
      ['lib/a.js', 'src/a.ts'], ['src/a.ts', 'lib/a.js'], ['src/a.js', 'src/a.ts'], ['lib/a.js', 'src/a.js'],
      ['pkg/lib/x.cjs', 'pkg/src/x.cts'], ['a.mjs', 'a.mts'], ['ui/c.jsx', 'ui/c.tsx'], ['lib/deep/d.ts', 'src/deep/d.ts'],
    ]) assert.deepEqual(renames({ [from]: SOURCE }, { [to]: FIFTH }), [`${from} -> ${to} 20%`], `${from} -> ${to}`)
  })

  it("pairs as triage's Compare does: a stem's extension family, one directory swapped, each the other's only partner", () => {
    for (const [from, to] of [
      ['lib/a.js', 'dist/a.js'], ['library/a.js', 'src/a.js'], ['a.ts', 'a.tsx'], ['src/a.js', 'src/a.mjs'], ['esm/a.jsx', 'cjs/a.ts'],
      ['src/a.css', 'src/a.scss'], ['styles/a.less', 'css/a.css'], ['node_modules/x/esm/a.js', 'node_modules/x/cjs/a.mjs'], ['docs/README', 'notes/README'],
    ]) assert.deepEqual(renames({ [from]: SOURCE }, { [to]: FIFTH }), [`${from} -> ${to} 20%`], `${from} -> ${to}`)
  })

  it('pairs nothing else by path', () => {
    for (const [from, to] of [
      ['lib/a.js', 'src/b.ts'], ['a.ts', 'a.json'], ['a.css', 'a.js'], ['lib/a.js', 'src/x/a.js'], ['a/b/x.js', 'c/d/x.js'], ['a.JS', 'a.js'],
      ['node_modules/left-pad/index.js', 'node_modules/pad-left/index.js'], ['node_modules/@s/a/x.js', 'node_modules/@s/b/x.js'],
    ]) assert.deepEqual(renames({ [from]: SOURCE }, { [to]: FIFTH }).toSorted(), [`added ${to}`, `deleted ${from}`], `${from} -> ${to}`)
    assert.deepEqual(renames({ 'lib/a.js': { type: 'symlink', linkname: 'x' } }, { 'src/a.js': { type: 'symlink', linkname: 'y' } }), ['deleted lib/a.js', 'added src/a.js'])
  })

  it('pairs nothing by family where a file has two partners', () => {
    assert.deepEqual(renames({ 'src/a.js': SOURCE }, { 'dist/a.js': FIFTH, 'esm/a.js': FIFTH }), ['added dist/a.js', 'added esm/a.js', 'deleted src/a.js'])
    assert.deepEqual(renames({ 'dist/a.js': SOURCE, 'esm/a.js': SOURCE }, { 'out/a.js': FIFTH }), ['deleted dist/a.js', 'deleted esm/a.js', 'added out/a.js'])
    // Two with the first directory left open, one more with the second: three partners, not one.
    assert.deepEqual(renames({ 'lib/x/a.js': SOURCE }, { 'b/x/a.js': FIFTH, 'c/x/a.js': FIFTH, 'lib/y/a.js': FIFTH }), ['added b/x/a.js', 'added c/x/a.js', 'deleted lib/x/a.js', 'added lib/y/a.js'])
    assert.deepEqual(renames({ 'b/x/a.js': SOURCE, 'c/x/a.js': SOURCE, 'lib/y/a.js': SOURCE }, { 'lib/x/a.js': FIFTH }), ['deleted b/x/a.js', 'deleted c/x/a.js', 'added lib/x/a.js', 'deleted lib/y/a.js'])
  })

  it('reads a path of a tar\'s longest, thousands of directories deep, at a cost of its length', () => {
    // A key a directory, each as long as the path, would be 16 MB a file.
    const deep = (top, name) => `${top}/${'a/'.repeat(2000)}${name}`, names = Array.from({ length: 20 }, (_, i) => `f${i}.js`)
    const side = (top) => Object.fromEntries(names.map((name) => [deep(top, name), top === 'lib' ? SOURCE : FIFTH])), start = cpuUsage()
    assert.deepEqual(renames(side('lib'), side('dist'), { renameLimit: 0 }).toSorted(), names.map((name) => `${deep('lib', name)} -> ${deep('dist', name)} 20%`).toSorted())
    const { user, system } = cpuUsage(start)
    assert.ok(user + system < 2_500_000)
  })

  it('gives way to a candidate halfway closer to 100% than the pair, on either side', () => {
    // 20% by path, against 95% for another added file: 95 is past 60.
    assert.deepEqual(renames({ 'lib/a.js': SOURCE }, { 'src/a.ts': FIFTH, 'src/b.ts': L(1, 19) + N(17, 17) }), ['added src/a.ts', 'lib/a.js -> src/b.ts 95%'])
    // 0% by path, against 95% for another deleted file: 95 is past 50.
    assert.deepEqual(renames({ 'lib/a.js': M(1, 20), 'lib/x.js': SOURCE }, { 'src/a.ts': L(1, 19) + N(1, 1) }), ['deleted lib/a.js', 'lib/x.js -> src/a.ts 95%'])
  })

  it('holds against a candidate only somewhat better, which git alone would take', () => {
    // 40% by path, against 60%: short of 70.
    const fresh = { 'src/a.ts': L(1, 8) + N(1, 12), 'src/b.ts': L(1, 12) + N(13, 20) }, old = { 'lib/a.js': SOURCE }
    assert.deepEqual(renames(old, fresh), ['lib/a.js -> src/a.ts 40%', 'added src/b.ts'])
    assert.deepEqual(renames(old, fresh, { renamesByPath: false }), ['added src/a.ts', 'lib/a.js -> src/b.ts 60%'])
  })

  it('takes the best of several partners', () => {
    assert.deepEqual(renames({ 'lib/a.js': SOURCE }, { 'src/a.js': L(1, 8) + N(1, 12), 'src/a.ts': FIFTH }), ['lib/a.js -> src/a.js 40%', 'added src/a.ts'])
  })

  it('comes after identical content, which is a better candidate than any', () => {
    assert.deepEqual(renames({ 'lib/a.js': SOURCE }, { 'src/a.ts': FIFTH, 'moved.js': SOURCE }), ['lib/a.js -> moved.js 100%', 'added src/a.ts'])
  })

  it('holds under -M100%, and past the rename limit, where nothing else is scored', () => {
    const fresh = { 'src/a.ts': FIFTH, 'src/b.ts': L(1, 19) + N(17, 17) }
    assert.deepEqual(renames({ 'lib/a.js': SOURCE }, fresh, { renames: 100 }), ['lib/a.js -> src/a.ts 20%', 'added src/b.ts'])
    assert.deepEqual(renames({ 'lib/a.js': SOURCE }, fresh, { renameLimit: 0 }), ['lib/a.js -> src/a.ts 20%', 'added src/b.ts'])
    // Its lines reversed score 100% without being the same, so -M100% takes it for no rename.
    const reversed = { 'src/a.ts': FIFTH, 'src/b.ts': SOURCE.split(/(?<=\n)/u).toReversed().join('') }
    assert.deepEqual(renames({ 'lib/a.js': SOURCE }, reversed, { renames: 100 }), ['lib/a.js -> src/a.ts 20%', 'added src/b.ts'])
    assert.deepEqual(renames({ 'lib/a.js': SOURCE }, reversed), ['added src/a.ts', 'lib/a.js -> src/b.ts 100%'])
  })

  it('looks for none with renames off, or renamesByPath false, as git does', () => {
    assert.deepEqual(renames({ 'lib/a.js': SOURCE }, { 'src/a.ts': FIFTH }, { renames: false }), ['deleted lib/a.js', 'added src/a.ts'])
    assert.deepEqual(renames({ 'lib/a.js': SOURCE }, { 'src/a.ts': FIFTH }, { renamesByPath: false }), ['deleted lib/a.js', 'added src/a.ts'])
    assert.throws(() => compareTrees([], [], { renamesByPath: 'yes' }), TypeError)
  })

  it('writes a rename by path as any other', () => {
    const patch = formatPatch(compareTrees(tree({ 'lib/a.js': SOURCE }), tree({ 'src/a.ts': FIFTH })))
    assert.match(patch, /^diff --git a\/lib\/a\.js b\/src\/a\.ts\nsimilarity index 20%\nrename from lib\/a\.js\nrename to src\/a\.ts\n--- a\/lib\/a\.js\n\+\+\+ b\/src\/a\.ts\n/u)
  })
})
