import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createMatcher } from '../src/matcher.js'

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
