import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { satisfiesWithPrereleases } from '../src/yarn1/peers.js'

// yarn checks peers and its own engines.yarn with this, read off semver's
// normalized range: every comparator tested on its own, prereleases and
// all, a `<` with none of its own below its lowest.
describe('satisfiesWithPrereleases', () => {
  const check = (rows) => {
    for (const [version, range, expected, loose] of rows) assert.equal(satisfiesWithPrereleases(version, range, loose), expected, `${version} ${range}`)
  }

  it('takes a prerelease where every comparator does, but not below a bare upper bound', () => {
    check([
      ['1.5.0-beta', '^1.0.0', true],
      ['2.0.0-rc.1', '<2.0.0', false],
      ['2.0.0-rc.0', '<2.0.0-rc.1', true],
      ['1.2.3', '1.2.3 || >=3', true],
      ['3.0.0-alpha', '1.2.3 || >=3', false],
      ['9.9.9', '*', true],
    ])
  })

  it('takes nothing for what is not a range or a version, and reads loosely where asked', () => {
    check([
      ['1.0.0', 'latest', false],
      ['', '*', false],
      ['=1.2.3', '^1.0.0', false],
      ['=1.2.3', '^1.0.0', true, true],
    ])
  })
})
