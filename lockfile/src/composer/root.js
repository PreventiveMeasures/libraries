// The content-hash Locker::isFresh compares, and the root as RootPackageLoader
// loads it, whose version, where none is given, Composer guesses from git.

import { LockfileError, at, quote } from '../error.js'
import { refuse, string } from '../shape.js'
import { decodeJson, encodeJson } from './json.js'
import { md5 } from './md5.js'
import { LINKS, checkName, isPlatform, plain, readVersion } from './package.js'
import { compareKeys, lower } from './php.js'
import { checkSchema } from './schema.js'
import { normalize, parseConstraints } from './semver.js'

export const WHERE = 'composerJson'

// The root at the version composer.json does not give: what requires it, any
// version meets.
export const GUESSED = Object.freeze({ all: true })

// Locker::getContentHash: of these keys, and config.platform.
const RELEVANT = ['name', 'version', 'require', 'require-dev', 'conflict', 'replace', 'provide', 'minimum-stability', 'prefer-stable', 'repositories', 'extra']

function contentHash(config) {
  const relevant = new Map(RELEVANT.filter((key) => config.has(key)).map((key) => [key, config.get(key)]))
  const settings = config.get('config')
  const platform = settings instanceof Map ? settings.get('platform') : undefined
  if (platform !== undefined && platform !== null) relevant.set('config', new Map([['platform', platform]]))
  return md5(encodeJson(new Map([...relevant].sort(([a], [b]) => compareKeys(a, b)))))
}

// ValidatingArrayLoader::hasPackageNamingError, which RootPackageLoader holds
// the root's name to, and each name it links to but a platform package's.
function checkRootName(value, where) {
  const name = checkName(value, where)
  if (/[A-Z]/u.test(name)) throw new LockfileError(`${quote(name)} has capitals, which Composer refuses in composer.json`, where)
  return name
}

// RootPackageLoader::extractAliases: the first `version as alias` of a
// requirement, the whole of it or a part of it `|` or `,` sets apart. Found by
// its ` as `, and the version read back from there: Composer reads on from each
// `|` and `,`, and a `#` to the next space, which would be quadratic.
const ALIAS = /(?<! )(?= +as )(?<=(?:^|[,|] *)([^,\t\n\v\f\r #|]+)(?:#[^ ]+)?) +as +([^,\t\n\v\f\r |]+)(?:$| *\|| *,)/u

// ArrayLoader::parseLinks, with what RootPackageLoader refuses.
function readLinks(config, key, name, version) {
  const value = config.get(key)
  if (value === undefined) return []
  if (!(value instanceof Map)) throw refuse('a mapping', value, at(WHERE, key))
  const byTarget = new Map()
  for (const [written, constraint] of value) {
    const target = lower(written)
    const where = at(at(WHERE, key), written)
    if (!isPlatform(written)) checkRootName(written, where)
    plain(string(constraint, where), where)
    const parsed = constraint === 'self.version' ? (version === undefined ? GUESSED : parseConstraints(version.pretty)) : parseConstraints(constraint)
    if (parsed === undefined) throw new LockfileError(`${quote(constraint)} is not a version constraint Composer reads`, where)
    if (key === 'require' || key === 'require-dev') {
      const alias = ALIAS.exec(constraint)
      if (alias === null ? constraint.includes(' as ') : normalize(alias[1]) === undefined || normalize(alias[2]) === undefined) throw new LockfileError(`${quote(constraint)} is not an alias of one version as another, which Composer refuses`, where)
      if (target === name) throw new LockfileError('the root itself, which Composer refuses', where)
    }
    byTarget.set(target, { target, pretty: constraint, constraint: parsed })
  }
  return [...byTarget.values()]
}

function decode(text) {
  if (typeof text !== 'string') throw new TypeError('composerJson: expected the text of composer.json')
  const config = decodeJson(text, WHERE)
  if (!(config instanceof Map)) throw new LockfileError('expected an object', WHERE)
  return config
}

export const contentHashOf = (text) => contentHash(decode(text))

export function readComposerJson(text) {
  const config = decode(text)
  checkSchema(config, WHERE)
  const name = config.has('name') ? checkRootName(config.get('name'), at(WHERE, 'name')) : '__root__'
  const pretty = config.get('version')
  const version = pretty === undefined ? undefined : { pretty, normalized: readVersion(pretty, at(WHERE, 'version')) }
  const links = Object.create(null)
  for (const [field, key] of Object.entries(LINKS)) links[field] = readLinks(config, key, name, version)
  // What a branch alias is read from, as a locked package has it.
  const extra = config.get('extra')
  const aliases = extra instanceof Map ? extra.get('branch-alias') : undefined
  const pkg = { version: pretty, extra: { 'branch-alias': aliases instanceof Map ? Object.fromEntries(aliases) : aliases }, defaultBranch: config.get('default-branch') === true }
  return { contentHash: contentHash(config), name, version: version?.normalized, links, pkg }
}
