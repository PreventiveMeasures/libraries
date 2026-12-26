import { MAX_LINE } from '../lines.js'
import { YamlError, excerpt } from './error.js'
import { unescapeDouble } from './scalar.js'

const MAX_EXPANDED = 2 ** 20
const MAX_EXPANDED_DEPTH = 128
// Lines joined into one text are held, as each line is, to what V8's regex engine reads without running out of
// stack, which half as much again could.
const MAX_JOINED = 4 * MAX_LINE

function checkJoined(length, line) {
  if (length > MAX_JOINED) throw new YamlError(`a value of more than ${MAX_JOINED} characters over its lines`, line.number)
}

const isMarker = (line) => line.indent === 0 && /^(?:---|\.\.\.)(?: |$)/u.test(line.text)

// YAML refuses a tab that indents, and GitHub's workflows have them in scripts.
export function noTab(line) {
  if (line.text.includes('\t')) throw new YamlError('U+0009 is not allowed outside a block scalar', line.number)
}

// YAML holds what follows an anchor to be no alias.
export function readAnchor(text, line) {
  if (!text.startsWith('&')) return { anchor: null, rest: text }
  const m = /^&([^ ,[\]{}]+)(?: +|$)/u.exec(text)
  if (m === null) throw new YamlError(`expected an anchor's name, found ${excerpt(text)}`, line)
  const rest = text.slice(m[0].length)
  if (rest.startsWith('*')) throw new YamlError('an alias with an anchor is not supported', line)
  return { anchor: m[1], rest }
}

// While its node is read, an anchor's name is held: an alias to it there is a cycle to YAML, and later aliases of
// the same name anchored again there name the inner node to some readers, the outer to others.
export function anchored(doc, name, line, read) {
  if (doc.open.has(name)) throw new YamlError(`anchor ${excerpt(`&${name}`)} again inside the node it names is not supported`, line)
  doc.open.add(name)
  const value = read()
  doc.open.delete(name)
  doc.anchors.set(name, value)
  return value
}

// Not a copy, as js-yaml reads it.
export function readAlias(doc, text, line) {
  if (/^\*[^ ,[\]{}]+ *:(?: |$)/u.test(text)) throw new YamlError('an alias as a key is not supported', line)
  const m = /^\*([^ ,[\]{}]+)(?: +#.*| *)$/u.exec(text)
  if (m === null) throw new YamlError(`unexpected ${excerpt(text)} after an alias`, line)
  if (doc.open.has(m[1])) throw new YamlError(`alias ${excerpt(`*${m[1]}`)} inside the node it names is not supported`, line)
  if (!doc.anchors.has(m[1])) throw new YamlError(`unknown alias ${excerpt(`*${m[1]}`)}`, line)
  doc.aliased = true
  return doc.anchors.get(m[1])
}

export function closingQuote(text) {
  const quote = text[0]
  for (let at = 1; at < text.length; at++) {
    if (quote === '"' && text[at] === '\\') at++
    else if (text[at] === quote) {
      if (quote === "'" && text[at + 1] === "'") at++
      else return at
    }
  }
  return -1
}

// Spaces off the end, in time linear in the length, which / +$/ is not: it starts over from each space of a run.
function trimSpaces(text) {
  let end = text.length
  while (text[end - 1] === ' ') end--
  return text.slice(0, end)
}

// An escaped space (`\ `) is kept; a lone `\` at the end escapes the line break.
function lineEnd(text, double) {
  const trailing = trimSpaces(text).length
  let escapes = 0
  while (text[trailing - 1 - escapes] === '\\') escapes++
  if (double && escapes % 2 === 1) return trailing === text.length ? { text: text.slice(0, -1), escaped: true } : { text: text.slice(0, trailing + 1), escaped: false }
  return { text: text.slice(0, trailing), escaped: false }
}

// As YAML folds: the spaces around each break taken off, a break a space, an empty line a break, an escaped break
// nothing. An empty line after an escaped break is refused: YAML and libyaml read it a break, js-yaml nothing.
function fold(lines, double, number) {
  let empties = 0, escaped = false, text = ''
  for (const [at, raw] of lines.entries()) {
    const last = at === lines.length - 1
    const trimmed = at === 0 ? raw : raw.replace(/^ +/u, '')
    if (at > 0 && !last && trimmed === '') { empties++; continue }
    if (escaped && empties > 0) throw new YamlError('an empty line after an escaped line break is not supported', number)
    if (at > 0) text += empties > 0 ? '\n'.repeat(empties) : escaped ? '' : ' '
    const end = last ? { text: trimmed, escaped: false } : lineEnd(trimmed, double)
    text += end.text
    empties = 0
    escaped = end.escaped
  }
  return text
}

// Each line's escapes are read on it first, so a bad one is told there.
export function readQuotedLines(doc, first, owner) {
  const double = first[0] === '"', lines = [first.slice(1)], numbers = [owner.number]
  for (let line = doc.line; ; line = doc.advance()) {
    if (line === undefined || isMarker(line)) throw new YamlError('a quoted scalar that does not close', owner.number)
    noTab(line)
    numbers.push(line.number)
    const end = closingQuote(`${first[0]}${line.text}`)
    if (end === -1) { lines.push(line.text); continue }
    lines.push(line.text.slice(0, end - 1))
    if (!/^(?: +#.*| *)$/u.test(line.text.slice(end))) throw new YamlError(`unexpected ${excerpt(line.text.slice(end))} after the value`, line.number)
    doc.advance()
    if (double) for (const [at, text] of lines.entries()) unescapeDouble(text, numbers[at])
    const text = fold(lines, double, owner.number)
    return double ? unescapeDouble(text, owner.number) : text.replaceAll("''", "'")
  }
}

export function readPlainLines(doc, first, indent) {
  if (/(?:^| )#/u.test(first)) return first
  let breaks = 0, text = trimSpaces(first)
  for (let line = doc.line; line !== undefined; line = doc.advance()) {
    if (line.text === '') { breaks++; continue }
    if (line.indent <= indent || line.text.startsWith('#') || isMarker(line)) break
    noTab(line)
    text += `${breaks > 0 ? '\n'.repeat(breaks) : ' '}${trimSpaces(line.text)}`
    checkJoined(text.length, line)
    breaks = 0
    if (/ #/u.test(line.text)) { doc.advance(); break }
  }
  return text
}

// Where a flow collection's brackets stand after `text`, `open` open and `last` the token before it: `open` (-1 where
// a quoted scalar doesn't close on its line), `kept`, the text without a comment, `comment`, whether one ended it,
// `last` (`plain` for a plain scalar's, a quote in it too), `after`, past the close, and `keyed`, a key going on.
function flowScan(text, open, last) {
  let continued = last === 'plain'
  for (let at = 0; at < text.length; at++) {
    const char = text[at]
    if (char === ' ') continue
    if ((char === '"' || char === "'") && last !== 'plain') {
      const end = closingQuote(text.slice(at))
      if (end === -1) return { open: -1, kept: text, last, comment: false }
      at += end
      last = 'quoted'
    } else if (char === '#' && (at === 0 || text[at - 1] === ' ')) return { open, kept: text.slice(0, at), last, comment: true }
    else if (char === '[' || char === '{') { open++; last = 'open' }
    else if (char === ']' || char === '}') {
      last = 'close'
      if (--open === 0) return { open, kept: text.slice(0, at + 1), after: text.slice(at + 1), last, comment: false }
    } else if (char === ',' || (char === ':' && /^(?:[ ,[\]{}]|$)/u.test(text[at + 1] ?? ''))) {
      if (char === ':' && continued) return { open, kept: text, last, comment: false, keyed: true }
      last = 'indicator'
    } else last = 'plain'
    continued &&= last === 'plain'
  }
  return { open, kept: text, last, comment: false }
}

// A plain scalar going on past a comment or no deeper than `indent`, and a key over lines, are refused, as js-yaml
// refuses them. A tab is read in a blank or comment line, as peek reads it, but not one folded in.
export function readFlowLines(doc, first, owner, indent) {
  let breaks = 0, ended = false, last = null, plain = false, scan = flowScan(first, 0, null), start = 0, tabbed = null, text = ''
  for (let line = owner; ;) {
    if (scan.open === -1) throw new YamlError('a quoted scalar in a flow collection does not close on its line', line.number)
    const kept = trimSpaces(scan.kept)
    if (kept !== '') {
      const goesOn = plain && !/^(?:[,\]}]|:(?:[ ,[\]{}]|$))/u.test(kept)
      if (goesOn && ended) throw new YamlError('a plain scalar in a flow collection goes on past a comment', line.number)
      if (scan.keyed || (kept.startsWith(':') && !goesOn && (last === 'plain' || last === 'quoted'))) throw new YamlError('a key over more than one line is not supported', line.number)
      if (goesOn && tabbed !== null) noTab(tabbed)
      if (goesOn && line.indent <= indent) throw new YamlError('bad indentation of a plain scalar in a flow collection', line.number)
      if (text !== '') text += goesOn && breaks > 1 ? '\n'.repeat(breaks - 1) : ' '
      if (!goesOn) start = text.length
      text += kept
      checkJoined(text.length - start, line)
      breaks = 0
      last = scan.last
      plain = last === 'plain'
      ended = false
      tabbed = null
    }
    ended ||= plain && scan.comment
    if (scan.after !== undefined) {
      if (!/^(?: +#.*| *)$/u.test(scan.after)) throw new YamlError(`unexpected ${excerpt(scan.after)} after the value`, line.number)
      if (line !== owner) doc.advance()
      return text
    }
    line = line === owner ? doc.line : doc.advance()
    if (line === undefined || isMarker(line)) throw new YamlError('a flow collection that does not close', owner.number)
    const blank = /^[\t ]*$/u.test(line.text)
    if (!blank && !line.text.startsWith('#')) noTab(line)
    else if (blank && plain && !ended && line.text.includes('\t')) tabbed ??= line
    breaks++
    scan = flowScan(blank ? '' : line.text, scan.open, plain && !ended ? 'plain' : null)
  }
}

// A caller walking the document comes to each alias as a copy, as in a "billion laughs", though no copy is made
// here. MAX_EXPANDED_DEPTH is twice as deep as one can be written.
export function checkExpanded(value) {
  const known = new Map()
  const walk = (node, depth) => {
    if (node === null || typeof node !== 'object') return { size: 1, height: 0 }
    if (depth > MAX_EXPANDED_DEPTH) throw new YamlError(`aliases nest the document past ${MAX_EXPANDED_DEPTH} levels`)
    let seen = known.get(node)
    if (seen === undefined) {
      seen = { size: 1, height: 0 }
      for (const child of Object.values(node)) {
        const of = walk(child, depth + 1)
        seen.size += of.size
        seen.height = Math.max(seen.height, of.height + 1)
        if (seen.size > MAX_EXPANDED) throw new YamlError(`aliases expand the document past ${MAX_EXPANDED} nodes`)
      }
      known.set(node, seen)
    }
    if (depth + seen.height > MAX_EXPANDED_DEPTH) throw new YamlError(`aliases nest the document past ${MAX_EXPANDED_DEPTH} levels`)
    return seen
  }
  walk(value, 0)
}
