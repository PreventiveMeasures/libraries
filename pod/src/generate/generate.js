// What `pod install` generates in Pods/ beside the pods, all worked out before anything is written.

import { existsSync } from 'node:fs'
import { basename, join, posix } from 'node:path'

import { PodError, quote } from '../error.js'
import { compareVersions } from '../order.js'
import { headersOf } from './headers.js'
import { writeProject } from './pbxproj.js'
import { addAggregateTarget, wireDependencies } from './project-aggregate.js'
import { addPodFiles, addPodTarget } from './project-pods.js'
import { addSystemFramework, configurationsOf, newGroup, newProject, normalizeSettings, pathFrom, sortProject } from './project.js'
import { aggregateConfig } from './settings-aggregate.js'
import { podSettings } from './settings-pod.js'
import { analyze } from './targets.js'
import { configText } from './xcconfig.js'

// For load.js, which imports a stage by its entry alone.
export { readSpec } from './spec.js'
export { readUserProject } from './user-project.js'

function moduleMapLink(target) {
  if (target.framework) return `Target Support Files/${target.label}/${target.label}.modulemap`
  const store = target.customModuleMap === undefined ? 'Public' : 'Private'
  return `Headers/${store}/${target.moduleName}/${target.label}.modulemap`
}

// PodTargetInstaller#install!: a module map is written for a built target that defines a module unless a spec
// says none is, itself and not by its parent, and an umbrella header with it unless the module map is the pod's own.
function prepare(target) {
  target.headerLinks = headersOf(target)
  target.customModuleMap = target.accessors.map((accessor) => accessor.moduleMap).find((path) => path !== undefined)
  target.moduleMapLink = moduleMapLink(target)
  target.writesModuleMap = target.shouldBuild && target.definesModule && target.consumers.every((consumer) => consumer.spec.attributes.module_map !== false)
  target.settings = podSettings(target)
}

// PodsProjectGenerator#install_pod_targets: the umbrella headers linked beside `target`'s module map, which excludes
// them: libraries of one module name have theirs in one directory.
function otherUmbrellas(target, podTargets) {
  const dir = posix.dirname(target.moduleMapLink)
  return podTargets.filter((other) => other !== target && other.shouldBuild && other.definesModule && posix.dirname(other.moduleMapLink) === dir).map((other) => `${other.label}-umbrella.h`)
}

function podfileRef(project, dir) {
  if (!existsSync(join(dir, 'Podfile'))) return
  project.mainGroup.children.push({ isa: 'PBXFileReference', explicitFileType: 'text.script.ruby', includeInIndex: '1', indentWidth: '2', lastKnownFileType: 'text', name: 'Podfile', path: pathFrom(project.dir, join(dir, 'Podfile')), sourceTree: 'SOURCE_ROOT', tabWidth: '2', xcLanguageSpecificationIdentifier: 'xcode.lang.ruby' })
}

// As `[path, target]`. Where several headers come to one path, the last is linked, as CocoaPods' `ln -sf` of each
// in turn leaves it.
function headerLinks(targets, sandbox) {
  const links = new Map()
  for (const target of targets) {
    for (const [store, mappings] of [['Private', target.headerLinks.private], ['Public', target.headerLinks.public]]) {
      for (const [dir, headers] of mappings) for (const header of headers) links.set(posix.join('Headers', store, dir, posix.basename(header)), pathFrom(join(sandbox, 'Headers', store, dir), join(target.dir, header)))
    }
    if (target.writesModuleMap && !target.framework) {
      const dir = posix.dirname(target.moduleMapLink)
      for (const name of [`${target.label}.modulemap`, ...(target.customModuleMap === undefined ? [`${target.label}-umbrella.h`] : [])]) links.set(posix.join(dir, name), pathFrom(join(sandbox, dir), join(sandbox, 'Target Support Files', target.label, name)))
    }
  }
  return [...links]
}

// TargetValidator#verify_no_static_framework_transitive_dependencies: nothing under a pod built as a dynamic
// framework may be linked statically, neither vendored binaries nor pods built static.
function checkStaticDependencies(aggregates) {
  for (const aggregate of aggregates) {
    const dynamic = aggregate.podTargets.filter((target) => target.builtDynamic)
    const under = new Set(dynamic.flatMap((target) => target.dependencies))
    const binaries = aggregate.podTargets.filter((target) => !target.shouldBuild && under.has(target)).flatMap(({ settings }) => [
      ...settings.vendored.staticFrameworks, ...settings.vendored.staticLibraries, ...settings.xcframeworks.filter((one) => !one.dynamic).map((one) => one.name),
    ])
    const built = [...new Set(dynamic.flatMap((target) => target.recursiveDependencies))].filter((target) => target.static).map((target) => target.name)
    const found = binaries.length > 0 ? binaries : built
    if (found.length > 0) throw new PodError(`has transitive dependencies that include statically linked binaries: ${found.join(', ')}`, aggregate.where)
  }
}

// TargetValidator#verify_no_duplicate_framework_and_library_names: no two of an app target's frameworks, or of its
// libraries, are of one name, case aside, as one would be built or copied over the other.
function checkNames(aggregates) {
  for (const { podTargets, where } of aggregates) {
    const vendored = (key) => [...new Set(podTargets.flatMap((target) => target.accessors.flatMap((accessor) => accessor[key].map((path) => join(target.dir, path)))))].map((path) => basename(path))
    const built = (framework, key) => podTargets.filter((target) => target.shouldBuild && target.framework === framework).map((target) => target[key])
    const names = { frameworks: [...vendored('vendoredFrameworks'), ...new Set(built(true, 'moduleName'))], libraries: [...vendored('vendoredLibraries'), ...built(false, 'productName')] }
    for (const [kind, all] of Object.entries(names)) {
      const twice = [...Map.groupBy(all, (name) => name.toLowerCase()).values()].find((found) => found.length > 1)
      if (twice !== undefined) throw new PodError(`its pods have ${kind} of one name, case aside: ${twice.map(quote).join(' and ')}`, where)
    }
  }
}

// TargetValidator#verify_swift_pods_have_module_dependencies: Swift imports a library by its module map alone.
function checkModules(podTargets) {
  for (const target of podTargets.filter((one) => one.usesSwift && one.shouldBuild)) {
    const found = target.dependencies.filter((other) => other.shouldBuild && !other.definesModule).map((other) => quote(other.name))
    if (found.length > 0) throw new PodError(`it is in Swift and depends on ${found.join(', ')}, built as a static library with no module map to import it by: \`modularHeaders\` of pod.config.json gives it one`, target.where)
  }
}

// PodTargetInstaller#validate_xcframeworks, of a pod that has sources too: the slices of each are linked alike.
function checkXcframeworks(podTargets) {
  for (const target of podTargets.filter((one) => one.shouldBuild)) {
    for (const { dir, slices } of target.settings.xcframeworks) {
      const kinds = [...new Set(slices.map((slice) => `${slice.dynamic ? 'dynamic' : 'static'} ${slice.framework ? 'frameworks' : 'libraries'}`))]
      const names = [...new Set(slices.map((slice) => quote(basename(slice.binary))))]
      if (kinds.length > 1) throw new PodError(`${quote(basename(dir))} holds both ${kinds.join(' and ')}`, target.where)
      if (kinds[0] === 'dynamic libraries') throw new PodError(`${quote(basename(dir))} holds dynamic libraries, which are linked only as frameworks`, target.where)
      if (names.length > 1) throw new PodError(`${quote(basename(dir))} holds libraries of different names, ${names.join(' and ')}, which are linked by one`, target.where)
    }
  }
}

// TargetIntegrator's EMBED_FRAMEWORK_TARGET_TYPES, by user-project.js's names where it has them.
const EMBEDS = new Set(['application', 'unit_test_bundle', 'ui_test_bundle', 'watch2_extension', 'com.apple.product-type.application.on-demand-install-capable', 'com.apple.product-type.application.messages'])

// The app's project is not changed, so its phases must already be as CocoaPods would integrate them: none runs a
// resources or frameworks script that is not written, and each written one runs where CocoaPods adds its phase.
function checkIntegration(aggregates, files) {
  for (const { label, userTarget, where } of aggregates) {
    const again = 'the project is integrated for other pods than the lockfile has, and has to be integrated again'
    const phased = { resources: userTarget.productType !== 'static_library', frameworks: EMBEDS.has(userTarget.productType) }
    for (const [kind, what] of [['resources', 'resources to copy'], ['frameworks', 'frameworks to embed']]) {
      const path = `${label}/${label}-${kind}.sh`
      const [written, run] = [files.has(`Target Support Files/${path}`), userTarget.scripts.includes(path)]
      if (run && !written) throw new PodError(`a phase of it in the app's project runs ${label}-${kind}.sh, which its pods have no more use for and is not written: ${again}, or the phase taken out of it`, where)
      if (written && !run && phased[kind]) throw new PodError(`its pods have ${what}, and no phase of it in the app's project runs ${label}-${kind}.sh, which does it: ${again}`, where)
    }
  }
}

// `input` is load.js's. Returns the files by their paths from Pods/, and the links as headerLinks'.
export function generate(input) {
  const { dir, sandbox, config, user } = input
  const { podTargets, aggregates, configurations } = analyze(input.pods, user, config)
  for (const target of podTargets) prepare(target)
  for (const target of podTargets) target.otherUmbrellas = otherUmbrellas(target, podTargets)
  checkNames(aggregates)
  checkStaticDependencies(aggregates)
  checkModules(podTargets)
  checkXcframeworks(podTargets)
  for (const target of podTargets) target.configText = configText(target.settings.config)
  const lowest = aggregates.map((aggregate) => aggregate.platform.target).reduce((least, target) => (compareVersions(target, least) < 0 ? target : least))
  if (lowest === undefined) throw new PodError('no deployment target is given, by `platform` or by the app\'s targets', 'pod.config.json')
  const project = newProject(sandbox, configurations, user.objectVersion, lowest)
  project.supportFiles = newGroup(project.mainGroup, 'Targets Support Files')
  project.pods = newGroup(project.mainGroup, 'Pods')
  project.developmentPods = newGroup(project.mainGroup, 'Development Pods')
  podfileRef(project, dir)
  const files = new Map()
  const write = (target, name, text) => files.set(`Target Support Files/${target.label}/${name}`, text)
  for (const target of podTargets) addPodFiles(project, target)
  for (const target of podTargets) addPodTarget(project, target, write)
  // PodsProjectGenerator#add_system_framework_dependencies: a dynamic framework links its podspec's system
  // frameworks itself; a static one leaves them to the app.
  for (const target of podTargets.filter((one) => one.builtDynamic)) {
    for (const name of target.consumers.flatMap((consumer) => consumer.frameworks)) addSystemFramework(project, target.native, name)
  }
  for (const aggregate of aggregates) {
    aggregate.configText = configText(aggregateConfig(aggregate, { podfileDir: pathFrom(user.dir, dir), podsDir: pathFrom(user.dir, sandbox), pods: podTargets }))
    addAggregateTarget(project, aggregate, write)
  }
  checkIntegration(aggregates, files)
  wireDependencies(project, podTargets, aggregates)
  // What a post_install hook set, on every target and on a pod's own.
  for (const target of project.targets) {
    for (const configuration of configurationsOf(target)) Object.assign(configuration.buildSettings, config.buildSettings, config.pods[target.name]?.buildSettings)
  }
  // CocoaPods removes its own groups where empty; Xcodeproj's Frameworks group stays.
  project.frameworks ??= newGroup(project.mainGroup, 'Frameworks')
  const own = new Set([project.supportFiles, project.pods, project.developmentPods])
  project.mainGroup.children = project.mainGroup.children.filter((child) => !own.has(child) || child.children.length > 0)
  sortProject(project)
  normalizeSettings(project)
  files.set('Pods.xcodeproj/project.pbxproj', writeProject(project))
  for (const pod of input.pods) if (pod.external) files.set(`Local Podspecs/${pod.name}.podspec.json`, pod.bytes)
  files.set('Manifest.lock', input.lockText)
  return { files, links: headerLinks(podTargets, sandbox), podTargets, aggregates }
}
