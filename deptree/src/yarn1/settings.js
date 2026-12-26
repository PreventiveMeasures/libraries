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

// Of the options config.getOption reads, those that change the tree, each by the value it has where not set,
// or undefined for one refused at any; yarn-path runs another yarn, and global-folder as the project's
// directory has yarn drop a name listed twice from all but one list
const REFUSED = new Map([
  ['ignore-optional', false], ['production', false], ['bin-links', true], ['workspaces-experimental', true], ['workspaces-nohoist-experimental', true],
  ['yarn-link-file-dependencies', false], ['enable-meta-folder', false], ['experimental-pack-script-packages-in-mirror', false],
  ['plugnplay-override', undefined], ['global-folder', undefined], ['yarn-path', undefined], ['yarnPath', undefined],
])

const FOLLOWED = new Set(['ignore-engines', 'ignore-platform'])

function flagOf(key) {
  const match = /^--(?:(.*?)\.)?(.*)$/u.exec(key)
  return match === null ? undefined : { command: match[1] ?? '*', name: match[2] }
}

// Without workspaces it changes nothing that they are off, as webpack's .yarnrc has them.
const changes = (key, value, root) => REFUSED.has(key) && (value === undefined || value !== REFUSED.get(key)) && (key !== 'workspaces-experimental' || Boolean(root.workspaces))

function check(key, value, where, root) {
  const flag = flagOf(key)
  if (flag === undefined ? changes(key, value, root) : !PASSED.has(flag.name)) throw new DeptreeError(`${quote(key)} is a setting not supported here: it may change what yarn installs`, where)
}

// .yarnrc as yarn's parser reads it: a key, a `:` or none, and a value, one setting after another; each is
// quoted as JSON writes it, or bare up to a space, a `:` or a `,`, a value a number, true or false by its
// start alone. A key is not empty, nor may a bare one end short of that, so that none is read as a shorter
// one and its value.
const SETTING = /("(?:[^"\\]|\\.)+"|(?!true|false)[A-Za-z/.-][^: ,]*(?![^: ,]))(?: *:)? *("(?:[^"\\]|\\.)*"|true|false|\d+|[A-Za-z/.-][^: ,]*) */uy

function settingsOf(line) {
  const found = []
  SETTING.lastIndex = 0
  while (SETTING.lastIndex < line.length && line[SETTING.lastIndex] !== '#') {
    const match = SETTING.exec(line)
    if (match === null) return undefined
    found.push([match[1], match[2]])
  }
  return found
}

function unquote(token, what, where) {
  try {
    return JSON.parse(token)
  } catch {
    throw new DeptreeError(`${what} is not a string as JSON writes it`, where)
  }
}

const BARE = new Map([['true', true], ['false', false]])

// The last line of a key wins; a bare value but true or false is undefined. A line yarn's parser fails on,
// such as `registry https://registry.npmjs.org`, has yarn read the file as YAML: then no value is known,
// `stopped` the first such line's place.
const YAML_KEY = /^(?:"(?:[^"\\]|\\.)*"|[\w@/.-][^\s":,]*)(?![^\s:])/u

function readYarnrc(text) {
  const settings = new Map()
  let stopped
  for (const [index, raw] of text.replace(/^\uFEFF/u, '').split(/\r?\n|\r$/u).entries()) {
    const where = `.yarnrc:${index + 1}`
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) {
      // Before a comment or a line's end, spaces are an indent, but on the first line: yarn's parser fails on
      // an odd number of them, and at an even one it has read all it reads.
      const spaces = /^ *(?=#|$)/u.exec(raw)?.[0].length
      if (spaces === 0 || (index === 0 && spaces > 0)) continue
      if (stopped === undefined && spaces % 2 === 0) break
      stopped ??= where
      continue
    }
    if (raw.includes('\r')) throw new DeptreeError('a carriage return in a line, which ends one to yarn, is not supported', where)
    if (/^\s/u.test(raw)) throw new DeptreeError('an indented line, which yarn reads into the setting above it, is not supported', where)
    let found = settingsOf(raw)
    if (found === undefined) {
      const key = YAML_KEY.exec(line)?.[0]
      if (key === undefined) throw new DeptreeError('expected a setting and its value', where)
      stopped ??= where
      found = [[key]]
    }
    for (const [key, value] of found) {
      const name = key.startsWith('"') ? unquote(key, 'a setting', where) : key
      settings.set(name, { value: value?.startsWith('"') ? unquote(value, 'a setting', where) : BARE.get(value), where })
    }
  }
  if (stopped !== undefined) for (const setting of settings.values()) setting.value = undefined
  return { settings, stopped }
}

export function readSettings({ yarnrc = '', npmrc = '' }, root) {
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
  for (const { key, value, list, line } of parseNpmrc(npmrc)) {
    const where = `.npmrc:${line}`
    if (!FOLLOWED.has(key)) check(key, list ? undefined : BARE.get(value), where, root)
    else if (list || (value !== 'true' && value !== 'false')) throw new DeptreeError(`expected true or false for ${quote(key)}`, where)
    else if (key === 'ignore-engines') npmOption = value === 'true'
  }
  return { ignoreEngines: flags.has('ignore-engines') || (option ?? npmOption ?? false), ignorePlatform: flags.has('ignore-platform') }
}
