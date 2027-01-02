// The targets CocoaPods' analyzer makes: one for each pod, of its specs installed, and one for each of the app's
// targets that takes pods. Each pod is built once, alike for every target.

import { extname } from 'node:path'

import { PodError, quote } from '../error.js'
import { byBytes, maxVersion } from '../order.js'
import { listPod } from '../pathlist.js'
import { accessorOf } from './files.js'
import { only64Bit } from './project.js'
import { consumerOf, deploymentTarget, rootOf, specNamed, supports } from './spec.js'

function fail(detail, where) {
  throw new PodError(detail, where)
}

// The product types whose pods' frameworks their host embeds, and those of an app extension.
const HOSTED = new Set(['app_extension', 'framework', 'static_library', 'messages_extension', 'watch_extension', 'xpc_service'])
const EXTENSIONS = new Set(['app_extension', 'watch_extension', 'watch2_extension', 'tv_extension', 'messages_extension'])

// PodTarget#version: the first three numbers of the root's.
function shortVersion(version) {
  const numbers = String(version).split(/[.-]/u).filter((part) => /^\d+$/u.test(part)).slice(0, 3).map(Number)
  return [numbers[0] ?? 0, numbers[1] ?? 0, numbers[2] ?? 0].join('.')
}

// Analyzer#determine_platform, of iOS.
function platformOf(specs, name, framework) {
  const targets = specs.map((spec) => deploymentTarget(spec, name) ?? '4.3')
  if (framework) targets.push('8.0')
  return { name, target: maxVersion(targets) }
}

const ARCHS_64_BIT = ['$(ARCHS_STANDARD_64_BIT)']

// A pod's target, of load.js's `pod`; `options` is what the config says of it.
function podTarget(pod, platformName, options) {
  const where = `pods[${quote(pod.name)}]`
  const root = rootOf(pod.root, where)
  const specs = [...pod.specs].sort(byBytes).map((name) => specNamed(pod.root, name) ?? fail(`its podspec has no ${quote(name)}, which the lockfile installs`, where))
  for (const spec of specs) if (!supports(spec, platformName)) fail(`${quote(spec.name)} is not for ${platformName}`, where)
  // Analyzer#determine_build_type: a framework under `use_frameworks!`, static by it or by the podspec.
  const framework = options.linkage !== false
  const isStatic = !framework || options.linkage === 'static' || root.staticFramework
  const list = listPod(pod.dir, where)
  const consumers = specs.map((spec) => consumerOf(spec, platformName))
  const accessors = consumers.map((consumer) => accessorOf(list, consumer))
  const headers = new Set(accessors.flatMap((accessor) => accessor.headers))
  const shouldBuild = accessors.some((accessor) => accessor.sourceFiles.some((path) => !headers.has(path)))
  const usesSwift = (!shouldBuild && root.swiftVersions.length > 0) || accessors.some((accessor) => accessor.sourceFiles.some((path) => extname(path) === '.swift'))
  const definesModule = usesSwift || framework || options.modularHeaders || consumers.some((consumer) => consumer.pod_target_xcconfig.DEFINES_MODULE === 'YES')
  return {
    name: pod.name, label: pod.name, where, root, consumers, accessors, list, framework, shouldBuild, usesSwift, definesModule,
    static: isStatic,
    // Built as a dynamic framework: a target that is no framework is static.
    builtDynamic: shouldBuild && !isStatic,
    platform: platformOf(specs, platformName, framework),
    version: shortVersion(root.version),
    swiftVersion: root.swiftVersions.length === 0 ? undefined : maxVersion(root.swiftVersions),
    inhibitWarnings: options.inhibitWarnings,
    local: pod.local,
    dir: pod.dir,
    sandboxPath: pod.sandboxPath,
    moduleName: root.moduleName,
    productBasename: framework ? root.moduleName : pod.name,
    productName: framework ? `${root.moduleName}.framework` : `lib${pod.name}.a`,
    // uses_modular_headers?(false): no spec maps its headers into directories.
    plainHeaders: consumers.every((consumer) => !consumer.header_mappings_dir && !consumer.header_dir),
    dependencyNames: [...new Set(consumers.flatMap((consumer) => consumer.dependencies.map((name) => name.split('/')[0])))].filter((name) => name !== pod.name),
    archs: [],
    extensionApiOnly: false,
  }
}

// What a pod has of the app's targets that take it themselves, in the project's order, as the Podfile's is not known.
function takenBy(target, aggregates) {
  if (aggregates.length === 0) return
  const users = aggregates.map((aggregate) => aggregate.userTarget)
  target.archs = aggregates.every(({ archs }) => archs === ARCHS_64_BIT) ? ARCHS_64_BIT : [...new Set(users.flatMap((user) => user.archs))].sort(byBytes)
  target.extensionApiOnly = users.some((user) => EXTENSIONS.has(user.productType) || user.extensionApiOnly)
  target.forDistribution = users.some((user) => user.forDistribution)
  if (target.swiftVersion !== undefined) return
  const given = users.map((user) => user.swiftVersion)
  // TargetValidator#verify_swift_pods_swift_version counts no blank one.
  const versions = new Set(given.filter((version) => version?.trim()))
  if (target.usesSwift && versions.size !== 1) fail(`its podspec names no Swift version, and the targets that take it set none, or more than one: SWIFT_VERSION is ${users.map((user, i) => `${quote(given[i] ?? '')} for ${quote(user.name)}`).join(', ')}`, target.where)
  target.swiftVersion = given.find((version) => version !== undefined)
}

// Each target's dependencies, direct and all of them, the nearest first.
function wire(podTargets, byName) {
  for (const target of podTargets) {
    target.dependencies = target.dependencyNames.map((name) => byName.get(name) ?? fail(`depends on ${quote(name)}, which the lockfile does not install`, target.where))
  }
  for (const target of podTargets) {
    const all = new Set()
    const add = (one) => {
      for (const dependency of one.dependencies) {
        if (dependency === target || all.has(dependency)) continue
        all.add(dependency)
        add(dependency)
      }
    }
    add(target)
    target.recursiveDependencies = [...all]
  }
}

// Analyzer#embedded_target_pod_targets_by_host: the pods of targets embedded in `host` that it has to have too.
// Under frameworks, those built dynamic, loaded from the host's bundle; else a library's or a framework's, which it links.
function embeddedPods(host, aggregates) {
  if (host.requiresHostTarget) return []
  const own = new Set(host.podTargets)
  const embedded = aggregates.filter((one) => one.requiresHostTarget && host.userTarget.dependencies.includes(one.userTarget.id) && (one.framework || ['framework', 'static_library'].includes(one.userTarget.productType)))
  return [...new Set(embedded.flatMap((one) => one.podTargets.filter((target) => !own.has(target) && !(one.framework && target.static))))]
}

// `pods` are load.js's, `user` is user-project.js's, `config` config.js's. The pod targets come sorted by name,
// as CocoaPods installs them.
export function analyze(pods, user, config) {
  const platformName = config.platform.name
  const integrated = user.targets.filter((target) => target.label !== undefined)
  if (integrated.length === 0) fail('the app\'s project has no target that takes pods: none has a Pods-<name> xcconfig for its configurations')
  for (const [name, { pods: names }] of Object.entries(config.targets)) {
    if (names?.length !== 0 && !integrated.some((target) => target.name === name)) fail('takes no pods in the app\'s project: it has no target of the name whose configurations are based on a Pods-<name> xcconfig', `pod.config.json: targets[${quote(name)}]`)
  }
  const podTargets = pods.map((pod) => podTarget(pod, platformName, {
    linkage: config.frameworks,
    // TargetDefinition#build_pod_as_module? and #inhibits_warnings_for_pod?: what is said of the pod, else of all.
    modularHeaders: config.pods[pod.name]?.modularHeaders ?? config.modularHeaders,
    inhibitWarnings: config.pods[pod.name]?.inhibitWarnings ?? config.inhibitWarnings,
  })).sort((a, b) => byBytes(a.name, b.name))
  const byName = new Map(podTargets.map((target) => [target.name, target]))
  wire(podTargets, byName)
  const aggregates = integrated.map((userTarget) => {
    const where = `targets[${quote(userTarget.name)}]`
    const names = config.targets[userTarget.name]?.pods
    const roots = names === undefined ? podTargets : names.map((name) => byName.get(name) ?? fail(`takes the pod ${quote(name)}, which the lockfile does not install`, where))
    const taken = new Set(roots.flatMap((target) => [target, ...target.recursiveDependencies]))
    const moduleName = userTarget.label.replace(/^(\d)/u, '_$1').replaceAll(/[^a-zA-Z0-9_]/gu, '_')
    const framework = config.frameworks !== false
    return {
      label: userTarget.label, userTarget, where, framework, moduleName,
      podTargets: podTargets.filter((target) => taken.has(target)),
      platform: { target: config.platform.target ?? userTarget.deploymentTarget },
      productName: framework ? `${moduleName}.framework` : `lib${userTarget.label}.a`,
      requiresHostTarget: HOSTED.has(userTarget.productType),
      swiftVersion: userTarget.swiftVersion,
    }
  })
  for (const aggregate of aggregates) aggregate.archs = only64Bit(aggregate.platform.target, user.objectVersion) ? ARCHS_64_BIT : aggregate.userTarget.archs
  for (const target of podTargets) takenBy(target, aggregates.filter((aggregate) => aggregate.podTargets.includes(target)))
  aggregates.sort((a, b) => byBytes(a.label, b.label))
  const embedded = new Map(aggregates.map((aggregate) => [aggregate, embeddedPods(aggregate, aggregates)]))
  for (const aggregate of aggregates) aggregate.podTargets = [...aggregate.podTargets, ...embedded.get(aggregate)]
  // TargetInspector#compute_build_configurations: the integrated targets' configurations, Debug as debug and
  // the rest as release.
  const configurations = Object.fromEntries(integrated.flatMap((target) => target.configurations).map((name) => [name, name === 'Debug' ? 'debug' : 'release']))
  return { podTargets, aggregates, configurations }
}
