import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createMatcher } from '../src/matcher.js'
import { depPathToFilename } from '../src/pnpm/filename.js'

// Read off a real install of pnpm 10.33.4, under node_modules/.pnpm.
const REAL = [
  ['react@18.2.0', 120, 'react@18.2.0'],
  ['@testing-library/dom@9.3.4', 120, '@testing-library+dom@9.3.4'],
  ['@testing-library/react@14.1.2(react-dom@18.2.0(react@18.2.0))(react@18.2.0)', 120, '@testing-library+react@14.1.2_react-dom@18.2.0_react@18.2.0__react@18.2.0'],
  ['JSONStream@1.3.5', 120, 'JSONStream@1.3.5_fb8f73c374dcf7070ffed90b688edabd'],
  ['is-number@7.0.0(patch_hash=f8221cac75c6c7db111947ff4f6f7586d75e265bddc330ea1e0472bda441abfe)', 120, 'is-number@7.0.0_patch_hash=f8221cac75c6c7db111947ff4f6f7586d75e265bddc330ea1e0472bda441abfe'],
  ['Base64@1.1.0', 40, 'Base64@_950ea81a481263637c8a891d69ea0671'],
  ['ms@2.1.3', 40, 'ms@2.1.3'],
]

describe('depPathToFilename', () => {
  for (const [key, max, dir] of REAL) {
    it(`${key} at ${max}`, async () => {
      assert.equal(await depPathToFilename(key, max), dir)
    })
  }

  // TextEncoder writes a lone surrogate as U+FFFD, hashing as another key.
  it('refuses to hash a key that is not well-formed text', async () => {
    await assert.rejects(depPathToFilename('A@1.0.0(\uD800)', 120), /^DeptreeError: "A@1\.0\.0\(\\ud800\)": expected well-formed text to hash$/u)
  })

  // Answers from pnpm 11.28.0's own depPathToFilename, and names read off
  // real installs, at 120, of each pnpm on either side of where it began.
  it('escapes a trailing dot or space as pnpm 11.28.0 and 12.7.0 and later do', async () => {
    const PNPM_11 = [
      ['a@1.0.0.', 120, 'a@1.0.0+_f24ca05381a71dc7fd19078ac0a6a304'],
      ['a@1.0.0 ', 120, 'a@1.0.0+_debea321e14781cf7056df11d1293e11'],
      ['a@1.0.0(b@1.0.0.)', 120, 'a@1.0.0_b@1.0.0+_6d9f192d8da8c4446c134075b85fe376'],
      ['a@1.0.0(b@1.0.0.)', 40, 'a@1.0.0_6d9f192d8da8c4446c134075b85fe376'],
      ['A@1.0.0', 120, 'A@1.0.0_030f5287fa75dd4cda2fe675a140bfac'],
    ]
    for (const [key, max, dir] of PNPM_11) assert.equal(await depPathToFilename(key, max, '11.28.0'), dir, key)
    assert.equal(await depPathToFilename('a@1.0.0.', 120, '10.34.9'), 'a@1.0.0.')
    for (const pnpm of ['11.27.1', '12.6.0']) assert.equal(await depPathToFilename('dot@file:e/dot.', 120, pnpm), 'dot@file+e+dot.', pnpm)
    for (const pnpm of ['11.28.0', '11.28.4', '12.7.0', '12.9.1', '12.25.1']) {
      assert.equal(await depPathToFilename('dot@file:e/dot.', 120, pnpm), 'dot@file+e+dot+_f1a5f3eace00b939f437885bbeb7a72e', pnpm)
    }
  })

  // pnpm 12 counts and cuts bytes, and takes only an ASCII capital for one;
  // each read off a real install of pnpm 12.8.1 and 11.28.2, at 45.
  it('names a key that is not ASCII as pnpm 12 does', async () => {
    const keys = ['a@file:vÉndor/a', `b@file:${'é'.repeat(20)}/b`, `c@file:${'😀'.repeat(10)}x/c`]
    const PNPM_12 = ['a@file+vÉndor+a', 'b@file+éé_a1c6db2b0d3681450432ec5c1744b704', 'c@file+😀_8caa2104a3c3086ad829c3e9b763a113']
    const PNPM_11 = ['a@file+vÉndo_7992ac4f9ecc4986d1ac5d87ff8ac9ab', `b@file+${'é'.repeat(20)}+b`, `c@file+${'😀'.repeat(10)}x+c`]
    assert.deepEqual(await Promise.all(keys.map((key) => depPathToFilename(key, 45, '12.8.1'))), PNPM_12)
    assert.deepEqual(await Promise.all(keys.map((key) => depPathToFilename(key, 45, '11.28.2'))), PNPM_11)
  })

  it('makes a `#` a `+`, and hashes only well-formed text', async () => {
    assert.equal(await depPathToFilename('foo@file:vendor/f#o', 120, '10.0.0'), 'foo@file+vendor+f+o')
    await assert.rejects(depPathToFilename('A@1.0.0(\uD800)', 120, '10.0.0'), /^DeptreeError: "A@1\.0\.0\(\\ud800\)": expected well-formed text to hash$/u)
  })

  // Read off real installs, at 120, by the pnpm on each side of each change
  // to has_ambiguous_escape: in 11.28.5 and 12.10.0, 12.24.0 and 12.25.0.
  it('hashes a source escaped ambiguously by its key, as pnpm 11.28.5 and 12.10.0 and later do', async () => {
    const git = 'eslint-config-standard@git+https://github.com/standard/eslint-config-standard.git#7d01bbc373bf3bb7374b698323032077ad05f6b1'
    const peers = '(eslint-plugin-import@2.32.0(eslint@8.57.0(supports-color@7.2.0))(supports-color@7.2.0))(eslint-plugin-n@16.6.2(eslint@8.57.0(supports-color@7.2.0)))(eslint-plugin-promise@6.6.0(eslint@8.57.0(supports-color@7.2.0)))(eslint@8.57.0(supports-color@7.2.0))'
    const tarball = 'react-transition-group@https://registry.yarnpkg.com/react-transition-group/-/react-transition-group-4.4.5.tgz'
    const SEEN = [
      ['hash@file:g/h#1', [['11.28.4', '12.9.1'], 'hash@file+g+h+1'], [['11.28.5', '12.10.0', '12.25.1'], 'hash@file+g+h+1_8317fcb5bbae37fc0aaa7f5e026c1270']],
      ['plus@file:f/a+b.', [['11.28.4', '12.9.1'], 'plus@file+f+a+b+_c3de2725c67682d79005ebe585ffb6ba'], [['11.28.5', '12.10.0', '12.25.1'], 'plus@file+f+a+b+_3a47641c7c8c22ae8af516d5c22875c0']],
      [`${git}${peers}`, [['11.28.4', '12.9.1'], 'eslint-config-standard@git+https+++github.com+standard+eslint-config-standard.git+7d01b_050e49204556ab910b72b1132431f9b5'], [['11.28.5', '12.10.0', '12.25.1'], 'eslint-config-standard@git+https+++github.com+standard+eslint-config-standard.git+7d01b_115c731786a2a95c3c34f37f8b999d7d']],
      [`${tarball}(react-dom@18.2.0(react@18.2.0))(react@18.2.0)`, [['11.28.5', '12.24.0'], 'react-transition-group@https+++registry.yarnpkg.com+react-transition-group+-+react-tran_48ba2ea70e24d99de629532fb7191faf'], [['12.25.1'], 'react-transition-group@https+++registry.yarnpkg.com+react-transition-group+-+react-tran_76afda4f77314bfbf962750339e46728']],
      ['is-odd@https://registry.npmmirror.com/is-odd/-/is-odd-3.0.1.tgz', [['11.28.5', '12.25.1'], 'is-odd@https+++registry.npmmirror.com+is-odd+-+is-odd-3.0.1.tgz']],
      ['prov@file:a(1)b/prov', [['11.29.0'], 'prov@file+a_1_b+prov'], [['12.24.0', '12.25.1'], 'prov@file+a_1_b+prov_1b0ec8af05b724092125a3bec8f1da89']],
      ['left@file:d/left(', [['11.29.0'], 'left@file+d+left_'], [['12.25.1'], 'left@file+d+left__354f09a88e1b536a4b1a716d29bbf5bd']],
      ['left@file:d/left(/', [['12.24.0', '12.25.1'], 'left@file+d+left_+_b7a08c11d7ea19e4166bef4a045df382']],
      ['tail@file:c/t(2)/', [['12.24.0', '12.25.1'], 'tail@file+c+t_2_+_82462f0165c9f0e7f1d3fb3d9efd902f']],
      ['user@file:user(65435581665753bf47b3daaab03ae304)', [['12.24.0'], 'user@file+user_65435581665753bf47b3daaab03ae304'], [['12.25.1'], 'user@file+user_65435581665753bf47b3daaab03ae304_859344e3310ee51e5933ecd572daae73']],
      ['consumer@file:consumer(e801c19469a65cf776fa1c2780af6058)', [['12.25.1'], 'consumer@file+consumer_e801c19469a65cf776fa1c2780af6058_1e09a6c23daa3cae4251cab1d18e6d87']],
      ['peered@file:peered(is-number@7.0.0)', [['11.29.0', '12.24.0', '12.25.1'], 'peered@file+peered_is-number@7.0.0']],
    ]
    for (const [key, ...seen] of SEEN) {
      for (const [versions, dir] of seen) for (const version of versions) assert.equal(await depPathToFilename(key, 120, version), dir, `${key} by pnpm ${version}`)
    }
  })

  it('cuts a long one to the length, hash included', async () => {
    const dir = await depPathToFilename(`a@1.0.0(${'b'.repeat(200)}@1.0.0)`, 120)
    assert.equal(dir.length, 120)
    assert.match(dir, /^a@1\.0\.0_b+_[\da-f]{32}$/u)
  })
})

describe('createMatcher', () => {
  const cases = [
    [['*'], ['anything'], []],
    [[], [], ['anything']],
    [['*eslint*'], ['eslint', '@types/eslint', 'eslint-plugin-x'], ['prettier']],
    [['a.b'], ['a.b'], ['axb']],
    [['!@babel/*'], ['react'], ['@babel/core']],
    [['*', '!@babel/*'], ['react'], ['@babel/core']],
    [['!a', '!b'], ['c'], ['a', 'b']],
    [['!a', 'a'], ['a'], ['b']],
  ]
  for (const [patterns, matched, unmatched] of cases) {
    it(JSON.stringify(patterns), () => {
      const match = createMatcher(patterns)
      for (const name of matched) assert.equal(match(name), true, name)
      for (const name of unmatched) assert.equal(match(name), false, name)
    })
  }
})
