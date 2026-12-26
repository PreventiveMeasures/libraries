// A build setting of one of the app's targets, as Xcodeproj resolves it for CocoaPods: the target's own over the
// project's, and each over that of the .xcconfig its configuration is based on.

import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'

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

// Xcodeproj's Config#to_hash: the settings of an .xcconfig over those of the files it includes, and the labels of the
// Pods targets whose are among them. Those are not read: they may not be written yet, or be of other pods.
export function readXcconfig(path, configuration, above = []) {
  const label = labelOf(path, configuration)
  const found = { labels: label === undefined ? [] : [label], settings: {} }
  if (label !== undefined || above.includes(path) || !existsSync(path)) return found
  const own = {}
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const text = line.split('//', 1)[0]
    const included = /#include\??\s*"(.+)"/u.exec(text)?.[1]
    if (included !== undefined) {
      const file = resolve(dirname(path), included.endsWith('.xcconfig') ? included : `${included}.xcconfig`)
      const { labels, settings } = readXcconfig(file, configuration, [...above, path])
      found.labels.push(...labels)
      Object.assign(found.settings, settings)
    }
    // A setting of a condition, as of an SDK, is another to Xcodeproj.
    const [, key, value] = (included === undefined && /^([^=[]+)=(.*)/u.exec(text)) || []
    if (key !== undefined) own[key.trim()] = value.trim().replaceAll(INHERITED, (word) => own[key.trim()] ?? word)
  }
  Object.assign(found.settings, own)
  return found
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
