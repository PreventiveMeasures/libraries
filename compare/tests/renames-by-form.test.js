import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { compareTrees } from '../compare.js'

const tree = (files) => Object.entries(files).map(([name, data]) => ({ name, data }))
const renames = (old, fresh, options) => compareTrees(tree(old), tree(fresh), { lines: false, ...options })
  .map(({ status, old: from, new: to, similarity }) => (status === 'renamed' ? `${from.path} -> ${to.path} ${similarity}%` : `${status} ${(to ?? from).path}`))

const steps = ['load', 'parse', 'check', 'store', 'notify', 'close']
// One author's layout, and a build's: semicolons, two spaces, single quotes, one step edited.
const written = steps.map((step) => `export function ${step}(items, options) {\n    const out = items.map(item => run(item, options, "${step}"))\n    return out.filter(Boolean)\n}\n`).join('')
const built = steps.map((step) => `export function ${step}(items, options) {\n  const out = items.map(item => run(item, options, '${step}'));\n  return out.filter(${step === 'store' ? 'Number' : 'Boolean'});\n}\n`).join('')

describe('renames by form', () => {
  it('pairs a script renamed as a build reformatted it, which git finds nothing alike in', () => {
    assert.deepEqual(renames({ 'src/steps.js': written }, { 'dist/pipeline.js': built }), ['added dist/pipeline.js', 'deleted src/steps.js'])
    const [pair] = renames({ 'src/steps.js': written }, { 'dist/pipeline.js': built }, { renamesByForm: true })
    assert.match(pair, /^src\/steps\.js -> dist\/pipeline\.js (\d+)%$/u)
    assert.ok(Number(/(\d+)%/u.exec(pair)[1]) >= 75, pair)
  })

  it('pairs only what git and paths leave, and nothing unlike, nor what is no script or style sheet', () => {
    const other = steps.map((step) => `class ${step[0].toUpperCase()}${step.slice(1)}Queue { constructor(size) { this.size = size; this.items = []; } }\n`).join('')
    assert.deepEqual(renames({ 'src/steps.js': written }, { 'src/queues.js': other }, { renamesByForm: true }), ['added src/queues.js', 'deleted src/steps.js'], 'unlike')
    const prose = steps.map((step) => `The ${step} step takes items and options; it returns those kept.\n`).join('')
    assert.deepEqual(renames({ 'docs/a.md': prose }, { 'notes/b.md': prose.replaceAll('; ', ';\n') }, { renamesByForm: true }), ['deleted docs/a.md', 'added notes/b.md'], 'prose')
    assert.deepEqual(renames({ 'src/steps.js': written, 'src/same.js': 'x()\n' }, { 'dist/pipeline.js': built, 'dist/same.js': 'x()\n' }, { renamesByForm: true }).toSorted(),
      ['src/same.js -> dist/same.js 100%', `src/steps.js -> dist/pipeline.js ${/(\d+)%/u.exec(renames({ 'src/steps.js': written }, { 'dist/pipeline.js': built }, { renamesByForm: true })[0])[1]}%`], 'beside an identical pair')
  })

  it('takes a style sheet, and its bytes as text', () => {
    const sheet = '.a { color: red }\n.b { margin: 0 }\n.c { padding: 1px }\n.d { border: none }\n'
    assert.deepEqual(renames({ 'a.css': sheet }, { 'b.css': new TextEncoder().encode(sheet.replaceAll(' }', '; }').replaceAll('{ ', '{\n  ')) }, { renamesByForm: true }), ['a.css -> b.css 100%'])
  })
})
