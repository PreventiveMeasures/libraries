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

describe('the build settings of an app target whose pods have Swift', () => {
  it('has the frameworks XCTest is among in the runpaths of a test bundle, and of no other target', async () => {
    const input = await inputOf('dynamic')
    const pathsOf = (label) => settingsOf(input, label).LD_RUNPATH_SEARCH_PATHS
    assert.equal(pathsOf('Pods-defaults-App'), `$(inherited) /usr/lib/swift '@executable_path/Frameworks' '@loader_path/Frameworks'`)
    assert.equal(pathsOf('Pods-defaults-Ext'), `$(inherited) /usr/lib/swift '@executable_path/Frameworks' '@loader_path/Frameworks' '@executable_path/../../Frameworks'`)
    const target = input.user.targets.find((one) => one.name === 'Ext')
    target.scripts = ['Pods-defaults-Ext/Pods-defaults-Ext-frameworks.sh']
    const tests = `$(inherited) /usr/lib/swift "$(PLATFORM_DIR)/Developer/Library/Frameworks" '@executable_path/Frameworks' '@loader_path/Frameworks'`
    for (const productType of ['unit_test_bundle', 'ui_test_bundle']) {
      target.productType = productType
      assert.equal(pathsOf('Pods-defaults-Ext'), tests, productType)
    }
  })

  it('has the app embed the libraries of Swift by its version, one of none as below 2.3', async () => {
    const input = await inputOf('frameworks')
    const target = input.user.targets.find((one) => one.name === 'App')
    const embeds = (swiftVersion) => {
      Object.defineProperty(target, 'swiftVersion', { value: swiftVersion, configurable: true }) // over a getter
      const { ALWAYS_EMBED_SWIFT_STANDARD_LIBRARIES: always, EMBEDDED_CONTENT_CONTAINS_SWIFT: contains } = settingsOf(input, 'Pods-defaults-App')
      return [always, contains]
    }
    assert.deepEqual(['5.0', '2.3', '2.2', undefined].map(embeds), [['YES', undefined], ['YES', undefined], [undefined, 'YES'], [undefined, 'YES']])
  })
})
