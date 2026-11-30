// Which old variable became which new one: one declared on a line each side holds once is the one declared there
// on the other; each pair of lines the diff of their keys (names set aside) pairs counts its variables as standing
// for each other, and two each the other's most counted pair, a tie pairing neither.

import { shortestChangeSet } from '../text.js'
import { RESERVED } from './syntax.js'

// Unchanged lines between changes that pair as unchanged ones, not as changed.
const ANCHORED_RUN = 3

// Where a name stood in a key with a slot for each.
const SLOT = '\0'

// Whitespace alone never tells a name apart.
const KEYS = { horizon: 0, whitespace: 'all' }

// A text's lines with its renamable variables' names set aside (`key`) but those `written` (a pair found), each
// line's variables in order (`lines`) and where in its key each stood (`places`); with `slots`, whether each is
// declared there (`declares`) and the key with a slot where each stood (`slotted`), two alike for names alike.
function keyed(text, { occurrences, declaring }, written, slots) {
  const starts = [0]
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) starts.push(at + 1)
  const declares = starts.map(() => []), lines = starts.map(() => []), places = starts.map(() => [])
  let at = 0, key = '', line = 0, removed = 0, slotted = ''
  for (const [node, variable] of occurrences) {
    if (!variable.aside) continue
    const name = written(variable)
    for (; line + 1 < starts.length && starts[line + 1] <= node.start; line++) removed = 0
    if (name === null) {
      lines[line].push(variable)
      places[line].push(node.start - starts[line] - removed)
      if (slots) declares[line].push(declaring.has(node))
    }
    key += text.slice(at, node.start) + (name ?? '')
    if (slots) slotted += text.slice(at, node.start) + (name ?? SLOT)
    removed += node.end - node.start - (name?.length ?? 0)
    at = node.end
  }
  key += text.slice(at)
  return { key, keys: key.split('\n'), lines, places, declares, slotted: slots ? slotted + text.slice(at) : null }
}

// Lines as a diff that sets whitespace aside compares them.
const BLANKS = /[ \t\v\f\r]/gu, SPACE = /[ \t\n\v\f\r]/gu
const plain = (lines) => lines.map((line) => line.replace(SPACE, ''))

// The kept lines of each side a run of changes could stand in place of, as diff slides a run along lines alike its
// own short of the next: which it keeps facing which is the diff's pick and says nothing (a function added before
// one alike), unless the line it would keep instead reads the same variables (`same`), saying the same either way.
function slack(a, b, blocks, sameA, sameB) {
  const loose = (lines, runs, same) => {
    const flags = new Uint8Array(lines.length)
    runs.forEach(([start, end], k) => {
      const ceiling = runs[k + 1]?.[0] ?? lines.length, floor = k > 0 ? runs[k - 1][1] : 0
      for (let e = end, s = start; s > floor && lines[s - 1] === lines[e - 1]; s--, e--) if (!same(s - 1, e - 1)) flags[s - 1] = 1
      for (let e = end, s = start; e < ceiling && lines[s] === lines[e]; s++, e++) if (!same(e, s)) flags[e] = 1
    })
    return flags
  }
  return [loose(a, blocks.filter(({ a0, a1 }) => a1 > a0).map(({ a0, a1 }) => [a0, a1]), sameA),
    loose(b, blocks.filter(({ b0, b1 }) => b1 > b0).map(({ b0, b1 }) => [b0, b1]), sameB)]
}

// Whether two of a run's lines, from `from`, read the same variables in order.
const reading = (k, from = 0) => (x, y) => {
  const one = k.lines[from + x], other = k.lines[from + y]
  return one.length === other.length && one.every((variable, n) => variable === other[n])
}

// The pairs of lines a diff of `a` and `b` keeps, each told whether slack.
function* kept(a, b, sameA, sameB) {
  const text = (lines) => lines.map((line) => `${line}\n`).join('')
  const blocks = shortestChangeSet(text(a), text(b), KEYS, a.length + b.length)
  const [looseA, looseB] = slack(a, b, blocks, sameA, sameB)
  let i = 0, j = 0
  for (const { a0, a1, b1 } of [...blocks, { a0: a.length, a1: a.length, b1: b.length }]) {
    for (; i < a0; i++, j++) yield [i, j, looseA[i] || looseB[j]]
    i = a1
    j = b1
  }
}

// Those pairs in runs kept together: each pair's lines the next after the last's.
function* runsOf(pairs) {
  for (let end = 1, start = 0; start < pairs.length; start = end++) {
    while (end < pairs.length && pairs[end][0] === pairs[end - 1][0] + 1 && pairs[end][1] === pairs[end - 1][1] + 1) end++
    yield pairs.slice(start, end)
  }
}

// A run of lines' tokens (`list`) and the variable each stands for (`at`): the
// place a variable stood one token alike any other's. Null past MAX_TOKENS.
const PLACE = '*', TOKEN = /[\p{ID_Continue}$\u200C\u200D]+|\S/gu
// A diff's cost grows faster than its length: a change of more tokens a side
// than this pairs by its lines alone.
const MAX_TOKENS = 20000
function tokens(k, from, to) {
  const at = [], list = []
  const add = (token, variable) => {
    list.push(token)
    at.push(variable)
    return list.length <= MAX_TOKENS
  }
  const text = (line, start, end) => {
    for (const [token] of k.keys[line].slice(start, end).matchAll(TOKEN)) if (!add(`=${token}`, null)) return false
    return true
  }
  for (let line = from; line < to; line++) {
    let start = 0
    for (const [n, place] of k.places[line].entries()) {
      if (!text(line, start, place) || !add(PLACE, k.lines[line][n])) return null
      start = place
    }
    if (!text(line, start)) return null
  }
  return { list, at }
}

// A word but a keyword: what ties tokens kept together to their own place, as
// punctuation and keywords alone line up any statement with any other.
const WORD = /^=[\p{ID_Start}$_]/u
const ties = (token) => WORD.test(token) && !RESERVED.has(token.slice(1))

// The variables a change's tokens, diffed, keep facing each other in a run kept together holding a word: lines
// rewrapped, ended otherwise (`let t = ...;` -> `let t = ...,`) or reading more variables or fewer. Lines reordered
// line up by punctuation alone (`aa(a, b); bb(b);` -> `bb(y, z); aa(x);`), which pairs nothing.
function placed(ka, a0, a1, kb, b0, b1) {
  const reads = (k, from, to) => k.lines.slice(from, to).some((line) => line.length > 0)
  if (!reads(ka, a0, a1) || !reads(kb, b0, b1)) return []
  const a = tokens(ka, a0, a1), b = a && tokens(kb, b0, b1)
  if (!b) return []
  const found = [], pairs = [...kept(a.list, b.list, (x, y) => a.at[x] === a.at[y], (x, y) => b.at[x] === b.at[y])]
  for (const run of runsOf(pairs)) {
    if (run.some(([x]) => ties(a.list[x]))) for (const [x, y, loose] of run) if (a.at[x] && !loose) found.push([a.at[x], b.at[y]])
  }
  return found
}

const tallies = () => ({ backward: new Map(), forward: new Map() })
function count(map, from, to) {
  if (!map.has(from)) map.set(from, new Map())
  map.get(from).set(to, (map.get(from).get(to) ?? 0) + 1)
}

// Code moved: the lines changes took out and those they put in, diffed on their
// own, a long run kept pairing as code moved out of order with the rest does.
function moves(ka, kb, blocks, alike) {
  const at = (ends) => blocks.flatMap((block) => Array.from({ length: block[ends[1]] - block[ends[0]] }, (_, k) => block[ends[0]] + k))
  const news = at(['b0', 'b1']), olds = at(['a0', 'a1'])
  const same = (k, lines) => (x, y) => reading(k)(lines[x], lines[y])
  const pairs = [...kept(plain(olds.map((i) => ka.keys[i])), plain(news.map((j) => kb.keys[j])), same(ka, olds), same(kb, news))]
  for (const run of runsOf(pairs)) if (run.length >= ANCHORED_RUN) for (const [x, y, loose] of run) if (!loose) alike(ka.lines[olds[x]], kb.lines[news[y]])
}

// Pairs of lines counted, a long run unchanged apart from the rest, as is code moved, and the variables a change's
// tokens pair apart from both (`tokened`); lines reading another number of variables say nothing. In a change of
// unlike lengths, lines alike but for a final `;` or `,` pair (`let t = ...;` -> `let t = ...,`).
function tallied(ka, kb) {
  const changed = tallies(), tokened = tallies(), unchanged = tallies()
  const counted = ({ backward, forward }, variable, other) => {
    count(forward, variable, other)
    count(backward, other, variable)
  }
  const alike = (counts, olds, news) => olds.length === news.length && olds.forEach((variable, k) => counted(counts, variable, news[k]))
  const trimmed = (lines, from, to) => plain(lines.slice(from, to).map((line) => line.replace(/[;,]\s*$/u, '')))
  const blocks = shortestChangeSet(ka.key, kb.key, KEYS, ka.keys.length + kb.keys.length)
  const [looseA, looseB] = slack(plain(ka.keys), plain(kb.keys), blocks, reading(ka), reading(kb))
  let i = 0, j = 0
  for (const block of [...blocks, { a0: ka.lines.length, a1: ka.lines.length, b0: kb.lines.length, b1: kb.lines.length }]) {
    const counts = block.a0 - i >= ANCHORED_RUN ? unchanged : changed
    for (; i < block.a0; i++, j++) if (!looseA[i] && !looseB[j]) alike(counts, ka.lines[i], kb.lines[j])
    const [olds, news] = [block.a1 - block.a0, block.b1 - block.b0]
    if (olds > 0 && news > 0) {
      if (olds === news) for (let k = 0; k < olds; k++) alike(changed, ka.lines[block.a0 + k], kb.lines[block.b0 + k])
      else {
        const pairs = kept(trimmed(ka.keys, block.a0, block.a1), trimmed(kb.keys, block.b0, block.b1), reading(ka, block.a0), reading(kb, block.b0))
        for (const [x, y] of [...pairs].filter((pair) => !pair[2])) alike(changed, ka.lines[block.a0 + x], kb.lines[block.b0 + y])
      }
      for (const [variable, other] of placed(ka, block.a0, block.a1, kb, block.b0, block.b1)) counted(tokened, variable, other)
    }
    i = block.a1
    j = block.b1
  }
  // Code moved counts a pair once a line, so that a moved line reading a variable
  // often outweighs no lines in place reading it once each.
  const once = (olds, news) => {
    if (olds.length !== news.length) return
    const seen = new Map()
    olds.forEach((variable, k) => {
      const others = seen.get(variable) ?? seen.set(variable, new Set()).get(variable)
      if (!others.has(news[k])) counted(unchanged, variable, news[k])
      others.add(news[k])
    })
  }
  moves(ka, kb, blocks, once)
  return { changed, tokened, unchanged }
}

// The most counted of those not yet paired, none where two tie.
function best(counts, taken) {
  let found = null, most = 0
  for (const [other, n] of counts) {
    if (taken(other)) continue
    if (n > most) {
      found = other
      most = n
    } else if (n === most) found = null
  }
  return found
}

// Pairs each the other's best, into `map`, until none more pair: each pair's
// count its `support`.
function matched({ backward, forward }, { map, paired, support }, eligible) {
  const chosen = []
  for (let more = true; more;) {
    more = false
    for (const [variable, counts] of forward) {
      if (map.has(variable)) continue
      const to = best(counts, (other) => paired.has(other))
      if (!to || best(backward.get(to), (other) => map.has(other)) !== variable || !eligible(variable, to)) continue
      map.set(variable, to)
      support.set(variable, counts.get(to))
      paired.add(to)
      chosen.push(variable)
      more = true
    }
  }
  return chosen
}

// A line each side holds once, names set aside, is the same line, as patience diff has it: a variable set once
// declared there is the one in its place on the other side where lines counted agree and nothing declared once
// differs, as its uses may read another (`e.data` -> `const i = f(e); i.data`). One set again may be two made one.
function declaredOnce(ka, kb, { changed, tokened, unchanged }) {
  const once = (k) => {
    const where = new Map()
    k.slotted.replace(BLANKS, '').split('\n').forEach((key, line) => where.set(key, where.has(key) ? -1 : line))
    return where
  }
  const from = new Map(), news = once(kb), olds = once(ka), to = new Map()
  const add = (map, x, y) => map.set(x, map.has(x) && map.get(x) !== y ? null : y)
  for (const [key, i] of olds) {
    const j = news.get(key)
    if (i === -1 || j === undefined || j === -1) continue
    ka.lines[i].forEach((variable, n) => {
      if (!ka.declares[i][n] || !kb.declares[j][n] || variable.reassigned || kb.lines[j][n].reassigned) return
      add(to, variable, kb.lines[j][n])
      add(from, kb.lines[j][n], variable)
    })
  }
  // The first tier counting the pair, as were it found there: its count, and whether that tier's pairs are weak.
  const tiers = [unchanged, changed, tokened]
  return [...to].flatMap(([variable, other]) => {
    const tier = tiers.findIndex(({ forward }) => forward.get(variable)?.has(other))
    return other === null || from.get(other) !== variable || tier === -1 ? [] : [[variable, other, tiers[tier].forward.get(variable).get(other), tier > 0]]
  })
}

// Pairs declared once first, then unchanged lines with code moved (the most lines decide), changed ones on what
// those say nothing of and a change's tokens on what no line does, both `weak`, first to give way where names read
// wrongly, as is one declared once whose tier is. A second pass reads the pairs found as names to line up more.
export function pairing(before, after, a, b) {
  const found = { map: new Map(), paired: new Set(), support: new Map() }, said = new Set(), weak = new Set()
  const passes = [[() => null, () => null], [(variable) => found.map.get(variable)?.name ?? null, (variable) => (found.paired.has(variable) ? variable.name : null)]]
  for (const [pass, [old, now]] of passes.entries()) {
    // A pass pairs nothing where every variable of a side is paired already.
    if (!a.variables.some((variable) => variable.aside && !found.map.has(variable)) || !b.variables.some((variable) => variable.aside && !found.paired.has(variable))) break
    // Lines declaring once, read in the first pass: the second finds few more, at a cost.
    const ka = keyed(before, a, old, pass === 0), kb = keyed(after, b, now, pass === 0), lines = tallied(ka, kb)
    const { changed, tokened, unchanged } = lines
    for (const [variable, other, support, weakly] of pass === 0 ? declaredOnce(ka, kb, lines) : []) {
      found.map.set(variable, other)
      found.paired.add(other)
      found.support.set(variable, support)
      if (weakly) weak.add(variable)
    }
    for (const [counts, tier] of [[unchanged, false], [changed, true], [tokened, true]]) {
      for (const variable of matched(counts, found, (from, to) => !said.has(from) && !said.has(to))) if (tier) weak.add(variable)
      for (const variable of [...counts.forward.keys(), ...counts.backward.keys()]) said.add(variable)
    }
  }
  return { map: found.map, support: found.support, weak }
}
