// As ExternalSources.from_params and cocoapods-downloader read the options a
// Podfile gives `pod`.

import { LockfileError, quote } from '../error.js'
import { checkRefName, checkRepo, isCommit, isHexSha1, isHexSha256, isHttpUrl } from '../names.js'
import { checkerOf } from '../shape.js'
import { checker, entriesOf, itemsOf, refuse, scalarOf, textOf } from './shape.js'

// cocoapods-downloader's strategies, each with the options it takes.
const FILE = ['type', 'flatten', 'sha1', 'sha256', 'headers']
export const DOWNLOADS = {
  __proto__: null,
  git: ['commit', 'tag', 'branch', 'submodules'],
  hg: ['revision', 'tag', 'branch'],
  http: FILE,
  scp: FILE,
  svn: ['revision', 'tag', 'folder', 'externals', 'checkout'],
}
export const fieldOf = (option) => (option === 'type' ? 'fileType' : option)

const BOOLEANS = new Set(['submodules', 'flatten', 'externals', 'checkout'])
// What RemoteFile extracts, by `:type`, which it takes as a symbol or a string alike.
const FILE_TYPES = new Set(['zip', 'tgz', 'tar', 'tbz', 'txz', 'dmg'])
const symbolOrText = (node, where) => (node.type === 'symbol' ? node.value : textOf(node, where))

export const readSha1 = checker(isHexSha1, 'a sha1 in lowercase hex')

const FORMS = {
  __proto__: null,
  sha1: readSha1,
  sha256: checker(isHexSha256, 'a sha256 in lowercase hex'),
  type: checkerOf(symbolOrText)((type) => FILE_TYPES.has(type), 'a type of file CocoaPods extracts'),
}

const isRevision = (revision) => /^\d+$/u.test(revision)

// `given`, as a Podfile may: a hash, short too and in either case, or svn's
// number; `kept`, as `git rev-parse HEAD`, `hg --debug id -i` or `svn export` write.
export const PINS = {
  __proto__: null,
  git: {
    option: 'commit',
    given: checker((commit) => /^[\da-f]{4,64}$/iu.test(commit), 'a commit\'s hash, and locks no commit'),
    kept: isCommit,
    as: 'the full commit hash CocoaPods keeps, as git rev-parse writes it',
  },
  hg: {
    option: 'revision',
    given: checker((revision) => /^[\da-f]{4,40}$/iu.test(revision), 'a changeset\'s hash, and locks no revision'),
    kept: isHexSha1,
    as: 'the full changeset hash CocoaPods keeps, as hg id writes it',
  },
  svn: {
    option: 'revision',
    given: checker(isRevision, 'a revision\'s number, and locks no revision'),
    kept: isRevision,
    as: 'the revision number CocoaPods keeps, as svn export writes it',
  },
}

const URLS = {
  __proto__: null,
  http: checker(isHttpUrl, 'an http(s) URL'),
  scp: checker((url) => url.startsWith('scp://') && URL.canParse(url), 'an scp:// URL'),
}

// From the Podfile's directory, as the Podfile has it, `./`, `..` and a `/` at
// the end and all.
function checkPath(path, where) {
  if (/^(?:\/|[A-Za-z]:)/u.test(path)) throw new LockfileError(`${quote(path)} is absolute, and only reads on the machine that wrote it`, where)
  if (path.startsWith('~')) throw new LockfileError(`${quote(path)} is from a home directory, and only reads on the machine that wrote it`, where)
  if (path.includes('\\') || path.includes('//')) throw new LockfileError(`${quote(path)} is not a path from the Podfile's directory`, where)
  return path
}

// What hg and svn take as an argument of their own: cocoapods-downloader
// refuses one of git's or hg's that starts with `--` or has ` --` in it,
// as an option the command would read, and passes svn's on unread.
const ARGUMENTS = new Set(['revision', 'tag', 'branch', 'folder'])

function readOption(strategy, option, node, where) {
  if (BOOLEANS.has(option)) return scalarOf(node, 'boolean', where)
  if (option === 'headers') return itemsOf(node, where).map(([item, here]) => textOf(item, here))
  if (option in FORMS) return FORMS[option](node, where)
  const value = textOf(node, where)
  if (strategy === 'git' && (option === 'branch' || option === 'tag')) checkRefName(value, where)
  if (strategy !== 'git' && ARGUMENTS.has(option) && (value.startsWith('-') || value.includes(' --'))) {
    throw new LockfileError(`${quote(value)} starts with "-", or has " --" in it, which ${strategy} would read as an option`, where)
  }
  return option === PINS[strategy]?.option ? PINS[strategy].given(node, where) : value
}

const readUrl = (strategy, node, where) => checkRepo((URLS[strategy] ?? textOf)(node, where), where)

// A Podfile may name an option by a string, where CocoaPods reads a symbol.
function readOptions(node, where) {
  const list = []
  const symbols = Object.create(null)
  for (const [key, value, here] of entriesOf(node, where)) {
    if (key.type !== 'symbol' && key.type !== 'string') throw new LockfileError(`the ${key.type} ${String(key.value)} as a key, where a symbol or a string names an option`, here)
    const option = { name: key.value, string: key.type === 'string', node: value, where: here }
    list.push(option)
    if (!option.string) symbols[option.name] = option
  }
  return { list, symbols }
}

function readDownload({ list, symbols: options }, where) {
  const names = Object.keys(options)
  const strategies = names.filter((name) => name in DOWNLOADS)
  if (strategies.length === 0) throw new LockfileError('names no source CocoaPods knows: :podspec, :path, or one of :git, :hg, :http, :scp and :svn', where)
  if (strategies.length > 1) throw new LockfileError(`both :${strategies[0]} and :${strategies[1]}, which CocoaPods reads as no source at all`, where)
  const named = list.find((option) => option.string)
  if (named !== undefined) throw new LockfileError('a key that is not a symbol, which cocoapods-downloader reads as one and the rest of CocoaPods passes over', named.where)
  const [strategy] = strategies
  const other = names.find((name) => name !== strategy && !DOWNLOADS[strategy].includes(name))
  if (other !== undefined) throw new LockfileError(`an option cocoapods-downloader does not take of :${strategy}`, options[other].where)
  const download = { type: strategy, url: readUrl(strategy, options[strategy].node, options[strategy].where) }
  for (const option of DOWNLOADS[strategy]) {
    const given = options[option]
    download[fieldOf(option)] = given === undefined ? undefined : readOption(strategy, option, given.node, given.where)
  }
  return download
}

function readCarried(node, where) {
  if (node?.kind === 'scalar' && (node.type === 'string' || node.type === 'boolean')) return node.value
  throw refuse('a string or a boolean', node, where)
}

// CocoaPods carries and passes over what else is beside a `:podspec` or a
// `:path`, by symbol or by string, as Expo's autolinking names `inhibit_warnings`.
export function readExternalSource(node, where) {
  const options = readOptions(node, where)
  const { symbols } = options
  const type = ['podspec', 'path'].find((name) => name in symbols)
  if (type === undefined) return readDownload(options, where)
  const carried = Object.create(null)
  for (const { name, string, node: value, where: here } of options.list) {
    if (!string && name === type) continue
    if (!string && (name === 'podspec' || name === 'path' || name in DOWNLOADS)) throw new LockfileError(`beside :${type}, which CocoaPods reads alone`, here)
    if (name in carried) throw new LockfileError(`both :${name} and ${quote(name)}, where options has each name once`, here)
    carried[name] = readCarried(value, here)
  }
  const { node: value, where: here } = symbols[type]
  const location = textOf(value, here)
  if (type === 'podspec' && /^https?:/iu.test(location)) URLS.http(value, here)
  else checkPath(location, here)
  return { type, [type]: location, options: carried }
}

export const readCheckout = (node, where) => readDownload(readOptions(node, where), where)
