// npm writes a field only where it has a value: no empty list, no false flag, no empty string.

import { LockfileError, at, quote } from '../error.js'
import { checkName, checkRegistryTarball, checkRelative, checkRepo, checkVersion, isCommit, isHttpUrl, isSegment, isWithin, readIntegrities } from '../names.js'
import { arrayOf, boolean, field, flag, mapping, record, refuse, text, textMap, texts } from '../shape.js'
import { fromHostedUrl } from './hosted.js'
import { GIT_PROTOCOL, isTarball } from './spec.js'

export const FLAGS = ['dev', 'optional', 'devOptional', 'peer']

const MANIFEST = [
  'name', 'version', 'dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta',
  'bundleDependencies', 'acceptDependencies', 'funding', 'engines', 'os', 'cpu', 'libc', 'license',
  'hasInstallScript', 'bin', 'deprecated', 'workspaces', ...FLAGS,
]
const FIELDS = {
  link: ['link', 'resolved'],
  importer: [...MANIFEST, 'devDependencies'],
  package: [...MANIFEST, 'resolved', 'integrity', 'inBundle'],
}

const REFUSED = {
  hasShrinkwrap: 'a shrinkwrap of its own, which is not supported',
  extraneous: 'nothing leads to it, and npm prunes it rather than install it',
}

function filled(value, where) {
  if (typeof value === 'object' && value !== null && Object.keys(value).length === 0) {
    throw new LockfileError(`expected what npm writes, which leaves an empty ${Array.isArray(value) ? 'sequence' : 'mapping'} out`, where)
  }
  return value
}

const filledMapping = (read) => (value, where) => mapping(filled(value, where), where, read)

const specs = (value, where) => textMap(filled(value, where), where, checkName)
const readName = (value, where) => checkName(text(value, where), where)
const names = (value, where) => texts(filled(value, where), where, checkName)
const strings = (value, where) => texts(filled(value, where), where)

// One string in place of a sequence, which npm writes as the package has it.
const orOne = (read) => (value, where) => (typeof value === 'string' ? [text(value, where)] : read(value, where))

// npm-install-checks takes one string for a list of it.
const platforms = orOne(strings)

// A sequence of what `item` reads, or else what `read` does.
const listOr = (item, read) => (value, where) => (Array.isArray(value) ? arrayOf(item)(filled(value, where), where) : read(value, where))

// Old manifests have a sequence of strings.
const stringsOr = (read) => listOr(text, read)

// What else the package.json says of a peer, npm writes as it is and passes over.
const peersMeta = filledMapping((item, where, name) => {
  checkName(name, where)
  return { optional: field(record(item, where), 'optional', where, boolean) ?? false }
})

// npm reads the type and the URL, and passes over whatever else the package.json says.
function funding(value, where) {
  if (typeof value === 'string') return text(value, where)
  record(filled(value, where), where)
  return { type: field(value, 'type', where, text), url: field(value, 'url', where, text) }
}
const readFunding = listOr(funding, funding)

// Old packages list licenses in a sequence, of names or of a type and a URL each, which npm writes as the package
// has it (tv4 1.3.0); one of a type alone, it writes as that type.
const readLicense = listOr(funding, text)

// A bin as npm-normalize-package-bin leaves it, as npm writes one: its name a segment with no `:`, its target a
// path within the package, on Windows too, which a `/` may end. bin-links reads any other otherwise than as
// written, and a reader that does not normalize it may link a name or a target outside the package.
function readBin(target, where, name) {
  if (!isSegment(name) || /[/:]/u.test(name)) throw new LockfileError(`${quote(name)} is not the name of a bin, as npm writes one`, where)
  if (!isWithin(text(target, where).replace(/\/$/u, ''))) throw new LockfileError(`${quote(target)} is not a path within the package, as npm writes a bin's`, where)
  return target
}

// Globs, or the `packages` of them, which @npmcli/map-workspaces reads.
const readWorkspaces = stringsOr((value, where) => {
  record(filled(value, where), where, ['packages', 'nohoist'])
  field(value, 'nohoist', where, strings)
  return strings(value.packages, at(where, 'packages'))
})

const READERS = Object.entries({
  dependencies: specs,
  optionalDependencies: specs,
  peerDependencies: specs,
  // Written as the manifest has it, empty too.
  devDependencies: (value, where) => textMap(value, where, checkName),
  peerDependenciesMeta: peersMeta,
  acceptDependencies: specs,
  bundleDependencies: names,
  funding: readFunding,
  // Engines in a sequence, or in one string, as qs 5.2.0 has them, npm finds none in.
  engines: orOne(stringsOr((value, where) => textMap(filled(value, where), where))),
  os: platforms,
  cpu: platforms,
  libc: platforms,
  license: readLicense,
  bin: filledMapping(readBin),
  // The registry has `true` for the message of a few, which npm writes, and prints as the message.
  deprecated: (value, where) => (value === true ? 'true' : text(value, where)),
  workspaces: readWorkspaces,
})

export const withDevOptional = (flags) => ({ ...flags, devOptional: flags.devOptional || flags.dev || flags.optional })

export function readFlags(entry, where) {
  const flags = Object.fromEntries(FLAGS.map((name) => [name, flag(entry[name], at(where, name))]))
  if (flags.devOptional && (flags.dev || flags.optional)) throw new LockfileError('set beside dev or optional, where npm leaves it out', at(where, 'devOptional'))
  return flags
}

// npm checks a tarball with the strongest of its integrities.
export const readIntegrity = (value, where) => readIntegrities(value, where) && value

export function checkTarball(tarball, where) {
  if (tarball.startsWith('file:')) {
    if (!isTarball(tarball)) throw new LockfileError(`${quote(tarball)} is a directory, which npm packs again at every install: not supported`, where)
    checkRelative(tarball.slice(5), where)
    return
  }
  if (!isHttpUrl(tarball)) throw new LockfileError(`${quote(tarball)} is not an http(s) URL, a file: tarball or a git URL`, where)
  if (fromHostedUrl(tarball) !== undefined) throw new LockfileError(`${quote(tarball)} is a repository to npm, which it reads as one on a git host`, where)
}

export function readResolution(entry, where, name, version) {
  const resolvedAt = at(where, 'resolved')
  const resolved = field(entry, 'resolved', where, text)
  const integrity = field(entry, 'integrity', where, readIntegrity)
  if (resolved === undefined) return integrity === undefined ? undefined : { type: 'tarball', tarball: undefined, integrity }
  // npm writes an integrity of a repository asked for by its commit, and checks nothing with it, so none is given.
  if (GIT_PROTOCOL.test(resolved)) {
    const sep = resolved.lastIndexOf('#')
    if (sep === -1 || !isCommit(resolved.slice(sep + 1))) throw new LockfileError(`expected a full commit hash after the "#" of ${quote(resolved)}`, resolvedAt)
    return { type: 'git', repo: checkRepo(resolved.slice(0, sep), resolvedAt), commit: resolved.slice(sep + 1) }
  }
  checkTarball(resolved, resolvedAt)
  if (!resolved.startsWith('file:')) checkRegistryTarball(resolved, name, version, resolvedAt)
  if (integrity === undefined) throw new LockfileError('expected an integrity, which npm checks the tarball with', where)
  return { type: 'tarball', tarball: resolved, integrity }
}

// npm writes `''` for the project's own, as a key of `packages` is.
export function readLink(entry, where) {
  record(entry, where, FIELDS.link, REFUSED)
  if (entry.link !== true) throw refuse('true', entry.link, at(where, 'link'))
  return entry.resolved === '' ? '' : checkRelative(entry.resolved, at(where, 'resolved'))
}

// `folder` is the name its location gives it, undefined for the project's own.
export function readEntry(entry, where, kindOf, folder) {
  record(entry, where, FIELDS[kindOf], REFUSED)
  const read = Object.create(null)
  for (const [key, reader] of READERS) read[key] = field(entry, key, where, reader)
  if (kindOf === 'importer' && folder !== undefined && read.bundleDependencies !== undefined) {
    throw new LockfileError('a bundle of a directory, which is not supported', at(where, 'bundleDependencies'))
  }
  // The project and a directory may have any name, as npm installs neither by it. A directory linked under another
  // name than its own npm writes with its own even where its folder has it, until it loads the lockfile again.
  const name = field(entry, 'name', where, kindOf === 'package' ? readName : text)
  if (kindOf === 'package' && name === folder) throw new LockfileError('the name of its folder, which npm leaves out', at(where, 'name'))
  const version = field(entry, 'version', where, kindOf === 'package' ? checkVersion : text)
  // npm leaves out the version of a repository's package.json that has none.
  if (kindOf === 'package' && version === undefined && !GIT_PROTOCOL.test(field(entry, 'resolved', where, text) ?? '')) {
    throw new LockfileError('expected a version, which only a package from a git repository is read without', at(where, 'version'))
  }
  const pkg = { name: name ?? folder, version, ...read, hasInstallScript: flag(entry.hasInstallScript, at(where, 'hasInstallScript')), flags: readFlags(entry, where) }
  if (kindOf === 'package') {
    pkg.resolution = readResolution(entry, where, pkg.name, version)
    pkg.integrity = entry.integrity
    pkg.inBundle = flag(entry.inBundle, at(where, 'inBundle'))
  }
  return pkg
}
