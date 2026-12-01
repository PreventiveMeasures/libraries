import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { DeptreeError } from '../pnpm.js'
import { checkPatchOfBins, fixBin } from '../src/pnpm/bins.js'
import { commandsOf } from '../src/pnpm/commands.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const file = (text, mode = 0o644) => ({ data: typeof text === 'string' ? encoder.encode(text) : text, mode })
const filesOf = (entries) => new Map(Object.entries(entries).map(([path, text]) => [path, file(text)]))
const patched = (files, changes) => {
  const all = new Map(files)
  for (const [path, text] of Object.entries(changes)) {
    if (text === undefined) all.delete(path)
    else all.set(path, file(text))
  }
  return all
}

describe('fixBin', () => {
  it('makes a file executable, and a CRLF ending its #! line LF', () => {
    assert.deepEqual(fixBin(file('#!/usr/bin/env node\nrun()\r\n'), 'x'), file('#!/usr/bin/env node\nrun()\r\n', 0o755))
    assert.equal(decoder.decode(fixBin(file('#!/usr/bin/env node\r\nrun()\r\n'), 'x').data), '#!/usr/bin/env node\nrun()\r\n')
    // Only a #! line with something after the #! that ends in CRLF.
    assert.equal(decoder.decode(fixBin(file('#!\r\nx'), 'x').data), '#!\r\nx')
    assert.equal(decoder.decode(fixBin(file('x\r\n'), 'x').data), 'x\r\n')
  })

  it('refuses a CRLF #! line in a file that is not UTF-8, which pnpm would rewrite', () => {
    assert.throws(() => fixBin(file(new Uint8Array([0x23, 0x21, 0x78, 0x0d, 0x0a, 0xff])), 'x'), (error) => error instanceof DeptreeError && /is not UTF-8/u.test(error.message))
  })
})

// A patch is applied between two times pnpm links its package's bins.
describe('checkPatchOfBins', () => {
  const manifest = { name: 'x', version: '1.0.0', bin: { x: 'cli.js' }, directories: { doc: 'doc' } }
  const node = { key: 'x@1.0.0', dir: 'node_modules/.pnpm/x@1.0.0/node_modules/x', manifest, files: filesOf({ 'package.json': JSON.stringify(manifest), 'cli.js': '#!/usr/bin/env node\n', 'lib.js': '' }) }
  const check = (changes) => checkPatchOfBins(node, patched(node.files, changes), new Set(['cli.js']), 'x', 10)

  it('lets a patch change what of package.json linking bins does not read', () => {
    check({ 'lib.js': 'changed', 'cli.js': '#!/usr/bin/env node\nchanged\n', 'package.json': JSON.stringify({ ...manifest, description: 'd', directories: { doc: 'docs' } }) })
  })

  const refused = [
    ['a change to its bins', { 'package.json': JSON.stringify({ ...manifest, bin: { x: 'lib.js' } }) }, /changes the name, version or bins/u],
    ['a change to directories.bin', { 'package.json': JSON.stringify({ ...manifest, directories: { bin: 'bin' } }) }, /changes the name, version or bins/u],
    ['a change to its version, which ranks its commands', { 'package.json': JSON.stringify({ ...manifest, version: '1.0.1' }) }, /changes the name, version or bins/u],
    ['an engines.runtime that has pnpm look for a Node to run its bins with', { 'package.json': JSON.stringify({ ...manifest, engines: { runtime: { name: 'node', onFail: 'download' } } }) }, /its engines\.runtime has pnpm look for a Node/u],
    ['a bin\'s file removed', { 'cli.js': undefined }, /makes or removes "cli\.js"/u],
    ['a change to a bin with a CRLF #! line', { 'cli.js': '#!/usr/bin/env node\r\nx\n' }, /a bin with a CRLF/u],
    ['package.json removed', { 'package.json': undefined }, /removes package\.json/u],
  ]
  for (const [what, changes, pattern] of refused) {
    it(`refuses ${what}`, () => assert.throws(() => check(changes), (error) => error instanceof DeptreeError && pattern.test(error.message)))
  }

  it('refuses a change to the mode of a bin\'s file', () => {
    const files = new Map(node.files)
    files.set('cli.js', { ...files.get('cli.js'), mode: 0o755 })
    assert.throws(() => checkPatchOfBins(node, files, new Set(['cli.js']), 'x', 10), /the patch changes the mode of "cli\.js", which a bin names/u)
  })

  it('gives back package.json, patched', () => {
    const changed = { ...manifest, description: 'd' }
    assert.deepEqual(check({ 'package.json': JSON.stringify(changed) }), changed)
    assert.equal(check({}), manifest)
  })

  const other = { name: 'y', version: '1.0.0', directories: { bin: 'bin' } }
  const bundledOf = (fields) => JSON.stringify({ name: 'q', version: '1.0.0', bin: { q: 'q.js', r: 'r.js' }, ...fields })
  const bundled = bundledOf({})
  const y = { key: 'y@1.0.0', dir: 'node_modules/.pnpm/y@1.0.0/node_modules/y', manifest: other, files: filesOf({ 'package.json': JSON.stringify(other), 'bin/y.js': '', 'node_modules/q/package.json': bundled, 'node_modules/q/q.js': '', 'node_modules/q/r.js': '' }) }
  const checkY = (changes) => checkPatchOfBins(y, patched(y.files, changes), new Set(), 'y', 10)

  it('lets a patch make a file outside directories.bin', () => {
    checkY({ 'lib/new.js': '', 'bin/.hidden': '' })
  })

  it('refuses a file made under directories.bin, or a bundled package\'s bins changed', () => {
    assert.throws(() => checkY({ 'bin/new.js': '' }), /^DeptreeError: y: the patch changes whether "bin\/new\.js" is a bin/u)
    assert.throws(() => checkY({ 'node_modules/q/package.json': bundledOf({ bin: { q: 'r.js' } }) }), /^DeptreeError: y: the patch changes whether "node_modules\/q\/q\.js" is a bin/u)
  })

  // A bundled package's commands are ranked by their names, and its name
  // and version, which pnpm reads again after the patch.
  it('refuses a bundled package\'s commands, name or version changed where its bins are the same files', () => {
    for (const fields of [{ bin: { q: 'r.js', r: 'q.js' } }, { name: 'p' }, { version: '1.0.1' }]) {
      assert.throws(() => checkY({ 'node_modules/q/package.json': bundledOf(fields) }), /^DeptreeError: y: the patch changes the commands that name "node_modules\/q\/[qr]\.js", or the name or version they are ranked by/u, JSON.stringify(fields))
    }
    checkY({ 'node_modules/q/package.json': bundledOf({ description: 'd' }) })
  })
})

// As pnpm 11.29.0 and 12.25.1 link them: a `\` taken for a `/`, a `..` going no higher than the package, an
// absolute or drive path passed over, as from 11.28.11 and 12.18; under directories.bin, no file whose name
// is no command's, nor a dotted one, which pnpm 12 skips from 12.23.
describe('commandsOf', () => {
  const targets = (manifest, files, major) => commandsOf('d', manifest, files, 'd', 'x', major).map(({ name, target }) => `${name} ${target}`)
  const bin = { back: 'bin\\back.js', abs: '/abs/a.js', drive: 'C:drive.js', dots: '../../../x/y.js', mid: 'q/../../z.js', slashes: './/w.js', up: '..' }
  const dir = filesOf({ 'bin/ok': '', 'bin/.hidden': '', 'bin/.dot/inner': '', 'bin/has space': '', 'bin/café': '', 'bin/sub/deep': '' })

  it('reads a bin\'s path as pnpm 11 and 12 do', () => {
    for (const major of [11, 12]) {
      assert.deepEqual(targets({ name: 'p', bin }, undefined, major), ['back d/bin/back.js', 'dots d/x/y.js', 'mid d/z.js', 'slashes d/w.js'], `pnpm ${major}`)
      assert.deepEqual(targets({ name: 'p', directories: { bin: 'bin' } }, dir, major), ['ok d/bin/ok', 'deep d/bin/sub/deep'], `pnpm ${major}`)
    }
    assert.deepEqual(targets({ name: 'p', bin: { back: 'bin\\back.js', mid: 'q/../z.js' } }, undefined, 10), ['back d/bin\\back.js', 'mid d/z.js'])
    assert.deepEqual(targets({ name: 'p', directories: { bin: 'bin' } }, dir, 10), ['ok d/bin/ok', 'has space d/bin/has space', 'café d/bin/café', 'deep d/bin/sub/deep'])
  })
})
