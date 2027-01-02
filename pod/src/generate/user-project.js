// The app's Xcode project as `pod install` integrated it: which targets take pods, by the Pods-<name> xcconfig
// their configurations are based on or that theirs includes, and what CocoaPods' analyzer reads of each.

import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

import { PodError, quote } from '../error.js'
import { byBytes } from '../order.js'
import { parseAscii } from './plist.js'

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

const VARIABLE = /\$[({](\w+)[)}]/u
const INHERITED = /\$[({]inherited[)}]/gu

// The one value a setting has in all of a target's configurations.
function common(given, key, where) {
  const values = new Set(given)
  if (values.size > 1) throw new PodError(`its configurations have ${key} as ${[...values].map((value) => quote(String(value))).join(' and ')}, of which CocoaPods takes one`, where)
  return [...values][0]
}

// The Pods target's label, by Target#xcconfig_path: `<label>.<configuration, lower case, `/` as `-`>.xcconfig`.
// Either may have a period; where the file is of another configuration, as one copied in Xcode since, the last
// part before `.xcconfig` is taken for its name.
function labelOf(path, configuration) {
  const name = path === undefined ? '' : basename(path)
  const suffix = `.${configuration.replaceAll('/', '-').toLowerCase()}.xcconfig`
  if (name.startsWith('Pods-') && name.endsWith(suffix)) return name.slice(0, -suffix.length)
  return /^(Pods-.+)\.[^.]+\.xcconfig$/u.exec(name)?.[1]
}

// Xcodeproj's Config#to_hash of an .xcconfig, with the labels of the Pods targets it is of. A Pods target's own is not
// read: it may not be written yet.
function readXcconfig(path, configuration, target, above = []) {
  const label = labelOf(path, configuration)
  if (label !== undefined) return { labels: [label], settings: {} }
  const found = { labels: [], settings: {} }
  const own = {}
  const lines = above.includes(path) || !existsSync(path) ? [] : readFileSync(path, 'utf8').split('\n')
  for (const line of lines) {
    const text = line.split('//', 1)[0]
    const included = /#include\??\s*"(.+)"/u.exec(text)?.[1]
    // A setting of a condition, as of an SDK, is another to Xcodeproj.
    const [, key, value] = /^([^=[]+)=(.*)/u.exec(text)?.map((part) => part.trim()) ?? []
    if (included !== undefined) {
      const file = resolve(dirname(path), included.endsWith('.xcconfig') ? included : `${included}.xcconfig`)
      const { labels, settings } = readXcconfig(file, configuration, target, [...above, path])
      // Another target's Pods .xcconfig may be included for its search paths alone.
      found.labels.push(...labels.filter((one) => one.endsWith(`-${target}`)))
      Object.assign(found.settings, settings)
    } else if (key !== undefined) own[key] = value.replaceAll(INHERITED, (word) => own[key] ?? word)
  }
  // `$(inherited)` alone leaves what is included.
  for (const [key, value] of Object.entries(own)) if (!['$(inherited)', '${inherited}'].includes(value)) found.settings[key] = value
  return found
}

// XCBuildConfiguration#resolve_build_setting, of `levels` of settings, each over the one before.
function resolveSetting(levels, key, within = [key]) {
  return levels.filter((level) => level[key] !== undefined).reduce((under, level) => {
    let text = [level[key]].flat().join(' ')
    while (VARIABLE.test(text)) text = text.replace(VARIABLE, (_, name) => (name === 'inherited' || within.includes(name) ? under : resolveSetting(levels, name, [...within, name])) ?? '')
    return text
  }, undefined)
}

// PBXNativeTarget#resolved_build_setting, which leaves `$(inherited)` where the project has nothing to inherit.
function writtenSetting(levels, key) {
  const [outer, own] = levels.map((level) => (level[key] === undefined ? undefined : [level[key]].flat().join(' ')))
  return own?.replaceAll(INHERITED, (word) => outer ?? word) ?? outer
}

// `text` is the project.pbxproj. A target's label is its Pods target's name, or undefined; its scripts are those
// its phases run, from Target Support Files; its dependencies are ids, of the targets it hosts where embedded.
export function readUserProject(text, where, dir = '.') {
  const { objects, rootObject, objectVersion } = parseAscii(text, where)
  const project = objects?.[rootObject]
  if (project?.isa !== 'PBXProject') throw new PodError('the project file has no project', where)
  const groups = new Map(Object.entries(objects).flatMap(([id, one]) => (one.children ?? []).map((child) => [child, id])))
  const pathOf = (id) => {
    const { sourceTree, path = '' } = objects[id]
    if (sourceTree !== '<group>') return resolve(dir, path)
    return resolve(groups.has(id) ? pathOf(groups.get(id)) : join(dir, project.projectDirPath ?? ''), path)
  }
  const baseOf = (configuration, target) => {
    const id = configuration?.baseConfigurationReference
    return objects[id] === undefined ? { labels: [], settings: {} } : readXcconfig(pathOf(id), configuration.name, target)
  }
  const configurationsOf = (one) => objects[one.buildConfigurationList].buildConfigurations.map((id) => objects[id])
  const targets = project.targets.filter((uuid) => objects[uuid].isa === 'PBXNativeTarget').map((uuid) => {
    const target = objects[uuid]
    const at = `${where}: targets[${quote(target.name)}]`
    const configurations = configurationsOf(target).map((own) => {
      const outer = configurationsOf(project).find((one) => one.name === own.name)
      const { labels, settings } = baseOf(own, target.name)
      const raw = [outer?.buildSettings ?? {}, own.buildSettings]
      return { name: own.name, labels, raw, levels: [{ CONFIGURATION: own.name }, baseOf(outer).settings, raw[0], settings, raw[1]] }
    })
    const labels = new Set(configurations.flatMap((one) => (one.labels.length === 0 ? [undefined] : one.labels)))
    if (labels.size > 1) throw new PodError('its configurations are based on the xcconfigs of more than one Pods target, or some on none', at)
    const written = (key) => configurations.map((one) => writtenSetting(one.raw, key))
    const resolved = (key) => configurations.map((one) => resolveSetting(one.levels, key))
    // Xcodeproj's common_resolved_build_setting, which counts no configuration without the setting.
    const given = (values, key) => common(values(key).filter((value) => value !== undefined), key, at)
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
      // Read when asked for: one that differs between configurations is refused only where it matters.
      get swiftVersion() { return common(resolved('SWIFT_VERSION'), 'SWIFT_VERSION', at) },
      get deploymentTarget() { return given(written, 'IPHONEOS_DEPLOYMENT_TARGET') },
      get archs() { return [...new Set(given(written, 'ARCHS')?.match(/\S+/gu))].sort(byBytes) },
      get extensionApiOnly() { return given(resolved, 'APPLICATION_EXTENSION_API_ONLY') === 'YES' },
      get forDistribution() { return given(resolved, 'BUILD_LIBRARY_FOR_DISTRIBUTION') === 'YES' },
    }
  })
  return { targets, objectVersion }
}
