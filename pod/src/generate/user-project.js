// The app's Xcode project as `pod install` integrated it: which targets take pods, by the Pods-<name> xcconfig
// their configurations are based on or that theirs includes, and what CocoaPods' analyzer reads of each.

import { join } from 'node:path'

import { PodError, quote } from '../error.js'
import { byBytes } from '../order.js'
import { parseAscii } from './plist.js'
import { readXcconfig, resolveSetting, writtenSetting } from './user-settings.js'

const PRODUCT_TYPES = {
  'com.apple.product-type.application': 'application',
  'com.apple.product-type.app-extension': 'app_extension',
  'com.apple.product-type.app-extension.messages': 'messages_extension',
  'com.apple.product-type.framework': 'framework',
  'com.apple.product-type.library.static': 'static_library',
  'com.apple.product-type.library.dynamic': 'dynamic_library',
  'com.apple.product-type.bundle': 'bundle',
  'com.apple.product-type.bundle.unit-test': 'unit_test_bundle',
  'com.apple.product-type.bundle.ui-testing': 'ui_test_bundle',
  'com.apple.product-type.watchkit-extension': 'watch_extension',
  'com.apple.product-type.watchkit2-extension': 'watch2_extension',
  'com.apple.product-type.tv-app-extension': 'tv_extension',
  'com.apple.product-type.xpc-service': 'xpc_service',
}

// Where a file reference is, by GroupableHelper.real_path: nowhere, where that is by a variable of Xcode's. `parents`
// are the groups by the ids of what they hold.
function realPath(objects, parents, project, id, dir) {
  const { sourceTree, path = '' } = objects[id]
  if (sourceTree === '<absolute>') return path
  if (sourceTree === 'SOURCE_ROOT') return join(dir, path)
  if (sourceTree !== '<group>') return join(`\${${sourceTree}}`, path)
  const group = parents.get(id)
  return join(group === undefined ? join(dir, project.projectDirPath ?? '') : realPath(objects, parents, project, group, dir), path)
}

// The one value a setting has in all of a target's configurations.
function common(values, key, where) {
  const unique = [...new Map(values.map((value) => [JSON.stringify(value), value])).values()]
  if (unique.length > 1) throw new PodError(`its configurations have ${key} as ${unique.map((value) => (value === undefined ? 'not set' : quote(String(value)))).join(' and ')}, of which CocoaPods takes one`, where)
  return unique[0]
}

// What each of a target's configurations is made of: the settings that apply, as resolveSetting takes them, and the
// labels of the Pods targets its .xcconfig is of. TargetDefinition#label ends with the target's name, so that one an
// .xcconfig of the app's own includes is not this target's where it is another's, as the app's that an extension
// which is not in the Podfile takes its search paths from.
function configurationsOf(objects, project, target, dir) {
  const parents = new Map(Object.entries(objects).flatMap(([id, one]) => (one.children ?? []).map((child) => [child, id])))
  const baseOf = (one) => {
    const id = one?.baseConfigurationReference
    return objects[id] === undefined ? { included: [], settings: {} } : readXcconfig(realPath(objects, parents, project, id, dir), one.name)
  }
  const [own, projects] = [target, project].map((one) => objects[one.buildConfigurationList].buildConfigurations.map((id) => objects[id]))
  return own.map((one) => {
    const outer = projects.find((other) => other.name === one.name)
    const base = baseOf(one)
    const raw = [outer?.buildSettings ?? {}, one.buildSettings]
    const labels = base.label === undefined ? base.included.filter((label) => label.endsWith(`-${target.name}`)) : [base.label]
    return { name: one.name, labels, raw, levels: [{ CONFIGURATION: one.name, SRCROOT: dir }, baseOf(outer).settings, raw[0], base.settings, raw[1]] }
  })
}

// `text` is the project.pbxproj, and `dir` where the .xcodeproj is. A target's label is its Pods target's name, or
// undefined; its scripts are those its phases run, from Target Support Files; its dependencies are ids, of the targets
// it hosts where embedded. Its settings are read where asked for: one that differs between configurations is refused
// only where it matters.
export function readUserProject(text, where, dir = '.') {
  const { objects, rootObject, objectVersion } = parseAscii(text, where)
  const project = objects?.[rootObject]
  if (project?.isa !== 'PBXProject') throw new PodError('the project file has no project', where)
  const targets = project.targets.filter((uuid) => objects[uuid].isa === 'PBXNativeTarget').map((uuid) => {
    const target = objects[uuid]
    const at = `${where}: targets[${quote(target.name)}]`
    const configurations = configurationsOf(objects, project, target, dir)
    const labels = new Set(configurations.flatMap((one) => (one.labels.length === 0 ? [undefined] : one.labels)))
    if (labels.size > 1) throw new PodError('its configurations are based on the xcconfigs of more than one Pods target, or some on none', at)
    // Xcodeproj's common_resolved_build_setting counts no configuration that is without the setting.
    const given = (key, valueOf) => common(configurations.map(valueOf).filter((value) => value !== undefined), key, at)
    const resolved = (key) => given(key, ({ levels }) => resolveSetting(levels, key))
    const raw = (key) => given(key, (one) => writtenSetting(one.raw, key))
    const phases = (target.buildPhases ?? []).map((id) => objects[id]).filter((phase) => phase?.isa === 'PBXShellScriptBuildPhase')
    const dependencies = (target.dependencies ?? []).map((one) => objects[one]?.target ?? objects[objects[one]?.targetProxy]?.remoteGlobalIDString)
    return {
      id: uuid,
      name: target.name,
      label: [...labels][0],
      dependencies: dependencies.filter((one) => one !== undefined),
      scripts: phases.flatMap((phase) => [...String(phase.shellScript ?? '').matchAll(/Target Support Files\/([^/"\n]+\/[^/"\n]+\.sh)/gu)].map((match) => match[1])),
      configurations: configurations.map((one) => one.name),
      productType: PRODUCT_TYPES[target.productType] ?? target.productType,
      get swiftVersion() { return common(configurations.map(({ levels }) => resolveSetting(levels, 'SWIFT_VERSION')), 'SWIFT_VERSION', at) },
      get deploymentTarget() { return raw('IPHONEOS_DEPLOYMENT_TARGET') },
      // TargetInspector#compute_archs.
      get archs() { return [...new Set([raw('ARCHS') ?? []].flat())].sort(byBytes) },
      get extensionApiOnly() { return resolved('APPLICATION_EXTENSION_API_ONLY') === 'YES' },
      get forDistribution() { return resolved('BUILD_LIBRARY_FOR_DISTRIBUTION') === 'YES' },
    }
  })
  return { targets, objectVersion }
}
