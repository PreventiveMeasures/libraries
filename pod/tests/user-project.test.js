import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'

import { readUserProject } from '../src/generate/user-project.js'

// The dynamic fixture's project, as CocoaPods integrated it, and as it would have with its Debug configuration
// under another name: the configuration's, and its xcconfigs' after it.
const TEXT = readFileSync(new URL('fixtures/dynamic/project/App.xcodeproj/project.pbxproj', import.meta.url), 'utf8')
const renamed = (name, file, text = TEXT) => text.replaceAll('name = Debug;', `name = ${JSON.stringify(name)};`).replaceAll('.debug.xcconfig', `.${file}.xcconfig`)
const targetsOf = (text) => readUserProject(text, 'App.xcodeproj').targets.map((target) => [target.name, target.label, target.configurations])

describe('readUserProject', () => {
  it('reads the Pods target of each of the app\'s targets off the xcconfigs its configurations are based on', () => {
    assert.deepEqual(targetsOf(TEXT), [['App', 'Pods-defaults-App', ['Release', 'Debug']], ['Ext', 'Pods-defaults-Ext', ['Release', 'Debug']]])
  })

  it('takes a configuration\'s name out of the xcconfig\'s as CocoaPods puts it in, whatever is in the name', () => {
    // `pod install` 1.16.2 writes Pods-defaults-App.debug.qa.xcconfig for a configuration Debug.QA.
    assert.deepEqual(targetsOf(renamed('Debug.QA', 'debug.qa')), [['App', 'Pods-defaults-App', ['Release', 'Debug.QA']], ['Ext', 'Pods-defaults-Ext', ['Release', 'Debug.QA']]])
    assert.deepEqual(targetsOf(renamed('QA/Debug 1.0', 'qa-debug 1.0')).map(([, label]) => label), ['Pods-defaults-App', 'Pods-defaults-Ext'])
    // And a period in the target's own name stays in its label.
    const dotted = renamed('Debug.QA', 'debug.qa').replaceAll('Pods-defaults-App', 'Pods-My.App')
    assert.deepEqual(targetsOf(dotted).map(([, label]) => label), ['Pods-My.App', 'Pods-defaults-Ext'])
  })

  it('takes an xcconfig of another configuration\'s name too, as of a configuration copied in Xcode since', () => {
    assert.deepEqual(targetsOf(renamed('Staging', 'debug')), [['App', 'Pods-defaults-App', ['Release', 'Staging']], ['Ext', 'Pods-defaults-Ext', ['Release', 'Staging']]])
  })

  it('refuses a target whose configurations are of more than one Pods target, or some of none', () => {
    const mixed = TEXT.replaceAll('Pods-defaults-App.release.xcconfig', 'Pods-defaults-Other.release.xcconfig')
    assert.throws(() => readUserProject(mixed, 'App.xcodeproj'), /targets\["App"\]: its configurations are based on the xcconfigs of more than one Pods target, or some on none/u)
  })
})

const dirs = []
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

// A project with an App that takes pods, a Plain that takes none, and .xcconfig files by their paths; `settings` and
// `bases` are of each by configuration, and of the project itself.
const REFS = { PodsDebug: 'Pods/Target Support Files/Pods-App/Pods-App.debug.xcconfig', PodsRelease: 'Pods/Target Support Files/Pods-App/Pods-App.release.xcconfig' }
function projectWith(settings, { bases = {}, xcconfigs = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pod-user-project-test-'))
  dirs.push(dir)
  for (const [path, text] of Object.entries(xcconfigs)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  const based = { App: { Debug: 'PodsDebug', Release: 'PodsRelease' }, ...bases }
  const objects = {
    P: { isa: 'PBXProject', buildConfigurationList: 'ProjectList', mainGroup: 'Main', targets: ['App', 'Plain'] },
    Main: { isa: 'PBXGroup', sourceTree: '<group>', children: ['PodsDebug', 'PodsRelease', 'Config'] },
    Config: { isa: 'PBXGroup', path: 'Config', sourceTree: '<group>', children: ['Base'] },
    Base: { isa: 'PBXFileReference', path: 'Base.xcconfig', sourceTree: '<group>' },
    ...Object.fromEntries(Object.entries(REFS).map(([id, path]) => [id, { isa: 'PBXFileReference', path, sourceTree: '<group>' }])),
  }
  for (const name of ['App', 'Plain', 'Project']) {
    if (name !== 'Project') objects[name] = { isa: 'PBXNativeTarget', name, buildConfigurationList: `${name}List`, productType: 'com.apple.product-type.application' }
    objects[`${name}List`] = { buildConfigurations: ['Debug', 'Release'].map((configuration) => `${name}${configuration}`) }
    for (const configuration of ['Debug', 'Release']) {
      const base = based[name]?.[configuration]
      objects[`${name}${configuration}`] = { name: configuration, buildSettings: settings[name]?.[configuration] ?? {}, ...(base === undefined ? {} : { baseConfigurationReference: base }) }
    }
  }
  const ascii = (value) => (typeof value === 'string' ? JSON.stringify(value) : Array.isArray(value) ? `(${value.map(ascii).join(', ')})` : `{ ${Object.entries(value).map(([key, one]) => `${JSON.stringify(key)} = ${ascii(one)};`).join(' ')} }`)
  const { targets } = readUserProject(ascii({ rootObject: 'P', objectVersion: '56', objects }), 'App.xcodeproj', dir)
  return Object.fromEntries(targets.map((target) => [target.name, target]))
}
const alike = (settings) => ({ Debug: settings, Release: settings })

describe('readUserProject, of a target\'s settings', () => {
  it('refuses one that differs between configurations only where it is asked for, as CocoaPods does', () => {
    const { App, Plain } = projectWith({
      App: { Debug: { IPHONEOS_DEPLOYMENT_TARGET: '16.0' }, Release: { IPHONEOS_DEPLOYMENT_TARGET: '15.1' } },
      Plain: { Debug: { SWIFT_VERSION: '5.0' }, Release: { SWIFT_VERSION: '6.0' } },
    })
    assert.deepEqual([App.label, App.swiftVersion, App.extensionApiOnly, Plain.label], ['Pods-App', undefined, false, undefined])
    assert.throws(() => App.deploymentTarget, /^PodError: App\.xcodeproj: targets\["App"\]: its configurations have IPHONEOS_DEPLOYMENT_TARGET as "16\.0" and "15\.1", of which CocoaPods takes one$/u)
  })

  it('counts a configuration without the setting for SWIFT_VERSION alone, as CocoaPods does', () => {
    const { App } = projectWith({ App: { Debug: {}, Release: { APPLICATION_EXTENSION_API_ONLY: 'YES', SWIFT_VERSION: '5.0' } } })
    assert.equal(App.extensionApiOnly, true)
    assert.throws(() => App.swiftVersion, /its configurations have SWIFT_VERSION as not set and "5\.0", of which CocoaPods takes one/u)
  })

  it('resolves the variables in it, as Xcodeproj does', () => {
    const swift = (value, project) => projectWith({ App: alike({ SWIFT_VERSION: value }), Project: alike(project) }).App.swiftVersion
    assert.equal(swift('$(MY_SWIFT)', { MY_SWIFT: '6.0' }), '6.0')
    assert.equal(swift('${inherited}.${MINOR}${NONE}', { SWIFT_VERSION: '5', MINOR: '$(ONE)', ONE: '1' }), '5.1')
    // One that comes back to itself is not set, and the project's is taken.
    assert.equal(swift('$(SWIFT_VERSION)', { SWIFT_VERSION: '5.1' }), '5.1')
    assert.ok(!swift('$(OTHER)', { OTHER: '$(SWIFT_VERSION)' }))
    const settings = { APPLICATION_EXTENSION_API_ONLY: '$(ONLY_$(CONFIGURATION))', ONLY_Debug: 'YES', ONLY_Release: 'YES' }
    assert.equal(projectWith({ App: alike(settings) }).App.extensionApiOnly, true)
  })

  it('reads it from the .xcconfig a configuration is based on, and those that includes, as Xcodeproj does', () => {
    const { App } = projectWith({}, {
      bases: { Project: { Debug: 'Base', Release: 'Base' } },
      xcconfigs: {
        'Config/Base.xcconfig': '// #include "none"\n#include "../Shared"\n#include? "Missing.xcconfig"\nAPPLICATION_EXTENSION_API_ONLY = YES // for the extension\n',
        'Shared.xcconfig': '#include "Config/Base.xcconfig"\nSWIFT_VERSION=5\nSWIFT_VERSION = $(inherited).5\nSWIFT_VERSION[sdk=iphoneos*] = 4.0\nAPPLICATION_EXTENSION_API_ONLY = NO\n',
      },
    })
    assert.deepEqual([App.swiftVersion, App.extensionApiOnly], ['5.5', true])
  })

  it('takes what an .xcconfig includes where it says `$(inherited)` itself, as Xcodeproj does', () => {
    const xcconfigs = { 'Config/Base.xcconfig': '#include "Shared"\nSWIFT_VERSION = $(inherited)\n', 'Config/Shared.xcconfig': 'SWIFT_VERSION = 4.2\n' }
    assert.equal(projectWith({}, { bases: { Project: { Debug: 'Base', Release: 'Base' } }, xcconfigs }).App.swiftVersion, '4.2')
  })
})

describe('readUserProject, of the settings its pods are given', () => {
  it('has the architectures as they are written, and whether it is built for distribution', () => {
    const { App, Plain } = projectWith({
      App: alike({ ARCHS: ['x86_64', 'arm64'], BUILD_LIBRARY_FOR_DISTRIBUTION: '$(DISTRIBUTED)', DISTRIBUTED: 'YES' }),
      Project: alike({ ARCHS: '$(ARCHS_STANDARD)' }),
    })
    assert.deepEqual([App.archs, App.forDistribution, Plain.archs, Plain.forDistribution], [['arm64', 'x86_64'], true, ['$(ARCHS_STANDARD)'], false])
    assert.deepEqual(projectWith({}).App.archs, [])
  })

  it('has the project\'s for `$(inherited)`, and for its deployment target too, as Xcodeproj does', () => {
    const { App, Plain } = projectWith({
      App: alike({ ARCHS: '$(inherited)', IPHONEOS_DEPLOYMENT_TARGET: '${inherited}' }),
      Plain: alike({ ARCHS: ['$(inherited)', 'x86_64'] }),
      Project: alike({ ARCHS: ['arm64', 'arm64e'], IPHONEOS_DEPLOYMENT_TARGET: '15.1' }),
    })
    assert.deepEqual([App.archs, App.deploymentTarget, Plain.archs], [['arm64 arm64e'], '15.1', ['arm64', 'arm64e', 'x86_64']])
    assert.deepEqual(projectWith({ App: alike({ ARCHS: '$(inherited)' }) }).App.archs, ['$(inherited)'])
  })
})

describe('readUserProject, of a target based on an .xcconfig of the app\'s own', () => {
  it('takes it for one of the Pods target whose .xcconfig that includes, written yet or not', () => {
    // As `pod install` says to where a base configuration is set already.
    const based = { bases: { App: { Debug: 'Base', Release: 'Base' } } }
    const { App } = projectWith({}, { ...based, xcconfigs: { 'Config/Base.xcconfig': '#include "../Shared.xcconfig"\nSWIFT_VERSION = 5.0\n', 'Shared.xcconfig': `#include "${REFS.PodsRelease}"\n` } })
    assert.deepEqual([App.label, App.swiftVersion], ['Pods-App', '5.0'])
    assert.equal(projectWith({}, { ...based, xcconfigs: { 'Config/Base.xcconfig': 'SWIFT_VERSION = 5.0\n' } }).App.label, undefined)
  })

  it('does not take it for one of another target whose .xcconfig that includes', () => {
    // As an extension's that is not in the Podfile, for the app's search paths: `pod install` leaves it be.
    const based = { bases: { Plain: { Debug: 'Base', Release: 'Base' } } }
    const others = `#include "${REFS.PodsRelease}"\n`
    const alone = projectWith({}, { ...based, xcconfigs: { 'Config/Base.xcconfig': others } })
    assert.deepEqual([alone.App.label, alone.Plain.label], ['Pods-App', undefined])
    const beside = projectWith({}, { ...based, xcconfigs: { 'Config/Base.xcconfig': `${others}#include "Pods-App-Plain.debug.xcconfig"\n` } })
    assert.deepEqual([beside.App.label, beside.Plain.label], ['Pods-App', 'Pods-App-Plain'])
  })
})
