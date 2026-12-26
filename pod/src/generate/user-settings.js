// A build setting of one of the app's targets, as Xcodeproj resolves it for CocoaPods: the target's own over the
// project's, and each over that of the .xcconfig its configuration is based on.

import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'

const KEYWORDS = new Set(['$(inherited)', '${inherited}'])
const INHERITED = /\$(?:\(inherited\)|\{inherited\})/gu
const VARIABLE = /\$(?:\(([a-zA-Z0-9_]+)\)|\{([a-zA-Z0-9_]+)\})/u

// The Pods target's label, by Target#xcconfig_path: `<label>.<configuration, lower case, `/` as `-`>.xcconfig`.
// Either may have a period; where the file is of another configuration, as one copied in Xcode since, the last
// part before `.xcconfig` is taken for its name.
function labelOf(path, configuration) {
  const name = basename(path)
  const suffix = `.${configuration.replaceAll('/', '-').toLowerCase()}.xcconfig`
  if (name.startsWith('Pods-') && name.endsWith(suffix)) return name.slice(0, -suffix.length)
  return /^(Pods-.+)\.[^.]+\.xcconfig$/u.exec(name)?.[1]
}

// Xcodeproj's Config#to_hash: the settings of an .xcconfig over those of the files it includes. `label` is that of the
// Pods target it is of, and `included` those of the ones it includes. A Pods target's is not read: it may not be
// written yet, or be of other pods.
export function readXcconfig(path, configuration, above = []) {
  const label = labelOf(path, configuration)
  const found = { label, included: [], settings: {} }
  if (label !== undefined || above.includes(path) || !existsSync(path)) return found
  const own = {}
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const text = line.split('//', 1)[0]
    const included = /#include\??\s*"(.+)"/u.exec(text)?.[1]
    if (included !== undefined) {
      const file = resolve(dirname(path), included.endsWith('.xcconfig') ? included : `${included}.xcconfig`)
      const one = readXcconfig(file, configuration, [...above, path])
      found.included.push(...(one.label === undefined ? one.included : [one.label]))
      Object.assign(found.settings, one.settings)
    }
    // A setting of a condition, as of an SDK, is another to Xcodeproj.
    const [, key, value] = (included === undefined && /^([^=[]+)=(.*)/u.exec(text)) || []
    if (key !== undefined) own[key.trim()] = value.trim().replaceAll(INHERITED, (word) => own[key.trim()] ?? word)
  }
  // One that is `$(inherited)` alone says nothing over what is included.
  Object.assign(found.settings, Object.fromEntries(Object.entries(own).filter(([, value]) => !KEYWORDS.has(value))))
  return found
}

// PBXNativeTarget#resolved_build_setting where no .xcconfig is asked for: the target's own as it is written, with the
// project's for `$(inherited)`, else the project's.
export function writtenSetting([project, own], key) {
  const [outer, value] = [project[key], own[key]]
  if (value === undefined || outer === undefined) return value ?? outer
  if (Array.isArray(value)) return value.flatMap((one) => (KEYWORDS.has(one) ? outer : one))
  return value.replaceAll(INHERITED, () => [outer].flat().join(' '))
}

// XCBuildConfiguration#resolve_build_setting: `levels` are the settings that apply, each over the one before. One
// whose value comes back to itself is as not set.
export function resolveSetting(levels, key, within = []) {
  let value
  for (const level of levels.filter((one) => one[key] !== undefined)) {
    let text = [level[key]].flat().join(' ')
    for (let match = VARIABLE.exec(text); match !== null; match = VARIABLE.exec(text)) {
      const name = match[1] ?? match[2]
      if (name === key || within.includes(name)) {
        text = value
        break
      }
      const inner = (name === 'inherited' ? value : resolveSetting(levels, name, [...within, key])) ?? ''
      text = text.replace(match[0], () => inner)
    }
    value = text
  }
  return value
}
