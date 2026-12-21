import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { cvssScore, ratingOf } from '../src/advisories/cvss.js'

const BASE_4 = 'CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N'

// Each score as FIRST's calculators give it.
describe('a CVSS vector\'s score', () => {
  it('scores CVSS 3.0 and 3.1 by their base metrics', () => {
    assert.equal(cvssScore('CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H'), 9.8)
    assert.equal(cvssScore('CVSS:3.0/AV:N/AC:L/PR:H/UI:N/S:U/C:L/I:N/A:N'), 2.7)
    // A changed scope; temporal metrics leave the base score.
    assert.equal(cvssScore('CVSS:3.1/AV:L/AC:H/PR:N/UI:N/S:C/C:L/I:L/A:H/E:U/RL:O'), 7.3)
  })

  it('scores CVSS 4.0 by every metric it gives, threat and environmental too', () => {
    assert.equal(cvssScore(BASE_4), 9.3)
    // RUSTSEC-2026-0320's, of wasmtime-wasi-http.
    assert.equal(cvssScore('CVSS:4.0/AV:N/AC:L/AT:P/PR:L/UI:P/VC:N/VI:N/VA:H/SC:N/SI:N/SA:N'), 5.9)
    assert.equal(cvssScore(`${BASE_4}/E:U`), 8.1)
    assert.equal(cvssScore('CVSS:4.0/AV:P/AC:H/AT:P/PR:H/UI:A/VC:L/VI:L/VA:L/SC:L/SI:L/SA:L/E:U'), 0.1)
    // Modified metrics stand for the base ones, a safety impact among them; unset ones, and supplemental ones, change nothing.
    assert.equal(cvssScore('CVSS:4.0/AV:L/AC:H/AT:N/PR:H/UI:A/VC:L/VI:N/VA:N/SC:N/SI:N/SA:N/E:P/CR:L/IR:X/AR:M/MAV:N/MSI:S/MSA:X'), 4.1)
    assert.equal(cvssScore(`${BASE_4}/E:X/CR:X/IR:X/AR:X/MAV:X/MAC:X/MAT:X/MPR:X/MUI:X/MVC:X/MVI:X/MVA:X/MSC:X/MSI:X/MSA:X/S:N/AU:Y/R:A/V:C/RE:H/U:Amber`), 9.3)
    assert.equal(cvssScore('CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:N/VI:N/VA:N/SC:N/SI:N/SA:N/MVA:L'), 6.9)
    // No impact on any system.
    assert.equal(cvssScore('CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:N/VI:N/VA:N/SC:N/SI:N/SA:N'), 0)
  })

  it('scores no vector of another version, missing a base metric, giving one twice, or with a metric or value its version has not', () => {
    for (const vector of [
      undefined,
      'AV:N/AC:L/Au:N/C:P/I:P/A:P',
      'CVSS:4.1/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N',
      'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H',
      'CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N',
      `${BASE_4}/AV:N`,
      'CVSS:4.0/AV:Q/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N',
      `${BASE_4}/XX:Y`,
      // Only MSI and MSA take a safety impact.
      `${BASE_4}/MSC:S`,
    ]) assert.equal(cvssScore(vector), undefined, vector)
  })

  it('rates a score as CVSS does, `medium` being `moderate`, and a score of 0 not at all', () => {
    assert.deepEqual([0, 0.1, 3.9, 4, 6.9, 7, 8.9, 9, 10, 10.1, undefined].map(ratingOf), [undefined, 'low', 'low', 'moderate', 'moderate', 'high', 'high', 'critical', 'critical', undefined, undefined])
  })
})
