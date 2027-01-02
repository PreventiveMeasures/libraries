import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'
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

const dirs = []
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

// A fixture's project with these files added, each by its path, and with what `said` has of each pod in its podspec.
async function loadWith(fixture, added, said = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pod-generate-test-'))
  dirs.push(dir)
  cpSync(join(FIXTURES, fixture, 'project'), dir, { recursive: true })
  for (const [path, bytes] of Object.entries(added)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), bytes)
  }
  const input = await load(dir)
  for (const pod of input.pods) Object.assign(pod.root.attributes, said[pod.name])
  return input
}
const setUser = (input, name, own) => {
  input.user.targets = input.user.targets.map((target) => (target.name === name ? { ...target, ...own } : target))
}
const supportOf = (files, path) => Buffer.from(files.get(`Target Support Files/${path}`)).toString('utf8')
const linesOf = (files, label, pattern) => supportOf(files, `${label}/${label}.debug.xcconfig`).split('\n').filter((line) => pattern.test(line))
const targetOf = (files, name) => treeOf(files.get('Pods.xcodeproj/project.pbxproj')).root.targets.find((target) => target.name === name)
const phasesOf = (files, name) => targetOf(files, name).buildPhases.map((phase) => phase.name ?? phase.isa)
const settingOf = (files, name, key) => targetOf(files, name).buildConfigurationList.buildConfigurations.map((configuration) => configuration.buildSettings[key])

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

  it('excludes the umbrella header of another library of the module\'s name', async () => {
    const input = await loadWith('libraries', {}, { Remote: { header_dir: 'core' } })
    input.config.pods.Remote = { modularHeaders: true }
    assert.ok(supportOf(generate(input).files, 'Remote/Remote.modulemap').includes('\n  umbrella header "Remote-umbrella.h"\n  exclude header "Core-umbrella.h"\n\n'))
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

  it('refuses a target that pod.config.json gives pods and the project has none for', async () => {
    const input = await loadWith('libraries', {})
    setUser(input, 'Ext', { label: undefined })
    assert.throws(() => generate(input), /^PodError: pod\.config\.json: targets\["Ext"\]: takes no pods in the app's project/u)
    input.config.targets.Ext = { pods: [] }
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
    // And a framework's, where they are static libraries.
    input.user.targets.find((target) => target.name === 'Ext').productType = 'framework'
    assert.deepEqual(podsOf(generate(input).aggregates).App, ['Binary', 'Core', 'HeaderOnly', 'Mapped'])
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

// Binary with a source to compile, so that no Swift pod may depend on it.
const SHIM = { Binary: { source_files: 'Shim.m' }, SwiftLib: { dependencies: {} } }

describe('generate, of what a podspec says', () => {
  const VEND = readFileSync(join(FIXTURES, 'libraries/project/Pods/Binary/Vend.framework/Vend'))
  const XCTEST = '"$(PLATFORM_DIR)/Developer/Library/Frameworks"'
  // Each with what is read of Pods/ as `pod install` 1.16.2 writes it.
  for (const [what, fixture, added, said, read, expected] of [
    ['has the items of a list apart, the lists of two pods once, and no value where a setting is nil', 'libraries', {},
      { Core: { pod_target_xcconfig: { OTHER_LDFLAGS: ['-lc++', '-lz'] }, user_target_xcconfig: { WARNING_CFLAGS: ['-Wa', '-Wb'], CORE_HOME: null } }, Mapped: { user_target_xcconfig: { WARNING_CFLAGS: ['-Wa', '-Wb'] } } },
      (files) => [...linesOf(files, 'Core', /^OTHER_LDFLAGS/u), ...linesOf(files, 'Pods-App', /^(?:CORE_HOME|WARNING_CFLAGS)/u)],
      ['OTHER_LDFLAGS = $(inherited) -l"c++" -l"z"', 'CORE_HOME =', 'WARNING_CFLAGS = -Wa -Wb']],
    ['gives a framework the bundle identifier of its info_plist', 'dynamic', {}, { Gamma: { info_plist: { CFBundleIdentifier: 'com.acme.gamma' } } },
      (files) => settingOf(files, 'Gamma', 'PRODUCT_BUNDLE_IDENTIFIER'), ['com.acme.gamma', 'com.acme.gamma']],
    ['writes no Info.plist for a framework that names its own', 'dynamic', {}, { Gamma: { pod_target_xcconfig: { INFOPLIST_FILE: 'Own.plist' } } },
      (files) => [files.has('Target Support Files/Gamma/Gamma-Info.plist'), ...settingOf(files, 'Gamma', 'INFOPLIST_FILE')], [false, undefined, undefined]],
    ['has the paths XCTUnwrap is found by for a pod that links XCTest below iOS 12.2', 'libraries', {},
      { Overlap: { frameworks: 'XCTest', platforms: { ios: '12.1' } }, Local: { frameworks: 'XCTest', platforms: { ios: '12.2' } } },
      (files) => ['Overlap', 'Local'].map((name) => linesOf(files, name, /PLATFORM_DIR/u)),
      [[`FRAMEWORK_SEARCH_PATHS = $(inherited) ${XCTEST}`, 'LIBRARY_SEARCH_PATHS = $(inherited) "$(PLATFORM_DIR)/Developer/usr/lib"', 'SWIFT_INCLUDE_PATHS = $(inherited) "$(PLATFORM_DIR)/Developer/usr/lib"', `SYSTEM_FRAMEWORK_SEARCH_PATHS = $(inherited) ${XCTEST}`], [`FRAMEWORK_SEARCH_PATHS = $(inherited) ${XCTEST}`]]],
    ['takes the indentation of a heredoc off a licence and a prefix header', 'libraries', {}, { Core: { license: { type: 'MIT', text: '    \u3000One\n\n      two\n' }, prefix_header_contents: ['  #import <A.h>', '  #import <B.h>'] } },
      (files) => [supportOf(files, 'Pods-App/Pods-App-acknowledgements.markdown').includes('\n## Core\n\n\u3000One\n\n  two\n'), supportOf(files, 'Core/Core-prefix.pch').endsWith('\n#import <A.h>\n#import <B.h>\n')], [true, true]],
    ['finds a licence file by its path from the pod, and takes no directory for one', 'libraries', { 'local/LICENSE': 'All\n', 'local/Overlap/LICENSE': 'Own\n' },
      { Core: { license: { type: 'MIT', file: '.' } }, Local: { license: { type: 'MIT', file: '../LICENSE' } }, Overlap: { license: { type: 'MIT', file: './LICENSE' } } },
      (files) => supportOf(files, 'Pods-App/Pods-App-acknowledgements.markdown').match(/^## (?:Core|Local|Overlap)\n\n.*/gmu), ['## Local\n\nAll', '## Overlap\n\nOwn']],
    ['has one phase for the script phases of one name, as the last says and where the first is', 'libraries', {},
      { Overlap: { script_phases: [{ name: 'x', script: '1', shell_path: '/bin/zsh', execution_position: 'before_compile', input_files: ['in'] }, { name: 'y', script: '2', execution_position: 'before_compile' }, { name: 'x', script: '3' }] } },
      (files) => targetOf(files, 'Overlap').buildPhases.filter((phase) => /User|Sources/u.test(phase.name ?? phase.isa)).map((phase) => [phase.name, phase.shellScript, phase.shellPath, phase.inputPaths]),
      [['[CP-User] x', '3', '/bin/sh', undefined], ['[CP-User] y', '2', '/bin/sh', undefined], [undefined, undefined, undefined, undefined]]],
    ['has the phases and the dependencies of a pod with nothing to build by name', 'libraries', {},
      { Binary: { script_phases: ['b', 'A'].map((name) => ({ name, script: name })) }, HeaderOnly: { resource_bundles: { HeaderOnly_privacy: ['include/*.h'], apart: ['include/*.h'] } } },
      (files) => [phasesOf(files, 'Binary'), targetOf(files, 'HeaderOnly').dependencies.map(({ name }) => name)],
      [['[CP-User] A', '[CP-User] b', '[CP] Copy dSYMs', '[CP] Copy XCFrameworks'], ['HeaderOnly-apart', 'HeaderOnly-HeaderOnly_privacy']]],
    ['copies the .xcframeworks of a pod with sources before it compiles them', 'libraries', { 'Pods/Binary/Shim.m': '' }, SHIM,
      (files) => phasesOf(files, 'Binary').slice(0, 3), ['PBXHeadersBuildPhase', '[CP] Copy XCFrameworks', 'PBXSourcesBuildPhase']],
    ['has no phase for .bcsymbolmap files alone, but the script', 'libraries', { 'local/HeaderOnly/Only.framework/Only': VEND, 'local/HeaderOnly/Only.bcsymbolmap': '' }, { HeaderOnly: { vendored_frameworks: 'Only.framework' } },
      (files) => [files.has('Target Support Files/HeaderOnly/HeaderOnly-copy-dsyms.sh'), phasesOf(files, 'HeaderOnly')], [true, []]],
    ['gives a resource bundle of a Core Data model the Swift version of its pod', 'libraries', { 'local/SwiftLib/Model.xcdatamodeld/Model.xcdatamodel/contents': '<model/>\n' },
      { SwiftLib: { swift_versions: '4.2', resource_bundles: { Data: ['*.xcdatamodeld'], Plain: ['Sources/**/*'] } } },
      (files) => ['SwiftLib-Data', 'SwiftLib-Plain'].map((name) => settingOf(files, name, 'SWIFT_VERSION')[0]), ['4.2', undefined]],
  ]) {
    it(what, async () => {
      assert.deepEqual(read(generate(await loadWith(fixture, added, said)).files), expected)
    })
  }

  it('writes a module map unless a spec it installs says no, and a prefix header unless the root does', async () => {
    const input = await loadWith('frameworks', {}, { Gamma: { module_map: false, ios: { prefix_header_file: false } } })
    const gamma = input.pods.find((pod) => pod.name === 'Gamma')
    gamma.specs = ['Gamma/Core', 'Gamma/Extra']
    gamma.root.subspecs[0].attributes.prefix_header_file = false
    const written = () => ['Gamma.modulemap', 'Gamma-prefix.pch'].filter((name) => generate(input).files.has(`Target Support Files/Gamma/${name}`))
    assert.deepEqual(written(), ['Gamma.modulemap', 'Gamma-prefix.pch'])
    gamma.root.subspecs[0].attributes.module_map = false
    gamma.root.attributes.prefix_header_file = false
    assert.deepEqual(written(), [])
  })
})

describe('generate, of pods that cannot be built together', () => {
  it('refuses a Swift pod on a static library with no module map', async () => {
    const input = await loadWith('libraries', {})
    input.config.pods.Core = { modularHeaders: false }
    assert.throws(() => generate(input), /^PodError: pods\["SwiftLib"\]: it is in Swift and depends on "Core", built as a static library with no module map/u)
  })

  it('refuses two frameworks, or two libraries, of one name but for its case', async () => {
    const frameworks = await loadWith('dynamic', {}, { Local: { module_name: 'gamma' } })
    assert.throws(() => generate(frameworks), /^PodError: targets\["App"\]: its pods have frameworks of one name, case aside: "Gamma" and "gamma"$/u)
    const libraries = await loadWith('libraries', {}, { Binary: { vendored_libraries: 'Stat.xcframework/ios-*/libStat.a' } })
    assert.throws(() => generate(libraries), /^PodError: targets\["App"\]: its pods have libraries of one name, case aside: "libStat\.a" and "libStat\.a"$/u)
  })

  it('refuses an .xcframework whose slices are not linked alike, or are dynamic libraries', async () => {
    const at = 'Pods/Binary/Stat.xcframework'
    const plist = readFileSync(join(FIXTURES, 'libraries/project', at, 'Info.plist'), 'utf8')
    const dylib = readFileSync(join(FIXTURES, 'libraries/project/Pods/Binary/lib/libDemo.dylib'))
    for (const [added, holds] of [
      [{ [`${at}/Info.plist`]: plist.replace('libStat.a', 'libOther.a'), [`${at}/ios-arm64/libOther.a`]: '!<arch>\n' }, 'libraries of different names, "libOther.a" and "libStat.a"'],
      [{ [`${at}/ios-arm64/libStat.a`]: dylib }, 'both dynamic libraries and static libraries'],
      [{ [`${at}/ios-arm64/libStat.a`]: dylib, [`${at}/ios-arm64_x86_64-simulator/libStat.a`]: dylib }, 'dynamic libraries, which are linked only as frameworks'],
    ]) {
      const input = await loadWith('libraries', { 'Pods/Binary/Shim.m': '', ...added }, SHIM)
      assert.throws(() => generate(input), (error) => error.name === 'PodError' && error.message.startsWith(`pods["Binary"]: "Stat.xcframework" holds ${holds}`))
    }
  })
})

describe('generate, of what a pod has of the app targets that take it', () => {
  // Local is App's, Beta Ext's and Delta of both.
  const withUsers = async (app, ext, config = {}) => {
    const input = await loadWith('frameworks', {}, { Beta: { swift_version: undefined, swift_versions: undefined, platforms: { ios: '9.0' } } })
    input.config.targets = { App: { pods: ['Local', 'Delta'] }, Ext: { pods: ['Beta'] }, ...config }
    setUser(input, 'App', app)
    setUser(input, 'Ext', ext)
    return input
  }

  it('is built for their architectures, and in an old project for 64 bits where they are of iOS 11 on', async () => {
    const input = await withUsers({ archs: ['arm64', 'x86_64'] }, { archs: ['arm64e'] })
    const archs = (objectVersion) => {
      input.user.objectVersion = objectVersion
      const { files } = generate(input)
      return ['Local', 'Beta', 'Delta', 'Pods-defaults-App', 'Pods-defaults-Ext'].map((name) => settingOf(files, name, 'ARCHS')[0])
    }
    assert.deepEqual(archs('56'), [['arm64', 'x86_64'], 'arm64e', ['arm64', 'arm64e', 'x86_64'], ['arm64', 'x86_64'], 'arm64e'])
    assert.deepEqual(archs('46'), Array.from({ length: 5 }, () => '$(ARCHS_STANDARD_64_BIT)'))
  })

  it('is built for distribution where one of them is', async () => {
    const { files } = generate(await withUsers({}, { forDistribution: true }))
    assert.deepEqual(['Local', 'Beta', 'Delta'].map((name) => linesOf(files, name, /^BUILD_LIBRARY_FOR_DISTRIBUTION = YES$/u).length), [0, 1, 1])
  })

  it('is of their Swift version where its podspec names none, and refused where they have none or more than one', async () => {
    const both = { App: { pods: ['Local', 'Delta', 'Beta'] } }
    const versionOf = async (...given) => settingOf(generate(await withUsers(...given)).files, 'Beta', 'SWIFT_VERSION')[0]
    assert.equal(await versionOf({ swiftVersion: '5.0' }, { swiftVersion: '4.2' }), '4.2')
    assert.equal(await versionOf({ swiftVersion: '5.0' }, { swiftVersion: ' ' }, both), '5.0')
    // With no target said to take it, it is refused for none.
    assert.equal(await versionOf({}, {}, { Ext: { pods: ['Alpha'] } }), undefined)
    for (const [app, ext, is] of [['5.0', '4.2', '"5.0" for "App", "4.2" for "Ext"'], [undefined, ' ', '"" for "App", " " for "Ext"']]) {
      await assert.rejects(versionOf({ swiftVersion: app }, { swiftVersion: ext }, both), (error) => error.name === 'PodError' && error.message.endsWith(`SWIFT_VERSION is ${is}`))
    }
  })
})

describe('generate, by what an app target is', () => {
  it('has the frameworks XCTest is among in the runpaths of a test bundle whose pods have Swift', async () => {
    const input = await loadWith('dynamic', {})
    setUser(input, 'Ext', { productType: 'unit_test_bundle', scripts: ['Pods-defaults-Ext/Pods-defaults-Ext-frameworks.sh'] })
    const { files } = generate(input)
    const paths = "'@executable_path/Frameworks' '@loader_path/Frameworks'"
    assert.deepEqual(['App', 'Ext'].map((name) => linesOf(files, `Pods-defaults-${name}`, /^LD_RUNPATH/u)[0]), [`LD_RUNPATH_SEARCH_PATHS = $(inherited) /usr/lib/swift ${paths}`, `LD_RUNPATH_SEARCH_PATHS = $(inherited) /usr/lib/swift "$(PLATFORM_DIR)/Developer/Library/Frameworks" ${paths}`])
  })

  it('has an app without a SWIFT_VERSION embed the libraries of Swift as one below 2.3', async () => {
    const input = await loadWith('frameworks', {})
    const embeds = (swiftVersion) => {
      setUser(input, 'App', { swiftVersion })
      return linesOf(generate(input).files, 'Pods-defaults-App', /SWIFT.* = YES$/u)
    }
    assert.deepEqual(['2.3', undefined].map(embeds), [['ALWAYS_EMBED_SWIFT_STANDARD_LIBRARIES = YES'], ['EMBEDDED_CONTENT_CONTAINS_SWIFT = YES']])
  })

  it('has a Debug and a Release beside the app\'s configurations, based on no .xcconfig', async () => {
    const input = await loadWith('frameworks', {}, { Local: { pod_target_xcconfig: { PRODUCT_NAME: 'Other' } } })
    for (const name of ['App', 'Ext']) setUser(input, name, { configurations: ['Dev', 'Prod'] })
    const { files } = generate(input)
    const basesOf = (name) => targetOf(files, name).buildConfigurationList.buildConfigurations.map((one) => [one.name, one.baseConfigurationReference?.path])
    assert.deepEqual(basesOf('Local'), [['Debug', undefined], ['Dev', 'Local.release.xcconfig'], ['Prod', 'Local.release.xcconfig'], ['Release', undefined]])
    assert.deepEqual(basesOf('Pods-defaults-App').map(([, path]) => path), [undefined, 'Pods-defaults-App.dev.xcconfig', 'Pods-defaults-App.prod.xcconfig', undefined])
    assert.deepEqual(settingOf(files, 'Local', 'PRODUCT_NAME'), ['Local', undefined, undefined, 'Local'])
    assert.deepEqual(['VALIDATE_PRODUCT', 'CLANG_ENABLE_OBJC_WEAK'].map((key) => settingOf(files, 'Alpha-Alpha_privacy', key)), [[undefined, 'YES', 'YES', undefined], [undefined, 'NO', 'NO', undefined]])
  })
})
