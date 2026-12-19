// As each of Bundler's sources writes its options in to_lock.

import { LockfileError, at, quote } from '../error.js'
import { fail } from '../lines.js'
import { checkRefName, checkRelative, checkRemote, isCommit, isHttpUrl } from '../names.js'
import { compareCodePoints } from '../order.js'
import { field } from '../shape.js'

// In the order Bundler writes them; it always writes the first `required`.
const OPTIONS = {
  GIT: { order: ['remote', 'revision', 'ref', 'branch', 'tag', 'submodules', 'glob'], required: 2 },
  PATH: { order: ['remote', 'glob'], required: 1 },
  GEM: { order: ['remote'], required: 0 },
}

const DEFAULT_GLOB = '{,*,*/*}.gemspec'

function readOptions({ type, number, options }) {
  const { order, required } = OPTIONS[type]
  const values = Object.create(null)
  let next = 0
  for (const { key, value, number: line } of options) {
    const index = order.indexOf(key)
    if (index === -1) throw fail(`${quote(key)} is not an option Bundler writes for a ${type} source`, line)
    if (key in values) throw fail(type === 'GEM' ? 'a second remote: Bundler fetches each gem of the source from either, and the lockfile does not say which' : `a second ${key}`, line)
    if (index < next) throw fail(`${key} after ${order[next - 1]}, where Bundler writes it before`, line)
    if (value.trim() !== value) throw fail(`${quote(value)} has a space at an end, which no ${key} Bundler writes has`, line)
    next = index + 1
    values[key] = value
  }
  const missing = order.slice(0, required).find((key) => !(key in values))
  if (missing !== undefined) throw fail(`a ${type} source without its ${missing}`, number)
  return values
}

// A backslash is an escape to Ruby's glob and a separator to Windows.
const OUTSIDE = /\\|(?:^|[/{,])\.\.(?=$|[/},])|(?:^|[{,])(?:\/|[A-Za-z]:)/u

function readGlob(value, where) {
  if (value === DEFAULT_GLOB) throw new LockfileError(`${quote(value)}, which Bundler reads by where none is written, and does not write`, where)
  if (value !== undefined && OUTSIDE.test(value)) throw new LockfileError(`${quote(value)} reaches out of the source, which Bundler globs its gemspecs from`, where)
  return value
}

// Bundler before 2.2.33 clones the remote with no `--` before it.
function readGit(values, where) {
  const { remote } = values
  if (remote.endsWith('/')) throw new LockfileError(`${quote(remote)} ends in "/", which Bundler 2.4 and later drop as they read it, and 2.2 and 2.3 keep`, at(where, 'remote'))
  checkRemote(remote, at(where, 'remote'))
  const { revision, ref } = values
  if (!isCommit(revision)) throw new LockfileError(`${quote(revision)} is not a full commit hash`, at(where, 'revision'))
  if (ref !== undefined && /\s/u.test(ref)) throw new LockfileError(`${quote(ref)} is not a reference git reads`, at(where, 'ref'))
  if (ref?.startsWith('-')) throw new LockfileError(`${quote(ref)} starts with "-", which git reads as an option`, at(where, 'ref'))
  if (ref !== undefined && isCommit(ref) && ref !== revision) throw new LockfileError(`the commit ${ref}, and the revision another`, at(where, 'ref'))
  if (values.submodules !== undefined && values.submodules !== 'true') throw new LockfileError(`expected "true", found ${quote(values.submodules)}`, at(where, 'submodules'))
  return {
    type: 'git',
    remote,
    revision,
    ref,
    branch: field(values, 'branch', where, checkRefName),
    tag: field(values, 'tag', where, checkRefName),
    submodules: values.submodules === 'true',
    glob: readGlob(values.glob, at(where, 'glob')),
  }
}

// Bundler writes a path from `~` from the lockfile's directory, though it reads
// one so written from the home directory of whoever runs it.
function readPath(values, where) {
  const here = at(where, 'path')
  if (values.remote.startsWith('/')) throw new LockfileError(`${quote(values.remote)} is an absolute path, which is the path on one machine alone`, here)
  if (values.remote.startsWith('~')) throw new LockfileError(`${quote(values.remote)} is a path from a home directory, which Bundler writes from the lockfile's`, here)
  return { type: 'path', path: checkRelative(values.remote, here), glob: readGlob(values.glob, at(where, 'glob')) }
}

// RubyGems fetches from these as from a server. A file: URL of no host, so that
// it is one path to every reader.
function isNormalUrl(remote) {
  const url = URL.parse(remote)
  return url !== null && url.href === remote && (url.protocol === 'file:' ? url.host === '' : url.protocol === 's3:' && url.host !== '')
}

// Bundler 2.4 and older write the credentials the Gemfile gives it.
function readGem(values, where) {
  const { remote } = values
  if (remote === undefined) return { type: 'gem', remote }
  if (!isHttpUrl(remote) && !isNormalUrl(remote)) throw new LockfileError(`${quote(remote)} is not an http(s) URL, or a file: or s3: URL in normal form`, at(where, 'remote'))
  if (!remote.endsWith('/')) throw new LockfileError(`${quote(remote)} does not end in "/", as Bundler writes a source`, at(where, 'remote'))
  return { type: 'gem', remote }
}

const READERS = { GIT: readGit, PATH: readPath, GEM: readGem }

// Bundler sorts git and path sources by identifier, of which the lockfile has
// this much: none where it leaves out credentials or lowers a scheme's capitals.
// A path source's is the path as the Gemfile gives it, absolute or from the
// directory of an eval_gemfile's file, where the lockfile writes one from its
// own: so of the order of two, the lockfile says nothing, but of one and a git
// source, its start says it all.
function orderKey(source) {
  if (source.type === 'gem') return undefined
  if (source.type === 'path') return 'source at `'
  const url = /^([A-Za-z][\w+.-]*):\/\/([^/]*)/u.exec(source.remote)
  return url !== null && (/[A-Z]/u.test(url[1]) || url[2].includes('@')) ? undefined : `${source.remote} (`
}

const describe = (source) => `the ${source.type} source ${quote(source.remote ?? source.path)}`

// By code point, as Ruby compares strings. GEM sources sort by their URLs with
// the Gemfile's credentials, which the lockfile leaves out, so are not checked.
function checkOrder(sources, raw) {
  let prior
  for (const [index, source] of sources.entries()) {
    const key = orderKey(source)
    if (key === undefined) continue
    if (prior !== undefined && compareCodePoints(key, prior.key) < 0) throw fail(`${describe(source)} after ${describe(prior.source)}, where Bundler sorts them the other way`, raw[index].number)
    prior = { key, source }
  }
}

// Of no remote, the Gemfile's own GEM source is first, as `locally installed
// gems` sorts before any URL, and alone, as any other is a `source` block's.
function readLocal(sources, raw) {
  const first = sources.findIndex((source) => source.type === 'gem')
  if (first === -1) throw new LockfileError('no GEM source, which Bundler always writes')
  const own = sources[first].remote === undefined
  const late = sources.findIndex((source, index) => index > first && source.type === 'gem' && source.remote === undefined)
  if (late !== -1) throw fail(own ? 'a second GEM source of no remote, where Bundler writes one, the Gemfile\'s own' : 'a GEM source of no remote after one of a remote, where Bundler writes it first', raw[late].number)
  return own ? first : -1
}

// `local`: the index of the Gemfile's own GEM source where it has no remote, else -1.
export function readSources(raw) {
  const sources = raw.map((source, index) => READERS[source.type](readOptions(source), `sources[${index}]`))
  checkOrder(sources, raw)
  return { sources, local: readLocal(sources, raw) }
}
