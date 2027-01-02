import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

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

describe('readUserProject, of a target\'s settings', () => {
  // The project with these in both configurations of App and of the project, whose SWIFT_VERSION is 5.0.
  const withSettings = (app, project = '') => TEXT.replaceAll('TARGETED_DEVICE_FAMILY = "1,2";', app).replaceAll('SWIFT_VERSION = 5.0;', `SWIFT_VERSION = 5.0; ${project}`)
  const appOf = (text, dir) => readUserProject(text, 'App.xcodeproj', dir).targets[0]

  it('resolves the variables in one, and takes the project\'s where one comes back to itself', () => {
    for (const [app, project, key, expected] of [
      ['SWIFT_VERSION = "$(MINE)";', 'MINE = "${MAJOR}.2"; MAJOR = 4;', 'swiftVersion', '4.2'],
      ['SWIFT_VERSION = "$(inherited).1$(NONE)";', '', 'swiftVersion', '5.0.1'],
      ['SWIFT_VERSION = "$(SWIFT_VERSION)";', '', 'swiftVersion', '5.0'],
      ['APPLICATION_EXTENSION_API_ONLY = "$(ONLY_$(CONFIGURATION))"; ONLY_Debug = YES; ONLY_Release = YES;', '', 'extensionApiOnly', true],
      ['BUILD_LIBRARY_FOR_DISTRIBUTION = "$(MINE)"; MINE = YES;', '', 'forDistribution', true],
      ['IPHONEOS_DEPLOYMENT_TARGET = "$(inherited)";', 'IPHONEOS_DEPLOYMENT_TARGET = 15.1;', 'deploymentTarget', '15.1'],
      ['ARCHS = ("$(inherited)", x86_64);', 'ARCHS = arm64;', 'archs', ['arm64', 'x86_64']],
      ['ARCHS = "$(inherited)";', '', 'archs', ['$(inherited)']],
      ['ARCHS = "x86_64 arm64";', '', 'archs', ['arm64', 'x86_64']],
      // CocoaPods resolves no other variable in these two.
      ['ARCHS = "$(ARCHS_STANDARD)";', 'ARCHS_STANDARD = arm64;', 'archs', ['$(ARCHS_STANDARD)']],
    ]) assert.deepEqual(appOf(withSettings(app, project))[key], expected, app)
  })

  it('refuses one that differs between configurations only where it is asked for', () => {
    const app = appOf(TEXT.replace('IPHONEOS_DEPLOYMENT_TARGET = 16.4;\n\t\t\t\tLD_', 'IPHONEOS_DEPLOYMENT_TARGET = 15.1; APPLICATION_EXTENSION_API_ONLY = YES;\n\t\t\t\tLD_'))
    assert.equal(app.extensionApiOnly, true, 'a configuration without it is not counted')
    assert.throws(() => app.deploymentTarget, /^PodError: App\.xcodeproj: targets\["App"\]: its configurations have IPHONEOS_DEPLOYMENT_TARGET as "15\.1" and "16\.4"/u)
    assert.throws(() => appOf(TEXT.replace('SWIFT_VERSION = 5.0;', '')).swiftVersion, /have SWIFT_VERSION as "5\.0" and "undefined"/u)
  })

  it('reads the .xcconfig its configurations are based on, and what that includes, a Pods target\'s for its label', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'pod-user-project-test-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    mkdirSync(join(dir, 'Pods'))
    // The project's configurations are based on Ext's.
    const text = TEXT.replaceAll(/path = "Target Support Files\/Pods-defaults-(App|Ext)\/[^"]*";/gu, 'path = $1.xcconfig;').replaceAll('SWIFT_VERSION = 5.0;', '').replaceAll('buildSettings = {\n\t\t\t\tALWAYS', 'baseConfigurationReference = AA71A9EFEA953B2B31CC4E44; buildSettings = {\n\t\t\t\tALWAYS')
    const readWith = (own) => {
      writeFileSync(join(dir, 'Pods/App.xcconfig'), own)
      return appOf(text, dir)
    }
    writeFileSync(join(dir, 'Pods/Ext.xcconfig'), 'BUILD_LIBRARY_FOR_DISTRIBUTION = YES\n')
    writeFileSync(join(dir, 'Shared.xcconfig'), '#include "Pods/App"\nSWIFT_VERSION=5\nSWIFT_VERSION = $(inherited).${inherited}\nSWIFT_VERSION[sdk=iphoneos*] = 4.0\nAPPLICATION_EXTENSION_API_ONLY = NO\n')
    const app = readWith('// #include "none"\n#include "../Shared"\n#include? "Missing.xcconfig"\n#include "Target Support Files/Pods-defaults-App/Pods-defaults-App.debug.xcconfig"\nSWIFT_VERSION = $(inherited)\nAPPLICATION_EXTENSION_API_ONLY = YES // for the extension\n')
    assert.deepEqual([app.label, app.swiftVersion, app.extensionApiOnly, app.forDistribution], ['Pods-defaults-App', '5.5', true, true])
    // Another target's is included for its search paths alone.
    assert.equal(readWith('#include "Pods-defaults-Ext.debug.xcconfig"\n').label, undefined)
  })
})
