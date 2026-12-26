// A specification as CocoaPods' DSL builds one, and its to_pretty_json: what Pods/Local Podspecs keeps and
// Podfile.lock has the sha1 of. A hash is a Map, so that its keys keep their order.

import { PodError, quote } from '../error.js'
import { compareVersions, maxVersion } from '../order.js'

// The attribute each singular writer sets.
const SINGULAR = {
  author: 'authors', swift_version: 'swift_versions', screenshot: 'screenshots', framework: 'frameworks', weak_framework: 'weak_frameworks', library: 'libraries',
  compiler_flag: 'compiler_flags', script_phase: 'script_phases', vendored_framework: 'vendored_frameworks', vendored_library: 'vendored_libraries',
  on_demand_resource: 'on_demand_resources', resource_bundle: 'resource_bundles', resource: 'resources', preserve_path: 'preserve_paths', default_subspec: 'default_subspecs',
}
// The attributes of the root alone, and those a platform may have its own value of.
const ROOT = new Set(['name', 'version', 'swift_versions', 'cocoapods_version', 'authors', 'social_media_url', 'license', 'homepage', 'readme', 'changelog', 'source', 'summary', 'description', 'screenshots', 'documentation_url', 'prepare_command', 'static_framework', 'deprecated', 'deprecated_in_favor_of', 'module_name', 'default_subspecs', 'platforms', 'test_type'])
const PER_PLATFORM = new Set(['info_plist', 'requires_arc', 'frameworks', 'weak_frameworks', 'libraries', 'compiler_flags', 'pod_target_xcconfig', 'user_target_xcconfig', 'xcconfig', 'prefix_header_contents', 'prefix_header_file', 'header_dir', 'header_mappings_dir', 'script_phases', 'source_files', 'public_header_files', 'project_header_files', 'private_header_files', 'vendored_frameworks', 'vendored_libraries', 'on_demand_resources', 'resource_bundles', 'resources', 'exclude_files', 'preserve_paths', 'module_map', 'requires_app_host', 'app_host_name', 'scheme'])
export const PLATFORMS = ['osx', 'ios', 'tvos', 'visionos', 'watchos']
const RENAMED = new Map([['macos', 'osx'], ['xros', 'visionos']])
// A symbol is its name after SYMBOL, so that `==` tells it from a string, as Ruby does. `plain` drops the
// prefix: a symbol is written as its name.
export const SYMBOL = '\u{F0000}'
export const plain = (value) => (typeof value === 'string' && value.startsWith(SYMBOL) ? value.slice(SYMBOL.length) : value)

export const newSpec = (parent, name, kind = 'library') => ({ attributes: new Map([['name', name], ...(kind === 'test' ? [['test_type', 'unit']] : [])]), subspecs: [], parent, kind })
export const rootOf = (spec) => (spec.parent === undefined ? spec : rootOf(spec.parent))

// JSON.parse puts integer keys first, losing their order, so `refuse`, where given, is called on one.
export function toMaps(value, refuse) {
  if (Array.isArray(value)) return value.map((item) => toMaps(item, refuse))
  if (value === null || typeof value !== 'object') return value
  if (refuse !== undefined && Object.keys(value).some((key) => /^(?:0|[1-9]\d*)$/u.test(key))) refuse()
  return new Map(Object.entries(value).map(([key, item]) => [key, toMaps(item, refuse)]))
}

// String#strip, which takes NULs too off the end.
export const strip = (text) => text.replace(/^[\t\n\v\f\r ]+/u, '').replace(/[\t\n\v\f\r \0]+$/u, '')

// Specification#store_attribute's strip_heredoc and strip of a string. Ruby's \S is any character but
// these six, and its ^ is after a \n alone.
function stripped(text) {
  const indents = [...text.matchAll(/(?<![^\n])[ \t]*(?=[^ \t\n\v\f\r])/gu)].map((match) => match[0]).sort()
  const dedented = indents.length === 0 || indents[0] === '' ? text : text.replaceAll(new RegExp(`(?<![^\\n])${indents[0]}`, 'gu'), '')
  return strip(dedented)
}

// Specification.convert_keys_to_string: a hash is stored as a copy, of the hashes in it too, but not of its lists.
const copied = (value) => (value instanceof Map ? new Map([...value].map(([key, item]) => [key, copied(item)])) : value)

// `s.<writer> = value`, or with `platform`, `s.<platform>.<writer> = value`.
export function setAttribute(spec, writer, value, platform, fail) {
  if (writer === 'platform' && platform === undefined) {
    const [name, target] = (Array.isArray(value) ? value : [value]).map(plain)
    return void spec.attributes.set('platforms', name === null || name === undefined ? new Map() : new Map([[name === 'macos' ? 'osx' : String(name), target ?? null]]))
  }
  if (writer === 'deployment_target') {
    if (platform === undefined) fail('a deployment target that is of no platform')
    if (!(spec.attributes.get('platforms') instanceof Map)) spec.attributes.set('platforms', new Map())
    return void spec.attributes.get('platforms').set(platform, value)
  }
  const name = SINGULAR[writer] ?? writer
  if (!ROOT.has(name) && !PER_PLATFORM.has(name)) fail(`the attribute ${quote(writer)}`)
  const stored = typeof value === 'string' ? stripped(value) : copied(value)
  if (platform === undefined) return void spec.attributes.set(name, stored)
  if (!PER_PLATFORM.has(name)) fail(`${quote(writer)} set for a platform`)
  if (!spec.attributes.has(platform)) spec.attributes.set(platform, new Map())
  return void spec.attributes.get(platform).set(name, stored)
}

// Specification#dependency.
export function addDependency(spec, args, platform, fail) {
  const [name, ...requirements] = args
  if (typeof name !== 'string' || requirements.some((one) => typeof one !== 'string')) fail('a dependency that is not a name and requirements')
  const holder = platform === undefined ? spec.attributes : spec.attributes.get(platform) ?? spec.attributes.set(platform, new Map()).get(platform)
  if (!holder.has('dependencies')) holder.set('dependencies', new Map())
  holder.get('dependencies').set(name, requirements)
}

function platformHash(spec) {
  const value = spec.attributes.get('platforms')
  // A symbol is no String, and names none.
  if (typeof value === 'string' && plain(value) === value) return new Map([[value, null]])
  if (Array.isArray(value)) return new Map(value.map((name) => [plain(name), null]))
  return value instanceof Map ? value : new Map()
}
function deploymentTarget(spec, name) {
  for (let at = spec; at !== undefined; at = at.parent) {
    const target = platformHash(at).get(name)
    if (target !== undefined && target !== null) return String(target)
  }
  return null
}
// Platform.new's name of a platform.
function platformName(name) {
  const lower = String(name).toLowerCase()
  const known = RENAMED.get(lower) ?? lower
  if (!PLATFORMS.includes(known)) throw new PodError(`its podspec names the platform ${quote(String(name))}`)
  return known
}
// Specification#available_platforms, each with its deployment target, which is looked up by the name as written:
// its own, else its parent's, else all.
function availablePlatforms(spec) {
  let names = []
  for (let at = spec; at !== undefined && names.length === 0; at = at.parent) names = [...platformHash(at).keys()]
  return (names.length === 0 ? PLATFORMS : names).map((name) => [platformName(name), deploymentTarget(spec, name)])
}
const samePlatforms = (a, b) => a.length === b.length && a.every(([name, target], i) => name === b[i][0] && (target === b[i][1] || (target !== null && b[i][1] !== null && compareVersions(target, b[i][1]) === 0)))

// to_hash writes the greatest of the swift_versions as swift_version.
function swiftVersion(spec) {
  const versions = [spec.attributes.get('swift_versions'), spec.attributes.get('swift_version')].flat().filter((one) => one !== undefined && one !== null).map(String)
  return versions.length === 0 ? undefined : maxVersion(versions)
}

// Specification#to_hash.
function toHash(spec) {
  const hash = new Map(spec.attributes)
  const platforms = availablePlatforms(spec)
  if (spec.parent === undefined || !samePlatforms(platforms, availablePlatforms(spec.parent))) hash.set('platforms', new Map(platforms))
  for (const [key, kind] of [['testspecs', 'test'], ['appspecs', 'app'], ['subspecs', 'library']]) {
    hash.delete(key)
    const specs = spec.subspecs.filter((one) => one.kind === kind)
    if (specs.length > 0) hash.set(key, specs.map(toHash))
  }
  hash.delete('swift_version')
  const swift = swiftVersion(spec)
  if (swift !== undefined) hash.set('swift_version', swift)
  return hash
}

// JSON.pretty_generate. Ruby's json wrote an empty list or hash over two lines until 2.10; `compact` is how it
// writes them since.
function pretty(value, indent, compact) {
  const deeper = `${indent}  `
  if (value instanceof Map) {
    if (value.size === 0) return compact ? '{}' : `{\n${indent}}`
    return `{\n${[...value].map(([key, item]) => `${deeper}${JSON.stringify(String(plain(key)))}: ${pretty(item, deeper, compact)}`).join(',\n')}\n${indent}}`
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return compact ? '[]' : `[\n\n${indent}]`
    return `[\n${value.map((item) => `${deeper}${pretty(item, deeper, compact)}`).join(',\n')}\n${indent}]`
  }
  if (value === undefined || value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(plain(value))
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value)
  throw new PodError('its podspec has a value that is no text, number, list or hash')
}

// Specification#to_pretty_json of a root spec, in both forms Ruby's json has written: which one the lockfile has
// the checksum of depends on the Ruby that wrote it.
export function specJson(root) {
  const hash = toHash(root)
  return [false, true].map((compact) => `${pretty(hash, '', compact)}\n`)
}

const LISTS = ['subspecs', 'testspecs', 'appspecs']

// Specification.from_hash of a JSON podspec CocoaPods did not write.
function fromHash(hash, parent, kind) {
  if (hash === null || typeof hash !== 'object' || Array.isArray(hash)) throw new PodError('its podspec is no hash of attributes')
  const refuse = () => {
    throw new PodError('its podspec has a hash with a number for a key, whose place is not known')
  }
  const spec = { attributes: new Map(), subspecs: [], parent, kind }
  for (const [key, value] of Object.entries(hash)) if (!LISTS.includes(key)) spec.attributes.set(key, toMaps(value, refuse))
  // Which of its lists a spec is in tells an app spec alone: a test spec is one with a test_type.
  for (const key of LISTS) {
    const kindOf = (child) => (key === 'appspecs' ? 'app' : (child?.test_type ?? null) === null ? 'library' : 'test')
    if (Array.isArray(hash[key])) spec.subspecs.push(...hash[key].map((child) => fromHash(child, spec, kindOf(child))))
  }
  return spec
}
export const jsonSpecJson = (text) => specJson(fromHash(JSON.parse(text), undefined, 'library'))
