import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { checkPatchUse, checkPeerPatches } from '../src/pnpm/patches.js'

// The patch pnpm picks by selector, held against the hash a key names.
const lockfile = (packages) => ({ packages: Object.fromEntries(packages.map(([name, version, patchHash]) => [`${name}@${version}${patchHash ? `(patch_hash=${patchHash})` : ''}`, { name, version, patchHash }])) })
const refusal = (message) => ({ name: 'DeptreeError', message })
const hashes = (selectors) => Object.fromEntries(Object.entries(selectors).map(([selector, hash]) => [selector, { hash, path: `${hash}.patch` }]))

describe('checkPatchUse', () => {
  it('takes an exact version over a range, a range over a name, and a name alone', () => {
    const patches = hashes({ 'a@1.0.0': 'e', 'a@^1': 'r', a: 'n' })
    checkPatchUse(lockfile([['a', '1.0.0', 'e'], ['a', '1.5.0', 'r'], ['a', '2.0.0', 'n']]), patches)
    checkPatchUse(lockfile([['b', '1.0.0', 's'], ['b', '3.0.0', 's']]), hashes({ 'b@*': 's' }))
  })

  const refused = [
    ['a snapshot of another patch than pnpm picks', [['a', '1.0.0', 'n'], ['a', '2.0.0', 'n']], { 'a@1.0.0': 'e', a: 'n' }, '"a@1.0.0(patch_hash=n)": pnpm applies the patch of "a@1.0.0" to it, and the lockfile names the patch n'],
    ['a snapshot of none, where pnpm picks one', [['a', '1.0.0'], ['a', '2.0.0', 'n']], { a: 'n' }, '"a@1.0.0": pnpm applies the patch of "a" to it, and the lockfile names none'],
    ['a snapshot of a patch, where pnpm picks none', [['a', '1.0.0', 'n']], {}, '"a@1.0.0(patch_hash=n)": pnpm applies no patch to it, and the lockfile names the patch n'],
    ['two ranges that take one version', [['a', '1.5.0', 'x']], { 'a@^1': 'x', 'a@>=1.2': 'y' }, '"a@1.5.0(patch_hash=x)": the patches "a@^1" and "a@>=1.2" both take it, which pnpm refuses'],
    ['a selector that is not a range', [['a', '1.5.0']], { 'a@latest': 'x' }, 'patchedDependencies["a@latest"]: "latest" is not a version range, which pnpm refuses'],
    ['a patch nothing uses', [['a', '1.0.0', 'x']], { 'a@1.0.0': 'x', 'b@1.0.0': 'y' }, 'patchedDependencies["b@1.0.0"]: patches no package in the lockfile'],
  ]
  for (const [what, packages, patches, message] of refused) {
    it(`refuses ${what}`, () => assert.throws(() => checkPatchUse(lockfile(packages), hashes(patches)), refusal(message)))
  }
})

// pnpm 11 holds the peers in a key to their patches too.
describe('checkPeerPatches', () => {
  const keys = (list, dedupePeers) => ({ settings: { dedupePeers }, packages: Object.fromEntries(list.map((key) => [key, {}])) })
  const b = hashes({ 'b@2.0.0': 'h' })

  it('takes a patched peer that names the hash of its patch', () => {
    checkPeerPatches(keys(['a@1.0.0(b@2.0.0(patch_hash=h))', 'b@2.0.0(patch_hash=h)', 'c@1.0.0(d@1.0.0)']), b)
    checkPeerPatches(keys(['a@1.0.0(b@2.0.0)'], true), b)
    // b and a are each a peer of the other, which pnpm writes as a version alone in one.
    checkPeerPatches(keys(['a@1.0.0(b@2.0.0)', 'b@2.0.0(patch_hash=h)(a@1.0.0)']), b)
  })

  const unpicked = (key, peer) => `"${key}": the patch hash "${peer}" names is not the one of the patch pnpm picks for it, which pnpm 11 refuses a frozen install for`
  const refused = [
    ['a patched peer that names no hash', 'a@1.0.0(b@2.0.0(d@1.0.0))', unpicked('a@1.0.0(b@2.0.0(d@1.0.0))', 'b@2.0.0(d@1.0.0)')],
    ['a patched peer that names another hash', 'a@1.0.0(b@2.0.0(patch_hash=x))', unpicked('a@1.0.0(b@2.0.0(patch_hash=x))', 'b@2.0.0(patch_hash=x)')],
    ['a peer that names a hash no patch picks', 'a@1.0.0(c@1.0.0(patch_hash=h))', unpicked('a@1.0.0(c@1.0.0(patch_hash=h))', 'c@1.0.0(patch_hash=h)')],
    ['a peer whose hash is not where pnpm reads it', 'a@1.0.0(b@2.0.0(d@1.0.0)(patch_hash=h))', '"a@1.0.0(b@2.0.0(d@1.0.0)(patch_hash=h))": "b@2.0.0(d@1.0.0)(patch_hash=h)" is patched in a way pnpm 11 cannot check against patchedDependencies, which a frozen install refuses'],
  ]
  for (const [what, key, message] of refused) {
    it(`refuses ${what}`, () => assert.throws(() => checkPeerPatches(keys([key]), b), refusal(message)))
  }
})
