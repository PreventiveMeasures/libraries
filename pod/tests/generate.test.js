import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { generate } from '../src/generate/generate.js'
import { load } from '../src/load.js'
import { parseAscii } from '../src/generate/plist.js'

// Each fixture is a project CocoaPods 1.16.2 itself has installed: `project` what it read, and what pod reads,
// `expected` what it generated in Pods/. See fixtures/export.mjs.
const FIXTURES = fileURLToPath(new URL('fixtures/', import.meta.url))
const walk = (dir, prefix = '') => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]))

// A project file as the objects it holds, each in place of its id, so that two with other ids compare; what
// names an object that holds it, or a target, is its name.
function treeOf(text) {
  const { objects, rootObject, ...rest } = parseAscii(text, 'project.pbxproj')
  const NAMED = new Set(['remoteGlobalIDString', 'target'])
  const expand = (value, key) => {
    if (Array.isArray(value)) return value.map((item) => expand(item, key))
    if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, expand(item, name)]))
    if (key === 'containerPortal') return 'project'
    if (!Object.hasOwn(objects, value)) return value
    return NAMED.has(key) ? objects[value].name : expand(objects[value], undefined)
  }
  return { ...rest, root: expand(rootObject, undefined) }
}

for (const name of ['frameworks', 'libraries', 'dynamic']) {
  describe(`generate, of the ${name} fixture`, async () => {
    const expected = join(FIXTURES, name, 'expected')
    const { files, links } = generate(await load(join(FIXTURES, name, 'project')))
    const written = walk(expected).filter((path) => path !== 'links.json' && !path.startsWith('Pods.xcodeproj/'))

    it('generates the files CocoaPods does, and no other', () => {
      assert.deepEqual([...files.keys()].filter((path) => !path.startsWith('Pods.xcodeproj/')).sort(), written.sort())
    })

    for (const path of written) {
      it(`writes ${path} as CocoaPods does`, () => {
        assert.equal(Buffer.from(files.get(path) ?? '').toString('utf8'), readFileSync(join(expected, path), 'utf8'))
      })
    }

    it('links the headers CocoaPods does', () => {
      assert.equal(new Set(links.map(([path]) => path)).size, links.length, 'a path is linked once')
      assert.deepEqual(Object.fromEntries([...links].sort(([a], [b]) => (a < b ? -1 : 1))), JSON.parse(readFileSync(join(expected, 'links.json'), 'utf8')))
    })

    it('builds the Pods project CocoaPods does, object for object', () => {
      assert.deepEqual(treeOf(files.get('Pods.xcodeproj/project.pbxproj')), treeOf(readFileSync(join(expected, 'Pods.xcodeproj/project.pbxproj'), 'utf8')))
    })
  })
}

describe('generate, with build settings of pod.config.json', () => {
  it('sets them on every target, and a pod\'s own on its target alone', async () => {
    const input = await load(join(FIXTURES, 'frameworks/project'))
    input.config.buildSettings = { CODE_SIGNING_ALLOWED: 'NO' }
    input.config.pods.Alpha = { buildSettings: { HEADER_SEARCH_PATHS: '$(inherited) $(SRCROOT)/..' } }
    const { root } = treeOf(generate(input).files.get('Pods.xcodeproj/project.pbxproj'))
    const settings = Object.fromEntries(root.targets.map((target) => [target.name, target.buildConfigurationList.buildConfigurations.map((configuration) => configuration.buildSettings)]))
    assert.deepEqual(Object.keys(settings), ['Alpha', 'Alpha-Alpha_privacy', 'Beta', 'Delta', 'Gamma', 'Local', 'Local-LocalFiles', 'Local-LocalStrings', 'Pods-defaults-App', 'Pods-defaults-Ext'])
    for (const [name, configurations] of Object.entries(settings)) {
      for (const one of configurations) {
        assert.equal(one.CODE_SIGNING_ALLOWED, 'NO', name)
        assert.deepEqual(one.HEADER_SEARCH_PATHS, name === 'Alpha' ? ['$(inherited)', '$(SRCROOT)/..'] : undefined, name)
      }
    }
  })
})

describe('generate, with the app\'s project in another directory than the Podfile\'s', () => {
  it('gives the app its paths from its project\'s directory, as CocoaPods does, and nothing else is other', async () => {
    // `project '../App/App.xcodeproj'`: `pod install` 1.16.2 writes the same Pods/ but for these two paths.
    const root = mkdtempSync(join(tmpdir(), 'pod-generate-test-'))
    try {
      cpSync(join(FIXTURES, 'frameworks/project'), join(root, 'ios'), { recursive: true })
      mkdirSync(join(root, 'App'))
      renameSync(join(root, 'ios/App.xcodeproj'), join(root, 'App/App.xcodeproj'))
      const config = JSON.parse(readFileSync(join(root, 'ios/pod.config.json'), 'utf8'))
      writeFileSync(join(root, 'ios/pod.config.json'), JSON.stringify({ ...config, project: '../App/App.xcodeproj' }))
      const { files } = generate(await load(join(root, 'ios')))
      const expected = join(FIXTURES, 'frameworks/expected')
      const moved = (text) => text.replace('PODS_PODFILE_DIR_PATH = ${SRCROOT}/.', 'PODS_PODFILE_DIR_PATH = ${SRCROOT}/../ios').replace('PODS_ROOT = ${SRCROOT}/Pods', 'PODS_ROOT = ${SRCROOT}/../ios/Pods')
      const written = [...files.keys()].filter((path) => !path.startsWith('Pods.xcodeproj/'))
      for (const path of written) assert.equal(Buffer.from(files.get(path)).toString('utf8'), moved(readFileSync(join(expected, path), 'utf8')), path)
      assert.equal(written.filter((path) => Buffer.from(files.get(path)).toString('utf8').includes('${SRCROOT}/../ios/Pods')).length, 4)
      assert.deepEqual(treeOf(files.get('Pods.xcodeproj/project.pbxproj')), treeOf(readFileSync(join(expected, 'Pods.xcodeproj/project.pbxproj'), 'utf8')))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('generate, of a header that more than one comes to the path of', () => {
  it('links the path once, to the last of them, as CocoaPods\' `ln -sf` of each in turn leaves it', async () => {
    // One header in two subspecs, and another of its name in the second: `pod install` 1.16.2 links the last.
    const input = await load(join(FIXTURES, 'libraries/project'))
    const [dyn, stat] = input.pods.find((pod) => pod.name === 'Binary').root.subspecs
    dyn.attributes.source_files = ['Stat.xcframework/ios-arm64/Headers/*.h']
    stat.attributes.source_files = ['Stat.xcframework/ios-arm64/Headers/*.h', 'Stat.xcframework/ios-arm64_x86_64-simulator/Headers/*.h']
    const { links } = generate(input)
    assert.equal(new Set(links.map(([path]) => path)).size, links.length)
    assert.deepEqual(links.filter(([path]) => path.includes('/Binary/')), [
      ['Headers/Private/Binary/Stat.h', '../../../Binary/Stat.xcframework/ios-arm64_x86_64-simulator/Headers/Stat.h'],
      ['Headers/Public/Binary/Stat.h', '../../../Binary/Stat.xcframework/ios-arm64_x86_64-simulator/Headers/Stat.h'],
    ])
  })
})

describe('generate, of a library\'s module map', () => {
  const linked = (links, name) => links.map(([path]) => path).filter((path) => path.endsWith(`/${name}.modulemap`) || path.endsWith(`/${name}-umbrella.h`))
  const textOf = (files, path) => Buffer.from(files.get(path)).toString('utf8')

  it('links a module map and an umbrella header where they are written, and not where they are not', async () => {
    // As `pod install` 1.16.2 leaves Pods/Headers in each of the three.
    const input = await load(join(FIXTURES, 'libraries/project'))
    assert.deepEqual(linked(generate(input).links, 'Core'), ['Headers/Public/core/Core.modulemap', 'Headers/Public/core/Core-umbrella.h'])
    // A spec that says no module map is written has none, nor an umbrella header, and no link to either. Those
    // that import the pod are given the path of one all the same, as CocoaPods gives it.
    input.pods.find((pod) => pod.name === 'Core').root.attributes.module_map = false
    const none = generate(input)
    assert.deepEqual(linked(none.links, 'Core'), [])
    assert.deepEqual([...none.files.keys()].filter((path) => /Core(?:\.modulemap|-umbrella\.h)$/u.test(path)), [])
    assert.ok(textOf(none.files, 'Target Support Files/Pods-App/Pods-App.debug.xcconfig').includes('-fmodule-map-file="${PODS_ROOT}/Headers/Public/core/Core.modulemap"'))
    // A module map of the pod's own is linked, and no umbrella header is written with it.
    input.config.pods.Mapped = { ...input.config.pods.Mapped, modularHeaders: true }
    const own = generate(input)
    assert.deepEqual(linked(own.links, 'Mapped'), ['Headers/Private/Mapped/Mapped.modulemap'])
    assert.equal(own.files.has('Target Support Files/Mapped/Mapped-umbrella.h'), false)
  })

  it('excludes the umbrella header of another library of the module\'s name, as CocoaPods does', async () => {
    // The two are linked in Headers/Public/core: `pod install` 1.16.2 writes the first, and Core's likewise.
    const input = await load(join(FIXTURES, 'libraries/project'))
    input.pods.find((pod) => pod.name === 'Remote').root.attributes.header_dir = 'core'
    input.config.pods.Remote = { modularHeaders: true }
    const { files } = generate(input)
    assert.equal(textOf(files, 'Target Support Files/Remote/Remote.modulemap'), 'module core {\n  umbrella header "Remote-umbrella.h"\n  exclude header "Core-umbrella.h"\n\n  export *\n  module * { export * }\n}\n')
    assert.ok(textOf(files, 'Target Support Files/Core/Core.modulemap').includes('\n  exclude header "Remote-umbrella.h"\n'))
  })
})

describe('generate, of a podspec that says no module map or prefix header is written', () => {
  const writes = (input, name) => [...generate(input).files.keys()].some((path) => path.endsWith(`/${name}`))

  it('writes a module map unless a spec installed says so itself, as CocoaPods does', async () => {
    // With Gamma taken by its subspecs alone, `pod install` 1.16.2 asks neither their parent nor the platform's own.
    const input = await load(join(FIXTURES, 'frameworks/project'))
    const gamma = input.pods.find((pod) => pod.name === 'Gamma')
    gamma.specs = ['Gamma/Core', 'Gamma/Extra']
    const { root } = gamma
    root.attributes.module_map = false
    root.subspecs[0].attributes.ios = { module_map: false }
    assert.equal(writes(input, 'Gamma.modulemap'), true)
    root.subspecs[0].attributes.module_map = false
    assert.equal(writes(input, 'Gamma.modulemap'), false)
  })

  it('writes a prefix header unless the root says so, as CocoaPods does', async () => {
    const input = await load(join(FIXTURES, 'frameworks/project'))
    const { root } = input.pods.find((pod) => pod.name === 'Gamma')
    root.attributes.ios = { prefix_header_file: false }
    root.subspecs[0].attributes.prefix_header_file = false
    assert.equal(writes(input, 'Gamma-prefix.pch'), true)
    root.attributes.prefix_header_file = false
    assert.equal(writes(input, 'Gamma-prefix.pch'), false)
  })
})

describe('generate, of the compiled resources of a pod with nothing to build', () => {
  // The app's project as CocoaPods integrates it for these pods: each target with the phase that copies them.
  const resourcesOf = async (fixture) => {
    const input = await load(join(FIXTURES, fixture, 'project'))
    input.pods.find((pod) => pod.name === 'Local').root.attributes.source_files = 'src/*.h'
    for (const target of input.user.targets) target.scripts = [...new Set([...target.scripts, `${target.label}/${target.label}-resources.sh`])]
    const text = Buffer.from(generate(input).files.get('Target Support Files/Pods-defaults-App/Pods-defaults-App-resources.sh')).toString('utf8')
    return [...new Set(text.split('\n').filter((line) => line.includes('Main.storyboard')).map((line) => line.trim()))]
  }

  it('names them in the framework where the pod is a static one, and where they are where it is a dynamic one', async () => {
    // CocoaPods asks how the pod is built, and not whether: `pod install` 1.16.2 writes these two.
    assert.deepEqual(await resourcesOf('frameworks'), ['install_resource "${BUILT_PRODUCTS_DIR}/Local/Local.framework/Base.lproj/Main.storyboardc"'])
    assert.deepEqual(await resourcesOf('dynamic'), ['install_resource "${PODS_ROOT}/../local/Local/ui/Base.lproj/Main.storyboard"'])
  })
})

describe('generate, with what is said of one pod over what is said of all', () => {
  it('takes a pod out of modular headers and of inhibited warnings where it says false, as CocoaPods does', async () => {
    // `use_modular_headers!` and `inhibit_all_warnings!` with `:modular_headers => false` and
    // `:inhibit_warnings => false` on a pod each: `pod install` 1.16.2 writes these.
    const input = await load(join(FIXTURES, 'libraries/project'))
    Object.assign(input.config, { modularHeaders: true, inhibitWarnings: true })
    Object.assign(input.config.pods, { Scripted: { modularHeaders: false }, Mapped: { inhibitWarnings: false } })
    const { files, podTargets } = generate(input)
    const said = Object.fromEntries(podTargets.map((target) => [target.name, [target.definesModule, target.inhibitWarnings]]))
    assert.deepEqual([said.Scripted, said.Mapped, said.Local], [[false, true], [true, false], [true, true]])
    assert.equal(files.has('Target Support Files/Scripted/Scripted.modulemap'), false)
    assert.equal(files.has('Target Support Files/Local/Local.modulemap'), true)
    const flags = Buffer.from(files.get('Target Support Files/Pods-App/Pods-App.debug.xcconfig')).toString('utf8')
    assert.equal(flags.includes('Scripted.modulemap'), false)
    assert.equal(flags.includes('-fmodule-map-file="${PODS_ROOT}/Headers/Public/Local/Local.modulemap"'), true)
  })
})

describe('generate, for a project that has no phase for what is written now', () => {
  it('refuses, as nothing would copy the resources or embed the frameworks, which CocoaPods adds a phase for', async () => {
    // Local with nothing to build under dynamic frameworks has resources for the app to copy, and the app's
    // project has only the phase that embeds frameworks: `pod install` puts the other in, and nothing here does.
    const input = await load(join(FIXTURES, 'dynamic/project'))
    input.pods.find((pod) => pod.name === 'Local').root.attributes.source_files = 'src/*.h'
    assert.throws(() => generate(input), (error) => error.name === 'PodError' && error.message === 'targets["App"]: its pods have resources to copy, and no phase of it in the app\'s project runs Pods-defaults-App-resources.sh, which does it: the project is integrated for other pods than the lockfile has, and has to be integrated again')
    // An extension embeds no frameworks and a static library copies no resources: neither has such a phase.
    const hosted = await load(join(FIXTURES, 'libraries/project'))
    const ext = hosted.user.targets.find((target) => target.name === 'Ext')
    Object.assign(ext, { productType: 'static_library', scripts: [] })
    assert.ok(generate(hosted).files.has('Target Support Files/Pods-Ext/Pods-Ext-resources.sh'))
    Object.assign(ext, { productType: 'app_extension' })
    assert.throws(() => generate(hosted), /^PodError: targets\["Ext"\]: its pods have resources to copy, and no phase of it in the app's project runs Pods-Ext-resources\.sh/u)
    const app = hosted.user.targets.find((target) => target.name === 'App')
    Object.assign(ext, { scripts: ['Pods-Ext/Pods-Ext-resources.sh'] })
    app.scripts = app.scripts.filter((path) => !path.endsWith('-frameworks.sh'))
    assert.throws(() => generate(hosted), /^PodError: targets\["App"\]: its pods have frameworks to embed, and no phase of it in the app's project runs Pods-App-frameworks\.sh/u)
  })
})

describe('generate, for a project whose phases run what is written no more', () => {
  it('refuses, as the project is not changed and its phase would run a script that is not there', async () => {
    // Ext takes Core, which has a resource, and its target in the app's project runs Pods-Ext-resources.sh.
    // With a pod that has none instead, CocoaPods writes no such script and takes the phase out of the project.
    const input = await load(join(FIXTURES, 'libraries/project'))
    assert.deepEqual(input.user.targets.map((target) => [target.name, target.scripts]), [
      ['App', ['Pods-App/Pods-App-frameworks.sh', 'Pods-App/Pods-App-resources.sh']],
      ['Ext', ['Pods-Ext/Pods-Ext-resources.sh']],
    ])
    input.config.targets.Ext = { pods: ['Overlap'] }
    assert.throws(() => generate(input), (error) => error.name === 'PodError' && error.message.startsWith('targets["Ext"]: a phase of it in the app\'s project runs Pods-Ext-resources.sh, which its pods have no more use for and is not written'))
  })
})

describe('generate, of a target pod.config.json says takes pods', () => {
  it('refuses one that takes none in the app\'s project, or is not there', async () => {
    const input = await load(join(FIXTURES, 'libraries/project'))
    input.config.targets = { App: {}, Ext: { pods: ['Core'] } }
    input.user.targets.find((target) => target.name === 'Ext').label = undefined
    assert.throws(() => generate(input), /^PodError: pod\.config\.json: targets\["Ext"\]: takes no pods in the app's project: its configurations are based on no Pods-<name> xcconfig, nor on one that includes it$/u)
    input.config.targets = { Extension: { pods: ['Core'] } }
    assert.throws(() => generate(input), /^PodError: pod\.config\.json: targets\["Extension"\]: is not a target of the app's project$/u)
    // CocoaPods does not integrate a target with none.
    input.config.targets = { Ext: { pods: [] } }
    assert.deepEqual(generate(input).aggregates.map(({ label }) => label), ['Pods-App'])
  })
})

describe('generate, of the pods of a target that is embedded in another', () => {
  const podsOf = (aggregates) => Object.fromEntries(aggregates.map((aggregate) => [aggregate.userTarget.name, aggregate.podTargets.map((target) => target.name)]))
  const textOf = (files, path) => Buffer.from(files.get(`Target Support Files/${path}`)).toString('utf8')

  it('gives the app an extension\'s dynamic frameworks that it does not take itself, as CocoaPods does', async () => {
    // App takes Alpha and Delta; Ext, which it hosts, Beta, Delta and Gamma. `pod install` 1.16.2 has Gamma, a
    // dynamic framework, in the app's target too, which embeds it; and not Beta, which is a static one.
    const input = await load(join(FIXTURES, 'dynamic/project'))
    input.config.targets = { App: { pods: ['Alpha', 'Delta'] }, Ext: { pods: ['Beta', 'Delta', 'Gamma'] } }
    const { files, aggregates } = generate(input)
    assert.deepEqual(podsOf(aggregates), { App: ['Alpha', 'Delta', 'Gamma'], Ext: ['Alpha', 'Beta', 'Delta', 'Gamma'] })
    const embeds = textOf(files, 'Pods-defaults-App/Pods-defaults-App-frameworks.sh').split('\n').filter((line) => line.includes('install_framework "')).map((line) => line.trim())
    assert.deepEqual([...new Set(embeds)], ['install_framework "${BUILT_PRODUCTS_DIR}/Alpha/alpha.framework"', 'install_framework "${BUILT_PRODUCTS_DIR}/Gamma/Gamma.framework"'])
    assert.ok(textOf(files, 'Pods-defaults-App/Pods-defaults-App.debug.xcconfig').includes('OTHER_LDFLAGS = $(inherited) -l"c++" -framework "CoreGraphics" -framework "Gamma" -framework "UIKit" -framework "alpha"\n'))
    const app = treeOf(files.get('Pods.xcodeproj/project.pbxproj')).root.targets.find((target) => target.name === 'Pods-defaults-App')
    assert.deepEqual(app.dependencies.map((dependency) => dependency.name), ['Alpha', 'Delta', 'Gamma'])
  })

  it('gives the app the pods of a framework it embeds where they are static libraries, as CocoaPods does', async () => {
    // With no `use_frameworks!`: `pod install` 1.16.2 links the app with both, and copies the resources of both.
    const input = await load(join(FIXTURES, 'libraries/project'))
    input.config.targets = { App: { pods: ['Overlap', 'Binary'] }, Ext: { pods: ['Core'] } }
    input.user.targets.find((target) => target.name === 'Ext').productType = 'framework'
    const { files, aggregates } = generate(input)
    assert.deepEqual(podsOf(aggregates), { App: ['Binary', 'Overlap', 'Core'], Ext: ['Core'] })
    assert.ok(textOf(files, 'Pods-App/Pods-App.debug.xcconfig').includes(' -l"Core" '))
    assert.ok(textOf(files, 'Pods-App/Pods-App-resources.sh').includes('/Core/assets/'))
  })

  it('gives the app the pods of a static library it hosts, which it links; and writes no lists for a phase the library has not', async () => {
    // Without frameworks an extension's pods stay its own, and a static library's are its host's too.
    const input = await load(join(FIXTURES, 'libraries/project'))
    input.config.targets = { App: { pods: ['Core', 'Binary'] }, Ext: { pods: ['Mapped'] } }
    assert.deepEqual(podsOf(generate(input).aggregates), { App: ['Binary', 'Core'], Ext: ['HeaderOnly', 'Mapped'] })
    input.user.targets.find((target) => target.name === 'Ext').productType = 'static_library'
    const { files, aggregates } = generate(input)
    assert.deepEqual(podsOf(aggregates), { App: ['Binary', 'Core', 'HeaderOnly', 'Mapped'], Ext: ['HeaderOnly', 'Mapped'] })
    assert.ok(textOf(files, 'Pods-App/Pods-App.debug.xcconfig').includes(' -l"Mapped" '))
    assert.deepEqual([...files.keys()].filter((path) => path.includes('/Pods-Ext/Pods-Ext-resources')), ['Target Support Files/Pods-Ext/Pods-Ext-resources.sh'])
  })
})

describe('generate, of a Core Data model', () => {
  it('has it as a version group of its versions, the current one as it says, and builds it with the group', async () => {
    // Alpha with a model of two versions among its resources and one of one version in a bundle, under static
    // frameworks: what `pod install` 1.16.2 has of them in the Pods project.
    const root = mkdtempSync(join(tmpdir(), 'pod-generate-test-'))
    try {
      cpSync(join(FIXTURES, 'frameworks/project'), root, { recursive: true })
      for (const version of ['res/Model.xcdatamodeld/V1.xcdatamodel', 'res/Model.xcdatamodeld/V2.xcdatamodel', 'data/Plain.xcdatamodeld/Plain.xcdatamodel']) {
        mkdirSync(join(root, 'local/Alpha', version), { recursive: true })
        writeFileSync(join(root, 'local/Alpha', version, 'contents'), '<model/>\n')
      }
      writeFileSync(join(root, 'local/Alpha/res/Model.xcdatamodeld/.xccurrentversion'), '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n\t<key>_XCCurrentVersionName</key>\n\t<string>V2.xcdatamodel</string>\n</dict>\n</plist>\n')
      const input = await load(root)
      Object.assign(input.pods.find((pod) => pod.name === 'Alpha').root.attributes, { resources: ['res/*.xcdatamodeld'], resource_bundles: { Alpha_privacy: ['res/PrivacyInfo.xcprivacy'], AlphaData: ['data/**/*'] } })
      const { files } = generate(input)
      const tree = treeOf(files.get('Pods.xcodeproj/project.pbxproj')).root
      const version = (path) => ({ isa: 'PBXFileReference', includeInIndex: '1', lastKnownFileType: 'wrapper.xcdatamodel', path, sourceTree: '<group>' })
      const model = { isa: 'XCVersionGroup', children: [version('V1.xcdatamodel'), version('V2.xcdatamodel')], currentVersion: version('V2.xcdatamodel'), name: 'Model.xcdatamodeld', path: 'res/Model.xcdatamodeld', sourceTree: '<group>', versionGroupType: 'wrapper.xcdatamodel' }
      const plain = { isa: 'XCVersionGroup', children: [version('Plain.xcdatamodel')], path: 'Plain.xcdatamodeld', sourceTree: '<group>', versionGroupType: 'wrapper.xcdatamodel' }
      const filesOf = (target, phase) => tree.targets.find((one) => one.name === target).buildPhases.find((one) => one.isa === phase).files.map((file) => file.fileRef)
      assert.deepEqual(filesOf('Alpha', 'PBXSourcesBuildPhase').filter((ref) => ref.isa === 'XCVersionGroup'), [model])
      assert.deepEqual(filesOf('Alpha-AlphaData', 'PBXResourcesBuildPhase'), [plain])
      assert.ok(Buffer.from(files.get('Target Support Files/Pods-defaults-App/Pods-defaults-App-resources.sh')).toString('utf8').includes('install_resource "${BUILT_PRODUCTS_DIR}/Alpha/alpha.framework/Model.momd"'))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('generate, of an .xcframework that holds a framework of another name than its own', () => {
  it('refuses it, where CocoaPods writes it and links and embeds a framework that is not there', async () => {
    // `pod install` 1.16.2 has -framework "Container" and Container.framework to embed for it, and its slices
    // hold Dyn.framework: the pod is mistaken, and is told so.
    const root = mkdtempSync(join(tmpdir(), 'pod-generate-test-'))
    try {
      cpSync(join(FIXTURES, 'libraries/project'), root, { recursive: true })
      renameSync(join(root, 'Pods/Binary/Dyn.xcframework'), join(root, 'Pods/Binary/Container.xcframework'))
      const input = await load(root)
      input.pods.find((pod) => pod.name === 'Binary').root.subspecs[0].attributes.vendored_frameworks = 'Container.xcframework'
      assert.throws(() => generate(input), (error) => error.name === 'PodError' && error.message === 'pods["Binary"]: "Container.xcframework" holds the framework "Dyn.framework", which is not of its name: a framework of an .xcframework is linked and embedded by the .xcframework\'s name, here "Container.framework", which nothing is found by. The two have to be named alike')
      // A library in one is linked by its own name, whatever the .xcframework is called.
      renameSync(join(root, 'Pods/Binary/Container.xcframework'), join(root, 'Pods/Binary/Dyn.xcframework'))
      renameSync(join(root, 'Pods/Binary/Stat.xcframework'), join(root, 'Pods/Binary/Other.xcframework'))
      const libraries = await load(root)
      libraries.pods.find((pod) => pod.name === 'Binary').root.subspecs[1].attributes.vendored_frameworks = 'Other.xcframework'
      assert.ok(Buffer.from(generate(libraries).files.get('Target Support Files/Pods-App/Pods-App.debug.xcconfig')).toString('utf8').includes('-l"Stat"'))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('generate, of pods that cannot be built together', () => {
  it('refuses a Swift pod that depends on a static library with no module map, as CocoaPods does', async () => {
    // SwiftLib depends on Core: `pod install` 1.16.2 says to give it modular headers.
    const input = await load(join(FIXTURES, 'libraries/project'))
    input.config.pods.Core = { modularHeaders: false }
    assert.throws(() => generate(input), (error) => error.name === 'PodError' && error.message === 'pods["SwiftLib"]: it is in Swift and depends on "Core", built as a static library with no module map to import it by: `modularHeaders` of pod.config.json gives it one')
  })

  it('refuses two frameworks, or two libraries, of one name but for its case, as CocoaPods does', async () => {
    const input = await load(join(FIXTURES, 'dynamic/project'))
    input.pods.find((pod) => pod.name === 'Local').root.attributes.module_name = 'gamma'
    assert.throws(() => generate(input), (error) => error.name === 'PodError' && error.message === 'targets["App"]: its pods have frameworks of one name, case aside: "Gamma" and "gamma"')
    // One file that two specs vend is not two.
    const libraries = await load(join(FIXTURES, 'libraries/project'))
    const binary = libraries.pods.find((pod) => pod.name === 'Binary').root
    binary.subspecs[0].attributes.vendored_libraries = 'lib/libDemo.dylib'
    assert.ok(generate(libraries).files.has('Pods.xcodeproj/project.pbxproj'))
    binary.subspecs[0].attributes.vendored_libraries = 'Stat.xcframework/ios-*/libStat.a'
    assert.throws(() => generate(libraries), /^PodError: targets\["App"\]: its pods have libraries of one name, case aside: "libStat\.a" and "libStat\.a"$/u)
  })
})

describe('generate, of dynamic frameworks', () => {
  const staticFramework = (input, name, value) => {
    input.pods.find((pod) => pod.name === name).root.attributes.static_framework = value
  }

  it('refuses a dynamic framework with a pod linked statically under it, as CocoaPods does', async () => {
    // Beta, built dynamic, on Alpha, built static: `pod install` 1.16.2 fails on it, with the same words.
    const input = await load(join(FIXTURES, 'dynamic/project'))
    staticFramework(input, 'Alpha', true)
    staticFramework(input, 'Beta', false)
    assert.throws(() => generate(input), (error) => error.name === 'PodError' && error.message === 'targets["App"]: has transitive dependencies that include statically linked binaries: Alpha')
    // And one that is not built itself, but is static all the same.
    const headers = await load(join(FIXTURES, 'dynamic/project'))
    staticFramework(headers, 'Delta', true)
    assert.throws(() => generate(headers), /has transitive dependencies that include statically linked binaries: Delta/u)
    // A static one on a dynamic one is as the fixture has it; and with no dynamic framework, nothing is refused.
    const frameworks = await load(join(FIXTURES, 'frameworks/project'))
    staticFramework(frameworks, 'Delta', true)
    assert.ok(generate(frameworks).files.has('Pods.xcodeproj/project.pbxproj'))
  })
})

describe('generate, of the phases of a pod with nothing to build', () => {
  it('has them by name, and its dependencies, as CocoaPods writes them; a built pod\'s are where they go', async () => {
    // As React Native's hermes-engine, whose script puts another .xcframework in place before it is copied.
    const input = await load(join(FIXTURES, 'libraries/project'))
    const attributes = (name) => input.pods.find((pod) => pod.name === name).root.attributes
    for (const name of ['Binary', 'Core']) attributes(name).script_phases = ['Replace', 'apply'].map((one) => ({ name: one, script: one, execution_position: 'before_compile' }))
    attributes('HeaderOnly').resource_bundles.apart = ['include/*.h']
    const { targets } = treeOf(generate(input).files.get('Pods.xcodeproj/project.pbxproj')).root
    const of = (name, key) => targets.find((target) => target.name === name)[key].map((one) => one.name ?? one.isa)
    assert.deepEqual(of('Binary', 'buildPhases'), ['[CP-User] apply', '[CP-User] Replace', '[CP] Copy dSYMs', '[CP] Copy XCFrameworks'])
    assert.deepEqual(of('HeaderOnly', 'dependencies'), ['HeaderOnly-apart', 'HeaderOnly-HeaderOnly_privacy'])
    assert.deepEqual(of('Core', 'buildPhases').filter((name) => /User|Sources/u.test(name)), ['[CP-User] Replace', '[CP-User] apply', 'PBXSourcesBuildPhase'])
  })
})

describe('generate, of two script phases of one name', () => {
  it('has one phase, where the first is and as the last says, as CocoaPods writes it', async () => {
    const input = await load(join(FIXTURES, 'libraries/project'))
    const { attributes, subspecs: [a, b] } = input.pods.find((pod) => pod.name === 'Overlap').root
    attributes.script_phases = { name: 'x', script: 'echo root', execution_position: 'before_compile', input_files: ['in'], shell_path: '/bin/zsh', show_env_vars_in_log: '0' }
    a.attributes.script_phases = { name: 'y', script: 'echo A', execution_position: 'before_compile' }
    b.attributes.script_phases = { name: 'x', script: 'echo B', output_files: ['out'] }
    const phases = () => treeOf(generate(input).files.get('Pods.xcodeproj/project.pbxproj')).root.targets.find((target) => target.name === 'Overlap').buildPhases
    const names = () => phases().map((phase) => phase.name ?? phase.isa).filter((name) => /User|Sources/u.test(name))
    assert.deepEqual(names(), ['[CP-User] x', '[CP-User] y', 'PBXSourcesBuildPhase'])
    const { name, shellScript, shellPath, inputPaths, outputPaths, showEnvVarsInLog } = phases().find((phase) => phase.name === '[CP-User] x')
    assert.deepEqual({ name, shellScript, shellPath, inputPaths, outputPaths, showEnvVarsInLog }, { name: '[CP-User] x', shellScript: 'echo B', shellPath: '/bin/sh', inputPaths: undefined, outputPaths: ['out'], showEnvVarsInLog: '0' })
    b.attributes.script_phases.execution_position = 'after_compile'
    assert.deepEqual(names(), ['[CP-User] y', 'PBXSourcesBuildPhase', '[CP-User] x'])
  })
})

describe('generate, of a vendored framework with .bcsymbolmap files beside it and no .dSYM', () => {
  it('writes the script that copies them, and no phase that runs it unless the pod has another, as CocoaPods does', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pod-generate-test-'))
    try {
      cpSync(join(FIXTURES, 'libraries/project'), root, { recursive: true })
      rmSync(join(root, 'Pods/Binary/Vend.framework.dSYM'), { recursive: true })
      const input = await load(root)
      const { attributes, subspecs } = input.pods.find((pod) => pod.name === 'Binary').root
      for (const spec of subspecs) delete spec.attributes.vendored_frameworks
      attributes.vendored_frameworks = 'Vend.framework'
      const written = () => {
        const { files } = generate(input)
        const { buildPhases } = treeOf(files.get('Pods.xcodeproj/project.pbxproj')).root.targets.find((target) => target.name === 'Binary')
        return [[...files.keys()].filter((path) => path.includes('/Binary-copy-dsyms')).map((path) => path.split('/').at(-1)), buildPhases.map((phase) => phase.name)]
      }
      assert.deepEqual(written(), [['Binary-copy-dsyms.sh'], []])
      attributes.script_phases = { name: 'Check', script: 'true' }
      assert.deepEqual(written(), [['Binary-copy-dsyms.sh', 'Binary-copy-dsyms-input-files.xcfilelist', 'Binary-copy-dsyms-output-files.xcfilelist'], ['[CP-User] Check', '[CP] Copy dSYMs']])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('generate, of resource bundles', () => {
  const targetsOf = (input) => treeOf(generate(input).files.get('Pods.xcodeproj/project.pbxproj')).root.targets.map((target) => target.name)

  it('refuses a bundle of one name in two specs of a pod, which CocoaPods makes two targets of one id for', async () => {
    // `pod install` 1.16.2 writes the project all the same, with "Generated duplicate UUIDs" and one target lost.
    const input = await load(join(FIXTURES, 'frameworks/project'))
    const gamma = input.pods.find((pod) => pod.name === 'Gamma').root
    for (const spec of gamma.subspecs) spec.attributes.resource_bundles = { Shared: ['LICENSE'] }
    assert.throws(() => generate(input), (error) => error.name === 'PodError' && error.message === 'pods["Gamma"]: the resource bundle "Shared" is of more than one of its specs, Gamma/Core and Gamma/Extra, which CocoaPods writes no sound project for: two targets of one id')
    // In one spec alone it is a target, and one of the same name in another pod is another.
    delete gamma.subspecs[1].attributes.resource_bundles
    input.pods.find((pod) => pod.name === 'Delta').root.attributes.resource_bundles = { Shared: ['include/**/*.h'] }
    assert.deepEqual(targetsOf(input).filter((name) => name.endsWith('-Shared')), ['Delta-Shared', 'Gamma-Shared'])
  })
})

describe('generate, of a podspec\'s xcconfig with a list for a setting', () => {
  it('writes its items with a space between them, and a list two subspecs both give once, as CocoaPods does', async () => {
    // `pod install` 1.16.2 writes these: Ruby joins a list within a list as it does the list.
    const input = await load(join(FIXTURES, 'libraries/project'))
    input.pods.find((pod) => pod.name === 'HeaderOnly').root.attributes.pod_target_xcconfig = { HEADER_SEARCH_PATHS: ['"$(PODS_ROOT)/x"', '"$(PODS_ROOT)/y z"'], OTHER_LDFLAGS: ['-ObjC', '-lz'] }
    for (const spec of input.pods.find((pod) => pod.name === 'Overlap').root.subspecs) spec.attributes.user_target_xcconfig = { OTHER_SWIFT_FLAGS: ['-DA', '-DB'] }
    const { files } = generate(input)
    const lineOf = (path, key) => Buffer.from(files.get(`Target Support Files/${path}`)).toString('utf8').split('\n').find((line) => line.startsWith(`${key} = `))
    assert.ok(lineOf('HeaderOnly/HeaderOnly.debug.xcconfig', 'HEADER_SEARCH_PATHS').endsWith(' "$(PODS_ROOT)/x" "$(PODS_ROOT)/y z"'))
    assert.equal(lineOf('HeaderOnly/HeaderOnly.debug.xcconfig', 'OTHER_LDFLAGS'), 'OTHER_LDFLAGS = $(inherited) -ObjC -l"z"')
    assert.match(lineOf('Pods-App/Pods-App.debug.xcconfig', 'OTHER_SWIFT_FLAGS'), /[^,] -DA -DB$/u)
    assert.equal(lineOf('Pods-App/Pods-App.debug.xcconfig', 'OTHER_SWIFT_FLAGS').split('-DA').length, 2)
  })
})

// What `test` does with a copy of a fixture's project, which it may add files to.
async function inCopy(fixture, test) {
  const root = mkdtempSync(join(tmpdir(), 'pod-generate-test-'))
  try {
    cpSync(join(FIXTURES, fixture, 'project'), root, { recursive: true })
    await test(root, (path, text) => {
      mkdirSync(join(root, path, '..'), { recursive: true })
      writeFileSync(join(root, path), text)
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
const projectOf = (files) => treeOf(files.get('Pods.xcodeproj/project.pbxproj')).root
const targetNamed = (files, name) => projectOf(files).targets.find((target) => target.name === name)
// A setting of a target of the Pods project in each of its configurations.
const settingOf = (files, name, key) => targetNamed(files, name).buildConfigurationList.buildConfigurations.map((configuration) => configuration.buildSettings[key])
const attributesOf = (input, name) => input.pods.find((pod) => pod.name === name).root.attributes

describe('generate, of a framework\'s Info.plist', () => {
  it('gives the target the bundle identifier the podspec\'s info_plist has, as CocoaPods does', async () => {
    // And leaves it to the .xcconfig where a pod_target_xcconfig has it too.
    const input = await load(join(FIXTURES, 'dynamic/project'))
    attributesOf(input, 'Gamma').info_plist = { CFBundleIdentifier: 'com.awesome.project' }
    attributesOf(input, 'Local').info_plist = { CFBundleIdentifier: 'com.awesome.local' }
    attributesOf(input, 'Local').pod_target_xcconfig = { PRODUCT_BUNDLE_IDENTIFIER: 'com.other' }
    const { files } = generate(input)
    assert.deepEqual(settingOf(files, 'Gamma', 'PRODUCT_BUNDLE_IDENTIFIER'), ['com.awesome.project', 'com.awesome.project'])
    assert.deepEqual(settingOf(files, 'Local', 'PRODUCT_BUNDLE_IDENTIFIER'), [undefined, undefined])
  })

  it('leaves a pod the one it names itself by INFOPLIST_FILE, and writes none, as CocoaPods does', async () => {
    const input = await load(join(FIXTURES, 'dynamic/project'))
    attributesOf(input, 'Gamma').pod_target_xcconfig = { INFOPLIST_FILE: '${PODS_TARGET_SRCROOT}/Info.plist' }
    const { files } = generate(input)
    assert.equal(files.has('Target Support Files/Gamma/Gamma-Info.plist'), false)
    assert.deepEqual(settingOf(files, 'Gamma', 'INFOPLIST_FILE'), [undefined, undefined])
    assert.ok(files.get('Target Support Files/Gamma/Gamma.debug.xcconfig').includes('\nINFOPLIST_FILE = ${PODS_TARGET_SRCROOT}/Info.plist\n'))
  })
})

describe('generate, of a pod with both sources and what is built already', () => {
  // The libraries fixture with a source for Binary, which SwiftLib depends on.
  const withShim = async (root, add) => {
    add('Pods/Binary/src/Shim.m', '\n')
    const input = await load(root)
    input.config.pods.Binary = { modularHeaders: true }
    attributesOf(input, 'Binary').subspecs[1].source_files = 'src/*.m'
    return input
  }

  it('copies its .xcframeworks after its headers and before its sources, as CocoaPods does', async () => {
    await inCopy('libraries', async (root, add) => {
      const input = await withShim(root, add)
      const phases = targetNamed(generate(input).files, 'Binary').buildPhases.map((phase) => phase.name ?? phase.isa)
      assert.deepEqual(phases, ['PBXHeadersBuildPhase', '[CP] Copy XCFrameworks', 'PBXSourcesBuildPhase', 'PBXFrameworksBuildPhase', '[CP] Copy dSYMs'])
    })
  })

  it('refuses an .xcframework whose slices are not linked alike, or are dynamic libraries, as CocoaPods does', async () => {
    await inCopy('libraries', async (root, add) => {
      const input = await withShim(root, add)
      const stat = 'Pods/Binary/Stat.xcframework'
      const dylib = readFileSync(join(root, 'Pods/Binary/lib/libDemo.dylib'))
      const refuses = (detail) => assert.throws(() => generate(input), (error) => error.name === 'PodError' && error.message === `pods["Binary"]: "Stat.xcframework" holds ${detail}`)
      const plist = readFileSync(join(root, stat, 'Info.plist'), 'utf8')
      add(`${stat}/Info.plist`, plist.replace('libStat.a', 'libOther.a'))
      add(`${stat}/ios-arm64/libOther.a`, '!<arch>\n')
      refuses('libraries of different names, "libOther.a" and "libStat.a", which are linked by one')
      add(`${stat}/Info.plist`, plist)
      add(`${stat}/ios-arm64/libStat.a`, dylib)
      refuses('both dynamic libraries and static libraries')
      add(`${stat}/ios-arm64_x86_64-simulator/libStat.a`, dylib)
      refuses('dynamic libraries, which are linked only as frameworks')
      // CocoaPods looks at those of a pod it builds alone.
      attributesOf(input, 'Binary').subspecs[1].source_files = []
      assert.ok(generate(input).files.has('Pods.xcodeproj/project.pbxproj'))
    })
  })
})

describe('generate, of a Swift pod\'s resource bundle', () => {
  it('has the pod\'s Swift version where a Core Data model is in it, and no other has', async () => {
    // Xcode generates the model's classes in the bundle's target: `pod install` 1.16.2 sets SWIFT_VERSION on it.
    await inCopy('libraries', async (root, add) => {
      add('local/SwiftLib/Model.xcdatamodeld/Model.xcdatamodel/contents', '<model/>\n')
      const input = await load(root)
      Object.assign(attributesOf(input, 'SwiftLib'), { swift_versions: '4.2', resource_bundles: { Data: ['*.xcdatamodeld'], Plain: ['Sources/**/*'] } })
      const { files } = generate(input)
      assert.deepEqual(settingOf(files, 'SwiftLib-Data', 'SWIFT_VERSION'), ['4.2', '4.2'])
      assert.deepEqual(settingOf(files, 'SwiftLib-Plain', 'SWIFT_VERSION'), [undefined, undefined])
    })
  })
})

describe('generate, of a podspec\'s licence file', () => {
  it('finds it by a path from the pod\'s directory, above it too, as CocoaPods does', async () => {
    // As the pods of a monorepo name it: `pod install` 1.16.2 prints both, and has the first in the pod's group.
    await inCopy('libraries', async (root, add) => {
      add('local/LICENSE', 'The monorepo\'s\n')
      add('local/Overlap/LICENSE', 'Its own\n')
      const input = await load(root)
      attributesOf(input, 'Local').license = { type: 'MIT', file: '../LICENSE' }
      attributesOf(input, 'Overlap').license = { type: 'MIT', file: './LICENSE' }
      const { files } = generate(input)
      const text = Buffer.from(files.get('Target Support Files/Pods-App/Pods-App-acknowledgements.markdown')).toString('utf8')
      assert.ok(text.includes('\n## Local\n\nThe monorepo\'s\n\n'))
      assert.ok(text.includes('\n## Overlap\n\nIts own\n\n'))
      const named = (group, name) => group.children.find((child) => (child.name ?? child.path) === name)
      const developed = ['Development Pods', 'Local', 'Pod'].reduce(named, projectOf(files).mainGroup)
      assert.equal(named(developed, 'LICENSE').path, '../LICENSE')
      // A whole path is not one from the pod's directory, and a directory is no licence.
      attributesOf(input, 'Local').license.file = join(root, 'local/LICENSE')
      attributesOf(input, 'Overlap').license.file = '/LICENSE'
      attributesOf(input, 'Core').license = { type: 'MIT', file: '.' }
      const again = Buffer.from(generate(input).files.get('Target Support Files/Pods-App/Pods-App-acknowledgements.markdown')).toString('utf8')
      assert.deepEqual(['Local', 'Overlap', 'Core'].map((name) => again.includes(`\n## ${name}\n`)), [true, false, false])
    })
  })
})

describe('generate, of a pod that links XCTest', () => {
  it('has the search paths XCTUnwrap is found by where it targets less than iOS 12.2, as CocoaPods gives it', async () => {
    // Apple's way round it, of Xcode 11's release notes. `pod install` 1.16.2 writes these for a static library.
    const input = await load(join(FIXTURES, 'libraries/project'))
    const pathsOf = () => {
      const text = Buffer.from(generate(input).files.get('Target Support Files/Overlap/Overlap.debug.xcconfig')).toString('utf8')
      return text.split('\n').filter((line) => line.includes('$(PLATFORM_DIR)'))
    }
    const imported = 'FRAMEWORK_SEARCH_PATHS = $(inherited) "$(PLATFORM_DIR)/Developer/Library/Frameworks"'
    Object.assign(attributesOf(input, 'Overlap'), { frameworks: 'XCTest', platforms: { ios: '12.1' } })
    assert.deepEqual(pathsOf(), [
      imported,
      'LIBRARY_SEARCH_PATHS = $(inherited) "$(PLATFORM_DIR)/Developer/usr/lib"',
      'SWIFT_INCLUDE_PATHS = $(inherited) "$(PLATFORM_DIR)/Developer/usr/lib"',
      `SYSTEM_${imported}`,
    ])
    attributesOf(input, 'Overlap').platforms = { ios: '12.2' }
    assert.deepEqual(pathsOf(), [imported])
  })
})

describe('generate, of what a pod has of the app\'s targets that take it', () => {
  // The frameworks fixture's project, with Local App's, Beta Ext's and Delta of both, and with these settings.
  const withSettings = async (settings) => {
    const input = await load(join(FIXTURES, 'frameworks/project'))
    input.config.targets = { App: { pods: ['Local', 'Delta'] }, Ext: { pods: ['Beta'] } }
    for (const target of input.user.targets) for (const [key, value] of Object.entries(settings[target.name])) Object.defineProperty(target, key, { value, configurable: true })
    return input
  }

  it('is built for their architectures, as CocoaPods has it', async () => {
    const input = await withSettings({ App: { archs: ['arm64', 'x86_64'] }, Ext: { archs: ['arm64e'] } })
    input.user.objectVersion = '56'
    const archs = () => {
      const { files } = generate(input)
      return ['Local', 'Beta', 'Delta', 'Pods-defaults-App', 'Pods-defaults-Ext'].map((name) => settingOf(files, name, 'ARCHS')[0])
    }
    assert.deepEqual(archs(), [['arm64', 'x86_64'], 'arm64e', ['arm64', 'arm64e', 'x86_64'], ['arm64', 'x86_64'], 'arm64e'])
    // A pod that no target is said to take is for none.
    input.config.targets.Ext.pods = ['Alpha']
    assert.equal(archs()[1], undefined)
    input.config.targets.Ext.pods = ['Beta']
    // In a project of a format before Xcode 9.3's, for 64 bits where they are of iOS 11 on, not where the pod is.
    input.user.objectVersion = '46'
    attributesOf(input, 'Beta').platforms = { ios: '9.0' }
    assert.deepEqual(archs(), Array.from({ length: 5 }, () => '$(ARCHS_STANDARD_64_BIT)'))
  })

  it('is built for distribution where one of them is, as CocoaPods has it', async () => {
    const { files } = generate(await withSettings({ App: {}, Ext: { forDistribution: true } }))
    const configs = ['Local', 'Beta', 'Delta'].map((name) => Buffer.from(files.get(`Target Support Files/${name}/${name}.debug.xcconfig`)).toString('utf8'))
    assert.deepEqual(configs.map((text) => text.includes('\nBUILD_LIBRARY_FOR_DISTRIBUTION = YES\n')), [false, true, true])
  })

  it('is of their Swift version where its podspec names none, and refused where they differ or have none, as CocoaPods has it', async () => {
    const input = await withSettings({ App: { swiftVersion: '5.0' }, Ext: { swiftVersion: '4.2' } })
    for (const key of ['swift_version', 'swift_versions']) delete attributesOf(input, 'Beta')[key]
    assert.equal(settingOf(generate(input).files, 'Beta', 'SWIFT_VERSION')[0], '4.2')
    input.config.targets.App.pods.push('Beta')
    assert.throws(() => generate(input), /^PodError: pods\["Beta"\]: its podspec names no Swift version, and the targets that take it are of more than one: "App" of "5\.0", "Ext" of "4\.2"$/u)
    const set = (name, value) => Object.defineProperty(input.user.targets.find((target) => target.name === name), 'swiftVersion', { value })
    // One that is empty is none to differ from.
    set('Ext', '')
    assert.equal(settingOf(generate(input).files, 'Beta', 'SWIFT_VERSION')[0], '5.0')
    // It is given where the first of them has it, all the same.
    set('App', '')
    set('Ext', '4.2')
    assert.equal(settingOf(generate(input).files, 'Beta', 'SWIFT_VERSION')[0], '')
    // `pod install` 1.16.2 takes one of spaces, as `$(UNSET) ` comes to, for none too.
    for (const none of ['', ' ', undefined]) {
      set('Ext', none)
      assert.throws(() => generate(input), /^PodError: pods\["Beta"\]: its podspec names no Swift version, and no target that takes it sets SWIFT_VERSION: "App", "Ext"$/u)
    }
    // One without Swift needs none, nor does one that no target is said to take.
    input.config.targets.App.pods.pop()
    input.config.targets.Ext.pods = ['Alpha']
    assert.equal(settingOf(generate(input).files, 'Beta', 'SWIFT_VERSION')[0], undefined)
  })
})

describe('generate, of an app whose configurations are named otherwise', () => {
  it('has a Debug and a Release beside the app\'s, based on no .xcconfig, as CocoaPods writes them', async () => {
    const input = await load(join(FIXTURES, 'frameworks/project'))
    for (const target of input.user.targets) target.configurations = ['Dev', 'Prod']
    attributesOf(input, 'Local').pod_target_xcconfig = { PRODUCT_NAME: 'Other' }
    const { files } = generate(input)
    const { targets, buildConfigurationList } = projectOf(files)
    for (const { buildConfigurations } of [buildConfigurationList, ...targets.map((target) => target.buildConfigurationList)]) assert.deepEqual(buildConfigurations.map(({ name }) => name), ['Debug', 'Dev', 'Prod', 'Release'])
    const basesOf = (name) => targetNamed(files, name).buildConfigurationList.buildConfigurations.map((one) => one.baseConfigurationReference?.path)
    assert.deepEqual(basesOf('Local'), [undefined, 'Local.release.xcconfig', 'Local.release.xcconfig', undefined])
    assert.deepEqual(basesOf('Pods-defaults-App'), [undefined, 'Pods-defaults-App.dev.xcconfig', 'Pods-defaults-App.prod.xcconfig', undefined])
    assert.ok(!files.has('Target Support Files/Local/Local.debug.xcconfig'))
    // What a pod_target_xcconfig sets is left to the .xcconfig by those that have one.
    assert.deepEqual(settingOf(files, 'Local', 'PRODUCT_NAME'), ['Local', undefined, undefined, 'Local'])
    // A resource bundle's, of those the app has alone, are by their type.
    assert.deepEqual(settingOf(files, 'Alpha-Alpha_privacy', 'VALIDATE_PRODUCT'), [undefined, 'YES', 'YES', undefined])
  })
})

describe('generate, of an indented text in a podspec', () => {
  it('takes the indentation of a heredoc off a license and the contents of a prefix header, as CocoaPods does', async () => {
    // `:text => <<-LICENSE` keeps its indentation in the podspec's JSON. An ideographic space is none of it.
    const input = await load(join(FIXTURES, 'libraries/project'))
    Object.assign(input.pods.find((pod) => pod.name === 'Core').root.attributes, { license: { type: 'MIT', text: '    \u3000Copyright\n\n      Granted\n' }, prefix_header_contents: ['  #import <A/A.h>', '  #import <B/B.h>'] })
    const { files } = generate(input)
    const textOf = (path) => Buffer.from(files.get(`Target Support Files/${path}`)).toString('utf8')
    assert.ok(textOf('Pods-App/Pods-App-acknowledgements.markdown').includes('\n## Core\n\n\u3000Copyright\n\n  Granted\n\n'))
    assert.ok(textOf('Pods-App/Pods-App-acknowledgements.plist').includes('<string>\u3000Copyright\n\n  Granted\n</string>'))
    assert.ok(textOf('Core/Core-prefix.pch').endsWith('\n#import <A/A.h>\n#import <B/B.h>\n'))
  })
})
