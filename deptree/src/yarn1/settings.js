// The project's .yarnrc and .npmrc as yarn 1 reads them for an install, the .yarnrc's over the .npmrc's,
// and a `--` line of the .yarnrc as a flag. What changes the tree is refused; the rest is where and how
// yarn fetches, and the tree is held to the lockfile's integrities.

import { DeptreeError, quote } from '../error.js'
import { parseNpmrc } from '../npmrc.js'

// yarn 1.22's flags that do not change the tree.
const PASSED = new Set([
  'verbose', 'silent', 'json', 'har', 'emoji', 'no-emoji', 'progress', 'no-progress', 'non-interactive', 'no-node-version-check',
  'offline', 'prefer-offline', 'registry', 'proxy', 'https-proxy', 'network-concurrency', 'network-timeout', 'otp', 'mutex',
  'cache-folder', 'preferred-cache-folder', 'ignore-scripts', 'scripts-prepend-node-path', 'force', 'skip-integrity-check',
  'check-files', 'pure-lockfile', 'frozen-lockfile', 'audit', 'disable-pnp',
])

// Of the options config.getOption reads, those that change the tree, and yarn-path, which runs another
// yarn; global-folder as the project's directory has yarn drop a name listed twice from all but one list
const REFUSED = new Set([
  'ignore-optional', 'production', 'bin-links', 'workspaces-experimental', 'workspaces-nohoist-experimental', 'plugnplay-override',
  'yarn-link-file-dependencies', 'enable-meta-folder', 'experimental-pack-script-packages-in-mirror', 'global-folder', 'yarn-path',
  'yarnPath',
])
const DEFAULTS = new Map([
  ['bin-links', true], ['workspaces-experimental', true], ['workspaces-nohoist-experimental', true], ['ignore-optional', false], ['production', false],
  ['yarn-link-file-dependencies', false], ['enable-meta-folder', false], ['experimental-pack-script-packages-in-mirror', false],
])

const FOLLOWED = new Set(['ignore-engines', 'ignore-platform'])

function flagOf(key) {
  const match = /^--(?:(.*?)\.)?(.*)$/u.exec(key)
  return match === null ? undefined : { command: match[1] ?? '*', name: match[2] }
}

function check(key, value, where, root) {
  const flag = flagOf(key)
  const changes = REFUSED.has(key) && !(DEFAULTS.has(key) && value === DEFAULTS.get(key)) && (key !== 'workspaces-experimental' || root.workspaces)
  if (flag === undefined ? changes : !PASSED.has(flag.name)) throw new DeptreeError(`${quote(key)} is a setting not supported here: it may change what yarn installs`, where)
}

// A key and a value as yarn's parser reads them, one setting after another in a line. The lookahead after a bare key
// keeps it whole, where a shorter one would leave its end for the value.
const SETTING = /("(?:[^"\\]|\\.)+"|(?!true|false)[A-Za-z/.-][^: ,]*(?![^: ,]))(?: *:)? *("(?:[^"\\]|\\.)*"|true|false|\d+|[A-Za-z/.-][^: ,]*) */guy

function settingsOf(line) {
  const found = [...line.matchAll(SETTING)]
  const end = found.reduce((length, [text]) => length + text.length, 0)
  return end === line.length || line[end] === '#' ? found : undefined
}

function unquote(token, where) {
  try {
    return JSON.parse(token)
  } catch {
    throw new DeptreeError('a setting is not a string as JSON writes it', where)
  }
}

const BARE = new Map([['true', true], ['false', false]])

// A line yarn's parser fails on, as `registry https://registry.npmjs.org`, has it read the file as YAML: no value is
// known then, and `stopped` is that line. Else the last line of a key wins, a bare value but true or false undefined.
const YAML_KEY = /^(?:"(?:[^"\\]|\\.)*"|[\w@/.-][^\s":,]*)(?![^\s:])/u

function readYarnrc(text) {
  const settings = new Map()
  let stopped
  for (const [index, raw] of text.replace(/^\uFEFF? */u, '').split(/\r?\n|\r$/u).entries()) {
    const where = `.yarnrc:${index + 1}`
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) {
      // yarn's parser reads no further than an even indent here, and fails on an odd one or a tab.
      const indent = /^ *(?=#|$)/u.exec(raw)?.[0].length ?? 1
      if (indent % 2 === 1) stopped ??= where
      else if (indent > 0 && stopped === undefined) break
      continue
    }
    if (raw.includes('\r')) throw new DeptreeError('a carriage return in a line, which ends one to yarn, is not supported', where)
    if (/^\s/u.test(raw)) throw new DeptreeError('an indented line, which yarn reads into the setting above it, is not supported', where)
    let found = settingsOf(raw)
    if (found === undefined) {
      const key = YAML_KEY.exec(raw)?.[0]
      if (key === undefined) throw new DeptreeError('expected a setting and its value', where)
      stopped ??= where
      found = [[raw, key]]
    }
    for (const [, key, value] of found) {
      const name = key.startsWith('"') ? unquote(key, where) : key
      settings.set(name, { value: value?.startsWith('"') ? unquote(value, where) : BARE.get(value), where })
    }
  }
  if (stopped !== undefined) for (const setting of settings.values()) setting.value = undefined
  return { settings, stopped }
}

export function readSettings({ yarnrc = '', npmrc }, root) {
  const flags = new Set()
  let option
  const { settings, stopped } = readYarnrc(yarnrc)
  for (const [key, setting] of settings) {
    const flag = flagOf(key)
    const name = flag?.name ?? key
    if (!FOLLOWED.has(name)) check(key, setting.value, setting.where, root)
    else if (stopped !== undefined) throw new DeptreeError(`yarn's parser stops at this line, and yarn may read the file as YAML, where ${quote(key)} is not supported`, stopped)
    else if (flag === undefined) {
      // yarn reads the option as truthy or not, a quoted "false" as true.
      if (setting.value === undefined) throw new DeptreeError(`expected true, false or a quoted string for ${quote(key)}`, setting.where)
      if (name === 'ignore-engines') option = Boolean(setting.value)
    } else {
      if (typeof setting.value !== 'boolean') throw new DeptreeError(`expected true or false for ${quote(key)}`, setting.where)
      if (setting.value && (flag.command === '*' || flag.command === 'install')) flags.add(name)
    }
  }
  let npmOption
  for (const { key, value, list, line } of npmrc === undefined ? [] : parseNpmrc(npmrc)) {
    const where = `.npmrc:${line}`
    if (!FOLLOWED.has(key)) check(key, list ? undefined : BARE.get(value), where, root)
    else if (list || (value !== 'true' && value !== 'false')) throw new DeptreeError(`expected true or false for ${quote(key)}`, where)
    else if (key === 'ignore-engines') npmOption = value === 'true'
  }
  return { ignoreEngines: flags.has('ignore-engines') || (option ?? npmOption ?? false), ignorePlatform: flags.has('ignore-platform') }
}
