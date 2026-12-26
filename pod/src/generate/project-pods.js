// A pod in the Pods project, as FileReferencesInstaller and PodTargetInstaller add it.

import { readFileSync } from 'node:fs'
import { extname, join, posix } from 'node:path'

import { PodError, quote } from '../error.js'
import { compareVersions } from '../order.js'
import { SOURCES as SOURCE_EXTENSIONS, developerFiles } from './files.js'
import { COMPILED, addDataModel, addKnownRegions, addLocalized, allowablePaths, isLproj, mergeDocc, resourceRefs } from './project-resources.js'
import { addFile, addSystemFramework, configurationsOf, groupNamed, newAggregateTarget, newFile, newGroup, newPhase, newTarget, phaseOf, setAll, sharedConfigurationsOf, targetDefaults } from './project.js'
import { intermediate } from './settings.js'
import { deploymentTarget } from './spec.js'
import * as support from './support.js'

const SOURCES = new Set(SOURCE_EXTENSIONS)
const SUBGROUPS = { resources: 'Resources', frameworks: 'Frameworks', developer: 'Pod' }
const SYMLINK_HEADERS = 'cd "$CONFIGURATION_BUILD_DIR/$WRAPPER_NAME" || exit 1\nif [ ! -d Versions ]; then\n  # Not a versioned framework, so no need to do anything\n  exit 0\nfi\n\npublic_path="${PUBLIC_HEADERS_FOLDER_PATH#$CONTENTS_FOLDER_PATH/}"\nif [ ! -f "$public_path" ]; then\n  ln -fs "${PUBLIC_HEADERS_FOLDER_PATH#$WRAPPER_NAME/}" "$public_path"\nfi\n\nprivate_path="${PRIVATE_HEADERS_FOLDER_PATH#$CONTENTS_FOLDER_PATH/}"\nif [ ! -f "$private_path" ]; then\n  ln -fs "${PRIVATE_HEADERS_FOLDER_PATH#$WRAPPER_NAME/}" "$private_path"\nfi\n'

// Project#group_for_spec: a pod's group, a subspec's under it by its names, and one of SUBGROUPS in that.
function groupForSpec(podGroup, pod, specName, key) {
  let group = podGroup
  for (const name of specName === pod ? [] : specName.slice(pod.length + 1).split('/')) group = groupNamed(group, name) ?? newGroup(group, name)
  return key === undefined ? group : groupNamed(group, SUBGROUPS[key]) ?? newGroup(group, SUBGROUPS[key])
}

// FileReferencesInstaller#common_path: the directory the least and the greatest of the files' own share.
function commonDir(paths) {
  const dirs = paths.map((path) => posix.dirname(path)).sort()
  const least = dirs[0].split('/')
  const most = dirs.at(-1).split('/')
  let shared = 0
  while (shared < least.length && least[shared] === most[shared]) shared++
  const dir = least.slice(0, shared).join('/')
  return dir === '' || dir === '.' ? undefined : dir
}

// A local pod's sources and resources are grouped as its directories are, from the one they share down to an
// .lproj; others go in `key`'s group of the spec.
function addPaths(project, target, podGroup, accessor, given, key, reflect) {
  const paths = allowablePaths(target.list, given)
  if (paths.length === 0) return []
  const structured = target.local && reflect
  const base = structured ? commonDir(paths) : undefined
  const specGroup = groupForSpec(podGroup, target.name, accessor.spec.name, structured ? undefined : key)
  return paths.map((path) => {
    if (project.refs.has(join(target.dir, path))) return project.refs.get(join(target.dir, path))
    let group = specGroup
    const dirs = posix.dirname(base === undefined ? path : posix.relative(base, path)).split('/').filter((part) => part !== '.')
    let dir = base === undefined ? target.dir : join(target.dir, base)
    for (const name of structured ? dirs : []) {
      if (isLproj(name)) break
      dir = join(dir, name)
      group = groupNamed(group, name) ?? newGroup(group, name, dir)
    }
    if (isLproj(dirs.at(-1) ?? '')) return addLocalized(project, group, target, path)
    return extname(path).toLowerCase() === '.xcdatamodeld' ? addDataModel(project, group, target, path) : newFile(project, group, join(target.dir, path))
  })
}

export function addPodFiles(project, target) {
  const parent = target.local ? project.developmentPods : project.pods
  const podGroup = target.group = newGroup(parent, target.name, target.dir)
  for (const accessor of target.accessors) {
    addPaths(project, target, podGroup, accessor, accessor.sourceFiles, undefined, true)
    addPaths(project, target, podGroup, accessor, accessor.vendoredFrameworks, 'frameworks', false)
    addPaths(project, target, podGroup, accessor, accessor.vendoredLibraries, 'frameworks', false)
    const resources = addPaths(project, target, podGroup, accessor, accessor.resources, 'resources', true)
    const bundled = addPaths(project, target, podGroup, accessor, Object.values(accessor.resourceBundles).flat(), 'resources', true)
    addKnownRegions(project, [...resources, ...bundled])
  }
  if (target.local) for (const path of developerFiles(target)) newFile(project, groupForSpec(podGroup, target.name, target.name, 'developer'), join(target.dir, path))
  target.supportGroup = newGroup(podGroup, 'Support Files', join(project.dir, 'Target Support Files', target.label))
}

// PodTargetInstaller#compiler_flags_for_consumer.
function compilerFlags(target, consumer, arc, swift) {
  const flags = [...consumer.compiler_flags]
  const specTarget = deploymentTarget(consumer.spec, target.platform.name)
  if (!arc && !swift) flags.push('-fno-objc-arc')
  else if (specTarget === undefined || compareVersions(specTarget, '6.0') < 0) flags.push('-DOS_OBJECT_USE_OBJC=0')
  if (target.inhibitWarnings && !swift) flags.push('-w -Xanalyzer -analyzer-disable-all-checks')
  return flags.join(' ')
}

// PodTargetInstaller#add_header. In a framework with a header_mappings_dir, a header that is not the project's
// is copied into its directory by a phase of its own, before the sources.
function addHeader(native, target, accessor, file, path) {
  const visibility = accessor.publicHeaders.includes(path) ? 'Public' : accessor.projectHeaders.includes(path) ? 'Project' : accessor.privateHeaders.includes(path) ? 'Private' : 'Project'
  const acl = target.framework ? visibility : 'Project'
  const mappingsDir = accessor.consumer.header_mappings_dir
  if (!mappingsDir || acl === 'Project') {
    file.settings = { ATTRIBUTES: [acl] }
    return
  }
  const subDir = posix.dirname(posix.relative(mappingsDir, path))
  const name = `Copy ${subDir} ${acl} Headers`
  const compile = native.buildPhases.indexOf(phaseOf(native, 'Sources'))
  let phase = native.buildPhases.find((one) => one.isa === 'PBXCopyFilesBuildPhase' && one.name === name)
  if (phase === undefined) native.buildPhases.push(phase = newPhase('CopyFiles', { name }))
  native.buildPhases.splice(native.buildPhases.indexOf(phase), 1)
  native.buildPhases.splice(compile - 1, 0, phase)
  phase.dstSubfolderSpec = '16'
  phase.dstPath = `$(${acl.toUpperCase()}_HEADERS_FOLDER_PATH)/${subDir}`
  if (!phase.files.some((one) => one.fileRef === file.fileRef)) phase.files.push({ isa: 'PBXBuildFile', fileRef: file.fileRef })
}

function addSources(project, native, target) {
  const refOf = (path) => project.refs.get(join(target.dir, path))
  for (const accessor of target.accessors) {
    const headers = new Set(accessor.headers)
    const arc = new Set(accessor.arcSourceFiles)
    const compiled = accessor.sourceFiles.filter((path) => !headers.has(path) && SOURCES.has(extname(path)))
    for (const isArc of [true, false]) {
      for (const swift of [false, true]) {
        const flags = compilerFlags(target, accessor.consumer, isArc, swift)
        for (const path of compiled.filter((one) => arc.has(one) === isArc && (extname(one) === '.swift') === swift)) addFile(native, 'Sources', refOf(path), flags === '' ? undefined : { COMPILER_FLAGS: flags })
      }
    }
    for (const path of accessor.headers) addHeader(native, target, accessor, addFile(native, 'Headers', refOf(path)), path)
    for (const path of mergeDocc(target.list, accessor.sourceFiles.filter((one) => !SOURCES.has(extname(one))))) addFile(native, 'Sources', refOf(path))
    if (!target.framework) continue
    // The app copies a static framework's resources, but for the compiled ones.
    const resources = resourceRefs(project, target, accessor.resources)
    for (const ref of resources.compiled) addFile(native, 'Sources', ref)
    for (const ref of resources.copied) if (!target.static || Object.hasOwn(COMPILED, extname(ref.name ?? ref.path))) addFile(native, 'Resources', ref)
  }
}

// The settings CocoaPods gives a pod's target over Xcodeproj's.
function targetSettings(target) {
  return {
    ...targetDefaults(target.archs),
    ...(target.framework ? {} : { OTHER_LDFLAGS: '', OTHER_LIBTOOLFLAGS: '', PRIVATE_HEADERS_FOLDER_PATH: '', PUBLIC_HEADERS_FOLDER_PATH: '' }),
    ...(target.framework && target.static ? { MACH_O_TYPE: 'staticlib' } : {}),
    PRODUCT_NAME: target.productBasename,
    PRODUCT_MODULE_NAME: target.moduleName,
    SWIFT_ACTIVE_COMPILATION_CONDITIONS: '$(inherited) ',
    GENERATE_INFOPLIST_FILE: 'NO',
    SWIFT_INSTALL_OBJC_HEADER: 'YES',
    ...(target.swiftVersion === undefined ? {} : { SWIFT_VERSION: target.swiftVersion }),
    ...(target.root.infoPlist.CFBundleIdentifier === undefined ? {} : { PRODUCT_BUNDLE_IDENTIFIER: target.root.infoPlist.CFBundleIdentifier }),
  }
}

// What the specs' pod_target_xcconfig sets is left to the target's .xcconfig, where there is one.
function leaveToXcconfig(project, native, target) {
  for (const configuration of sharedConfigurationsOf(project, native)) for (const key of Object.keys(target.settings.merged)) delete configuration.buildSettings[key]
}

// A target for each resource bundle, with the Swift version of the pod where it has something to compile, as a Core
// Data model whose classes are generated in Swift. Two specs with a bundle of one name are refused: CocoaPods writes
// both under one id.
function addBundles(project, target, addSupport) {
  const bundles = []
  const swift = target.swiftVersion !== undefined && target.accessors.some((accessor) => accessor.sourceFiles.some((path) => extname(path) === '.swift'))
  const named = target.accessors.flatMap((accessor) => Object.keys(accessor.resourceBundles).map((name) => [name, accessor.spec.name]))
  const [twice] = named.find(([name], at) => named.findIndex(([other]) => other === name) !== at) ?? []
  if (twice !== undefined) {
    const specs = named.filter(([name]) => name === twice).map(([, spec]) => spec)
    throw new PodError(`the resource bundle ${quote(twice)} is of more than one of its specs, ${specs.join(' and ')}, which CocoaPods writes no sound project for: two targets of one id`, target.where)
  }
  for (const accessor of target.accessors) {
    for (const [name, paths] of Object.entries(accessor.resourceBundles)) {
      const bundle = newTarget(project, `${target.label}-${name}`, 'bundle', `${name}.bundle`, {}, undefined)
      const { compiled, copied } = resourceRefs(project, target, paths)
      for (const ref of [...copied, ...compiled]) addFile(bundle, 'Resources', ref)
      const plist = `ResourceBundle-${name}-${target.label}-Info.plist`
      addSupport(plist, support.infoPlist(target.version, 'BNDL'))
      for (const configuration of configurationsOf(bundle)) {
        Object.assign(configuration.buildSettings, {
          IPHONEOS_DEPLOYMENT_TARGET: target.platform.target,
          INFOPLIST_FILE: `Target Support Files/${target.label}/${plist}`,
          PRODUCT_NAME: name,
          CONFIGURATION_BUILD_DIR: `$(BUILD_DIR)/$(CONFIGURATION)$(EFFECTIVE_PLATFORM_NAME)/${target.label}`,
          IBSC_MODULE: target.moduleName,
          CODE_SIGNING_ALLOWED: 'NO',
          TARGETED_DEVICE_FAMILY: '1,2',
          ...(swift && compiled.length > 0 ? { SWIFT_VERSION: target.swiftVersion } : {}),
        })
      }
      leaveToXcconfig(project, bundle, target)
      bundles.push(bundle)
    }
  }
  return bundles
}

function addScriptPhases(native, target, addSupport, lists) {
  const move = (phase, kind, before) => {
    const at = native.buildPhases.indexOf(phaseOf(native, kind))
    const from = native.buildPhases.indexOf(phase)
    if (at === -1 || (before ? from < at : from > at)) return
    native.buildPhases.splice(from, 1)
    native.buildPhases.splice(at, 0, phase)
  }
  const scriptOf = (base) => `\${PODS_ROOT}/Target Support Files/${target.label}/${base}.sh`
  const runs = (name, base, text, inputs, outputs) => {
    addSupport(`${base}.sh`, text)
    const phase = newPhase('ShellScript', { name, shellPath: '/bin/sh', shellScript: `"${scriptOf(base)}"\n`, showEnvVarsInLog: '0', ...lists(base, inputs, outputs) })
    native.buildPhases.push(phase)
    return phase
  }
  const { xcframeworks, vendored: { dsyms, bcsymbolmaps } } = target.settings
  const scripts = target.consumers.flatMap((consumer) => consumer.script_phases)
  // PodTargetIntegrator#add_copy_dsyms_script_phase. PodsProjectGenerator#integrate_targets passes over a pod
  // that has .bcsymbolmap files and nothing else to run a script for: the script is written, and no phase runs it.
  const copied = [...dsyms, ...bcsymbolmaps]
  if (copied.length > 0) {
    const base = `${target.label}-copy-dsyms`
    const text = support.dsymsScript(dsyms, bcsymbolmaps)
    if (dsyms.length + xcframeworks.length + scripts.length === 0) addSupport(`${base}.sh`, text)
    else runs('[CP] Copy dSYMs', base, text, copied, copied.map((path) => `\${DWARF_DSYM_FOLDER_PATH}/${posix.basename(path)}`))
  }
  if (xcframeworks.length > 0) {
    const base = `${target.label}-xcframeworks`
    const fromSandbox = (one) => posix.join(target.sandboxPath, posix.relative(target.dir, one.dir))
    const inputs = [scriptOf(base), ...xcframeworks.map((one) => `\${PODS_ROOT}/${fromSandbox(one)}`)]
    const outputs = xcframeworks.map((one) => `${intermediate(one)}/${one.name}.framework`)
    move(runs('[CP] Copy XCFrameworks', base, support.xcframeworksScript(xcframeworks, fromSandbox), inputs, outputs), 'Sources', true)
  }
  // TargetIntegrator#create_or_update_user_script_phases: a script of the name of one before it is written over that
  // one's phase, wherever it is by then.
  for (const script of scripts) {
    const name = `[CP-User] ${script.name}`
    let phase = native.buildPhases.find((one) => one.name?.endsWith(name))
    if (phase === undefined) native.buildPhases.push(phase = newPhase('ShellScript'))
    Object.assign(phase, {
      name,
      shellPath: script.shell_path ?? '/bin/sh',
      shellScript: script.script,
      inputPaths: script.input_files ?? undefined,
      outputPaths: script.output_files ?? undefined,
      inputFileListPaths: script.input_file_lists ?? undefined,
      outputFileListPaths: script.output_file_lists ?? undefined,
      dependencyFile: script.dependency_file ?? undefined,
      alwaysOutOfDate: script.always_out_of_date ?? undefined,
    })
    if (script.show_env_vars_in_log === '0') phase.showEnvVarsInLog = '0'
    const position = script.execution_position
    if (position !== 'any') move(phase, position.endsWith('compile') ? 'Sources' : 'Headers', position.startsWith('before'))
  }
}

// PodTargetInstaller#add_swift_library_compatibility_header_phase: a Swift library's generated header, put
// where importers find it, with a module map that names it.
function compatibilityHeaderPhase(target) {
  if (target.customModuleMap !== undefined) throw new PodError('a Swift pod built as a static library with a module map of its own is not supported, as CocoaPods refuses it', target.where)
  const moduleMap = `\${PODS_ROOT}/${target.moduleMapLink}`
  const umbrella = `\${PODS_ROOT}/${posix.join(posix.dirname(target.moduleMapLink), `${target.label}-umbrella.h`)}`
  const generated = '${DERIVED_SOURCES_DIR}/${PRODUCT_MODULE_NAME}-Swift.h'
  const shellScript = [
    'COMPATIBILITY_HEADER_PATH="${BUILT_PRODUCTS_DIR}/Swift Compatibility Header/${PRODUCT_MODULE_NAME}-Swift.h"',
    'MODULE_MAP_PATH="${BUILT_PRODUCTS_DIR}/${PRODUCT_MODULE_NAME}.modulemap"',
    '',
    `ditto "${generated}" "\${COMPATIBILITY_HEADER_PATH}"`,
    `ditto "${moduleMap}" "\${MODULE_MAP_PATH}"`,
    `ditto "${umbrella}" "\${BUILT_PRODUCTS_DIR}"`,
    'printf "\\n\\nmodule ${PRODUCT_MODULE_NAME}.Swift {\\n  header \\"${COMPATIBILITY_HEADER_PATH}\\"\\n  requires objc\\n}\\n" >> "${MODULE_MAP_PATH}"',
    '',
  ].join('\n')
  return newPhase('ShellScript', {
    name: 'Copy generated compatibility header',
    inputFileListPaths: [],
    inputPaths: [generated, moduleMap, umbrella],
    outputFileListPaths: [],
    outputPaths: ['${BUILT_PRODUCTS_DIR}/${PRODUCT_MODULE_NAME}.modulemap', `\${BUILT_PRODUCTS_DIR}/${target.label}-umbrella.h`, '${BUILT_PRODUCTS_DIR}/Swift Compatibility Header/${PRODUCT_MODULE_NAME}-Swift.h'],
    shellPath: '/bin/sh',
    shellScript,
  })
}

// A pod's own module map, as a library's has it: of no framework.
function ownModuleMap(target, path) {
  const text = readFileSync(join(target.dir, path), 'utf8')
  return target.framework ? text : text.replaceAll(/^(\s*)framework\s+(module[^{}]+)\{/gmu, '$1$2{')
}

// `write` writes a file of the target's support files.
export function addPodTarget(project, target, write) {
  const addSupport = (name, text) => {
    write(target, name, text)
    return newFile(project, target.supportGroup, join(target.supportGroup._real, name))
  }
  // A script phase's input and output file lists, from Xcode 9.3's format on; before it, the paths themselves.
  const lists = (base, inputs, outputs) => {
    if (Number(project.objectVersion) < 50) return { inputPaths: inputs, outputPaths: outputs }
    write(target, `${base}-input-files.xcfilelist`, inputs.join('\n'))
    write(target, `${base}-output-files.xcfilelist`, outputs.join('\n'))
    const from = `\${PODS_ROOT}/Target Support Files/${target.label}/${base}`
    return { inputFileListPaths: [`${from}-input-files.xcfilelist`], outputFileListPaths: [`${from}-output-files.xcfilelist`] }
  }
  const settings = targetSettings(target)
  if (!target.shouldBuild) {
    const placeholder = newAggregateTarget(project, target.label, { ENABLE_USER_SCRIPT_SANDBOXING: 'NO', ...(settings.ARCHS === undefined ? {} : { ARCHS: settings.ARCHS }) }, target.platform.target)
    // A pod with nothing to build still has its resource bundles built.
    const bundles = addBundles(project, target, addSupport)
    addScriptPhases(placeholder, target, addSupport, lists)
    return finish(project, target, placeholder, bundles, addSupport)
  }
  const native = newTarget(project, target.label, target.framework ? 'framework' : 'static_library', target.productName, settings, target.platform.target)
  if (target.framework) addSystemFramework(project, native, 'Foundation')
  leaveToXcconfig(project, native, target)
  const bundles = addBundles(project, target, addSupport)
  addSources(project, native, target)
  if (target.writesModuleMap) {
    const custom = target.customModuleMap
    addSupport(`${target.label}.modulemap`, custom === undefined ? support.moduleMap(target, target.otherUmbrellas) : ownModuleMap(target, custom))
    setAll(native, 'MODULEMAP_FILE', target.moduleMapLink)
    if (custom === undefined) addFile(native, 'Headers', addSupport(`${target.label}-umbrella.h`, support.umbrellaHeader(target, support.umbrellaImports(target))), { ATTRIBUTES: [target.framework ? 'Public' : 'Project'] })
  }
  if (target.framework) {
    // PodTargetInstaller#skip_info_plist?: a pod whose .xcconfig names an Info.plist of its own is built with it.
    if (target.settings.merged.INFOPLIST_FILE === undefined) {
      addSupport(`${target.label}-Info.plist`, support.infoPlist(target.version, 'FMWK', target.root.infoPlist))
      setAll(native, 'INFOPLIST_FILE', `Target Support Files/${target.label}/${target.label}-Info.plist`)
    }
    if (target.consumers.some((consumer) => consumer.header_mappings_dir)) native.buildPhases.push(newPhase('ShellScript', { name: 'Create Symlinks to Header Folders', inputFileListPaths: [], inputPaths: [], outputFileListPaths: [], outputPaths: [], shellPath: '/bin/sh', shellScript: SYMLINK_HEADERS }))
  }
  if (!target.framework && target.usesSwift) native.buildPhases.push(compatibilityHeaderPhase(target))
  if (target.root.prefixHeader) {
    addSupport(`${target.label}-prefix.pch`, support.prefixHeader(target))
    setAll(native, 'GCC_PREFIX_HEADER', `Target Support Files/${target.label}/${target.label}-prefix.pch`)
  }
  addFile(native, 'Sources', addSupport(`${target.label}-dummy.m`, support.dummySource(target.label)))
  addScriptPhases(native, target, addSupport, lists)
  finish(project, target, native, bundles, addSupport)
}

// The .xcconfig of each type of configuration, which those the app has of the target and its bundles are based on.
function finish(project, target, native, bundles, addSupport) {
  const text = target.configText
  const refs = Object.fromEntries([...new Set(Object.values(project.configurations))].map((type) => [type, addSupport(`${target.label}.${type}.xcconfig`, text)]))
  for (const one of [native, ...bundles]) for (const configuration of sharedConfigurationsOf(project, one)) configuration.baseConfigurationReference = refs[project.configurations[configuration.name]]
  target.native = native
  target.bundles = bundles
}
