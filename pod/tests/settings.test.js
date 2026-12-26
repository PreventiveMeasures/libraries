import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { generate } from '../src/generate/generate.js'
import { mergedXcconfigs } from '../src/generate/settings.js'
import { load } from '../src/load.js'

// The .xcconfig files of a fixture's project with something of it changed, which no fixture has; each setting as
// `pod install` 1.16.2 writes it of the same change to a small project.
const inputOf = (name) => load(new URL(`fixtures/${name}/project`, import.meta.url).pathname)
const settingsOf = (input, label) => {
  const text = Buffer.from(generate(input).files.get(`Target Support Files/${label}/${label}.debug.xcconfig`)).toString('utf8')
  return Object.fromEntries(text.trimEnd().split('\n').map((line) => /^(.*?) =(?: (.*))?$/u.exec(line).slice(1)))
}

describe('the build settings a podspec gives', () => {
  it('has the words of a list apart, and nothing of a setting that is nil', async () => {
    const input = await inputOf('libraries')
    const { attributes } = input.pods.find((pod) => pod.name === 'Core').root
    attributes.pod_target_xcconfig = { HEADER_SEARCH_PATHS: ['"$(PODS_ROOT)/x"', '"$(PODS_ROOT)/y"'], OTHER_LDFLAGS: ['-lc++', '-lz'], SWIFT_OBJC_BRIDGING_HEADER: null }
    attributes.user_target_xcconfig = { WARNING_CFLAGS: ['-Wa', '-Wb'], CORE_HOME: null }
    const own = settingsOf(input, 'Core')
    assert.ok(own.HEADER_SEARCH_PATHS.endsWith(' "$(PODS_ROOT)/x" "$(PODS_ROOT)/y"'), own.HEADER_SEARCH_PATHS)
    assert.deepEqual([own.OTHER_LDFLAGS, own.SWIFT_OBJC_BRIDGING_HEADER], ['$(inherited) -l"c++" -l"z"', undefined])
    const app = settingsOf(input, 'Pods-App')
    assert.deepEqual([app.WARNING_CFLAGS, Object.hasOwn(app, 'CORE_HOME'), app.CORE_HOME], ['-Wa -Wb', true, undefined])
  })

  it('takes a list that two specs give once, as Ruby compares lists by what is in them', () => {
    assert.deepEqual(mergedXcconfigs([{ OTHER_LDFLAGS: ['-lz', '-lc'] }, { OTHER_LDFLAGS: ['-lz', '-lc'] }, { OTHER_LDFLAGS: '-lq' }]), { OTHER_LDFLAGS: '-lz -lc -lq' })
  })
})
