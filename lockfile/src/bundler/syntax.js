// The layout of Bundler's LockfileGenerator. Bundler's LockfileParser skips a
// line or a section it does not know, and reads one of another indentation as
// something else.

import { LockfileError, quote } from '../error.js'
import { UNWRITTEN, advance, fail, indentOf, lines } from '../lines.js'

const CONFLICT = /<<<<<<<|=======|>>>>>>>|\|{7}/u

// SECTIONS in the order Bundler writes them. RUBY VERSION and BUNDLED WITH are
// three spaces in from Bundler 2, two from Bundler 4.
const SOURCES = new Set(['GIT', 'PATH', 'GEM'])
const SECTIONS = { PLATFORMS: [2], DEPENDENCIES: [2], CHECKSUMS: [2], 'RUBY VERSION': [2, 3], 'BUNDLED WITH': [2, 3] }
const ORDER = Object.keys(SECTIONS)

function expectIndent(line, expected, number) {
  const indent = indentOf(line)
  if (!expected.includes(indent)) throw fail(`expected ${expected.join(' or ')} spaces of indentation, found ${indent}`, number)
  return line.slice(indent)
}

// Split at the first `-` within the parentheses, as Bundler splits it.
const LOCK_NAME = /^([^\s()]+) \(([^\s()]+)\)(?: (\S+))?$/u

export function splitLockName(text, number, checksum) {
  const match = LOCK_NAME.exec(text)
  if (match === null || (!checksum && match[3] !== undefined)) throw fail(`expected a gem as "name (version)", found ${quote(text)}`, number)
  const [, name, both, rest] = match
  const sep = both.indexOf('-')
  return { name, version: sep === -1 ? both : both.slice(0, sep), platform: sep === -1 ? undefined : both.slice(sep + 1), checksum: rest, number }
}

const DEPENDENCY = /^([^\s()!]+)(?: \(([^()]+)\))?(!)?$/u

export function splitDependency(text, number, pinned) {
  const match = DEPENDENCY.exec(text)
  if (match === null || (!pinned && match[3] !== undefined)) throw fail(`expected a dependency as "name" or "name (requirement)", found ${quote(text)}`, number)
  return { name: match[1], requirements: match[2]?.split(', ') ?? [], pinned: match[3] !== undefined }
}

const OPTION = /^ {2}([a-z]+): (.+)$/u

function readSource(src) {
  const { line: type, number } = src
  const options = []
  for (advance(src); ; advance(src)) {
    const option = OPTION.exec(src.line ?? '')
    if (option === null) break
    options.push({ key: option[1], value: option[2], number: src.number })
  }
  if (src.line !== '  specs:') throw fail(`expected an option, "key: value", or "specs:", two spaces in, found ${src.line === undefined ? 'the end of the file' : quote(src.line)}`, src.number)
  const specs = []
  for (advance(src); src.line?.startsWith(' '); advance(src)) {
    const text = expectIndent(src.line, [4, 6], src.number)
    if (src.line.length - text.length === 4) {
      specs.push({ ...splitLockName(text, src.number, false), dependencies: [] })
      continue
    }
    if (specs.length === 0) throw fail('a dependency before any spec', src.number)
    specs.at(-1).dependencies.push(splitDependency(text, src.number, false))
  }
  return { type, number, options, specs }
}

function readLines(src, indents) {
  const list = []
  for (advance(src); src.line?.startsWith(' '); advance(src)) {
    const text = expectIndent(src.line, indents, src.number)
    list.push({ text, indent: src.line.length - text.length, number: src.number })
  }
  return list
}

// One Bundler writes both, at one indentation.
function checkVersionsIndent(sections) {
  const [ruby, bundled] = ['RUBY VERSION', 'BUNDLED WITH'].map((name) => sections.get(name)?.lines[0])
  if (ruby !== undefined && bundled !== undefined && ruby.indent !== bundled.indent) throw fail(`${ruby.indent} spaces of indentation, and ${bundled.indent} under BUNDLED WITH`, ruby.number)
}

export function readSections(text) {
  const conflict = CONFLICT.exec(text)?.[0]
  if (conflict !== undefined) throw new LockfileError(`${quote(conflict)}, which Bundler reads as a merge conflict`)
  if (text === '') throw new LockfileError('an empty lockfile, which Bundler reads as none')
  if (!text.endsWith('\n')) throw new LockfileError('no line end after the last line, where Bundler ends every line')
  const src = lines(text, UNWRITTEN)
  const sources = []
  const sections = new Map()
  let last
  for (advance(src); src.line !== undefined;) {
    const { line, number } = src
    if (line === '' || line.startsWith(' ')) throw fail(line === '' ? 'a blank line, where Bundler writes one between sections alone' : 'expected a section, at column 0', number)
    if (line === 'PLUGIN SOURCE') throw fail('a plugin source, which only its plugin can read, and which is not read here', number)
    if (SOURCES.has(line)) {
      if (last !== undefined) throw fail(`a ${line} source after ${last}, where Bundler writes the sources first`, number)
      if (line !== 'GEM' && sources.at(-1)?.type === 'GEM') throw fail(`a ${line} source after a GEM one, where Bundler writes the GEM sources last`, number)
      sources.push(readSource(src))
    } else {
      const index = ORDER.indexOf(line)
      if (index === -1) throw fail(`${quote(line)} is not a section Bundler writes`, number)
      if (sections.has(line)) throw fail(`a second ${line}`, number)
      if (index < ORDER.indexOf(last)) throw fail(`${line} after ${last}, where Bundler writes it before`, number)
      last = line
      sections.set(line, { number, lines: readLines(src, SECTIONS[line]) })
    }
    if (src.line === undefined) break
    if (src.line !== '') throw fail(`expected a blank line before ${quote(src.line)}`, src.number)
    advance(src)
    if (src.line === undefined) throw fail('a blank line at the end, where Bundler writes none', src.number)
  }
  checkVersionsIndent(sections)
  return { sources, sections }
}
